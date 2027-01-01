/**
 * 服务端 HTML 渲染
 *
 * 不引模板引擎：页面结构就这几个，手写反而更好控制转义这件事。
 * **所有插入 HTML 的用户数据都要经过 esc()** —— 任务返回的 message、data 来自
 * 外部站点，属于不可信输入，漏一处转义就是一个 XSS。
 *
 * 渲染「任务结果」时只认契约里的 `view` 声明，页面里**不允许出现任务名判断**。
 */
import { renderView } from './format.mjs';

export function esc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/** 今日状态的展示口径（唯一的映射处，页面与接口共用） */
export const STATUS_LABEL = {
  success: { text: '今日已成功', tone: 'ok' },
  pending: { text: '待执行', tone: 'wait' },
  manual: { text: '仅手动', tone: 'off' },
  /** 任务层叫「已停止」；账号层（users.status）仍然是「已停用」 */
  disabled: { text: '已停止', tone: 'off' },
  missed: { text: '已错过', tone: 'bad' },
  failed: { text: '失败', tone: 'bad' },
  blocked: { text: '被拦截', tone: 'bad' },
  'network-error': { text: '网络错误', tone: 'bad' },
  'config-error': { text: '配置错误', tone: 'bad' },
  'already-signed': { text: '今日已完成', tone: 'ok' },
};

export function statusBadge(status) {
  const s = STATUS_LABEL[status] ?? { text: status ?? '未知', tone: 'off' };
  return `<span class="badge badge-${s.tone}">${esc(s.text)}</span>`;
}

/**
 * 单条执行记录的文案。
 *
 * 与「今日状态」分开是必要的：同一条 `success`，在概览里该说「今日已成功」，
 * 在历史列表里只能说「成功」——把「今日」两个字贴到昨天的记录上就是错的。
 */
const RUN_LABEL = {
  success: { text: '成功', tone: 'ok' },
  'already-signed': { text: '已完成', tone: 'ok' },
  skipped: { text: '已跳过', tone: 'off' },
  failed: { text: '失败', tone: 'bad' },
  blocked: { text: '被拦截', tone: 'bad' },
  'network-error': { text: '网络错误', tone: 'bad' },
  'config-error': { text: '配置错误', tone: 'bad' },
};

export function runBadge(status) {
  const s = RUN_LABEL[status] ?? { text: status ?? '未知', tone: 'off' };
  return `<span class="badge badge-${s.tone}">${esc(s.text)}</span>`;
}

/**
 * 任务页首屏渲染多少条历史。
 *
 * 以前是 50 条一次铺满：任务跑上几个月后，进任务页要先滑过几屏「昨天成功、前天成功」，
 * 真正想看的「最近一次结果」反而被挤到上面要滑回来。历史是抽查用的，不是阅读用的，
 * 所以首屏只给一屏，剩下的滚到底再取（见 /api/tasks/:id/runs）。
 */
export const HISTORY_PAGE_SIZE = 8;

/** 一条执行记录的行标记。首屏与「加载更多」共用，保证两处长得一模一样 */
export function historyRow(r) {
  return `<div class="row row-plain">
            <span class="row-main">${esc(r.time ?? '')}</span>
            <span class="badges">${runBadge(r.status)}</span>
            <span class="row-sub">${esc(r.message)}${
              r.dur ? ` · ${Math.round(r.dur / 1000)}s` : ''
            }${r.trigger === 'manual' ? ' · 手动' : ''}</span>
          </div>`;
}

/** 一屏历史。空态文案留在这里，接口返回的空页则不该再重复它 */
export function historyRows(runs) {
  return runs.length
    ? runs.map(historyRow).join('')
    : '<p class="empty">还没有执行记录</p>';
}

/* ─────────────────── 执行活跃图 ───────────────────
   历史是一条条列出来的，读得出「最近几次」，读不出「这两个月是不是一直不顺」。
   所以再加一张按天铺开的图：一列一周、七行是周一到周日。

   和 GitHub 的贡献图同一个读法，但三处刻意不同：
     · 颜色表达**结果**而不是次数。每日任务一天就跑一次，深浅只会让人盯着
       色阶猜；「这天有没有失败」才是这张图要回答的问题。
     · 任务创建之前、今天之后不画格子：新任务不该先看到一整年虚假的「没跑」。
     · 今天那格套一圈强调色，不用数最后一列在哪。
   ------------------------------------------------------ */

/**
 * 时间窗 = 53 周（含本周）。
 *
 * 不是「今天往前 365 天」：按自然周对齐，每一列正好是一周，扫一眼能与日历对上；
 * 半列起头会让第一个月标签和格子的对应关系变得可疑。
 */
const HEAT_WEEKS = 53;
const HEAT_DAY_MS = 86_400_000;
/** 行序：周一到周日。与中文日历一致，不跟 GitHub 的周日开头 */
const HEAT_ROWS = ['一', '二', '三', '四', '五', '六', '日'];
/** 七行全标会挤成一片小字，只标一/三/五（与 GitHub 同款取舍） */
const HEAT_LABELED_ROWS = [0, 2, 4];
/** 图例。跳过只在真的出现过时才列，平时少一个噪音 */
const HEAT_KEYS = [
  ['ok', '成功'],
  ['mixed', '部分成功'],
  ['bad', '失败'],
  ['skip', '跳过'],
  ['none', '未执行'],
];

