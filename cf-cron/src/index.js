/**
 * 布伦特行情台账 —— 定时触发器
 *
 * 作用只有一件事：按分钟级精度去敲 GitHub，让它跑抓取任务。
 *
 * 为什么不把抓取逻辑搬到这里：
 *   GitHub Actions 的 schedule 属于“尽力而为”，实测在本仓库从未触发；
 *   而 Cloudflare 的 Cron 是分钟级、按点执行。但 Cloudflare 访问国内行情接口
 *   未必通，GitHub 已验证能通，所以分工是——Cloudflare 负责准时，GitHub 负责干活。
 *
 * 部署后由 wrangler.toml 里的 crons 触发，不需要对外暴露任何网址。
 */

const API = 'https://api.github.com';

export default {
  /** Cron 触发入口。
   *
   *  2026-12-11 实测：本账户的 cron 只有 `* * * * *` 会真正执行。
   *  带步长再加小时范围的表达式（星号斜杠5 2-7 这类）能注册、能通过校验，但一次都不触发
   *  （星期写成数字区间 0-4 的那条甚至直接被判非法；同现象见 Cloudflare 社区 2026 年的报告）。
   *  所以改成每分钟都敲，把「该不该干活」的判断搬到这里：
   *  只在交易窗口内、且距上次触发足够久才派任务。既不依赖有问题的表达式，也不会把 GitHub 敲爆。 */
  async scheduled(event, env, ctx) {
    const at = event && event.scheduledTime ? event.scheduledTime : Date.now();

    // 每日体检优先：抓取链路最坏的失效方式不是报错，而是「照常成功、就是没数据」。
    if (checkSlot(at)) {
      try {
        const r = await healthCheck(env);
        console.log(JSON.stringify({ at: new Date(at).toISOString(), health: r }));
      } catch (err) {
        console.log(JSON.stringify({ at: new Date(at).toISOString(), healthError: String(err && err.message || err) }));
      }
      return;
    }

    const gate = windowGate(at);
    if (!gate.ok) {
      console.log(JSON.stringify({ at: new Date(at).toISOString(), skipped: gate.reason }));
      return;
    }
    const r = await trigger(env, 'cron');
    console.log(JSON.stringify({ at: new Date().toISOString(), ...r }));
  },

  /** 手动触发 / 查看状态：GET 看状态，POST 立即跑一次 */
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (request.method === 'POST') {
        const r = await trigger(env, 'manual', true);
        return json(r, r.ok ? 200 : 502);
      }
      // 立刻跑一次体检（不等到点），用于部署后自检
      if (url.searchParams.get('health') === '1') {
        return json(await healthCheck(env), 200);
      }
      const state = await inspect(env);
      return json(state, 200);
    } catch (err) {
      return json({ ok: false, error: String(err && err.message || err) }, 500);
    }
  }
};

/** 触发一次抓取；force=true 时忽略“正在运行”的保护 */
async function trigger(env, source, force = false) {
  const repo = env.GH_REPO;
  const token = env.GH_TOKEN;
  const workflow = env.GH_WORKFLOW || 'scrape.yml';
  const ref = env.GH_REF || 'main';

  if (!repo || !token) {
    return { ok: false, error: '缺少 GH_REPO 或 GH_TOKEN，请用 wrangler secret put 配置' };
  }

  // 上一次还没跑完就别再排一个，否则 Requests 会堆在队列里；
  // 距上次触发不足 MIN_GAP_SEC 也跳过——cron 每分钟敲一次，靠这一条把节奏压成约 5 分钟。
  if (!force) {
    const last = await lastRun(env);
    if (last && (last.status === 'in_progress' || last.status === 'queued')) {
      return { ok: true, skipped: true, reason: '上一次任务仍在运行', source };
    }
    if (last) {
      const age = (Date.now() - new Date(last.created_at).getTime()) / 1000;
      if (age >= 0 && age < MIN_GAP_SEC) {
        return { ok: true, skipped: true, reason: `距上次触发 ${Math.round(age)} 秒，未到 ${MIN_GAP_SEC} 秒`, source };
      }
    }
  }

  const res = await requestWithRetry(
    `${API}/repos/${repo}/actions/workflows/${workflow}/dispatches`,
    {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ ref })
    }
  );

  if (res.status === 204) return { ok: true, triggered: true, source };
  const text = await res.text();
  return {
    ok: false,
    status: res.status,
    error: res.status === 401 ? 'GH_TOKEN 无效或已过期'
      : res.status === 403 ? 'GH_TOKEN 权限不足（需要 Actions: write）'
      : res.status === 404 ? '仓库或工作流找不到（检查 GH_REPO 与文件名）'
      : text.slice(0, 200),
    source
  };
}

/** 两次派任务之间的最小间隔（秒）。cron 每分钟敲一次，靠这一条压成约 5 分钟一次。 */
const MIN_GAP_SEC = 250;

