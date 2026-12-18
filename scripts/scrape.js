'use strict';

/**
 * 抓取行情并归档（供 GitHub Actions 定时调用）
 *
 * 数据分三路，各自独立，任一失败不影响其余：
 *   brent    新浪财经日线（OIL）        → 首页 index.html 使用
 *   emBrent  东方财富 112.B00Y 当月连续 → 价差页 spread.html 使用
 *   gasoil   东方财富 112.G00Y ICE 低硫柴油 → 价差页 spread.html 使用
 *   pg       新浪内盘期货日线 PG0（大商所液化气主力连续）→ 液化气页 lpg.html 使用
 *   fx       美元人民币（ECB 参考汇率，经 frankfurter.dev）→ 液化气页折算用
 *   coke     生意社「能源大宗商品涨跌榜」日榜里的石油焦价格 → 石油焦页 coke.html 使用
 *
 * 液化气页输出 docs/lpg_data.json（PG + 布伦特收盘 + 汇率），与 spread 页互不依赖。
 * 大商所液化气期货 2020-03-30 上市，所以 PG 序列只有 6 年多，没有完整十年——
 * 这是市场本身没有该品种，不是数据缺失。
 *
 * 石油焦没有期货，只有生意社每日基准价（山东 合格品，元/吨）；其日榜只保留
 * 2018-01-02 起，所以 coke 序列约 9 年，2016-12~2017-12 无免费日线（不是漏抓）。
 * 石油焦页输出 docs/coke_data.json（石油焦 + 布伦特收盘 + 汇率）。
 *
 * 为什么首页坚持用新浪、价差页用东财：
 *   两家对“连续合约”的换月规则不同，2026-11-20 前后价差可达 2.6 美元。
 *   首页沿用使用者已习惯的新浪口径；价差页则让布伦特与柴油共用东财同一规则，
 *   保证两条线能用同一个交易日历逐日对齐，算出来的价差才自洽。
 *
 * 口径提示：ICE Low Sulphur Gasoil 与 EN590 同为 10ppm 超低硫柴油规格，交割地 ARA。
 * 新加坡 EN590 现货 = MOPS（Platts）± 升贴水，MOPS 为付费数据、无免费接口，
 * 通常与 ICE Gasoil 相差 5–20 美元/吨，故价差页给出的是可公开获取的柴油基准对照。
 *
 * 输出：
 *   data/store.json  全量归档（提交进仓库，作为唯一事实来源）
 *   docs/data.json   页面读取的数据（由 GitHub Pages 托管）
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STORE_FILE = path.join(ROOT, 'data', 'store.json');
const PUBLIC_FILE = path.join(ROOT, 'docs', 'data.json');
const LIVE_FILE = path.join(ROOT, 'docs', 'live.json');

const SECID_BRENT = '112.B00Y';
const SECID_GASOIL = '112.G00Y';
const BBL_PER_MT = 7.45;

/* 液化气页（lpg.html）用 */
const LPG_FILE = path.join(ROOT, 'docs', 'lpg_data.json');
/* 石油焦页（coke.html）用 */
const COKE_FILE = path.join(ROOT, 'docs', 'coke_data.json');
const COKE_DAILY = 'https://top.100ppi.com/zdb/detail-day-';
const SINA_PG =
  'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/InnerFuturesNewService.getDailyKLine?symbol=PG0';
// 新浪 PG0 分时（当日全量分钟线，含夜盘 21:00–23:00 与日盘 9:00–15:00）
const SINA_PG_MIN =
  'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/InnerFuturesNewService.getMinLine?symbol=PG0';
// 分时归档：docs/lpg_min/YYYY.json（按年切分），index.json 存已归档交易日列表
const MIN_DIR = path.join(ROOT, 'docs', 'lpg_min');
const MIN_INDEX = path.join(MIN_DIR, 'index.json');
const FX_API = 'https://api.frankfurter.dev/v1/';
const FX_START = '2016-11-01';   // 往前多留一个月，盖住新浪布伦特起点 2016-11-24

/* 大商所休市日历（data/cn-holidays.json）：判 PG 是否停更、供页面与巡检识别节假日。
   2025/2026 取自大商所公告，2027 暂按国务院安排推导；超出覆盖范围时判定为 unknown，
   那时只退回宽限天数，不硬说“应有交易日”。 */
const HOLIDAY_FILE = path.join(ROOT, 'data', 'cn-holidays.json');
function loadHolidays() {
  try {
    const raw = JSON.parse(fs.readFileSync(HOLIDAY_FILE, 'utf8'));
    const list = (Array.isArray(raw.holidays) ? raw.holidays : [])
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    return {
      set: new Set(list),
      list,
      // 日历按整年覆盖（最后一个休市日所在年年底），年底最后几天仍算已知交易日
      from: list.length ? list[0].slice(0, 4) + '-01-01' : '',
      to: list.length ? list[list.length - 1].slice(0, 4) + '-12-31' : '',
      updated: raw.updated || '',
    };
  } catch (e) {
    console.warn('[cal] 休市日历读取失败，PG 停更检测退回宽限口径：' + ((e && e.message) || e));
    return { set: new Set(), list: [], from: '', to: '', updated: '' };
  }
}
const CN_HOL = loadHolidays();

function bjDateStr(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function bjHour(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000).getUTCHours();
}
function prevCnTradeDay(d) {
  let x = d;
  for (let i = 0; i < 90; i++) {
    const w = new Date(x + 'T00:00:00Z').getUTCDay();
    if (w !== 0 && w !== 6 && !CN_HOL.set.has(x)) return x;
    x = shiftDate(x, -1);
  }
  return x;
}
/** 北京时间此刻“应已归档”的大商所交易日（PG 日线 15:00 收盘，留 1 小时落定余量） */
function cnExpectedTradeDate(nowMs = Date.now()) {
  let d = bjDateStr(nowMs);
  if (bjHour(nowMs) < 16) d = shiftDate(d, -1);
  const known = CN_HOL.list.length > 0 && d >= CN_HOL.from && d <= CN_HOL.to;
  return known ? { date: prevCnTradeDay(d), known: true } : { date: d, known: false };
}