/** 'YYYY-MM-DD' → UTC 零点毫秒。只用于日期算术，不参与展示（展示一律用字符串） */
function ymdToMs(ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

const msToYmd = (ms) => new Date(ms).toISOString().slice(0, 10);
/** 周一 = 0 … 周日 = 6 */
const mondayIndex = (ms) => (new Date(ms).getUTCDay() + 6) % 7;

/**
 * 一格的颜色 = 那天发生了什么，不是发生了多少次。
 *
 * 失败由 total - success - skipped 推出，所以「新增一个失败类状态」不需要回来改这里。
 */
function heatStateOf(day) {
  if (!day) return 'none';
  if (day.success > 0) return day.failed > 0 ? 'mixed' : 'ok';
  if (day.failed > 0) return 'bad';
  return day.skipped > 0 ? 'skip' : 'none';
}

/**
 * 悬停提示：日期 + 那天的结果构成。没有记录也说清楚，别让人以为是渲染丢了。
 *
 * 日期带年份：窗口是 53 周（371 天）且起点对齐到自然周，最早那几天会落在去年，
 * 只写「11-03」时同一天会出现两次，悬停就分不清是今年还是去年。
 */
function heatTitle(date, day, unit = 'run') {
  if (!day) return `${date} · 没有执行`;

  // 合并图的一格是「一天里的多个任务」，说「几次」会让人以为一个任务跑了多次
  if (unit === 'task') {
    const b = day.breakdown ?? {};
    const bits = [];
    if (b.ok) bits.push(`成功 ${b.ok}`);
    if (b.mixed) bits.push(`部分成功 ${b.mixed}`);
    if (b.bad) bits.push(`失败 ${b.bad}`);
    if (b.skip) bits.push(`跳过 ${b.skip}`);
    const names = day.failedNames ?? [];
    // 只列「一次都没成」的任务名：部分成功的那些当天已经办成了，不需要点名
    const who = names.length
      ? `（${names.slice(0, 3).join('、')}${names.length > 3 ? ` 等 ${names.length} 个` : ''}）`
      : '';
    return `${date} · ${bits.join('，')}${who}`;
  }

  const bits = [];
  if (day?.success) bits.push(`成功 ${day.success} 次`);
  if (day?.failed) bits.push(`失败 ${day.failed} 次`);
  if (day?.skipped) bits.push(`跳过 ${day.skipped} 次`);
  return `${date} · ${bits.length ? bits.join('，') : '没有执行'}`;
}

/**
 * 活跃图。
 *
 * @param {{days: object[], today: string, createdOn?: string|null, unit?: 'run'|'task'}} opts
 *   days 来自 store.dailyActivity（单任务）或 dailyActivityOfUser（概览的合并图），
 *   按日期升序、只含有记录的日子；
 *   createdOn 是任务创建日（北京时间），它之前的格子留空；
 *   unit='task' 时一格表示「那天各任务的结果」，摘要与悬停文案改成任务口径。
 */
export function activityHeat({ days = [], today, createdOn = null, unit = 'run' }) {
  const todayMs = ymdToMs(today);
  // 没有记录就不画：一屏灰格子在空任务上只会被读成「坏了」
  if (!days.length || !Number.isFinite(todayMs)) return '';

  const windowStart = todayMs - (HEAT_WEEKS * 7 - 1) * HEAT_DAY_MS;
  const gridStart = windowStart - mondayIndex(windowStart) * HEAT_DAY_MS;
  // 最后一列必须是含今天的那一周
  const cols = Math.floor((todayMs - gridStart) / HEAT_DAY_MS / 7) + 1;

  const byDate = new Map(days.map((d) => [d.date, d]));
  // 创建日晚于今天（时钟回拨 / 测试替身）时按今天算，否则整张图会被判成「还没建」
  const createdMs = createdOn ? Math.min(ymdToMs(createdOn), todayMs) : -Infinity;

  const cells = [];
  const months = [];
  let prevMonth = -1;
  for (let c = 0; c < cols; c++) {
    const colMs = gridStart + c * 7 * HEAT_DAY_MS;
    const month = new Date(colMs).getUTCMonth();
    // 月标签落在「这一列的周一」上，与格子的列一一对应（GitHub 也是这个规则）
    if (month !== prevMonth) {
      months.push({ col: c + 1, text: `${month + 1}月` });
      prevMonth = month;
    }
    for (let r = 0; r < 7; r++) {
      const ms = colMs + r * HEAT_DAY_MS;
      if (ms > todayMs || ms < createdMs) {
        cells.push('<span class="heat-cell is-void"></span>');
        continue;
      }
      const date = msToYmd(ms);
      const day = byDate.get(date) ?? null;
      const cls = `heat-cell is-${heatStateOf(day)}${ms === todayMs ? ' is-today' : ''}`;
      cells.push(`<span class="${cls}" title="${esc(heatTitle(date, day, unit))}"></span>`);
    }
  }

  const monthHtml = months
    .map((m, i) => {
      const span = (months[i + 1]?.col ?? cols + 1) - m.col;
      // 月底只剩一两列时不标：文字比格子宽，会把整行撑出横向滚动条
      if (span < 3) return '';
      return `<span class="heat-month" style="grid-column:${m.col} / span ${span}">${m.text}</span>`;
    })
    .join('');

  const dayHtml = HEAT_LABELED_ROWS.map(
    (r) => `<span style="grid-row:${r + 1}">${HEAT_ROWS[r]}</span>`,
  ).join('');

  const count = { ok: 0, mixed: 0, bad: 0, skip: 0 };
  let runs = 0;
  for (const d of days) {
    const state = heatStateOf(d);
    if (state in count) count[state] += 1;
    // skipped 不算「执行过一次」：它代表没真的发出请求。
    // 合并图的次数在 store 里算（那边知道每个任务跑了几次），单任务图用 total - skipped
    runs += d.runs ?? Math.max(0, (d.total ?? 0) - d.skipped);
  }

  let sum;
  if (unit === 'task') {
    // 一格是「那天所有任务」，所以说「天」的形容词换成顺利/出问题：
    // 一片里只要有一格黄，那天就不算顺利
    sum = `执行 <b>${runs}</b> 次 · 顺利 <b class="ok">${count.ok}</b> 天`;
    if (count.mixed + count.bad) {
      sum += ` · 出问题 <b class="bad">${count.mixed + count.bad}</b> 天`;
    }
  } else {
    // 「部分成功」在窄屏上省掉（连同它的分隔符）：一行放不下会折成两行，
    // 而它本来就是少数情况，图例和黄色格子都还在
    const extra = count.mixed
      ? `<span class="heat-sum-extra"> · 部分成功 <b class="wait">${count.mixed}</b> 天</span>`
      : '';
    const bad = count.bad ? ` · 失败 <b class="bad">${count.bad}</b> 天` : '';
    sum = `执行 <b>${runs}</b> 次 · 成功 <b class="ok">${count.ok}</b> 天${extra}${bad}`;
  }

  const legend = HEAT_KEYS.filter(([key]) => key !== 'skip' || count.skip)
    .map(([key, text]) => `<span class="heat-key"><span class="heat-cell is-${key}"></span>${text}</span>`)
    .join('');

  return `<div class="heat">
  <p class="heat-sum">近一年 ${sum}</p>
  <div class="heat-body">
    <div class="heat-days" aria-hidden="true">${dayHtml}</div>
    <div class="heat-scroll" data-heat-scroll>
      <div class="heat-inner">
        <div class="heat-months" aria-hidden="true" style="grid-template-columns:repeat(${cols}, var(--cell))">${monthHtml}</div>
        <div class="heat-grid" role="img" style="grid-template-columns:repeat(${cols}, var(--cell))"
          aria-label="近一年每天的执行结果：成功 ${count.ok} 天，失败 ${count.bad + count.mixed} 天">${cells.join('')}</div>
      </div>
    </div>
  </div>
  <div class="heat-legend">${legend}</div>
</div>`;
}

/* ── 图标 ────────────────────────────────────────────────
   全部内联 SVG，不引外部资源也不装图标库：部署时少一个失效点。
   统一 24 视口、描边风格，颜色跟着 currentColor 走。
   ------------------------------------------------------ */
const ICON = {
  brand:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>',
  home:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/></svg>',
  tasks:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M3.8 6.5l1.1 1.1L7 5.4"/><path d="M3.8 12l1.1 1.1L7 10.9"/><path d="M3.8 17.5l1.1 1.1L7 16.4"/></svg>',
  caret:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9.5l6 6 6-6"/></svg>',
  admin:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.2l7 2.8v5.6c0 4.4-2.9 7.4-7 8.9-4.1-1.5-7-4.5-7-8.9V6l7-2.8z"/><path d="M9.4 11.9l1.9 1.9 3.6-3.6"/></svg>',
  eye:
    '<svg class="icon-eye" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 12S6 6.2 12 6.2 21.8 12 21.8 12 18 17.8 12 17.8 2.2 12 2.2 12z"/><circle cx="12" cy="12" r="2.7"/></svg>',
  eyeOff:
    '<svg class="icon-eye-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.7 6.4A9.7 9.7 0 0 1 12 6.2c6 0 9.8 5.8 9.8 5.8a17.6 17.6 0 0 1-3.2 3.8"/><path d="M6.5 8.3A16.6 16.6 0 0 0 2.2 12S6 17.8 12 17.8a9.8 9.8 0 0 0 3.6-.7"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
  play:
    '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M7.5 4.6a1 1 0 0 1 1.52-.86l9.1 6.4a1 1 0 0 1 0 1.72l-9.1 6.4a1 1 0 0 1-1.52-.86z"/></svg>',
  key:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="8.2" cy="15.8" r="3.7"/><path d="M10.9 13.1L20 4"/><path d="M17.2 6.8l2.1 2.1"/><path d="M14.6 9.4l2.1 2.1"/></svg>',
};

/**
 * 底部导航只放「看数据的三类页面」。
 * 设置不是页面，是右上角头像展开的弹层——它只有两项内容（外观、系统信息），
 * 占一个底部 tab 太奢侈，而且让用户以为里面还有别的东西。
 *
 * 「账号」独立成页而不是塞进任务页：同一个 WorkBuddy 账号会被签到与活跃两个任务
 * 引用，挂到某一个任务下就变成「改一处另一处还是旧 token」。
 */
const NAV = [
  { href: '/', label: '概览', key: 'home', icon: ICON.home },
  { href: '/tasks', label: '任务', key: 'tasks', icon: ICON.tasks },
  { href: '/credentials', label: '账号', key: 'credentials', icon: ICON.key },
  /** 只有管理员看得到：普通用户看平台全局没有意义，也是信息泄露 */
  { href: '/admin', label: '管理', key: 'admin', icon: ICON.admin, adminOnly: true },
];

/**
 * 主题启动脚本（内联在 <head> 里，必须在样式生效前跑完）。
 *
 * 为什么要内联：主题存在 localStorage，服务端不知道用户选了什么。若等到
 * app.js 加载后再切换，页面会先按系统主题画一遍再翻转 —— 手机上就是一次明显的闪屏。
 */
export const THEME_BOOT =
  `try{var t=localStorage.getItem('weauto-theme');` +
  `if(t==='light'||t==='dark'){document.documentElement.setAttribute('data-theme',t)}}catch(e){}`;

/**
 * 页面骨架。移动端优先：底部是导航条，内容单列。
 *
 * @param {{title: string, active: string, body: string, user?: object|null,
 *          banner?: string, settings?: string}} opts
 * @param {string} [opts.settings] 右上角弹层的内容（settingsPanel 的结果）。
 *   它是骨架的一部分而不是某个页面的内容：**每个页面都要能点开设置**，
 *   漏传就等于那一页没有设置入口，所以由 server 的 shell() 统一装配。
 */
export function layout({ title, active, body, user = null, banner = '', settings = '' }) {
  const nav = NAV.filter((n) => !n.adminOnly || user?.role === 'admin')
    .map(
      (n) =>
        `<a class="nav-item ${active === n.key ? 'active' : ''}" href="${n.href}">` +
        `<span class="nav-icon">${n.icon}</span><span class="nav-label">${esc(n.label)}</span></a>`,
    )
    .join('');

  /**
   * 右上角：头像 + 用户名 = 一个按钮，点开是设置弹层。
   * 退出从顶栏挪进了弹层里（settingsPanel 末尾），顶栏只留这一个入口。
   *
   * 用 button 而不是 a[href=/settings]：设置已经没有独立页面了，
   * 没有 JS 时按钮不响应——这是这次改动的明确代价，见 settingsPanel 的注释。
   */
  const account = user
    ? `<button type="button" class="account-btn" data-action="toggle-user-menu"
         aria-haspopup="dialog" aria-expanded="false" aria-controls="user-menu">
         <span class="avatar">${esc(String(user.username ?? '').slice(0, 1).toUpperCase())}</span>
         <span class="account-name">${esc(user.username)}</span>
         <span class="account-caret">${ICON.caret}</span>
       </button>`
    : '';

  /**
   * 弹层放在顶栏外面：顶栏有 backdrop-filter，会成为 fixed 子元素的包含块，
   * 放在里面的话窄屏的「底部抽屉」会被顶栏的框子困住。
   */
  const panel = user
    ? `<div class="panel-backdrop" data-action="close-user-menu" hidden></div>
<aside class="user-panel" id="user-menu" role="dialog" aria-label="账号与设置" tabindex="-1" hidden>${settings}</aside>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<script>${THEME_BOOT}</script>
<title>WeAuto · ${esc(title)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0b0e14">
<link rel="stylesheet" href="/style.css">
<script src="/pwa.js" defer></script>
</head>
<body>
${banner}
<header class="topbar">
  <a class="brand" href="/"><span class="brand-mark">${ICON.brand}</span>WeAuto</a>
  ${account}
</header>
<main class="page">
${body}
</main>
<nav class="tabbar">
${nav}
</nav>
${panel}
<script src="/app.js" defer></script>
</body>
</html>`;
}

/** 未登录/出错时的独立页面（不带导航） */
export function authPage({ mode, error = '', redirect = '/', hasUsers = true }) {
  const isSetup = mode === 'setup';
  const title = isSetup ? '创建管理员' : '登录';
  const hint = isSetup
    ? '这是首次启动。创建第一个管理员账号后即可使用。'
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<script>${THEME_BOOT}</script>
<title>WeAuto · ${esc(title)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0b0e14">
<link rel="stylesheet" href="/style.css">
<script src="/pwa.js" defer></script>
</head>
<body class="auth-body">
<form class="card auth-card" method="post" action="${isSetup ? '/setup' : '/login'}">
  <div class="auth-head">
    <span class="brand-mark brand-mark-lg">${ICON.brand}</span>
    <h1>WeAuto</h1>
    <p class="sub">${esc(title)}</p>
  </div>
  ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <input type="hidden" name="redirect" value="${esc(redirect)}">
  <label>用户名<input name="username" autocomplete="username" autocapitalize="off" required></label>
  <label>密码<input type="password" name="password" autocomplete="${
    isSetup ? 'new-password' : 'current-password'
  }" required>${isSetup ? '<span class="hint">至少 8 位</span>' : ''}</label>
  <button type="submit" class="primary">${esc(title)}</button>
</form>
</body>
</html>`;
}

/**
 * 注册页（带邀请码）
 *
 * 页面上必须写明「管理员技术上能解密你的凭据」——
 * 用户填的是自己在别处的真实账号，知情后再决定用不用（需求文档 §6）。
 */
export function registerPage({ code = '', error = '', fatal = '', username = '' } = {}) {
  const body = fatal
    ? `<p class="error">${esc(fatal)}</p>
       <p class="hint">找管理员要一个新的邀请链接。</p>`
    : `<form class="card auth-card" method="post" action="/register">
  <div class="auth-head">
    <span class="brand-mark brand-mark-lg">${ICON.brand}</span>
    <h1>WeAuto</h1>
    <p class="sub">创建账号</p>
  </div>
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <input type="hidden" name="code" value="${esc(code)}">
  <label>用户名<input name="username" value="${esc(username)}" autocomplete="username" autocapitalize="off" required></label>
  <label>密码<input type="password" name="password" autocomplete="new-password" required><span class="hint">至少 8 位</span></label>
  <p class="hint"><b>先说清楚一件事</b>：你之后在任务里填的账号密码会加密存在本站，
    但<b>站点管理员在技术上可以解密它</b>（密钥在服务器上，这是自建部署的固有性质，不是缺陷）。
    请不要填写你在别处复用的重要密码。</p>
  <button type="submit" class="primary">创建账号</button>
</form>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<script>${THEME_BOOT}</script>
<title>WeAuto · 注册</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0b0e14">
<link rel="stylesheet" href="/style.css">
<script src="/pwa.js" defer></script>
</head>
<body class="auth-body">
${body}
</body>
</html>`;
}

function banner(text, tone = 'bad') {
  return text ? `<div class="banner banner-${esc(tone)}">${esc(text)}</div>` : '';
}

/* ─────────────────── 概览 ─────────────────── */

export function pageOverview(data) {
  const b = data.byStatus;
  const attention = data.attention.length
    ? data.attention
        .map(
          (t) => `<a class="row" href="${taskHref(t)}">
            <span class="row-main">${esc(taskTitle(t))}</span>
            <span class="badges">${statusBadge(t.todayStatus)}</span>
            <span class="row-sub">${esc(t.planReason)}</span>
          </a>`,
        )
        .join('')
    // 文案要说出这张卡的口径：它收的是「今天没跑成」的任务，不是「待办」
    : '<p class="empty">今天没有失败或错过的任务</p>';

  const recent = data.recent.length
    ? data.recent
        .map((r) => {
          // r.time 是 "YYYY-MM-DD HH:MM:SS"（北京时间），概览里省掉年份，完整值留在 title 上
          const short = r.time ? r.time.slice(5) : '';
          // 与任务详情「执行历史」同一口径：时间在前、结果在后，两处能逐条对上
          const sub = [short, r.message].filter(Boolean).join(' · ');
          /*
           * 概览是跨账号流水，只写模板名的话多账号下四条记录长得一模一样。
           * 所以多账号时把账号名一起写上——与任务页「任务名 · 账号名」同一个口径。
           * taskLabel 由 status.mjs 补齐；模板已从注册表移除时只有 r.task，退回它。
           */
          const label = r.taskLabel ?? r.task;
          const title = r.multiAccount ? `${label} · ${r.accountLabel || '默认'}` : label;
          return `<div class="row row-plain">
            <span class="row-main">${esc(title)}</span>
            <span class="badges">${runBadge(r.status)}</span>
            <span class="row-sub"${r.time ? ` title="${esc(r.time)}"` : ''}>${esc(sub)}</span>
          </div>`;
        })
        .join('')
    : '<p class="empty">还没有执行记录</p>';

  /*
   * 活跃图放「需要处理」之后、「最近执行」之前：
   * 上面回答「现在怎么样」，这张回答「这一年哪段不顺利」，最后才是逐条流水。
   * 一条记录都没有时整块不出现——「最近执行」的空态已经说明问题。
   */
  const heat = data.activity?.days?.length
    ? `<section class="card">
  <h2>执行活跃</h2>
  ${activityHeat({
    days: data.activity.days,
    today: data.activity.today,
    createdOn: data.activity.createdOn,
    unit: 'task',
  })}
</section>`
    : '';

  /*
   * 四张卡必须能加出任务总数，否则用户对不上数就会怀疑统计坏了。
   * 「已错过」与失败是同一类事实（今天没办成），所以并进 bad 那张，文案也写出来。
   */
  return `
<section class="grid">
  <div class="stat stat-ok"><b>${b.success}</b><span>今日成功</span></div>
  <div class="stat stat-wait"><b>${b.pending}</b><span>待执行</span></div>
  <div class="stat stat-bad"><b>${b.failed + b.blocked + b.missed}</b><span>失败/被拦/错过</span></div>
  <div class="stat stat-off"><b>${b.disabled + b.manual}</b><span>停止/手动</span></div>
</section>
<section class="card">
  <h2>需要处理</h2>
  ${attention}
</section>
${heat}
<section class="card">
  <h2>最近执行</h2>
  ${recent}
</section>
<p class="foot">北京时间 ${esc(data.today)}</p>`;
}

/* ─────────────────── 任务列表 ─────────────────── */

/**
 * 行内小文字按钮。
 *
 * 图标按钮是省地方，但语义只能靠 title/aria-label 补回来——一个电源图标
 * 既像「停止」又像「立即执行」，猜错一次就是误操作。这里宁可多占几个字：
 * 文字自己就说完了，不需要用户 hover 上去读提示。
 *
 * tone 目前只有 danger：停止是这一行里唯一会改变任务是否在运行的操作，
 * 用常驻的红色标出来，不等 hover 才提示。
 */
function textAction({ href = '', action = '', task = '', account = '', enabled = '', label, tone = '' }) {
  const attrs = href
    ? ` href="${esc(href)}"`
    : ` type="button" data-action="${esc(action)}" data-task="${esc(task)}"` +
      (account ? ` data-account="${esc(account)}"` : '') +
      (enabled !== '' ? ` data-enabled="${esc(enabled)}"` : '');
  const cls = `btn-sm${href ? ' btn-link' : ''}${tone ? ' btn-' + esc(tone) : ''}`;
  return `<${href ? 'a' : 'button'} class="${cls}"${attrs}>${esc(label)}</${href ? 'a' : 'button'}>`;
}

/** 任务行的链接：任务的自增 id，不再有「模板名 + 账号」这种拼法 */
function taskHref(t) {
  return `/tasks/${esc(t.id)}`;
}

/**
 * 任务在界面上的名字 = 用户给这个任务起的名字。
 *
 * 一个任务只跑一个账号，所以不再需要「模板名 · 账号名」的拼法：
 * 任务名本身就是区分两个同类任务的那个东西，没起名时退回模板名。
 */
function taskTitle(t) {
  return t.label || t.displayName;
}

/**
 * 顶部模板轨道里的一张卡：**点它 = 看这个模板**，不是建任务。
 *
 * 以前点一下就把任务建出来了，但多数时候用户只是想看看它要填什么、
 * 默认什么时候跑——结果列表里多出一个没配好的空任务。
 * 所以「看」和「建」分开：卡片进 `/templates/:name`，创建按钮在那里面。
 *
 * 已经建了几个用角标标出来——数字比「已建」更能说明还能不能再加一个。
 */
function templateCard(t) {
  return `<a class="template-card" href="/templates/${encodeURIComponent(t.name)}">
    <span class="template-card-head">
      <span class="template-card-name">${esc(t.displayName)}</span>
      ${t.count ? `<span class="template-card-count">已建 ${esc(t.count)}</span>` : ''}
    </span>
    <span class="template-card-desc">${esc(t.description || '没有说明')}</span>
    <span class="template-card-meta">
      <span class="template-card-schedule">${esc(t.scheduleLabel)}</span>
      ${t.requires.length ? `<span class="template-card-cred">要填凭据</span>` : ''}
    </span>
  </a>`;
}

/** 副标题里值得给出原因的几种「今天没成」的状态 */
const FAILURE_STATUSES = new Set(['failed', 'blocked', 'network-error', 'config-error']);

/**
 * 卡片副标题里的失败原因。
 *
 * 只认今天的失败：`lastRun` 可能是昨天那次，而今天还没到点（pending）。
 * 把昨天的话贴到今天的卡上，会让人以为今天也失败了。
 *
 * 换行压成空格——执行记录允许多行，副标题是一行话。
 */
function failureNote(t) {
  if (!FAILURE_STATUSES.has(t.todayStatus)) return '';
  return String(t.lastRun?.message ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 任务列表里的一行：**操作就地完成，不用进详情**。
 *
 * 三个操作的分量是刻意的：「立即执行」最常用，给实心主按钮；
 * 「停止」会改变任务是否在跑，给常驻红色；「配置」是进下一层，收成右侧的文字按钮。
 * 启停是两个按钮而不是一个开关——「启动 / 停止」比一个 toggle 更能说明现在是什么状态。
 */
function taskRow(t) {
  const title = taskTitle(t);
  const href = taskHref(t);
  // 没填凭据就直接标出来：取消凭据页之后，这是唯一能一眼看出哪些任务没配好的地方
  const credBadge = t.missingCredentials?.length ? '<span class="badge badge-off">待填凭据</span>' : '';
  /*
   * 失败原因直接写在副标题里：只看见一颗「配置错误」的徽章，用户还得点进任务页
   * 才知道是 token 过期还是密码错了——而前者只需要换一次凭据。
   * 站点的原文长度不可控，副标题不是日志区，所以长消息截断，全文放 title。
   */
  const failNote = failureNote(t);
  const failShort = failNote.length > 120 ? `${failNote.slice(0, 120)}…` : failNote;
  const failHtml = failNote
    ? ` · <span class="row-fail"${failShort === failNote ? '' : ` title="${esc(failNote)}"`}>失败原因：${esc(failShort)}</span>`
    : '';
  return `<div class="row task-row">
        <a class="row-main" href="${href}">${esc(title)}</a>
        <span class="badges">${statusBadge(t.todayStatus)}${credBadge}</span>
        <span class="row-sub">${esc(t.displayName)}${
          t.accountLabel ? ` · 账号 ${esc(t.accountLabel)}` : ''
        } · ${esc(t.scheduleLabel)}${
          t.todayTargetLabel ? ` · 今日 ${esc(t.todayTargetLabel)}` : ''
        }${failHtml}</span>
        <span class="row-actions">
          <button type="button" class="primary btn-sm" data-action="run" data-task="${esc(
            t.id,
          )}">${ICON.play}立即执行</button>
          <span class="row-actions-minor">
            ${textAction({
              action: 'toggle',
              task: t.id,
              enabled: t.enabled ? '1' : '0',
              label: t.enabled ? '停止' : '启动',
              tone: t.enabled ? 'danger' : '',
            })}
            ${textAction({ href: href, label: '配置' })}
          </span>
        </span>
      </div>`;
}

/**
 * 任务页 = 顶部「模板」横向轨道 + 下方「我的任务」。
 *
 * 上下两段的职责是分开的：模板回答「可以建什么」（平台提供，建了才进下面的列表），
 * 任务回答「我建了什么在跑」（一人一份，一个任务只跑一个账号）。
 * 以前两者混在一张列表里，未启用的模板也占一行「已停止」，新用户进来看到的是一堆
 * 自己没启动过的东西。
 */
export function pageTasks({ items, groups, templates = [] }) {
  const rail = templates.length
    ? `<section class="card templates">
  <h2>模板 <span class="count">${templates.length}</span></h2>
  <div class="template-rail">${templates.map(templateCard).join('')}</div>
  <p class="hint">左右滑动看更多。点一个模板进去看看它是什么、要填什么，
    确定要用再点「创建任务」——账号在「账号」页统一管理，同一个账号可以被多个任务共用。</p>