/** 最近一次抓取运行（不区分状态），同时用来判断「是否在跑」和「刚跑过没有」 */
async function lastRun(env) {
  try {
    const res = await requestWithRetry(
      `${API}/repos/${env.GH_REPO}/actions/workflows/${env.GH_WORKFLOW || 'scrape.yml'}/runs?per_page=1`,
      { headers: headers(env.GH_TOKEN) }
    );
    if (!res.ok) return null;           // 查不到就照常触发，宁可多跑一次
    const j = await res.json();
    return (j.workflow_runs || [])[0] || null;
  } catch {
    return null;
  }
}

/** 交易窗口（按北京时间）。
 *  周一到周五 07:00–15:59：07:00 抓前一日结算定稿，08:00 起接上 ICE 开盘，16:00 之后当日那根已入库。
 *  周六 07:00–09:59：只补周五那根的结算定稿——ICE 周五收盘在北京周六凌晨 02:30 之后，
 *    日线要上午才定稿；不补的话周五那根要拖到周一 07:00 才回填，整个周末页面显示的是盘中值。
 *  周日全停。
 *  Cloudflare 的 cron 只认 UTC，所以统一在这里换算。 */
function windowGate(ms) {
  const bj = new Date(ms + 8 * 3600 * 1000);
  const hour = bj.getUTCHours();
  const dow = bj.getUTCDay();
  if (dow === 0) return { ok: false, reason: '周日休市' };
  if (dow === 6) {
    return (hour >= 7 && hour <= 9)
      ? { ok: true }
      : { ok: false, reason: `周六只在北京 07–09 点补抓定稿（现在 ${hour} 点）` };
  }
  if (hour < 7 || hour > 15) return { ok: false, reason: `非窗口时段（北京 ${hour} 点）` };
  return { ok: true };
}

/* ---------------- 每日体检 ----------------
   抓取链路最坏的失效方式不是报错，而是「工作流照常 green，数据却停在上周」。
   这里每天收盘后按点查一次 docs/status.json（约 180 字节），
   发现最新交易日落后于应有的交易日，就在仓库开一个 Issue 并 @ 仓库所有者：
   GitHub 会为此发邮件，是不需要任何额外密钥的告警通道。
   数据恢复后自动关闭该 Issue。 */

const CHECK_SLOTS = [[16, 40], [19, 10], [21, 40]];   // 北京时间，各留 6 分钟余量给 cron 抖动
const ALERT_TAG = '[数据停更]';

function checkSlot(ms) {
  const bj = new Date(ms + 8 * 3600 * 1000);
  const h = bj.getUTCHours();
  const m = bj.getUTCMinutes();
  return CHECK_SLOTS.some(([ch, cm]) => h === ch && m >= cm && m <= cm + 5);
}

function shiftDate(date, days) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 大商所日历下的“应有交易日”：16:00（北京）后算当天，之前算上一交易日；周末与休市日回退。
 *  休市日历由 status.json 附带下发；未覆盖当前年份时 known=false，不据此告警。 */
function cnExpectedDate(ms, st) {
  const bj = new Date(ms + 8 * 3600 * 1000);
  let d = bj.toISOString().slice(0, 10);
  if (bj.getUTCHours() < 16) d = shiftDate(d, -1);
  const list = st && Array.isArray(st.holidays) ? st.holidays : [];
  const from = st && st.holidayFrom ? st.holidayFrom : '';
  const to = st && st.holidayTo ? st.holidayTo : '';
  const known = list.length > 0 && d >= from && d <= to;
  if (!known) return { date: d, known: false };
  const hol = new Set(list);
  let x = d;
  for (let i = 0; i < 90; i++) {
    const w = new Date(x + 'T00:00:00Z').getUTCDay();
    if (w !== 0 && w !== 6 && !hol.has(x)) break;
    x = shiftDate(x, -1);
  }
  return { date: x, known: true };
}

function cnPrevTradeDay(d, st) {
  const hol = new Set(st && Array.isArray(st.holidays) ? st.holidays : []);
  let x = d;
  for (let i = 0; i < 90; i++) {
    const w = new Date(x + 'T00:00:00Z').getUTCDay();
    if (w !== 0 && w !== 6 && !hol.has(x)) return x;
    x = shiftDate(x, -1);
  }
  return x;
}