const SINA_KLINE =
  'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=OIL';

// 新浪外盘实时快照（有 Referer 防盗链，必须带来源页）
const SINA_RT = 'https://hq.sinajs.cn/list=hf_OIL';

// 最近一次成功取到的实时快照，供校正当日开盘价使用
let SINA_RT_SNAP = null;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* 网络                                                                */
/* ------------------------------------------------------------------ */

/**
 * 取文本。支持 http / https 双协议 —— 部分运行环境对 https 出站有限制，
 * 实测东财在个别沙箱里 https 不通、http 可通，所以保留降级能力。
 */
function fetchText(url, referer, timeout = 25000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http://') ? http : https;
    const req = mod.get(
      url,
      {
        // Node 19 起默认 keepAlive=true，会复用空闲连接；东财/CDN 那边会主动关掉闲置 socket，
        // 复用到被关掉的那条就是 "socket hang up"（2026-11-27 14:21 那次抓取就是这么挂的）。
        // 这里每次都用新连接，代价是一次握手，换来不再撞这个坑。
        agent: false,
        headers: {
          'User-Agent': UA,
          Referer: referer,
          Accept: '*/*',
          'Cache-Control': 'no-cache',
        },
        timeout,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('行情接口返回 HTTP ' + res.statusCode));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('timeout', () => req.destroy(new Error('行情接口请求超时')));
    req.on('error', reject);
  });
}

function nowInShanghai() {
  return new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/* ------------------------------------------------------------------ */
/* 抓取                                                                */
/* ------------------------------------------------------------------ */

/** 新浪外盘实时快照：最新、最高、最低、昨结算、开盘
 *  字段顺序：0 最新 2 买 3 卖 4 最高 5 最低 6 时间 7 昨结算 8 开盘 12 日期 13 名称 */
async function fetchSinaRealtime() {
  const txt = await fetchText(SINA_RT, 'https://finance.sina.com.cn');
  const m = txt.match(/"([^"]*)"/);
  if (!m) throw new Error('新浪实时返回格式异常');
  const f = m[1].split(',');
  const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const date = (f[12] || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('新浪实时日期异常');
  return { date, open: num(f[8]), high: num(f[4]), low: num(f[5]), last: num(f[0]), prevSettle: num(f[7]) };
}

/** 新浪日线（JSONP）：date,open,high,low,close,volume */
async function fetchSinaBrent() {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const txt = await fetchText(SINA_KLINE, 'https://finance.sina.com.cn');
      const i = txt.indexOf('([');
      const j = txt.lastIndexOf(']');
      if (i < 0 || j < 0) throw new Error('新浪日线返回格式异常');
      const arr = JSON.parse(txt.slice(i + 1, j + 1));
      if (!Array.isArray(arr) || !arr.length) throw new Error('新浪日线数据为空');
      const out = arr
        .map((x) => ({
          date: x.date,
          open: parseFloat(x.open),
          high: parseFloat(x.high),
          low: parseFloat(x.low),
          close: parseFloat(x.close),
          volume: parseFloat(x.volume) || 0,
        }))
        .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && Number.isFinite(x.open) && x.open > 0)
        .sort((a, b) => (a.date < b.date ? -1 : 1));
      if (!out.length) throw new Error('新浪日线解析结果为空');

      // 日线接口对“当日尚未走完的那根 K 线”，开盘价偶尔会填成昨收
      // （2026-11-25 就是：日线给 88.35，而新浪自家实时接口开盘是 88.47）。
      // 用实时接口的“开盘”字段校正当日这一根，页面才与新浪行情页一致。
      try {
        const rt = await fetchSinaRealtime();
        SINA_RT_SNAP = rt;
        const last = out[out.length - 1];
        if (rt.date === last.date) {
          if (rt.open && Math.abs(rt.open - last.open) > 0.004) {
            console.log(`[sync] 当日开盘按实时校正：${last.open} → ${rt.open}`);
            last.open = rt.open;
          }
          if (rt.high) last.high = Math.max(last.high || 0, rt.high);
          if (rt.low) last.low = last.low ? Math.min(last.low, rt.low) : rt.low;
          if (rt.last) last.close = rt.last;
        }
      } catch (e) {
        console.log(`[sync] 新浪实时校正跳过：${e.message}`);
      }

      return cleanSeries(out, '新浪布伦特');
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await sleep(1500);
    }
  }
  throw lastErr;
}

/**
 * 东财日线。返回字段顺序为 date,open,close,high,low,volume。
 * 数据源有历史脏数据（2013 年 6–7 月柴油被放大 10 倍），
 * 用合理区间过滤掉，避免一条异常把整张图的纵轴撑坏。
 */