</section>`
    : '';

  const mineHtml = groups
    .map((g) => {
      if (!g.items.length) return '';
      return `<section class="card">
  <h2>${esc(g.name)} <span class="count">${g.items.length}</span></h2>
  ${g.items.map(taskRow).join('')}
</section>`;
    })
    .join('');

  if (!items.length) {
    return (
      rail +
      `<section class="card"><p class="empty">还没有创建任务。从上面的模板里点一个，就能建一个任务。</p></section>`
    );
  }
  return rail + mineHtml;
}

/* ─────────────────── 模板页（看清楚再决定建不建） ─────────────────── */

/**
 * 模板页 = 「这个模板是什么」+「我已经用它建了什么」。
 *
 * 建任务的按钮放在这里，而不是列表的模板卡上：点卡片只是想看一眼，
 * 直接建出来会在列表里留下没配好的空任务。
 * 顺手把已建的同类任务列出来——同一个账号重复建一个是最常见的误操作。
 */
export function pageTemplate({ template, mine = [] }) {
  const credFields = template.requires.length
    ? template.requires
        .map((k) => `${esc(fieldLabel(k))}<code class="field-key">${esc(k)}</code>`)
        .join('、')
    : '不需要账号密码';

  return `
<section class="card">
  <h2>${esc(template.displayName)}${
    template.group ? ` <span class="count">${esc(template.group)}</span>` : ''
  }</h2>
  <p class="sub">${esc(template.description || '这个模板没有说明')}</p>
  <dl class="kv">
    <dt>默认调度</dt><dd>${esc(template.scheduleLabel)}</dd>
    <dt>需要填写</dt><dd>${credFields}</dd>
    <dt>执行超时</dt><dd>${Math.round((template.timeoutMs ?? 0) / 1000)} 秒</dd>
    <dt>模板</dt><dd class="mono">${esc(template.name)}</dd>
  </dl>
  <div class="actions">
    <button type="button" class="primary" data-action="create-task" data-template="${esc(
      template.name,
    )}">创建任务</button>
    <a class="btn-link btn-sm" href="/tasks">返回任务列表</a>
  </div>
  <p class="hint">建完会直接进任务页选账号（也可以当场新建一个）。</p>
