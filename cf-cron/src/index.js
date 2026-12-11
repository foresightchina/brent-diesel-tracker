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
      if (request.method === 'POST') {
        const r = await trigger(env, 'manual', true);
        return json(r, r.ok ? 200 : 502);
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

/** 最近若干次运行，用于排查 */
async function inspect(env) {
  const out = { ok: true, repo: env.GH_REPO || null, hasToken: !!env.GH_TOKEN };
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