async function fetchKline(secid, minPrice, maxPrice) {
  const pathPart =
    `/api/qt/stock/kline/get?secid=${secid}` +
    `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57` +
    `&klt=101&fqt=0&end=20500101&lmt=4000`;

  const inRange = (v) => Number.isFinite(v) && v >= minPrice && v <= maxPrice;

  let lastErr;
  for (const base of ['https://push2his.eastmoney.com', 'http://push2his.eastmoney.com']) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // 带时间戳破缓存：CDN 上的旧副本会让当日那根 K 线迟迟不出现
        const url = base + pathPart + '&_=' + Date.now();
        const j = JSON.parse(await fetchText(url, 'https://quote.eastmoney.com/'));
        const d = j && j.data;
        if (!d || !Array.isArray(d.klines) || !d.klines.length) throw new Error('日线数据为空');
        const out = [];
        let dropped = 0;
        for (const line of d.klines) {
          const f = line.split(',');
          if (f.length < 5) continue;
          const date = f[0];
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
          const o = parseFloat(f[1]);
          if (!inRange(o)) {
            dropped++;
            continue;
          }
          const c = parseFloat(f[2]);
          const h = parseFloat(f[3]);
          const l = parseFloat(f[4]);
          out.push({
            date,
            open: o,
            high: inRange(h) ? h : o,
            low: inRange(l) ? l : o,
            close: inRange(c) ? c : o,
            volume: parseFloat(f[5]) || 0,
          });
        }
        if (!out.length) throw new Error('日线解析结果为空');
        if (dropped) console.log(`[kline] ${secid} 剔除异常点位 ${dropped} 条`);
        return cleanSeries(out, secid);
      } catch (err) {
        lastErr = err;
        console.log(`[kline] ${secid} 第 ${attempt + 1} 次失败：${err.message || err.code || err}`);
        if (attempt < 2) await sleep(1200 * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

/**
 * 新浪内盘期货日线：大商所液化气主力连续 PG0。
 * 字段：d 日期, o/h/l/c, v 成交量, p 持仓量, s 结算价。
 * 起点固定为 2020-03-30（PG 上市日），之后逐日追加。
 */
async function fetchSinaPg() {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const txt = await fetchText(SINA_PG, 'https://finance.sina.com.cn');
      const i = txt.indexOf('([');
      const j = txt.lastIndexOf(']');
      if (i < 0 || j < 0) throw new Error('新浪 PG 日线返回格式异常');
      const arr = JSON.parse(txt.slice(i + 1, j + 1));
      if (!Array.isArray(arr) || !arr.length) throw new Error('新浪 PG 日线数据为空');
      const out = arr
        .map((x) => {
          const settle = parseFloat(x.s);
          return {
            date: x.d,
            open: parseFloat(x.o),
            high: parseFloat(x.h),
            low: parseFloat(x.l),
            close: parseFloat(x.c),
            volume: parseFloat(x.v) || 0,
            oi: parseFloat(x.p) || 0,
            settle: Number.isFinite(settle) && settle > 0 ? settle : null,
          };
        })
        .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && x.open > 0 && x.close > 0)
        .sort((a, b) => (a.date < b.date ? -1 : 1));
      if (!out.length) throw new Error('新浪 PG 日线解析结果为空');
      return cleanSeries(out, '新浪液化气PG');
    } catch (err) {
      lastErr = err;
      console.log(`[pg] 第 ${attempt + 1} 次失败：${err.message || err.code || err}`);
      if (attempt < 2) await sleep(1200 * (attempt + 1));
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ */
/* 液化气分时归档（每交易日一次，存全天分钟线）                            */
/* ------------------------------------------------------------------ */

function bjMinutes(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** 只在“某个完整交易日已收盘”的窗口尝试取分时，盘中半截数据绝不归档。
 *  工作日：08:50 前（可取上一交易日，用于补漏）或 15:05–21:00（日盘收盘后、夜盘开盘前）；
 *  周末：任意时刻（接口返回的都是上一交易日完整序列）。 */
function minArchWindow(ms = Date.now()) {
  const wd = new Date(ms + 8 * 3600 * 1000).getUTCDay();
  if (wd === 0 || wd === 6) return true;
  const m = bjMinutes(ms);
  return m < 8 * 60 + 50 || (m >= 15 * 60 + 5 && m < 21 * 60);
}

function loadMinIndex() {
  try {
    const idx = JSON.parse(fs.readFileSync(MIN_INDEX, 'utf8'));
    return { updated: idx.updated || '', days: Array.isArray(idx.days) ? idx.days : [] };
  } catch (e) {
    return { updated: '', days: [] };
  }
}

/** 新浪 PG0 当日分时：返回 [时间, 价, 均价, 成交量, 持仓] 分钟序列；
 *  首行额外带第 6 项（昨结算）与第 7 项（交易日）。 */
async function fetchSinaPgMinLine() {
  const txt = await fetchText(SINA_PG_MIN, 'https://finance.sina.com.cn');
  const i = txt.indexOf('([');
  const j = txt.lastIndexOf(']');
  if (i < 0 || j < 0) throw new Error('新浪 PG 分时返回格式异常');
  const arr = JSON.parse(txt.slice(i + 1, j + 1));
  if (!Array.isArray(arr) || arr.length < 30) throw new Error(`新浪 PG 分时行数异常（${Array.isArray(arr) ? arr.length : 0}）`);
  const f0 = arr[0] || [];
  const date = f0.length >= 7 ? String(f0[6] || '') : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('新浪 PG 分时缺少交易日字段');
  const prevRaw = f0.length >= 6 ? parseFloat(f0[5]) : NaN;
  const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
  const rows = arr
    .map((r) => [
      String((r && r[0]) || ''),
      r3(parseFloat(r && r[1])),
      r3(parseFloat(r && r[2])),
      Math.round(parseFloat(r && r[3]) || 0),
      Math.round(parseFloat(r && r[4]) || 0),
    ])
    .filter((r) => /^\d{2}:\d{2}$/.test(r[0]) && r[1] != null && r[1] > 0);
  if (!rows.length) throw new Error('新浪 PG 分时解析结果为空');
  return {
    date,
    prevClose: Number.isFinite(prevRaw) && prevRaw > 0 ? r3(prevRaw) : null,
    rows,
  };
}

/** 写入 docs/lpg_min/YYYY.json（已存在同日则不改；读取失败直接抛错，避免覆盖丢历史） */
function saveMinuteArchive(m) {
  const year = m.date.slice(0, 4);
  const file = path.join(MIN_DIR, year + '.json');
  let doc = { year, days: {} };
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.days && typeof raw.days === 'object') doc.days = raw.days;
  }
  if (doc.days[m.date]) return false;
  doc.days[m.date] = { prevClose: m.prevClose, rows: m.rows };
  const sorted = {};
  for (const d of Object.keys(doc.days).sort()) sorted[d] = doc.days[d];
  doc.days = sorted;
  doc.updated = nowInShanghai();
  writeJson(file, doc);

  const idx = loadMinIndex();
  const set = new Set(idx.days);
  set.add(m.date);
  writeJson(MIN_INDEX, { updated: nowInShanghai(), days: [...set].sort() });
  return true;
}

/** 若最近应到交易日还没有分时归档，且此刻能拿到完整交易日序列，则写入一次。
 *  一次请求就是全天 200+ 根分钟线，所以每天只跑一次即可，不做高频采样。 */
async function archiveMinuteIfDue() {
  if (!minArchWindow()) return false;
  const idx = loadMinIndex();
  const exp = cnExpectedTradeDate().date;
  if (idx.days.includes(exp)) return false;
  const m = await fetchSinaPgMinLine();
  if (idx.days.includes(m.date)) return false;
  if (m.date === bjDateStr() && !(bjMinutes() >= 15 * 60 + 5 && bjMinutes() < 21 * 60)) {
    console.log(`[min] ${m.date} 尚在盘中，不归档`);
    return false;
  }
  const saved = saveMinuteArchive(m);
  if (saved) console.log(`[min] 归档 ${m.date} 分时 ${m.rows.length} 分钟（${(JSON.stringify(m).length / 1024).toFixed(1)} KB）`);
  return saved;
}

/**
 * 美元人民币日汇率：ECB 参考汇率（frankfurter.dev 免费镜像，无需密钥）。
 * 只取 CNY，区间自 since 起至今日。ECB 只在工作日发布，中国/欧洲假日错位时
 * 页面按「上一已知值」向前填充，不在归档里造行。
 */
async function fetchFxUsdCny(since) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  const url = `${FX_API}${since}..${today}?base=USD&symbols=CNY`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const j = JSON.parse(await fetchText(url, 'https://frankfurter.dev/', 30000));
      const rates = (j && j.rates) || {};
      const out = Object.keys(rates)
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && rates[d] && rates[d].CNY > 4 && rates[d].CNY < 10)
        .map((d) => ({ date: d, rate: rates[d].CNY }))
        .sort((a, b) => (a.date < b.date ? -1 : 1));
      if (!out.length) throw new Error('汇率数据为空');
      return out;
    } catch (err) {
      lastErr = err;
      console.log(`[fx] 第 ${attempt + 1} 次失败：${err.message || err.code || err}`);
      if (attempt < 2) await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr;
}