</section>

<section class="card">
  <h2>我用这个模板建的任务 <span class="count">${mine.length}</span></h2>
  ${
    mine.length
      ? mine.map(taskRow).join('')
      : '<p class="empty">还没建过。点上面的「创建任务」，建完进去填账号密码。</p>'
  }
</section>`;
}

/* ─────────────────── 任务页（详情 + 配置合并） ─────────────────── */

/**
 * 配置错误多半是凭据没填、或者用户自己改了密码。
 * 不明说的话，用户只能对着一个 config-error 猜。
 *
 * 链接指向本页的账号区（#accounts）：配置已经并入任务页，
 * 再跳一次 /config 只是多一次重定向。
 */
function credentialHint(task) {
  const broken = task.todayStatus === 'config-error' || task.lastRun?.status === 'config-error';
  if (!broken) return '';
  return `<div class="banner banner-bad">这个任务报了配置错误，通常是账号密码没填，
   或者你在别处改过密码。<a href="#credentials">去填写或更新凭据</a></div>`;
}

/** epoch 毫秒 → 北京时间「MM-DD HH:mm」 */
function resumeLabel(ms) {
  return new Date(ms + 8 * 36e5).toISOString().slice(5, 16).replace('T', ' ');
}

/**
 * 「这一轮还没完」的提示。
 *
 * 必须显式写出来：派出那一次已经是 success 徽章，而奖励要等到它归来才领，
 * 不加这句话用户会以为钱已经到手了，转头发现没有又会以为任务坏了。
 */
function resumeHint(task) {
  if (!task.resume) return '';
  return `<div class="banner">${esc(task.resume.note || '这一轮还没结束')}：
    ${esc(resumeLabel(task.resume.atMs))} 会自动接着执行一次（不需要你手动点）</div>`;
}

/**
 * 任务页 = 详情 + 配置，两层结构里的第二层，也是最后一层。
 *
 * 为什么要合并：原来「列表 → 详情 → 配置」三层里，详情只多了结果和历史，
 * 却让用户为了改一个时间多点一次。现在进来看见的就是全部。
 *
 * 上下两半的分工是刻意的：标题操作之后先给「设置」（调度 / 账号 / 凭据），
 * 再给「跑得怎么样」（最近一次结果 / 历史）。进详情页多半是为了改点什么，
 * 配置排在后面就得先滑过一屏结果。
 */
export function pageTaskDetail({
  task,
  view,
  runs,
  canRun,
  hiddenSkipped = 0,
  includeSkipped = false,
  /** 除了首屏这些，还有更多历史可取（滚动到底时自动加载） */
  hasMoreRuns = false,
  /** 下一页的游标，回传给 /api/tasks/:id/runs */
  runsCursor = '',
  credential = null,
  /** 活跃图的数据（见 activityHeat）。没有记录时为 null，整块不渲染 */
  activity = null,
  /** 由 UA 判断：Windows 给可直接双击的 .cmd，其它平台给 .mjs + 一行命令 */
  isWindows = false,
}) {
  const hintHtml = credentialHint(task) + resumeHint(task);
  const result = view.rows.length
    ? `<dl class="kv">${view.rows
        .map(
          (r) =>
            `<dt>${esc(r.label)}</dt><dd class="${r.missing ? 'missing' : ''}">${esc(r.value)}</dd>`,
        )
        .join('')}</dl>`
    : '<p class="empty">这个任务没有声明结果字段（view），执行结果只在下方历史里</p>';

  const history = historyRows(runs);

  return `