/** 应有数据的最新交易日（北京时间）。体检都在收盘后跑，所以工作日就是今天，周末回退到周五。 */
function expectedDate(ms) {
  const bj = new Date(ms + 8 * 3600 * 1000);
  const d = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

async function healthCheck(env) {
  const expected = expectedDate(Date.now());
  const url = `https://raw.githubusercontent.com/${env.GH_REPO}/main/docs/status.json?t=${Date.now()}`;
  let st = null;
  let readErr = null;
  try {
    const res = await requestWithRetry(url, { headers: { 'User-Agent': 'brent-diesel-cron' } });
    if (res.ok) st = await res.json();
    else readErr = 'HTTP ' + res.status;
  } catch (err) {
    readErr = String((err && err.message) || err);
  }

  const last = st && st.lastDate ? st.lastDate : null;
  const now = Date.now();
  const issues = [];
  if (!(last && last >= expected)) {
    issues.push(`布伦特最新交易日 ${last || '空'}，按交易日历应为 ${expected}`);
  }
  // 液化气 PG 与汇率 USD/CNY 单独断更也要能报出来（以前只盯布伦特的 lastDate）
  const cn = cnExpectedDate(now, st);
  if (cn.known && st) {
    if (st.pgLastDate != null && !(st.pgLastDate >= cn.date)) {
      issues.push(`液化气 PG 最新交易日 ${st.pgLastDate || '空'}，按大商所日历应为 ${cn.date}`);
    }
    if (st.fxLastDate != null) {
      const fxNeed = cnPrevTradeDay(shiftDate(cn.date, -1), st);
      if (!(st.fxLastDate >= fxNeed)) {
        issues.push(`汇率 USD/CNY 最新 ${st.fxLastDate || '空'}，至少应到 ${fxNeed}`);
      }
    }
  }
  const healthy = !!st && issues.length === 0;

  const open = await openAlerts(env);
  if (healthy) {
    for (const iss of open) await closeAlert(env, iss.number, last);
    return { ok: true, healthy: true, last, expected, closed: open.length };
  }

  const detail = st
    ? issues.join('；')
    : `docs/status.json 读不到（${readErr || '未知原因'}）`;
  if (open.length) return { ok: true, healthy: false, last, expected, detail, alreadyAlerted: true };

  await createAlert(env, expected, last, detail);
  return { ok: true, healthy: false, last, expected, detail, alerted: true };
}

async function openAlerts(env) {
  try {
    const res = await requestWithRetry(
      `${API}/repos/${env.GH_REPO}/issues?state=open&per_page=30`,
      { headers: headers(env.GH_TOKEN) }
    );
    if (!res.ok) return [];
    const arr = await res.json();
    return (Array.isArray(arr) ? arr : [])
      .filter((i) => i && typeof i.title === 'string' && i.title.startsWith(ALERT_TAG));
  } catch {
    return [];
  }
}

async function createAlert(env, expected, last, detail) {
  const owner = (env.GH_REPO || '').split('/')[0] || 'owner';
  const body = [
    `自动体检发现行情台账停更：${detail}。`,
    '',
    '- 主口径：新浪期货布伦特连续（OIL）；副口径：东方财富布伦特当月连续；另含柴油、液化气 PG、ECB 汇率 USD/CNY',
    '- 体检入口：`docs/status.json`（抓取每次写盘时同步生成）',
    '- 抓取任务：`.github/workflows/scrape.yml`，由 Cloudflare Worker 到点派单',
    '',
    '若当天是英美公共假期（ICE 休市）导致没有新交易日，本条可直接关闭。',
    '数据恢复后该 Issue 会被自动关闭并留言。',
    '',
    `@${owner}`,
  ].join('\n');

  await requestWithRetry(`${API}/repos/${env.GH_REPO}/issues`, {
    method: 'POST',
    headers: jsonHeaders(env.GH_TOKEN),
    body: JSON.stringify({
      title: `${ALERT_TAG} ${expected} 的数据没有入库（最新 ${last || '无'}）`,
      body,
    }),
  });
}

async function closeAlert(env, number, last) {
  try {
    await requestWithRetry(`${API}/repos/${env.GH_REPO}/issues/${number}`, {
      method: 'PATCH',
      headers: jsonHeaders(env.GH_TOKEN),
      body: JSON.stringify({ state: 'closed' }),
    });
    await requestWithRetry(`${API}/repos/${env.GH_REPO}/issues/${number}/comments`, {
      method: 'POST',
      headers: jsonHeaders(env.GH_TOKEN),
      body: JSON.stringify({ body: `已恢复：最新交易日 ${last}，自动关闭。` }),
    });
  } catch {
    // 关闭失败不影响主流程，下次体检再试
  }
}

function jsonHeaders(token) {
  const h = headers(token);
  h['Content-Type'] = 'application/json';
  return h;
}

/** 最近若干次运行，用于排查 */
async function inspect(env) {  const out = { ok: true, repo: env.GH_REPO || null, hasToken: !!env.GH_TOKEN };
  try {
    const res = await requestWithRetry(
      `${API}/repos/${env.GH_REPO}/actions/workflows/${env.GH_WORKFLOW || 'scrape.yml'}/runs?per_page=8`,
      { headers: headers(env.GH_TOKEN) }
    );
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    out.recent = (j.workflow_runs || []).map(r => ({
      event: r.event,
      status: r.status,
      conclusion: r.conclusion,
      at: r.created_at
    }));
  } catch (err) {
    out.ok = false;
    out.error = String(err && err.message || err);
  }
  return out;
}

function headers(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'brent-diesel-cron',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

async function requestWithRetry(url, init, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status < 500) return res;      // 4xx 不重试，重试也没用
      lastErr = new Error('HTTP ' + res.status);
    } catch (err) {
      lastErr = err;
    }
    if (i < tries - 1) await new Promise(r => setTimeout(r, 800 * (i + 1)));
  }
  throw lastErr;
}

function json(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