/* ------------------------------------------------------------------ */
/* 石油焦：生意社「能源大宗商品涨跌榜」日榜                                 */
/* ------------------------------------------------------------------ */

let PPI_COOKIE = '';

function get100ppi(url, cookie) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        agent: false,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,*/*',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        timeout: 20000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('生意社返回 HTTP ' + res.statusCode));
        }
        let s = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (s += c));
        res.on('end', () => resolve(s));
      }
    );
    req.on('timeout', () => req.destroy(new Error('生意社请求超时')));
    req.on('error', reject);
  });
}

/** 生意社文章页有 JS 挑战：首次返回小页面，里面给出 HW_CHECK 值，带上 Cookie 再取一次 */
async function fetch100ppi(url) {
  let s = await get100ppi(url, PPI_COOKIE);
  if (s.length < 3000) {
    const m = s.match(/_0x2\s*=\s*"([0-9a-f]{16,})"/);
    if (m) {
      PPI_COOKIE = 'HW_CHECK=' + m[1];
      s = await get100ppi(url, PPI_COOKIE);
    }
  }
  return s;
}

/** 解析日榜页面：返回 { date, price } 或 null。只认名称恰为「石油焦」的行（排除煅烧石油焦）。 */
function parseCokePage(html) {
  const tm = String(html || '').match(/<title>\s*(?:能源)?大宗榜\((\d{4})年(\d{1,2})月(\d{1,2})日\)/);
  if (!tm) return null;
  const date = `${tm[1]}-${String(tm[2]).padStart(2, '0')}-${String(tm[3]).padStart(2, '0')}`;
  const rows = String(html).match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || [];
  for (const r of rows) {
    if (!/>石油焦<\/a>/.test(r)) continue;
    const cells = (r.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g) || []).map((c) =>
      c.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    );
    const price = Number(String(cells[3] || '').replace(/,/g, ''));
    if (cells[0] === '石油焦' && cells[4] === '元/吨' && isFinite(price) && price > 300 && price < 30000) {
      return { date, price };
    }
  }
  return null;
}

/**
 * 增量抓一天：日榜 URL 用的是「上一交易日」的日期（如 2026-1216 的页面是 12-17 的行情），
 * 所以以上一条已知日期套 URL，正好取到下一条。
 * 当天 17:00 前后才发布；未发布返回 null（不是错误）。
 */
async function fetchCokeNext(lastDate) {
  if (!lastDate) return null;
  const key = lastDate.slice(0, 4) + '-' + lastDate.slice(5, 7) + lastDate.slice(8, 10);
  const html = await fetch100ppi(`${COKE_DAILY}${key}-11.html`);
  const row = parseCokePage(html);
  if (!row) return null;
  const today = bjDateStr();
  if (row.date <= lastDate || row.date > today) return null;
  return row;
}

/* ------------------------------------------------------------------ */
/* 今日开盘价快照（docs/live.json）                                      */
/* ------------------------------------------------------------------ */

/**
 * 报价时间戳 → 交易日。规则必须与 docs/spread.html 里的 tradeDate() 一字不差，
 * 否则页面拿快照的日期与它自己算出的交易日一比就会错判成「不是今天」，
 * 快照写了也白写。ICE 布伦特/柴油北京时间 09:00 开盘、次日 07:00 收，
 * 08:00 前的成交仍属前一交易日；周六、周日回退到周五。
 */
function tradeDateOf(tsMs) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(tsMs));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const d = new Date(Date.UTC(g('year'), g('month') - 1, g('day')));
  if (g('hour') < 8) d.setUTCDate(d.getUTCDate() - 1);
  const wd = d.getUTCDay();
  if (wd === 6) d.setUTCDate(d.getUTCDate() - 1);
  if (wd === 0) d.setUTCDate(d.getUTCDate() - 2);
  return d.toISOString().slice(0, 10);
}

const ULIST_PATH =
  '/api/qt/ulist.np/get?secids=' +
  SECID_BRENT +
  ',' +
  SECID_GASOIL +
  '&fields=f2,f12,f14,f15,f16,f17,f18,f124&fltt=2&invt=2';
const ULIST_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];