${hintHtml}
<section class="card">
  <h2>${esc(taskTitle(task))} ${statusBadge(task.todayStatus)}</h2>
  <p class="sub">${esc(task.description ?? task.name)}</p>
  <div class="actions">
    <button type="button" class="primary" data-action="run" data-task="${esc(task.id)}" ${
      canRun ? '' : 'disabled title="有一个执行还没结束，等它跑完"'
    }">${ICON.play}立即执行</button>
    <!-- 「停止」的红色与列表页同一语气色：两处都是「让任务不再跑」。
         删除是更重的操作，反而收成弱化的文字按钮，别抢「停止」的注意力 -->
    <button type="button" data-action="toggle" data-task="${esc(task.id)}" data-enabled="${
      task.enabled ? '1' : '0'
    }"${task.enabled ? ' class="btn-danger"' : ''}>${task.enabled ? '停止' : '启动'}</button>
    <button type="button" class="link-danger" data-action="delete-task" data-task="${esc(
      task.id,
    )}">删除任务</button>
  </div>
  <!-- 执行进度与报错都写在这里，给 aria-live 让读屏也能听到（浮层 toast 本来就有） -->
  <p class="hint" id="action-hint" role="status" aria-live="polite"></p>
</section>

${taskConfigBody({ task: task, credential: credential, isWindows: isWindows })}

<section class="card">
  <h2>最近一次结果</h2>
  ${task.lastRun ? `<p class="sub">${esc(task.lastRun.message)}</p>` : ''}
  ${result}
</section>

<section class="card">
  <h2>执行历史</h2>
  ${activity ? activityHeat(activity) : ''}
  <!-- 首屏只铺一屏，剩下的由「加载更多」按需取：data-cursor 是下一页的游标，
       滚动到底时 app.js 用它请求 /api/tasks/:id/runs，把返回的行追加到这个容器里 -->
  <div class="rows" data-history data-task="${esc(task.id)}" data-cursor="${esc(runsCursor)}" data-all="${
    includeSkipped ? '1' : '0'
  }">${history}</div>
  ${
    hasMoreRuns
      ? `<button type="button" class="load-more" data-action="load-more-history">加载更多</button>`
      : ''
  }
  ${
    hiddenSkipped
      ? `<p class="hint"><a href="?all=1">显示另外 ${hiddenSkipped} 条已跳过的记录</a></p>`
      : includeSkipped
        ? '<p class="hint"><a href="?">隐藏已跳过的记录</a></p>'
        : ''
  }
</section>`;
}

/* ─────────────────── 任务配置 ─────────────────── */

/** epoch 毫秒 → 「YYYY-MM-DDTHH:mm」（北京时间） */
function beijingInputValue(ms) {
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + 8 * 36e5).toISOString().slice(0, 16);
}

/** epoch 毫秒 → 北京时间「YYYY-MM-DD」 */
function beijingDate(ms) {
  return new Date(ms + 8 * 36e5).toISOString().slice(0, 10);
}

/**
 * 一次性任务的「日期 + 时间」两个输入框各要一个什么值。
 *
 * 为什么要拆开、还要给默认值：`datetime-local` 空着的时候显示成
 * 「年/月/日 --:--」，看着像坏了，填的时候又得先翻日历再拖时间。
 * 而一次性任务绝大多数就是「今天或明天的某个点」——所以日期默认今天、
 * 时间默认下一个整点，想选更远的日期再点「选日期…」。
 */
function onceParts(atMs, nowMs = Date.now()) {
  if (Number.isFinite(atMs)) {
    const v = beijingInputValue(atMs);
    return { date: v.slice(0, 10), time: v.slice(11) };
  }
  // 北京时间下的「下一个整点」：先偏移到北京，再进 1 小时、抹掉分秒
  const next = new Date(nowMs + 8 * 36e5 + 36e5);
  next.setUTCMinutes(0, 0, 0);
  return { date: beijingDate(nowMs), time: next.toISOString().slice(11, 16) };
}

/**
 * 凭据字段的中文名。
 *
 * 模板只给 V2FREE_EMAIL 这种键，界面上不能原样怼给用户看；
 * 但排错时又需要知道键名，所以中文名后面再跟一个小号的原始键。
 * 规则只认常见的词尾，认不出来就退化成「去掉任务名前缀后的首字母大写」——
 * 以后加新任务不用回来改这张表。
 */
const FIELD_LABEL_RULES = [
  [/(^|_)EMAIL$/, '邮箱'],
  [/(_|^)(PASSWORD|PASSWD|PASS)$/, '密码'],
  [/(_|^)(USERNAME|USER)$/, '用户名'],
  [/TOKEN/, '令牌'],
  [/COOKIE/, 'Cookie'],
  [/_?KEY$/, '密钥'],
  [/(PHONE|MOBILE|TEL)/, '手机号'],
  [/_?URL$/, '地址'],
];

function fieldLabel(key) {
  for (const [re, text] of FIELD_LABEL_RULES) {
    if (re.test(key)) return text;
  }
  // 兜底：V2FREE_API_HOST → API HOST → "Api Host"（第一段通常是任务名前缀）
  const parts = String(key).split('_').filter(Boolean);
  const rest = parts.length > 1 ? parts.slice(1) : parts;
  return rest.map((w) => w.charAt(0) + w.slice(1).toLowerCase()).join(' ');
}

/** 一个凭据字段：中文名 + 原始键名 + 密码可显隐 */
function credentialField(f) {
  return `<label class="field">
    <span class="field-label">${esc(fieldLabel(f.key))}<code class="field-key">${esc(
      f.key,
    )}</code></span>
    <span class="field-control">
      <input type="password" name="${esc(f.key)}" autocomplete="new-password" placeholder="${
        f.set ? '已设置，留空表示不修改' : '未设置'
      }"${f.disabled ? ' disabled' : ''}>
      <button type="button" class="reveal" data-action="toggle-reveal" aria-label="显示密码" title="显示密码">
        ${ICON.eye}${ICON.eyeOff.replace('<svg', '<svg hidden')}
      </button>
    </span>
  </label>`;
}

/**
 * 账号选择器：下拉列出同组已有账号 + 「＋ 新建账号」。
 *
 * 「新建账号」的字段输入框就是下面那几个（同一个表单），这样从任务页建账号
 * 不需要跳到另一个页面再回来——这正是需求里「新建任务时填完自动建账号」的路径。
 * 选中「＋ 新建账号」时前端会显示「新账号名」那个输入框。
 */
function accountPicker(credential) {
  const accounts = credential?.accounts ?? [];
  const current = credential?.credentialId ?? null;
  return `<label class="field">
    <span class="field-label">账号<code class="field-key">${esc(
      credential?.groupLabel ?? credential?.group ?? '',
    )}</code></span>
    <select name="credentialId" data-action="pick-account">
      <option value="">— 还没选 —</option>
      ${accounts
        .map(
          (a) =>
            `<option value="${esc(a.id)}"${a.id === current ? ' selected' : ''}>${esc(a.label)}</option>`,
        )
        .join('')}
      <option value="__new">＋ 新建账号…</option>
    </select>
  </label>
  <label class="field new-account" hidden>
    <span class="field-label">新账号名</span>
    <input name="accountLabel" maxlength="32" placeholder="例如：小号A">
  </label>`;
}

/**
 * 「怎么拿到这个凭据」的内嵌引导。
 *
 * 有些凭据没法"去注册一个 key"——只能在自己机器上从客户端里抓。这种时候光给一个
 * 空输入框，等于把最难的一步甩给用户，再去文档里找。所以引导直接长在输入框上方：
 * 用户卡住的那一刻，答案就在眼前。
 *
 * 内容全部来自模板声明的 credentialHelper，这里不认识任何一个具体任务名。
 * 将来再有同类任务，只改任务文件，界面不动。
 */
function credentialHelperBlock(task, isWindows = false) {
  const h = task.credentialHelper;
  if (!h) return '';

  const items = [];
  if (h.download) {
    /*
     * 两个平台给不同的东西，因为能力本身不同（2026-10-20 实测）：
     *   · Windows 的 .cmd 由文件关联执行，不需要权限位 —— 下载后双击即可；
     *   · macOS 的 .command 必须有执行位，而浏览器下载不保留权限，双击没反应。
     *     所以 macOS 给的是 .sh + 一行 `bash`（不依赖执行位，也不引入 Gatekeeper 的坑）。
     */
    if (isWindows) {
      /*
       * 给压缩包而不是裸 .cmd：浏览器、SmartScreen 与企业组策略常把「网页下载
       * .cmd/.bat」判成高风险并直接中断（提示「无法下载 - 出现问题，请重试，或
       * 联系你的组织」），压缩包不在这些名单上。`.cmd` 保留为压缩包也被拦时的备用。
       */
      items.push(
        `<li>下载启动器（压缩包）
          <a class="btn-inline" data-watch-pair="${esc(task.id)}"
            href="/api/tasks/${esc(task.id)}/grabber.zip" download>下载 update-workbuddy-token.zip</a>
          <span class="note">.cmd 被浏览器或安全软件拦掉时，
            才用<a href="/api/tasks/${esc(task.id)}/grabber.cmd" download>直接下载 .cmd</a></span>
        </li>`,
      );
      items.push('<li><b>解压后双击里面的 .cmd</b>（首次可能弹一次系统确认，点「运行」）</li>');
    } else {
      /*
       * macOS 给 .sh 而不是 .mjs：.sh 会自己找 Node.js，找不到就装一份便携版到
       * ~/.weauto/node（不需要 sudo）。以前直接给 `node xxx.mjs`，没装 Node 的人
       * 只会看到 `command not found: node`，然后就卡住了。
       * 模板没声明启动器时才回落到「下载 .mjs + node 命令」的老路径。
       */
      if (h.launchScript) {
        const runIt = `cd ~/Downloads && bash ${h.launchScript}`;
        items.push(
          `<li>下载启动器（里面已经带上你这个任务的配对信息）
            <a class="btn-inline" data-watch-pair="${esc(task.id)}"
              href="/api/tasks/${esc(task.id)}/grabber.sh" download>下载 ${esc(h.launchScript)}</a>
            <span class="note">本机没有 Node.js 也能跑：它会自己装一份到 ~/.weauto/node
              （约 50MB，不需要 sudo，不碰系统环境）</span>
          </li>`,
        );
        items.push(
          `<li>在终端运行 <code>${esc(runIt)}</code>
            <button type="button" class="btn-inline" data-action="copy-command"
              data-cmd="${esc(runIt)}">复制命令</button>
          </li>`,
        );
      } else {
        items.push(
          `<li>下载脚本（里面已经带上你这个任务的配对信息）
            <a class="btn-inline" data-watch-pair="${esc(task.id)}"
              href="/api/tasks/${esc(task.id)}/grabber.mjs" download>下载 ${esc(h.download)}</a>
          </li>`,
        );
        items.push(
          `<li>在终端运行 <code>node ${esc(h.download)}</code>
            <button type="button" class="btn-inline" data-action="copy-command"
              data-cmd="node ${esc(h.download)}">复制命令</button>
          </li>`,
        );
      }
    }
  } else if (h.command) {
    // 没有可下载脚本的模板：只能给一条命令，值由用户自己粘回下面的输入框
    items.push(
      `<li>在终端运行 <code>${esc(h.command)}</code>
        <button type="button" class="btn-inline" data-action="copy-command"
          data-cmd="${esc(h.command)}">复制命令</button>
      </li>`,
    );
  }
  // `?? []`：这个函数也可能拿到未经 normalizeTask 洗过的对象（测试、将来的其它调用点）
  for (const step of h.steps ?? []) items.push(`<li>${esc(step)}</li>`);

  /*
   * 「跑完会刷新」不是用户要做的一步，所以**不放进编号列表**——放进去就会
   * 读成"三步"，而实际只有两步操作。它是这个机制的结果说明，放在列表下方。
   * 同一件事以后每月怎么办也在这里说清楚，免得用户以为每次都要重新下载。
   */
  const outcome = h.download
    ? `<p class="cred-outcome">跑完后本页会自动刷新显示「已设置」，不用手动粘贴。
       ${
         isWindows
           ? '以后每月双击解压出来的同一个 .cmd 即可。'
           : '以后每月重复第 2 步即可。'
       }</p>`
    : '';

  return `<div class="cred-helper">
    <h3>怎么拿到 ${esc(task.requires[0] ?? '凭据')}</h3>
    <ol>${items.join('')}</ol>
    ${outcome}
    ${h.note ? `<p class="hint">${esc(h.note)}</p>` : ''}
  </div>`;
}

/**
 * 配置区：调度 / 任务名与凭据。
 * 不再是独立页面，而是任务页里的一段——见 pageTaskDetail。
 *
 * 只放用户能改的东西：超时、保留策略、模板名这类改不了的元数据不在这里占
 * 一张卡片——它们要么已经出现在别处（凭据字段就在下面的表单里，模板名在
 * 列表和模板页），要么只在执行失败时才有意义（超时阈值该跟着失败原因走）。
 *
 * 账号不在这里管理：账号是独立实体（`/credentials`），同一个账号可以被签到与活跃
 * 两个任务引用。这里只负责「选哪一个」——把凭据挂在某一个任务下，就会变成
 * 「改一处、另一处还是旧 token」，那正是 v7 要消灭的问题。
 */
function taskConfigBody({ task, credential = null, isWindows = false }) {
  // 有效调度 = 订阅里改过的（若有）否则模板默认。表单要能表达「我改过哪一种」
  const sch = task.schedule ?? null;
  const customized = !!task.scheduleCustomized && !!sch;
  const mode = customized ? sch.kind : 'default';
  const win = sch?.kind === 'window' ? sch.window : { start: '09:00', end: '09:50' };
  const everyMinutes = sch?.kind === 'every' ? sch.every.minutes : 30;
  const once = onceParts(sch?.kind === 'once' ? sch.once.atMs : NaN);
  const today = beijingDate(Date.now());
  const tomorrow = beijingDate(Date.now() + 86_400_000);
  // 已存的时刻落在今天/明天就点亮对应按钮，否则停在「选日期…」
  const onceDay = once.date === today ? 'today' : once.date === tomorrow ? 'tomorrow' : 'pick';

  return `
<section class="card">
  <h2>调度</h2>
  <dl class="kv">
    <!-- 「当前」和「来源」曾经是两行，但没改过调度时两行必然一字不差
         （生效的就是模板默认）。来源要回答的是「这个值归谁定」，
         所以它只是一个跟在值后面的标记，不再单独占一行 -->
    <dt>当前</dt><dd>${esc(task.scheduleLabel)}<span class="note"> · ${
      customized ? '我在下面改过' : '模板默认'
    }</span></dd>
    <!-- 「今日」执行状态（已完成/未到时刻…）不放在这里：调度是配置，
         跑没跑是结果——它属于概览「需要处理」和执行历史，混进来会让配置卡片每次都变 -->
  </dl>
  ${task.overrideInvalid ? '<p class="error">我保存的调度有问题，当前正按模板默认执行</p>' : ''}
  <form class="schedule-form" data-action="save-schedule" data-task="${esc(task.id)}">
    <fieldset>
      <legend>什么时候跑</legend>
      <!-- 模板默认值只在「我改过」时才写出来：没改过时上面「当前」那行就是同一个值，
           再说一遍是重复；改过之后它是用户决定要不要恢复默认的依据，必须留着 -->
      <label class="radio"><input type="radio" name="kind" value="default"${
        mode === 'default' ? ' checked' : ''
      }>跟随模板默认${
        customized ? `（${esc(task.templateScheduleLabel ?? '—')}）` : ''
      }</label>
      <label class="radio"><input type="radio" name="kind" value="window"${
        mode === 'window' ? ' checked' : ''
      }>每天在一段时间里随机</label>
      <label class="radio"><input type="radio" name="kind" value="every"${
        mode === 'every' ? ' checked' : ''
      }>每隔固定分钟</label>
      <label class="radio"><input type="radio" name="kind" value="once"${
        mode === 'once' ? ' checked' : ''
      }>只在某个时刻执行一次</label>
    </fieldset>
    <div class="schedule-fields" data-for="window"${mode === 'window' ? '' : ' hidden'}>
      <label>开始<input type="time" name="start" value="${esc(win.start)}"></label>
      <label>结束<input type="time" name="end" value="${esc(win.end)}"></label>
      <p class="hint">在这段时间里随机挑一个时刻，每天不同</p>
    </div>
    <div class="schedule-fields" data-for="every"${mode === 'every' ? '' : ' hidden'}>
      <label>间隔（分钟，最少 5）<input type="number" name="minutes" min="5" step="1" value="${esc(
        String(everyMinutes),
      )}"></label>
    </div>
    <div class="schedule-fields" data-for="once"${mode === 'once' ? '' : ' hidden'}
         data-today="${esc(today)}" data-tomorrow="${esc(tomorrow)}">
      <!-- 不能用 <label> 包这组按钮：label 会把自己绑到第一个可标记后代（「今天」），
           点「日期」两个字就等于点了它；按钮组也不该是 label 的关联控件 -->
      <div class="seg-row" role="group" aria-label="日期">
        <span class="field-label">日期</span>
        <span class="seg">
          <button type="button" class="seg-btn${onceDay === 'today' ? ' on' : ''}" aria-pressed="${
            onceDay === 'today'
          }" data-once-day="today">今天</button>
          <button type="button" class="seg-btn${onceDay === 'tomorrow' ? ' on' : ''}" aria-pressed="${
            onceDay === 'tomorrow'
          }" data-once-day="tomorrow">明天</button>
          <button type="button" class="seg-btn${onceDay === 'pick' ? ' on' : ''}" aria-pressed="${
            onceDay === 'pick'
          }" data-once-day="pick">选日期…</button>
        </span>
      </div>
      <label>时间（北京时间）<input type="time" name="atTime" value="${esc(once.time)}"></label>
      <label class="once-pick"${onceDay === 'pick' ? '' : ' hidden'}>具体日期<input
        type="date" name="atDate" value="${esc(once.date)}"></label>
      <input type="hidden" name="at" value="${esc(once.date)}T${esc(once.time)}">
      <p class="hint">超过计划时刻 5 分钟还没跑就判为「已错过」，不会自动补跑</p>
    </div>
    <button type="submit" class="primary">保存调度</button>
  </form>
  <!-- 模板文件名（tasks/xxx.mjs）不再写出来：它是仓库里的实现细节，
       用户只需要知道「改的是我这个任务」——文件名对他没有任何可操作的含义 -->
  <p class="hint">这里的设置只影响我自己这个任务，不影响别人，也不会改动模板本身。</p>