/**
 * 批量报价（一次请求拿两个品种）。取 f124 报价时间戳，是因为「新鲜度」这件事
 * 必须由数据自己带出来——没有时间戳，页面就无法判断这份快照是不是上周的。
 */
async function fetchUlist() {
  const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  let lastErr;
  for (const host of ULIST_HOSTS) {
    try {
      const j = JSON.parse(await fetchText(host + ULIST_PATH + '&_=' + Date.now(), 'https://quote.eastmoney.com/', 15000));
      const diff = j && j.data && j.data.diff;
      if (!Array.isArray(diff) || diff.length < 2) throw new Error('批量报价返回为空');
      const pick = (code) => {
        const x = diff.find((i) => i && i.f12 === code);
        if (!x) return null;
        const open = num(x.f17);
        const last = num(x.f2);
        if (!open || !last) return null;
        const ts = x.f124 ? x.f124 * 1000 : Date.now();
        return {
          date: tradeDateOf(ts),
          quote_time: new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
          open,
          high: num(x.f15),
          low: num(x.f16),
          last,
          prev_close: num(x.f18),
        };
      };
      const b = pick('B00Y');
      const g = pick('G00Y');
      if (!b || !g) throw new Error('批量报价缺品种');
      return { b, g };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('批量报价不可用');
}

/**
 * 写 docs/live.json。与主台账完全解耦：独立请求、独立写盘、独立失败。
 * 写失败只打一行 warn，绝不影响归档——快照是锦上添花，不是必需品。
 */
async function writeLiveSnapshot(stamp) {
  try {
    const q = await fetchUlist();
    const sameDay = q.b.date === q.g.date;
    writeJson(LIVE_FILE, {
      generated_at: new Date().toISOString(),
      generated_local: stamp,
      trading_date: sameDay ? q.b.date : q.b.date > q.g.date ? q.b.date : q.g.date,
      same_day: sameDay,
      source: 'eastmoney/ulist.np',
      b: q.b,
      g: q.g,
      note: sameDay ? null : '两品种交易日不一致，页面不应据此补当日行',
    });
    console.log(
      `[live] 快照 ${sameDay ? '已写入' : '已写入但两品种日期不一致'}：` +
        `${q.b.date}　开 ${q.b.open} / ${q.g.open}　报价时间 ${q.b.quote_time}`
    );
  } catch (e) {
    console.warn('[live] 快照写入失败（不影响主流程）：' + ((e && (e.message || e.code)) || e));
  }
}

/* ------------------------------------------------------------------ */
/* 归档                                                                */
/* ------------------------------------------------------------------ */

/** 载入老库时被剔除的行数。有存量被清理就必须落盘，
 *  否则指纹比对会判定"数据没变化"，清洗结果只活在内存里，下一轮又从磁盘读回脏数据。 */
let LEGACY_DROPPED = 0;

function loadStore() {
  const empty = {
    brent: [],
    emBrent: [],
    gasoil: [],
    pg: [],
    fx: [],
    coke: [],
    meta: { lastSync: null, lastError: null, brentCount: 0, gasoilCount: 0, pgCount: 0, fxCount: 0, cokeCount: 0 },
  };
  try {
    if (!fs.existsSync(STORE_FILE)) return empty;
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    // 老归档里已经混进了休市占位行和 OHLC 自相矛盾的记录（2026-11-28 之前写入的），
    // 每次载入都过一遍清洗，保证库里存量与新增口径一致。
    const rawBrent = Array.isArray(raw.brent) ? raw.brent.filter((r) => r && r.date) : [];
    const rawEm = Array.isArray(raw.emBrent) ? raw.emBrent.filter((r) => r && r.date) : [];
    const rawGs = Array.isArray(raw.gasoil) ? raw.gasoil.filter((r) => r && r.date) : [];
    const rawPg = Array.isArray(raw.pg) ? raw.pg.filter((r) => r && r.date) : [];
    const rawFx = Array.isArray(raw.fx) ? raw.fx.filter((r) => r && r.date && r.rate > 0) : [];
    const brent = cleanSeries(rawBrent, '库内 brent');
    const emBrent = cleanSeries(rawEm, '库内 emBrent');
    const gasoil = cleanSeries(rawGs, '库内 gasoil');
    const pg = cleanSeries(rawPg, '库内 pg');
    const coke = (Array.isArray(raw.coke) ? raw.coke : [])
      .filter((r) => r && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.price > 300 && r.price < 30000)
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    LEGACY_DROPPED =
      rawBrent.length - brent.length + (rawEm.length - emBrent.length) + (rawGs.length - gasoil.length) +
      (rawPg.length - pg.length);
    return { brent, emBrent, gasoil, pg, fx: rawFx, coke, meta: raw.meta || empty.meta };
  } catch (err) {
    console.error('[store] 读取失败，按空库处理：', err.message);
    return empty;
  }
}

/* ------------------------------------------------------------------ */
/* 清洗                                                                */
/* ------------------------------------------------------------------ */

/** 周六周日一定不是交易日 */
function isWeekend(date) {
  const w = new Date(date + 'T00:00:00Z').getUTCDay();
  return w === 0 || w === 6;
}

/** 修掉 OHLC 自相矛盾的点：新浪偶发 high < close、low > open 这类脏值（历史上有 24 处） */
function fixOhlc(r) {
  r.high = Math.max(r.high, r.open, r.close);
  r.low = Math.min(r.low, r.open, r.close);
  return r;
}

/**
 * 疑似「休市占位行」：成交量为 0，且整根平盘、或与前一交易日完全重复。
 *
 * 两家源都会在假日补出这样一根 K 线：
 *   东财：2018-01-01（元旦）、2018-03-30（耶稣受难日）、2018-03-31（周六）
 *   新浪：2017-01-02、2016-12-26、2017-12-25 等
 * 它们不是交易日，留在表里就是假数据——表格会多出一行"当天开盘=最高=最低=收盘"，
 * 图上是一根看不见的横线，谁看都以为是真行情。
 *
 * 注意：新浪有一段时期（2018-06 ~ 2019-06）整段 volume 填 0，但 OHLC 正常变化，
 * 那种是真交易日、只是量缺失，不能删——所以必须"零量 + 平盘/重复"两个条件同时满足。
 */
function isPlaceholder(r, prev) {
  if (r.volume > 0) return false;
  const flat = r.open === r.high && r.high === r.low && r.low === r.close;
  const dup =
    prev &&
    r.open === prev.open &&
    r.high === prev.high &&
    r.low === prev.low &&
    r.close === prev.close;
  return flat || dup;
}

/** 统一清洗：去周末、去占位行、修 OHLC。
 *  永远不删最后一根——当日刚开盘时，那根本来就可能是平盘、零量。 */
function cleanSeries(rows, label) {
  const out = [];
  let dropped = 0;
  let fixed = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const before = [r.high, r.low].join('|');
    fixOhlc(r);
    if ([r.high, r.low].join('|') !== before) fixed++;
    const isLast = i === rows.length - 1;
    if (!isLast && (isWeekend(r.date) || isPlaceholder(r, out[out.length - 1]))) {
      dropped++;
      continue;
    }
    out.push(r);
  }
  if (dropped || fixed) {
    console.log(`[clean] ${label} 剔除休市/占位行 ${dropped} 条，修正 OHLC ${fixed} 条`);
  }
  return out;
}

function mergeInto(list, rows) {  if (!rows) return 0;
  const map = new Map(list.map((r) => [r.date, r]));
  let added = 0;
  for (const row of rows) {
    const old = map.get(row.date);
    if (!old) {
      list.push(row);
      added++;
    } else {
      // 开盘价一经记录不再改动；高/低/收/量随盘刷新
      old.high = row.high;
      old.low = row.low;
      old.close = row.close;
      old.volume = row.volume;
    }
  }
  return added;
}

/** 石油焦价格是「一日一值」：只补新日期，已有日期不覆盖（与汇率同理） */
function mergeCoke(list, row) {
  if (!row || !row.date) return 0;
  if (list.some((r) => r.date >= row.date)) return 0;
  list.push({ date: row.date, price: row.price });
  return 1;
}

/** 汇率是「一日一值」，不像 K 线允许日内刷新：只补新日期，已有日期不动 */
function mergeFx(list, rows) {
  if (!rows) return 0;
  const seen = new Set(list.map((r) => r.date));
  let added = 0;
  for (const row of rows) {
    if (!seen.has(row.date)) {
      list.push({ date: row.date, rate: row.rate });
      added++;
    }
  }
  return added;
}

/** YYYY-MM-DD 平移若干天（UTC 计算，避免时区把日期算歪） */
function shiftDate(date, days) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

async function main() {
  const store = loadStore();
  const stamp = nowInShanghai();

  /* 快照必须写在「数据无变化就提前 return」之前 -------------------------
     页面顶部的当日行情靠它。放在后面的话，周末、或当日那根 K 线还没出来时
     会走进 "数据无变化，不写入、不提交" 的提前返回，快照跟着一起不更新——
     而页面偏偏最需要它的时候就是这种「没新数据」的时候。 */
  await writeLiveSnapshot(stamp);

  // 只在数据真的变了才落盘，避免每半小时产生一个无意义提交
  const fingerprint = (s) =>
    JSON.stringify({ b: s.brent, e: s.emBrent, g: s.gasoil, p: s.pg, f: s.fx, c: s.coke, l: s.meta.lastError });
  const before = fingerprint(store);

  const run = async (fn, label, key) => {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      // 个别网络错误没有 message（只有 code），兜一下，免得台账里只剩一个空冒号
      const msg = (err && (err.message || err.code)) || String(err);
      console.error(`[sync] ${label} 失败：${msg}`);
      return { ok: false, error: msg, label, key };
    }
  };

  // 串行抓取：并发请求容易触发对方风控
  const r1 = await run(fetchSinaBrent, '新浪布伦特', 'brent');
  await sleep(500);
  const r2 = await run(() => fetchKline(SECID_BRENT, 10, 300), '东财布伦特', 'emBrent');
  await sleep(500);
  const r3 = await run(() => fetchKline(SECID_GASOIL, 150, 3000), '东财柴油', 'gasoil');
  await sleep(500);
  const r4 = await run(fetchSinaPg, '新浪液化气PG', 'pg');
  await sleep(500);
  // 已入库的汇率往前退 10 天再取，用来对齐 ECB 与中国假日错位、修正可能的漏日
  const fxSince = store.fx.length ? shiftDate(store.fx[store.fx.length - 1].date, -10) : FX_START;
  const r5 = await run(() => fetchFxUsdCny(fxSince), '汇率USDCNY', 'fx');
  await sleep(400);
  // 石油焦（生意社日榜）：以库内最新日期套 URL 取下一交易日；当天 17:00 前后才发布，未发布为 null
  const lastCoke = store.coke.length ? store.coke[store.coke.length - 1].date : null;
  const r6 = await run(() => fetchCokeNext(lastCoke), '生意社石油焦', 'coke');

  const failed = [r1, r2, r3, r4, r5, r6].filter((r) => !r.ok);

  if (failed.length === 6 && !store.brent.length) {
    console.error('::error::六路数据源全部失败，且本地无历史数据可保留');
    process.exit(1);
  }

  const a1 = mergeInto(store.brent, r1.ok ? r1.value : null);
  const a2 = mergeInto(store.emBrent, r2.ok ? r2.value : null);
  const a3 = mergeInto(store.gasoil, r3.ok ? r3.value : null);
  const a4 = mergeInto(store.pg, r4.ok ? r4.value : null);
  const a5 = mergeFx(store.fx, r5.ok ? r5.value : null);
  const a6 = mergeCoke(store.coke, r6.ok ? r6.value : null);

  for (const k of ['brent', 'emBrent', 'gasoil', 'pg', 'fx', 'coke']) {
    store[k].sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  // 液化气分时归档（每交易日一次全量分钟线）。失败只记日志，不影响日线与主流程落盘。
  let minAdded = false;
  try {
    minAdded = await archiveMinuteIfDue();
  } catch (e) {
    console.warn('[min] 分时归档跳过：' + ((e && e.message) || e));
  }

  // 「开盘价一经记录不再改动」是为了防止日间抖动反复改写，
  // 但当日那根 K 线万一在生成时被填错，就成了永远改不掉的错值
  // （2026-11-25：新浪日线把当日开盘填成昨收 88.35，实时是 88.47）。
  // 所以只对最新一天、且有更权威来源时，允许校正一次；隔日即冻结。
  const lb = store.brent[store.brent.length - 1];
  if (lb) {
    const prevBar = store.brent[store.brent.length - 2];
    const looksLikePrevClose =
      prevBar && Math.abs(lb.open - prevBar.close) < 0.005;   // 疑似“昨收占位”
    let better = null;
    let from = '';
    if (SINA_RT_SNAP && SINA_RT_SNAP.date === lb.date && SINA_RT_SNAP.open) {
      better = SINA_RT_SNAP.open;
      from = '新浪实时';
    } else {
      const le = store.emBrent[store.emBrent.length - 1];
      // 没有实时快照时，仅在“疑似占位”的情况下才用东财兜底，避免把两家切点差异搬进来
      if (looksLikePrevClose && le && le.date === lb.date && le.open > 0) {
        better = le.open;
        from = '东财日线';
      }
    }
    if (better && Math.abs(better - lb.open) > 0.004) {
      console.log(`[sync] 校正当日开盘（${from}）：${lb.open} → ${better}`);
      lb.open = better;
    }
  }

  const changed = fingerprint(store) !== before || LEGACY_DROPPED > 0;
  if (LEGACY_DROPPED > 0) console.log(`[clean] 存量清理 ${LEGACY_DROPPED} 行，强制落盘`);

  store.meta.brentCount = store.brent.length;
  store.meta.gasoilCount = store.gasoil.length;
  store.meta.pgCount = store.pg.length;
  store.meta.fxCount = store.fx.length;
  store.meta.cokeCount = store.coke.length;

  // 只有“真的缺了最新一天”才算异常。行情源偶发抖动时重试一次就过得去，
  // 若把这类抖动也写进 lastError，页面会挂一行红字，而数据其实是齐的。
  const lastDateOf = (arr) => (arr && arr.length ? arr[arr.length - 1].date : '');
  const refDate = ['brent', 'emBrent', 'gasoil', 'pg', 'fx', 'coke']
    .map((k) => lastDateOf(store[k]))
    .sort()
    .pop();
  const failedReal = failed.filter((f) => lastDateOf(store[f.key]) < refDate);

  store.meta.lastError = failedReal.length
    ? failedReal.map((r) => `${r.label}：${r.error}`).join('；')
    : null;

  console.log(
    `[sync] 新浪布伦特 +${a1} / 东财布伦特 +${a2} / 柴油 +${a3} / 液化气PG +${a4} / 汇率 +${a5} / 石油焦 +${a6}` +
      `　库存：${store.brent.length} ${store.emBrent.length} ${store.gasoil.length} ${store.pg.length} ${store.fx.length} ${store.coke.length}`
  );

  if (failedReal.length) console.log(`::warning::部分数据源未取到最新一天：${store.meta.lastError}`);
  else if (failed.length) console.log('[sync] 本次有个别源抖动，但最新一天的数据已在库，不记为异常');

  // 首次运行时 docs/data.json 还不存在，即使数据没变化也必须生成一份，
  // 否则页面打开是空的
  const needInit = !fs.existsSync(PUBLIC_FILE);
  const needLpgInit = !fs.existsSync(LPG_FILE);
  const needCokeInit = !fs.existsSync(COKE_FILE);

  /* 长期无人看管的看门狗 ------------------------------------------------
     最新交易日落后超过 5 个自然日（够覆盖周末和短假），说明抓取链路断了。
     这时仍然把已取到的数据写盘——不能因为报警就把数据一起丢掉——
     但让任务以失败退出。GitHub 会给仓库所有者发一封失败通知邮件，
     这是整条链路唯一的告警通道，也是"没人看着也能知道坏了"的唯一办法。 */
  const STALE_DAYS = 5;
  const checkStale = (stage) => {
    const lb = store.brent[store.brent.length - 1];
    if (!lb) {
      console.error(`::error::台账为空（${stage}），历史数据可能已丢失`);
      process.exitCode = 1;
      return;
    }
    const todayStr = bjDateStr();
    const lag = Math.round((new Date(todayStr) - new Date(lb.date)) / 86400000);
    if (lag > STALE_DAYS) {
      console.error(`::error::最新交易日 ${lb.date} 落后 ${lag} 天（阈值 ${STALE_DAYS} 天），抓取链路可能已断（${stage}）`);
      process.exitCode = 1;
    }

    /* 液化气 PG 与汇率 USD/CNY 也纳入停更检测（此前只看布伦特，PG 单独断更不会报警）。
       按大商所日历应有交易日比对；日历覆盖不到时退回自然日宽限，避免误报。 */
    const exp = cnExpectedTradeDate();
    const pgLast = store.pg.length ? store.pg[store.pg.length - 1].date : null;
    if (!pgLast) {
      console.error(`::error::液化气 PG 序列为空（${stage}），抓取链路可能已断`);
      process.exitCode = 1;
    } else if (exp.known) {
      if (pgLast < exp.date) {
        console.error(`::error::液化气 PG 最新交易日 ${pgLast} 落后于应有交易日 ${exp.date}（${stage}），抓取链路可能已断`);
        process.exitCode = 1;
      }
    } else {
      const pgLag = Math.round((new Date(todayStr) - new Date(pgLast)) / 86400000);
      if (pgLag > 12) {
        console.error(`::error::液化气 PG 已 ${pgLag} 个自然日未更新（${stage}；休市日历未覆盖当前年份，按宽限口径）`);
        process.exitCode = 1;
      }
    }
    const fxLast = store.fx.length ? store.fx[store.fx.length - 1].date : null;
    if (exp.known) {
      // ECB 参考汇率北京时间当晚才发布：至少要到“应有交易日的上一个交易日”
      const fxNeed = prevCnTradeDay(shiftDate(exp.date, -1));
      if (!fxLast || fxLast < fxNeed) {
        console.error(`::error::汇率 USD/CNY 最新 ${fxLast || '空'} 落后于应有 ${fxNeed}（${stage}），抓取链路可能已断`);
        process.exitCode = 1;
      }
    }
    // 石油焦（生意社日榜，约 17:00 发布）：容许跟着应有交易日慢一个交易日，连续两天不到才报警
    const cokeLast = store.coke.length ? store.coke[store.coke.length - 1].date : null;
    if (!cokeLast) {
      console.error(`::error::石油焦序列为空（${stage}），抓取链路可能已断`);
      process.exitCode = 1;
    } else if (exp.known) {
      const cokeNeed = prevCnTradeDay(shiftDate(exp.date, -1));
      if (cokeLast < cokeNeed) {
        console.error(`::error::石油焦最新 ${cokeLast} 落后于应有 ${cokeNeed}（${stage}），生意社日榜可能已断`);
        process.exitCode = 1;
      }
    } else {
      const cokeLag = Math.round((new Date(todayStr) - new Date(cokeLast)) / 86400000);
      if (cokeLag > 12) {
        console.error(`::error::石油焦已 ${cokeLag} 个自然日未更新（${stage}；休市日历未覆盖当前年份，按宽限口径）`);
        process.exitCode = 1;
      }
    }
  };

  if (!changed && !needInit && !needLpgInit && !needCokeInit && !minAdded) {
    console.log('[store] 数据无变化，不写入、不提交');
    checkStale('无变化');
    return;
  }

  store.meta.lastSync = stamp;
  writeJson(STORE_FILE, store);
  // 首页/价差页用的 data.json 不带 pg、fx、coke —— 后两者是专用页的，各存 lpg_data.json / coke_data.json，
  // 免得把已有页面的首屏数据从 ~900 KB 撑得更大
  const { pg: _pg, fx: _fx, coke: _coke, ...pubStore } = store;
  writeJson(PUBLIC_FILE, {
    ...pubStore,
    bblPerMt: BBL_PER_MT,
    today: stamp,
  });

  /* 液化气页专用小文件（docs/lpg_data.json）：
     只带页面要用的字段——布伦特只留收盘价、汇率压成 [日期, 汇率] 对，
     避免把近 900 KB 的 data.json 再复制一份。 */
  writeJson(LPG_FILE, {
    meta: {
      lastSync: stamp,
      today: stamp,
      pgFirst: store.pg.length ? store.pg[0].date : null,
      brentFirst: store.brent.length ? store.brent[0].date : null,
      pgCount: store.pg.length,
      fxCount: store.fx.length,
      bblPerTon: 7.33,
      holidays: CN_HOL.list,
      holidayFrom: CN_HOL.from,
      holidayTo: CN_HOL.to,
    },
    brent: store.brent.map((r) => ({ date: r.date, close: r.close })),
    pg: store.pg,
    fx: store.fx.map((r) => [r.date, r.rate]),
  });

  /* 石油焦页专用小文件（docs/coke_data.json）：结构与 lpg_data.json 同构，
     石油焦为生意社日榜价格（元/吨），布伦特/汇率用于同币种折算与比值。 */
  writeJson(COKE_FILE, {
    meta: {
      lastSync: stamp,
      today: stamp,
      cokeFirst: store.coke.length ? store.coke[0].date : null,
      brentFirst: store.brent.length ? store.brent[0].date : null,
      cokeCount: store.coke.length,
      fxCount: store.fx.length,
      bblPerTon: 7.33,
      source: '生意社石油焦基准价（山东 合格品，元/吨）',
      holidays: CN_HOL.list,
      holidayFrom: CN_HOL.from,
      holidayTo: CN_HOL.to,
    },
    brent: store.brent.map((r) => ({ date: r.date, close: r.close })),
    coke: store.coke,
    fx: store.fx.map((r) => [r.date, r.rate]),
  });

  const newest = store.brent[store.brent.length - 1];
  console.log(`[store] 已写入，最新交易日 ${newest ? newest.date : '—'}，同步于 ${stamp}`);

  /* 轻量状态文件（docs/status.json）--------------------------------------
     只有几百字节，专门给外部巡检读。主台账 docs/data.json 近 900 KB，
     让 Cloudflare Worker 每次去拉全文再解析，既慢又容易吃 CPU 额度。
     这里不参与任何计算，写失败也不能影响主流程。 */
  try {
    const tailDate = (k) => (store[k] && store[k].length ? store[k][store[k].length - 1].date : null);
    const minIdx = loadMinIndex();
    writeJson(path.join(ROOT, 'docs', 'status.json'), {
      lastDate: tailDate('brent'),
      emLastDate: tailDate('emBrent'),
      gasLastDate: tailDate('gasoil'),
      pgLastDate: tailDate('pg'),
      fxLastDate: tailDate('fx'),
      cokeLastDate: tailDate('coke'),
      minLastDate: minIdx.days.length ? minIdx.days[minIdx.days.length - 1] : null,
      minDays: minIdx.days.length,
      lastSync: stamp,
      lastError: store.meta.lastError || null,
      // 大商所休市日历随状态下发，供巡检 Worker 自行推算“今天应到哪个交易日”
      holidays: CN_HOL.list,
      holidayFrom: CN_HOL.from,
      holidayTo: CN_HOL.to,
      counts: {
        brent: store.brent.length,
        emBrent: store.emBrent.length,
        gasoil: store.gasoil.length,
        pg: store.pg.length,
        fx: store.fx.length,
        coke: store.coke.length,
      },
    });
  } catch (e) {
    console.warn('[status] 轻量状态文件写入失败（不影响主流程）：' + (e && e.message));
  }

  checkStale('已写入');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('::error::脚本异常：' + (err && err.stack ? err.stack : err));
    process.exit(1);
  });
}

module.exports = {
  fetchSinaPgMinLine,
  saveMinuteArchive,
  archiveMinuteIfDue,
  loadMinIndex,
  minArchWindow,
  fetchCokeNext,
  parseCokePage,
};