</section>

<section class="card" id="credentials">
  <h2>任务名与账号</h2>
  <!-- 名字、账号、字段共用一个「保存」：它们都是「我这个任务长什么样」，
       分成多个按钮只会让人点了一个再去找下一个（2026-10-16）。 -->
  <form class="inline-form task-form" data-action="save-task" data-task="${esc(
    task.id,
  )}" data-original-label="${esc(task.label || '')}" data-original-credential="${esc(
    credential?.credentialId ?? '',
  )}" data-group="${esc(credential?.group ?? '')}">
    <label class="field">
      <span class="field-label">任务名</span>
      <input name="label" value="${esc(task.label || '')}" maxlength="32" placeholder="${esc(
        task.displayName,
      )}">
    </label>
    ${
      task.requires.length
        ? accountPicker(credential) +
          credentialHelperBlock(task, isWindows) +
          (credential?.fields ?? []).map(credentialField).join('')
        : ''
    }
    <button type="submit" class="primary">保存</button>
  </form>
  ${
    task.requires.length
      ? `<p class="hint">账号在「<a href="/credentials">账号</a>」页统一管理：同一个账号可以被多个任务共用，
         换 token 只改一处。这里填的凭据<b>加密后存在本站</b>，
         <b>站点管理员在技术上可以解密</b>，请不要填写你在别处复用的重要密码。</p>`
      : '<p class="hint">这个模板不需要账号密码。</p>'
  }
</section>`;
}

/* ─────────────────── 账号页（独立实体） ─────────────────── */

/**
 * 一个账号一行：名字、缺不缺字段、被谁引用，展开后改名与改字段。
 *
 * 「缺哪个字段」按**组的字段并集**算，不是按某一个模板的 requires：
 * 账号是站点级的，签到与活跃的字段可能不同，缺哪个都要说清楚。
 */
function accountRow(a, group, refs) {
  const fields = group?.fields ?? a.fields ?? [];
  const missing = fields.filter((k) => !(a.fields ?? []).includes(k));
  const used = refs.length
    ? `被 ${refs.length} 个任务引用：${refs.map((r) => r.label).join('、')}`
    : '还没有任务引用它';
  return `<div class="row account-row">
      <span class="row-main">${esc(a.label)}</span>
      <span class="badges">${
        missing.length
          ? `<span class="badge badge-off">缺 ${esc(missing.join('、'))}</span>`
          : '<span class="badge badge-ok">已配置</span>'
      }</span>
      <span class="row-sub">${esc(used)}</span>
      <span class="row-actions account-actions">
        <details class="account-edit">
          <summary class="btn-link btn-sm">修改</summary>
          <form class="inline-form" data-action="update-credential" data-credential="${esc(a.id)}">
            <label class="field">
              <span class="field-label">账号名</span>
              <input name="label" value="${esc(a.label)}" maxlength="32">
            </label>
            ${fields.map((k) => credentialField({ key: k, set: (a.fields ?? []).includes(k) })).join('')}
            <button type="submit" class="primary btn-sm">保存</button>
          </form>
        </details>
        <button type="button" class="link-danger" data-action="delete-credential" data-credential="${esc(
          a.id,
        )}">删除</button>
      </span>
    </div>`;
}

/**
 * 账号页：独立管理「站点账号」，任务只引用。
 *
 * 为什么不把这张表单塞进任务页：同一个 WorkBuddy 账号被签到与活跃同时引用，
 * 挂在某一个任务下就变成「改一处另一处还是旧 token」——那正是要消灭的问题。
 *
 * 新建表单按站点切换字段块（服务端一次渲染全部，前端只切显示/禁用）：
 * 切走的那块 input 会被 disabled，否则 FormData 会把几个组的同名字段一起提交上来。
 */
export function pageCredentials({ groups = [], accounts = [], refs = new Map() }) {
  const groupOf = new Map(groups.map((g) => [g.group, g]));

  const creator = groups.length
    ? `<section class="card">
  <h2>新建账号</h2>
  <form class="inline-form credential-form" data-action="create-credential">
    <label class="field">
      <span class="field-label">站点</span>
      <select name="group" data-action="pick-group">
        ${groups
          .map((g) => `<option value="${esc(g.group)}">${esc(g.label)}</option>`)
          .join('')}
      </select>
    </label>
    <label class="field">
      <span class="field-label">账号名</span>
      <input name="label" maxlength="32" placeholder="例如：小号A">
    </label>
    ${groups
      .map(
        (g, i) => `<div class="group-fields" data-for="${esc(g.group)}"${i ? ' hidden' : ''}>
      ${g.fields
        .map((k) => credentialField({ key: k, set: false, disabled: i > 0 }))
        .join('')}
    </div>`,
      )
      .join('')}
    <button type="submit" class="primary">新建账号</button>
  </form>
  <p class="hint">一个账号 = 一个站点的登录信息。同一个账号可以被多个任务共用，
    换 token 只改这里一处。凭据<b>加密后存在本站</b>，<b>站点管理员在技术上可以解密</b>，
    请不要填写你在别处复用的重要密码。</p>
</section>`
    : '<section class="card"><p class="empty">还没有需要账号的模板。</p></section>';

  const byGroup = new Map();
  for (const a of accounts) {
    if (!byGroup.has(a.groupName)) byGroup.set(a.groupName, []);
    byGroup.get(a.groupName).push(a);
  }

  const rows = byGroup.size
    ? [...byGroup.entries()]
        .map(([group, items]) => {
          const g = groupOf.get(group);
          // 标题只回答「哪个站点」（组 label：模板声明的站点名优先），
          // 「哪几个任务共用它」是解释，放到下面一行，不该抢标题的位置
          const names = g?.names ?? [];
          const sub = names.length > 1
            ? `<p class="hint">${esc(names.join(' / '))} 共用这个账号</p>`
            : '';
          return `<section class="card">
  <h2>${esc(g?.label ?? group)} <span class="count">${items.length}</span></h2>
  ${sub}
  ${items.map((a) => accountRow(a, g, refs.get(a.id) ?? [])).join('')}
</section>`;
        })
        .join('')
    : `<section class="card">
  <h2>还没有账号 <span class="count">0</span></h2>
  <p class="empty">在上面建一个，任务页就能选它。</p>
</section>`;

  return creator + rows;
}

/* ─────────────────── 管理（admin） ─────────────────── */

/**
 * 账号行，只给账号管理页用。
 *
 * 停用与删除都对自己不渲染：停用自己等于把自己锁在门外，删除自己会让请求
 * 在半途把自己的会话注销掉——服务端各拦一道，这里直接不给按钮，
 * 免得「点了才报错」。备注是例外：给自己写备注不会锁住任何人，所以自己那行也能改。
 *
 * 备注显示成「名字 · 备注」，点一下就地变成输入框（前端只换控件，保存走
 * PATCH /api/users/:id）。没写备注时占位文字是「＋备注」而不是留空，
 * 否则管理员看不出这里可以点。
 */
function adminUserRow(u, { currentUserId = null, canDelete = false } = {}) {
  const actions =
    u.id === currentUserId
      ? ''
      : `<span class="invite-actions">
        <button type="button" class="link-btn" data-action="toggle-user" data-user="${u.id}" data-status="${esc(
          u.status,
        )}">${u.status === 'active' ? '停用' : '启用'}</button>
        ${
          canDelete
            ? `<button type="button" class="link-danger" data-action="delete-user" data-user="${u.id}">删除</button>`
            : ''
        }
      </span>`;
  const note = String(u.note ?? '');
  return `<div class="user-row">
        <span class="row-main${note ? ' has-note' : ''}"><span class="user-name">${esc(u.username)}</span><button
          type="button"
          class="user-note${note ? '' : ' is-empty'}"
          data-action="edit-user-note"
          data-user="${u.id}"
          data-note="${esc(note)}"
          title="${note ? `${esc(note)}（点击修改）` : '点击添加备注'}"
        >${esc(note || '＋备注')}</button></span>
        <span class="badges">
          <span class="badge badge-${u.role === 'admin' ? 'ok' : 'off'}">${esc(
            u.role === 'admin' ? '管理员' : '普通',
          )}</span>
          <span class="badge badge-${u.status === 'active' ? 'ok' : 'bad'}">${esc(
            u.status === 'active' ? '正常' : '已停用',
          )}</span>
        </span>
        <span class="row-sub">最近登录 ${
          u.lastLoginAt
            ? esc(new Date(u.lastLoginAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }))
            : '从未'
        }</span>
        ${actions}
      </div>`;
}

/** 邀请状态的展示口径：竖条颜色、徽章色调、「算不算已失效」都从这一张表出 */
const INVITE_STATE = {
  unused: { tone: 'ok', dead: false },
  partial: { tone: 'wait', dead: false },
  used: { tone: 'off', dead: true },
  expired: { tone: 'off', dead: true },
  revoked: { tone: 'off', dead: true },
};

/**
 * 邀请记录的日期只到「月-日」（北京时间）。
 * 一行小字里挤着三条信息，年份和时分都是噪音——这些码最长也就活一年。
 */
const MD = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  timeZone: 'Asia/Shanghai',
});

function monthDay(ts) {
  if (!ts) return '—';
  const parts = MD.formatToParts(new Date(ts));
  const pick = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return `${pick('month').padStart(2, '0')}-${pick('day').padStart(2, '0')}`;
}

/** 「10-18 创建 · 10-25 过期 · 已用 0/1」：扫一眼就知道这条还能不能用 */
function inviteMeta({ createdAt, expiresAt, usedCount = 0, maxUses = 1 } = {}) {
  return [
    `${monthDay(createdAt)} 创建`,
    expiresAt ? `${monthDay(expiresAt)} 过期` : '长期有效',
    `已用 ${usedCount}/${maxUses}`,
  ].join(' · ');
}

/**
 * 一行邀请码。列表由服务端渲染，但「生成后不刷新页面、直接把新行插到最上面」
 * 也需要在前端造出同样结构的 DOM —— 两边各写一遍结构迟早会走样，
 * 所以页面里再带一个由本函数渲染的空壳 <template>，前端克隆它、只填内容。
 *
 * 链接不铺在页面上：那串 URL 又长又没人读，占掉的视觉重量反而盖过了备注，
 * 真要用的时候点「复制链接」即可（URL 在按钮的 data-url 上）。
 */
function inviteRowHtml({
  note = '',
  label = '未使用',
  url = '',
  code = '',
  state = 'unused',
  meta = '',
  canRevoke = true,
}) {
  const s = INVITE_STATE[state] ?? INVITE_STATE.used;
  return `<div class="invite-row is-${esc(state)}${s.dead ? ' is-dead' : ''}">
      <span class="invite-name${note ? '' : ' is-empty'}">${esc(note || '（无备注）')}</span>
      <span class="invite-meta">${esc(meta)}</span>
      <span class="badges"><span class="badge badge-${s.tone}">${esc(label)}</span></span>
      <span class="invite-actions">
        <button type="button" class="link-btn" data-action="copy-invite" data-url="${esc(url)}">复制链接</button>
        ${
          canRevoke
            ? `<button type="button" class="link-danger" data-action="revoke-invite" data-code="${esc(code)}">撤销</button>`
            : ''
        }
      </span>
    </div>`;
}

/** 给前端克隆用的空壳。刚生成的码必然是「未使用 + 可撤销」，徽章不用改 */
function inviteRowTemplate() {
  return `<template id="invite-row-tpl">${inviteRowHtml({})}</template>`;
}

/** 管理首页：跨用户的只读统计 + 各管理功能的入口 */
export function pageAdmin({ users = [], subs = {}, today = {} }) {
  return `
<section class="grid">
  <div class="stat"><b>${users.length}</b><span>账号</span></div>
  <div class="stat"><b>${subs.enabled ?? 0}</b><span>启动中的任务</span></div>
  <div class="stat stat-ok"><b>${today.success ?? 0}</b><span>今日成功</span></div>
  <div class="stat stat-bad"><b>${today.failed ?? 0}</b><span>今日失败</span></div>
</section>

<section class="card">
  <h2>账号</h2>
  <a class="row" href="/admin/users">
    <span class="row-main">管理账号</span>
    <span class="row-sub">停用 / 启用、删除，以及邀请码</span>
  </a>
</section>`;
}

/**
 * 账号管理（admin）：停用 / 启用、删除 + 邀请码。与设置页分开，设置页只放个人偏好。
 *
 * 这里不提供「新建账号」：账号一律由本人凭邀请链接在 /register 自建，
 * 管理员不再代填别人的密码——代填的初始密码要么得另外转告（多一次泄露面），
 * 要么就永远停在那个弱密码上。管理员仍然能改角色、停用、删除。
 */
export function pageAdminUsers({
  users = [],
  canDelete = false,
  /** null = 未启用邀请码（此时整块不渲染） */
  invites = null,
  baseUrl = '',
  currentUserId = null,
}) {
  const list = users
    .map((u) => adminUserRow(u, { currentUserId: currentUserId, canDelete: canDelete }))
    .join('');

  return `
<section class="card">
  <h2>账号</h2>
  ${list}
  <p class="hint">停用只拒绝登录、不再参与调度，任务与历史都留着，随时可以启用；删除会连同他的任务、凭据和执行历史一起清掉，不可恢复。</p>
  <p class="hint">新账号由本人凭邀请链接注册，这里不代建。</p>
</section>
${
  invites
    ? `
<section class="card">
  <h2>邀请码</h2>
  <p class="sub">新用户只能凭邀请链接注册。默认单次使用、7 天过期，随时可撤销。</p>
  <div class="invite-create">
    <h3>新建邀请</h3>
    <form class="inline-form invite-form" data-action="create-invite">
      <label class="invite-note">备注（给谁的，备查）<input name="note" maxlength="60" placeholder="例如：给小明"></label>
      <label class="invite-num">有效期（天）<input type="number" name="expiresInDays" value="7" min="0" step="1"></label>
      <label class="invite-num">可用次数<input type="number" name="maxUses" value="1" min="1" step="1"></label>
      <button type="submit" class="primary">生成邀请链接</button>
    </form>
    <p class="hint">有效期天数填 0 表示长期有效；可用次数默认 1，只能注册一个账号。</p>
  </div>
  <div class="invite-history">
    <h3>邀请记录 <span class="count">${invites.length}</span></h3>
    <div class="invites" data-invite-list>
    ${
      invites.length
        ? invites
            .map((i) => {
              const url = `${baseUrl}/register?code=${encodeURIComponent(i.code)}`;
              const label = {
                unused: '未使用',
                partial: `已用 ${i.usedCount}/${i.maxUses}`,
                used: '已用完',
                expired: '已过期',
                revoked: '已撤销',
              }[i.state];
              return inviteRowHtml({
                note: i.note,
                label: label,
                url: url,
                code: i.code,
                state: i.state,
                meta: inviteMeta(i),
                canRevoke: i.state === 'unused' || i.state === 'partial',
              });
            })
            .join('')
        : '<p class="empty">还没有生成过邀请码</p>'
    }
    </div>
  </div>
  ${inviteRowTemplate()}
</section>`
    : ''
}`;
}

/* ─────────────────── 设置（右上角弹层的内容） ─────────────────── */

/**
 * 右上角弹层的内容：我是谁 + 外观 + 系统信息（折叠）+ 退出。
 *
 * 只放个人偏好与只读信息。这里不再放「管理」入口：管理员导航里已经有
 * 「管理」页（/admin），两处入口重复，且这是个人弹层，不该掺平台级操作。
 *
 * 系统信息默认折叠，而且只留三项：版本、运行时长、任务模板。
 * 它们回答的是同一个问题——「我刚刚那次部署生效了吗」（是不是刚提交的那版、
 * 是不是刚重启过、tasks/ 里的文件有没有被加载）。版本显示的是 commit 时间
 * （北京时间，形如 2026-10-15 20:19）而不是短 sha —— 后者只有对着 Git 才认得出。
 * 折叠是因为换主题是高频动作，
 * 看这些一年也没几次，平铺会让弹层在手机上顶到屏幕顶端。
 *
 * 被删掉的三项各有各的毛病：数据目录与数据库文件名只有 SSH 到机器上才用得上，
 * 放在网页里既没人看，又向普通用户透了服务器路径；「调度器」原本是写死的
 * 「运行中」——scheduler 没有暴露启停状态，那行字在调度真停了的时候会反向误导排查。
 * 与其显示一个假状态，不如不显示。
 *
 * 代价要说清楚：这块内容只在 JS 可用时打不开——按钮没有 href 可去。
 * 主题切换本来也依赖 JS，所以这里不是能力退化，只是多了一层依赖。
 */
export function settingsPanel({ username = '', role = '', system }) {
  const initial = esc(String(username).slice(0, 1).toUpperCase());
  return `
<div class="panel-head">
  <span class="avatar avatar-lg">${initial}</span>
  <span class="panel-who">
    <strong>${esc(username)}</strong>
    <small>${role === 'admin' ? '管理员' : '普通用户'}</small>
  </span>
</div>

<div class="panel-block">
  <h3>外观</h3>
  <div class="segmented" data-theme-picker>
    <button type="button" data-theme-value="system" class="active">跟随系统</button>
    <button type="button" data-theme-value="light">浅色</button>
    <button type="button" data-theme-value="dark">深色</button>
  </div>
  <p class="hint">默认跟随系统深浅色；选择后会记住，下次打开仍然生效。</p>
</div>

<details class="panel-fold">
  <summary>系统信息</summary>
  <dl class="kv">
    <dt>版本</dt><dd class="mono">${esc(system.version)}</dd>
    <dt>运行时长</dt><dd>${esc(system.uptime)}</dd>
    <dt>任务模板</dt><dd>${system.taskCount}</dd>
  </dl>
</details>

<form class="panel-logout" method="post" action="/logout">
  <button type="submit" class="link-btn">退出登录</button>
</form>`;
}
