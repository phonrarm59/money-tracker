'use strict';

const S = {
  view: 'home',
  cycle: null,
  settings: null,
  listTxs: [],
  renderToken: 0,
};

const $ = (sel, root = document) => root.querySelector(sel);
const VIEWS = ['home', 'list', 'mood', 'budget', 'settings'];

// ---------- data helpers ----------

// Budget for a cycle; when a cycle has none of its own it carries the most recent earlier one.
async function getBudget(key) {
  const all = await DB.getAll('budgets');
  const own = all.find(b => b.cycle === key);
  if (own) return { ...own, inherited: null };
  const prev = all.filter(b => b.cycle < key).sort((a, b) => (a.cycle < b.cycle ? 1 : -1))[0];
  if (prev) return { cycle: key, total: prev.total, cats: prev.cats, inherited: prev.cycle };
  return { cycle: key, total: null, cats: {}, inherited: null };
}

// Budgets saved before 1.3 may only have per-category amounts; their sum then counts as the total.
function budgetTotal(b) {
  if (b.total != null) return b.total;
  const s = Object.values(b.cats || {}).reduce((sum, v) => sum + (v || 0), 0);
  return s > 0 ? s : null;
}

// Income, spending and what is left of a cycle, as the home card counts them:
// left = budget + income - spent (null when no budget is set)
async function cycleTotals(c) {
  const [txs, b] = await Promise.all([DB.range(c.start, c.end), getBudget(c.key)]);
  let spent = 0, income = 0;
  for (const t of txs) {
    if (t.type === 'income') income += t.amount;
    else spent += t.amount;
  }
  const budget = budgetTotal(b);
  return { txs, spent, income, budget, left: budget == null ? null : budget + income - spent };
}

function txLabel(t) {
  return t.note || (t.type === 'income' ? 'รายรับ' : 'รายจ่าย');
}

function status(pct) {
  if (pct > 1) return { cls: 'crit', icon: Icon('close'), text: 'เกินงบ' };
  if (pct >= 0.8) return { cls: 'warn', icon: '!', text: 'ใกล้เต็มงบ' };
  return { cls: 'good', icon: Icon('check'), text: 'อยู่ในงบ' };
}

function badge(st) {
  return `<span class="badge ${st.cls}"><span class="badge-icon" aria-hidden="true">${st.icon}</span>${st.text}</span>`;
}

function meter(pct, st) {
  return `<div class="meter ${st.cls}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct * 100)}"><div class="meter-fill" style="width:${Math.min(pct, 1) * 100}%"></div></div>`;
}

function isCurrentCycle(c) {
  return c.key === Cycle.cycleFor(Date.now()).key;
}

// ---------- rendering ----------

const TABS = [
  ['home', 'home', 'หน้าหลัก'],
  ['list', 'list', 'รายการ'],
  ['mood', 'smile', 'อารมณ์'],
  ['budget', 'target', 'งบ'],
  ['settings', 'sliders', 'ตั้งค่า'],
];

function renderTabs() {
  $('#tabs').innerHTML = TABS.map(([view, icon, label]) =>
    `<a href="#${view}" data-view="${view}">${Icon(icon, 'ti')}<span>${label}</span></a>`).join('');
  $('#fab').innerHTML = Icon('plus');
}

function renderHeader() {
  const top = $('#top');
  if (S.view === 'settings') {
    top.innerHTML = `<h1 class="page-title">${Icon('sliders')} ตั้งค่า</h1>`;
    return;
  }
  const c = S.cycle;
  top.innerHTML = `
    <div class="cycle-nav">
      <button class="icon-btn" data-act="prev" aria-label="รอบก่อนหน้า">${Icon('left')}</button>
      <div class="cycle-title">
        <div class="cycle-name">${Icon('calendar')} รอบ${U.esc(c.label)}</div>
        <div class="cycle-range">${U.fmtDT(c.start)} – ${U.fmtDT(c.end - 60000)}</div>
      </div>
      <button class="icon-btn" data-act="next" aria-label="รอบถัดไป">${Icon('right')}</button>
    </div>
    ${isCurrentCycle(c) ? '' : '<div class="center"><button class="pill" data-act="today">กลับไปรอบปัจจุบัน</button></div>'}`;
}

async function render() {
  const token = ++S.renderToken;
  renderHeader();
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.view === S.view));
  $('#fab').hidden = S.view === 'settings' || S.view === 'mood';
  const html = await ({ home: viewHome, list: viewList, mood: viewMood, budget: viewBudget, settings: viewSettings })[S.view]();
  if (token !== S.renderToken) return; // a newer render started meanwhile
  $('#view').innerHTML = html;
  afterRender();
}

function afterRender() {
  const stage = $('#mood-stage');
  if (stage) Mood.mount(stage, S.mood);
  else if (typeof Mood !== 'undefined') Mood.unmount();
  const chart = $('#daily-wrap');
  if (chart && S.daily) Charts.bindDaily(chart, S.daily.buckets, S.daily.geom);
  const search = $('#search');
  if (search) {
    search.addEventListener('input', () => {
      $('#list-body').innerHTML = listBody(S.listTxs, search.value);
    });
  }
}

// ---------- home ----------

const CHART_DAYS = [7, 30, 90];
function chartDays() {
  const n = Number(localStorage.getItem('chartDays'));
  return CHART_DAYS.includes(n) ? n : 7;
}

async function viewHome() {
  const c = S.cycle;
  const now = Date.now();
  const [{ txs, spent, income, budget }, txCount] = await Promise.all([cycleTotals(c), DB.count('transactions')]);

  const daysTotal = Math.round((c.end - c.start) / DAY);
  const phase = now < c.start ? 'future' : now >= c.end ? 'past' : 'now';
  const daysLeft = phase === 'past' ? 0 : phase === 'future' ? daysTotal : Math.ceil((c.end - now) / DAY);

  let html = cloudBanner() + slipBanner() + backupBanner(txCount);
  html += heroCard({ budget, spent, income, daysLeft, daysTotal, phase });

  const net = income - spent;
  html += `<section class="stats">
    <div class="stat"><div class="stat-head"><span class="stat-ico in">${Icon('wallet')}</span><span class="stat-label">รายรับ</span></div><div class="stat-value income">${U.baht(income)}</div></div>
    <div class="stat"><div class="stat-head"><span class="stat-ico out">${Icon('swap')}</span><span class="stat-label">รายจ่าย</span></div><div class="stat-value expense">${U.baht(spent)}</div></div>
    <div class="stat"><div class="stat-head"><span class="stat-ico">${Icon('scale')}</span><span class="stat-label">รับ − จ่าย</span></div><div class="stat-value ${net < 0 ? 'neg' : ''}">${U.baht(net)}</div></div>
  </section>`;

  // Latest entries, tap to fix the amount
  if (txs.length) {
    const latest = [...txs].sort((x, y) => y.date - x.date).slice(0, 5);
    html += `<section class="card recent">
      <div class="card-head"><h2>${Icon('history', 'h-ico')} รายการล่าสุด</h2><a class="more" href="#list">ดูทั้งหมด ${Icon('right')}</a></div>
      <p class="muted small">แตะรายการเพื่อแก้ยอดเงินหรือลบ</p>
      <ul class="tx-list">${latest.map(t => txRow(t, true)).join('')}</ul>
    </section>`;
  }

  html += await dailyCard(c, { now, phase, budget, daysTotal });

  if (!txs.length) {
    html += `<section class="empty"><div class="empty-icon">${Icon('receipt')}</div><p>ยังไม่มีรายการในรอบนี้</p><p class="muted">กดปุ่ม <b>+</b> ด้านล่างเพื่อเริ่มบันทึก</p></section>`;
  }
  return html;
}

// Spending per day for the last 7/30/90 days, ending today (or the last day of the cycle on screen).
// A day starts at the pay time, like the cycle does.
async function dailyCard(c, { now, phase, budget, daysTotal }) {
  S.daily = null;
  const n = chartDays();
  const lastMoment = phase === 'future' ? c.start : Math.min(now, c.end - 1);
  const lastStart = c.start + Math.floor((lastMoment - c.start) / DAY) * DAY;
  const from = lastStart - (n - 1) * DAY;
  const buckets = Array.from({ length: n }, (_, i) => ({ start: from + i * DAY, value: 0 }));
  let total = 0;
  for (const t of await DB.range(from, lastStart + DAY)) {
    if (t.type !== 'expense') continue;
    buckets[Math.floor((t.date - from) / DAY)].value += t.amount;
    total += t.amount;
  }

  const seg = `<div class="chip-seg" role="group" aria-label="ช่วงเวลา">${CHART_DAYS.map(d =>
    `<button type="button" data-act="chart-days" data-days="${d}" class="${d === n ? 'on' : ''}" aria-pressed="${d === n}">${d} วัน</button>`).join('')}</div>`;
  let body;
  if (total > 0) {
    const width = $('#view').clientWidth - 64;
    const today = phase === 'now' ? n - 1 : -1;
    const { svg, geom } = Charts.daily(buckets, { width, ref: budget ? budget / daysTotal : null, today });
    S.daily = { buckets, geom };
    body = `<p class="muted small">รวม ${U.baht(total)} · เฉลี่ย ${U.baht(Math.round(total / n / 100) * 100)}/วัน · แตะแท่งเพื่อดูยอดของวันนั้น</p>
      <div id="daily-wrap" class="chart-wrap">${svg}<div class="tip" hidden></div></div>`;
  } else {
    body = `<p class="muted small chart-empty">ยังไม่มีรายจ่ายใน ${n} วันนี้</p>`;
  }
  return `<section class="card daily-card">
    <div class="card-head wrap"><h2>${Icon('bars', 'h-ico')} ใช้จ่ายรายวัน</h2>${seg}</div>
    ${body}
    <p class="muted small">1 วันนับตั้งแต่ ${U.pad(S.settings.payHour)}:${U.pad(S.settings.payMinute)} น.</p>
  </section>`;
}

// Money received during the cycle adds to what is left to spend: available = budget + income - spent.
function heroCard({ budget, spent, income, daysLeft, daysTotal, phase }) {
  const deco = `<svg class="hero-deco" viewBox="0 0 100 100" aria-hidden="true"><path d="M14 86 86 14M48 14h38v38"/></svg>`;
  if (budget == null) {
    return `<section class="card hero">${deco}
      <div class="hero-top"><span class="hero-icon">${Icon('wallet')}</span>
        <div><div class="hero-label">ใช้ไปแล้วในรอบนี้</div><div class="hero-num">${U.baht(spent)}</div></div></div>
      <p class="hero-sub">ยังไม่ได้ตั้งงบประมาณ ตั้งงบเพื่อดูว่าเหลือใช้ได้วันละเท่าไร</p>
      <a class="btn light" href="#budget">ตั้งงบประมาณ</a>
    </section>`;
  }
  const available = budget + income;
  const remaining = available - spent;
  const pct = available > 0 ? spent / available : (spent > 0 ? Infinity : 0);
  const st = status(pct);
  const perDay = daysLeft > 0 && remaining > 0 ? Math.floor(remaining / daysLeft / 100) * 100 : 0;
  const label = remaining < 0 ? 'เกินงบไปแล้ว' : phase === 'past' ? 'เหลือจากงบ' : 'ใช้ได้อีก';

  let foot;
  if (phase === 'now') {
    foot = remaining > 0
      ? `เหลือ <b>${daysLeft}</b> วัน · ใช้ได้วันละ <b class="big">${U.baht(perDay)}</b>`
      : `อีก <b>${daysLeft}</b> วันเงินเดือนออก`;
  } else if (phase === 'future') {
    foot = `ยังไม่ถึงรอบนี้ · งบเฉลี่ยวันละ ${U.baht(Math.floor(budget / daysTotal / 100) * 100)}`;
  } else {
    foot = 'รอบนี้จบแล้ว';
  }

  return `<section class="card hero">${deco}
    <div class="hero-badge">${badge(st)}</div>
    <div class="hero-top"><span class="hero-icon">${Icon('wallet')}</span>
      <div><div class="hero-label">${label}</div><div class="hero-num ${remaining < 0 ? 'over' : ''}">${U.baht(Math.abs(remaining))}</div></div></div>
    ${meter(pct, st)}
    <div class="row-between hero-sub"><span>ใช้ไป ${U.baht(spent)} จาก${income > 0 ? `งบ ${U.baht(budget)} + รายรับ ${U.baht(income)}` : ` ${U.baht(budget)}`}</span><span class="nums">${Number.isFinite(pct) ? U.pct(pct) : '–'}</span></div>
    <div class="hero-foot">${Icon('clock')}<span>${foot}</span></div>
  </section>`;
}

function banner(icon, html, attrs, cls = '') {
  return `<a class="banner${cls ? ` ${cls}` : ''}" ${attrs}><span class="banner-ico">${Icon(icon)}</span><span class="banner-text">${html}</span>${Icon('right', 'chev')}</a>`;
}

function backupBanner(txCount) {
  if (!txCount) return '';
  // A file backup or a cloud backup both count
  const last = Math.max(S.settings.lastBackup || 0, Cloud.lastAt() || 0) || null;
  const days = last ? Math.floor((Date.now() - last) / DAY) : null;
  if (days != null && days < 30) return '';
  return banner('megaphone', `<b>${days == null ? 'ยังไม่เคยสำรองข้อมูล' : `ไม่ได้สำรองข้อมูลมา ${days} วัน`}</b> — ข้อมูลอยู่ในเครื่องนี้เท่านั้น แตะเพื่อสำรอง`, 'href="#settings"');
}

// ---------- mood (the 3D man in js/mood.js) ----------

// By the money left this cycle, in baht: the first row whose min it reaches
const MOODS = [
  { key: 'ecstatic', min: 10000, emoji: '🤩' },
  { key: 'happy', min: 6000, emoji: '😄' },
  { key: 'neutral', min: 3000, emoji: '🙂' },
  { key: 'sad', min: 1000, emoji: '😟' },
  { key: 'miserable', min: -Infinity, emoji: '😭' },
];

const MOOD_NAMES = { ecstatic: '🤩 เหลือ 10,000 ขึ้นไป', happy: '😄 เหลือ 6,000–9,999', neutral: '🙂 เหลือ 3,000–5,999', sad: '😟 เหลือ 1,000–2,999', miserable: '😭 เหลือต่ำกว่า 1,000' };

function moodFor(left) {
  return MOODS.find(m => left / 100 >= m.min);
}

// Settings: the app's look, a theme plus a light/dark tone. Kept in localStorage so index.html can set both
// before the page draws (keep its script in step with applyLook).
const THEMES = [
  { key: 'fighter', name: 'นักสู้', colors: ['#f97316', '#1d4ed8', '#facc15'], bar: { light: '#fff7ed', dark: '#0a0f1f' } },
  { key: 'classic', name: 'แดงขาว', colors: ['#dc2626', '#ffffff', '#1f1a1a'], bar: { light: '#f7f4f4', dark: '#121014' } },
];
const TONES = [['light', 'สว่าง'], ['dark', 'มืด'], ['auto', 'ตามเครื่อง']];
const darkQuery = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function currentTheme() {
  return document.documentElement.dataset.theme === 'classic' ? 'classic' : 'fighter';
}
function applyLook() {
  const theme = THEMES.find(x => x.key === readPref('theme', 'fighter')) || THEMES[0];
  const pref = readPref('tone', 'light');
  const tone = pref === 'auto' ? (darkQuery && darkQuery.matches ? 'dark' : 'light') : pref;
  const root = document.documentElement;
  root.dataset.theme = theme.key;
  root.dataset.tone = tone === 'dark' ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme.bar[root.dataset.tone];
  Mood.restyle();
}
// "ตามเครื่อง" follows the phone switching between light and dark
if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', () => { if (readPref('tone', 'light') === 'auto') applyLook(); });

function themeCard() {
  const cur = currentTheme();
  const tone = readPref('tone', 'light');
  return `<section class="card">
    <h2>${Icon('smile', 'h-ico')} ธีม</h2>
    <div class="theme-pick">${THEMES.map(t => `<button type="button" data-act="theme" data-theme-key="${t.key}" class="${t.key === cur ? 'on' : ''}" aria-pressed="${t.key === cur}">
      <span class="theme-swatch">${t.colors.map(c => `<i style="background:${c}"></i>`).join('')}</span>${t.name}</button>`).join('')}</div>
    <div class="tone-pick" role="group" aria-label="โทนสี">${TONES.map(([k, name]) =>
      `<button type="button" data-act="tone" data-tone-key="${k}" class="${k === tone ? 'on' : ''}" aria-pressed="${k === tone}">${name}</button>`).join('')}</div>
  </section>`;
}
function savePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode: this visit only */ }
}
function setTheme(key) {
  savePref('theme', THEMES.some(x => x.key === key) ? key : 'fighter');
  applyLook();
  render();
}
function setTone(key) {
  savePref('tone', TONES.some(([k]) => k === key) ? key : 'light');
  applyLook();
  render();
}

// Settings: use your own 3D model (.glb) instead of the built-in man; it stays on this device only
async function characterCard() {
  const m = await Mood.modelInfo().catch(() => null);
  const head = `<h2>${Icon('smile', 'h-ico')} ตัวละครในแท็บอารมณ์</h2>`;
  const input = '<input id="char-file" type="file" hidden>';
  if (!m) {
    return `<section class="card">${head}
      <p class="muted small">ตอนนี้ใช้ตัวการ์ตูนถือมือถือ เลือกไฟล์โมเดล 3 มิติ (.glb) จากเครื่องมาใช้แทนได้ ไฟล์เก็บไว้ในเครื่องนี้เท่านั้น ไม่ขึ้นเว็บและไม่อยู่ในข้อมูลสำรอง</p>
      <button class="btn block" data-act="char-pick">เลือกไฟล์ .glb</button>${input}
    </section>`;
  }
  const options = sel => (m.posable ? `<option value="${Mood.POSE}" ${sel === Mood.POSE ? 'selected' : ''}>ท่าที่แอปทำให้</option>` : '')
    + `<option value="-1" ${sel === -1 ? 'selected' : ''}>ยืนนิ่ง</option>` + m.clips.map((c, i) =>
    `<option value="${i}" ${i === sel ? 'selected' : ''}>ท่า ${i + 1} · ${U.esc(c.name || 'ไม่มีชื่อ')} (${c.duration.toFixed(1)} วิ)</option>`).join('');
  const stuck = await Mood.modelBlocked();
  return `<section class="card" id="char-card">${head}
    ${stuck ? `<p class="note">ครั้งก่อนเปิดโมเดลนี้แล้วแอปค้าง เลยใช้ตัวการ์ตูนเดิมแทนไปก่อน ลองใหม่ได้ ถ้ายังค้างอีก ให้กด "กลับไปใช้ตัวเดิม" หรือใช้ไฟล์ที่เล็กกว่านี้</p>
      <button class="btn block" data-act="char-retry">ลองเปิดโมเดลอีกครั้ง</button>` : ''}
    <p class="small">ใช้โมเดล <b>${U.esc(m.name)}</b> (${(m.size / 1048576).toFixed(1)} MB) เก็บไว้ในเครื่องนี้เท่านั้น</p>
    ${m.clips.length || m.posable
      ? `<p class="muted small">เลือกท่าที่จะเล่นตามเงินที่เหลือ${m.posable ? ' "ท่าที่แอปทำให้" คือท่าดีใจ/เศร้าที่แอปขยับโครงกระดูกให้เอง' : ''}</p>
        ${MOODS.map(x => `<label class="field"><span>${MOOD_NAMES[x.key]}</span><select data-char-mood="${x.key}">${options(m.map[x.key])}</select></label>`).join('')}`
      : '<p class="muted small">ไฟล์นี้ไม่มีท่าทางมาด้วย ตัวละครจะยืนนิ่ง</p>'}
    <div class="btn-row">
      <button class="btn" data-act="char-pick">เปลี่ยนไฟล์</button>
      <button class="btn danger" data-act="char-reset">กลับไปใช้ตัวเดิม</button>
    </div>${input}
  </section>`;
}

async function pickCharacter(file) {
  toast('กำลังเปิดโมเดล…');
  try {
    const m = await Mood.saveModel(file);
    toast(m.clips.length ? `ใช้ตัวละครใหม่แล้ว มี ${m.clips.length} ท่า` : 'ใช้ตัวละครใหม่แล้ว');
  } catch (err) {
    toast(err.message || 'เปิดโมเดลไม่ได้');
  }
  render();
}

async function resetCharacter() {
  if (!confirm('กลับไปใช้ตัวการ์ตูนเดิม? ไฟล์โมเดลจะถูกลบออกจากเครื่องนี้')) return;
  await Mood.clearModel();
  toast('กลับไปใช้ตัวเดิมแล้ว');
  render();
}

async function viewMood() {
  const { txs, spent, income, budget, left } = await cycleTotals(S.cycle);
  const m = left == null ? MOODS[2] : moodFor(left);
  const label = left == null ? 'ยังไม่ตั้งงบ' : left < 0 ? 'เกินงบไปแล้ว' : 'ใช้ได้อีก';
  const amount = left == null ? U.baht(spent) : U.baht(Math.abs(left));
  S.mood = { mood: m.key, emoji: m.emoji, label, amount };

  const sub = left == null
    ? `ใช้ไปแล้ว ${U.baht(spent)} · <a href="#budget">ตั้งงบ</a> เพื่อให้เขารู้ว่าเหลือเท่าไร`
    : `งบ ${U.baht(budget)}${income ? ` + รายรับ ${U.baht(income)}` : ''} − ใช้ไป ${U.baht(spent)}`;
  // The app opens here, so slips that wait for a decision show here too
  return slipBanner() + `<section class="mood-card">
      <div id="mood-stage" class="mood-stage">
        <div class="mood-loading muted small">กำลังโหลดตัวละคร…</div>
      </div>
      <div class="mood-balance">
        <div class="mood-balance-label">${label}</div>
        <div class="mood-balance-num ${left != null && left < 0 ? 'over' : ''}">${amount}</div>
        <div class="mood-balance-sub">${sub}</div>
      </div>
    </section>
    <div class="mood-history-head">
      <h2>${Icon('history', 'h-ico')} ประวัติรายการเงิน</h2>
      ${txs.length ? '<span class="muted small">แตะเพื่อแก้หรือลบ</span>' : ''}
    </div>
    ${listBody([...txs].sort((a, b) => b.date - a.date), '')}`;
}

// ---------- list ----------

async function viewList() {
  const c = S.cycle;
  S.listTxs = (await DB.range(c.start, c.end)).sort((a, b) => b.date - a.date);
  return `<div class="search-row"><input id="search" type="search" placeholder="ค้นหา รายละเอียด / จำนวนเงิน" autocomplete="off"></div>
    <p class="muted small list-hint">แตะรายการเพื่อแก้ยอดเงินหรือลบ</p>
    <div id="list-body">${listBody(S.listTxs, '')}</div>`;
}

function listBody(txs, q) {
  q = q.trim().toLowerCase();
  const shown = q ? txs.filter(t => `${txLabel(t)} ${t.amount / 100}`.toLowerCase().includes(q)) : txs;
  if (!shown.length) {
    return `<section class="empty"><div class="empty-icon">${Icon(q ? 'list' : 'receipt')}</div><p>${q ? 'ไม่พบรายการที่ค้นหา' : 'ยังไม่มีรายการในรอบนี้'}</p></section>`;
  }
  const groups = new Map();
  for (const t of shown) {
    const k = U.dayKey(t.date);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  let html = '';
  for (const items of groups.values()) {
    const dayExp = items.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
    html += `<section class="day">
      <div class="day-head"><span>${U.fmtDayHeader(items[0].date)}</span><span class="muted">${dayExp ? `จ่าย ${U.baht(dayExp)}` : ''}</span></div>
      <ul class="tx-list">${items.map(t => txRow(t)).join('')}</ul>
    </section>`;
  }
  return html;
}

function txRow(t, withDate = false) {
  const inc = t.type === 'income';
  const sub = [inc ? 'รายรับ' : 'รายจ่าย', t.source ? (t.fromNotice ? 'จากแจ้งเตือน' : 'จากสลิป') : ''].filter(Boolean).join(' · ');
  return `<li><button class="tx" data-act="edit-tx" data-id="${t.id}">
    <span class="tx-icon ${inc ? 'in' : 'out'}">${Icon(inc ? 'up' : 'down')}</span>
    <span class="tx-main"><span class="tx-cat">${U.esc(txLabel(t))}</span><span class="tx-note">${sub}</span></span>
    <span class="tx-right"><span class="tx-amt ${inc ? 'income' : 'expense'}">${inc ? '+' : '−'}${U.baht(t.amount)}</span><span class="tx-time">${withDate ? U.fmtDT(t.date) : U.fmtTime(t.date)}</span></span>
  </button></li>`;
}

// ---------- budget ----------

async function viewBudget() {
  const c = S.cycle;
  const prev = Cycle.shift(c, -1);
  const [b, prevTxs] = await Promise.all([getBudget(c.key), DB.range(prev.start, prev.end)]);
  const prevSpent = prevTxs.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0);

  return `<form id="budget-form" class="card" autocomplete="off">
    ${b.inherited ? `<p class="note">ใช้งบเดียวกับรอบ${U.esc(Cycle.labelForKey(b.inherited))} กดบันทึกถ้าต้องการปรับเฉพาะรอบนี้</p>` : ''}
    <label class="field">
      <span>งบใช้จ่ายทั้งรอบ</span>
      <input name="total" inputmode="decimal" placeholder="เว้นว่าง = ไม่ตั้งงบ" value="${U.amountInput(budgetTotal(b))}">
    </label>
    ${prevSpent ? `<p class="muted small">รอบ${U.esc(prev.label)} ใช้จ่ายไปทั้งหมด ${U.baht(prevSpent)}</p>` : ''}
    <button type="submit" class="btn primary block">บันทึกงบรอบ${U.esc(c.label)}</button>
    <p class="muted small center">งบนี้จะใช้ต่อในรอบถัดไปโดยอัตโนมัติจนกว่าจะแก้</p>
  </form>`;
}

async function saveBudget(form) {
  const total = form.total.value.trim() ? U.parseAmount(form.total.value) : null;
  if (Number.isNaN(total)) {
    form.total.classList.add('invalid');
    return toast('ตัวเลขไม่ถูกต้อง');
  }
  await DB.put('budgets', { cycle: S.cycle.key, total, cats: {} });
  toast(total ? 'บันทึกงบแล้ว' : 'ยกเลิกงบแล้ว');
  location.hash = '#home';
}

// ---------- settings ----------

async function viewSettings() {
  const s = S.settings;
  const cur = Cycle.cycleFor(Date.now());
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null;

  return `
  <form id="cycle-form" class="card">
    <h2>${Icon('calendar', 'h-ico')} รอบเดือน</h2>
    <div class="field-row">
      <label class="field"><span>วันที่เงินเดือนออก</span>
        <select name="payDay">${Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}" ${s.payDay === i + 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</select>
      </label>
      <label class="field"><span>เวลาเริ่มรอบ</span>
        <input name="payTime" type="time" value="${U.pad(s.payHour)}:${U.pad(s.payMinute)}">
      </label>
    </div>
    <p class="muted small">ถ้าเดือนไหนมีไม่ถึงวันที่เลือก รอบจะเริ่มวันสุดท้ายของเดือนนั้นแทน<br>รอบปัจจุบัน: ${U.fmtDT(cur.start)} – ${U.fmtDT(cur.end - 60000)}</p>
    <button type="submit" class="btn block">บันทึกรอบเดือน</button>
  </form>

  ${lineSettingsCard()}

  ${cloudCard()}

  ${await pinCard()}

  ${themeCard()}

  ${await characterCard()}

  <section class="card">
    <h2>${Icon('download', 'h-ico')} สำรองเป็นไฟล์</h2>
    <p class="muted small">ข้อมูลทั้งหมดเก็บอยู่ในเครื่องนี้เท่านั้น ถ้าล้างข้อมูลเบราว์เซอร์หรือเปลี่ยนเครื่อง ข้อมูลจะหาย ควรสำรองเป็นไฟล์ไว้ทุกเดือน (เช่น เก็บใน Google Drive หรือส่งเข้า LINE ตัวเอง)</p>
    <p class="small">สำรองล่าสุด: <b>${s.lastBackup ? U.esc(new Date(s.lastBackup).toLocaleString('th-TH')) : 'ยังไม่เคย'}</b></p>
    ${persisted === false ? '<p class="small muted">เคล็ดลับ: ติดตั้งแอปลงหน้าจอหลัก จะช่วยไม่ให้ระบบลบข้อมูลทิ้งเอง</p>' : ''}
    <div class="btn-row">
      <button class="btn primary" data-act="export">ส่งออกไฟล์สำรอง</button>
      <button class="btn" data-act="import">นำเข้าไฟล์สำรอง</button>
    </div>
    <input id="import-file" type="file" accept="application/json,.json" hidden>
  </section>

  <section class="card">
    <h2>${Icon('phone', 'h-ico')} ติดตั้งเป็นแอป</h2>
    <p class="small"><b>iPhone (Safari):</b> กดปุ่มแชร์ ⬆️ แล้วเลือก "เพิ่มไปยังหน้าจอโฮม"<br><b>Android (Chrome):</b> กดเมนู ⋮ แล้วเลือก "ติดตั้งแอป" หรือ "เพิ่มลงในหน้าจอหลัก"</p>
  </section>

  <section class="card">
    <h2>${Icon('trash', 'h-ico danger')} ล้างข้อมูล</h2>
    <p class="muted small">ลบรายรับรายจ่ายทั้งหมดให้ยอดกลับเป็น 0 การตั้งค่าสลิป รอบเดือน และงบยังอยู่เหมือนเดิม</p>
    <button class="btn danger block" data-act="clear-txs">ลบรายรับรายจ่ายทั้งหมด</button>
    <p class="muted small mt-16">ลบทุกอย่าง รวมการตั้งค่าสลิปและรหัสเชื่อมต่อ (ต้องกรอกใหม่)</p>
    <button class="btn danger block" data-act="wipe">ลบข้อมูลทั้งหมด</button>
  </section>
  <p class="muted small center">เวอร์ชัน 2.1</p>`;
}

async function saveCycleSettings(form) {
  const [h, m] = form.payTime.value.split(':').map(Number);
  const payDay = Number(form.payDay.value);
  await Promise.all([DB.setSetting('payDay', payDay), DB.setSetting('payHour', h || 0), DB.setSetting('payMinute', m || 0)]);
  await reloadSettings();
  S.cycle = Cycle.cycleFor(Date.now());
  toast('บันทึกรอบเดือนแล้ว');
  render();
}

async function reloadSettings() {
  S.settings = await DB.getSettings();
  Cycle.configure(S.settings);
}

async function exportBackup() {
  const data = await DB.exportAll();
  const name = `money-backup-${U.dayKey(Date.now())}.json`;
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  const mobile = matchMedia('(pointer: coarse)').matches;
  try {
    if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return; // user closed the share sheet
    throw e;
  }
  await DB.setSetting('lastBackup', Date.now());
  await reloadSettings();
  toast(`สำรองแล้ว: ${data.transactions.length} รายการ`);
  render();
}

async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    return toast('อ่านไฟล์ไม่ได้ ไฟล์อาจเสีย');
  }
  if (!data || data.app !== 'money' || !Array.isArray(data.transactions)) return toast('ไฟล์นี้ไม่ใช่ไฟล์สำรองของแอปนี้');
  const when = data.exportedAt ? new Date(data.exportedAt).toLocaleString('th-TH') : '-';
  if (!confirm(`นำเข้าไฟล์สำรอง (${data.transactions.length} รายการ, สำรองเมื่อ ${when})?\n\nข้อมูลที่มีอยู่ในเครื่องตอนนี้จะถูกแทนที่ทั้งหมด`)) return;
  try {
    await DB.importAll(data);
    await DB.migrateNoCategories();
  } catch (e) {
    return toast(e.message || 'นำเข้าไม่สำเร็จ');
  }
  await reloadSettings();
  S.cycle = Cycle.cycleFor(Date.now());
  toast('นำเข้าข้อมูลเรียบร้อย');
  location.hash = '#home';
  render();
}

async function clearTransactions() {
  const n = await DB.count('transactions');
  if (!n && !(S.settings.slipInbox || []).length) return toast('ไม่มีรายการให้ลบ');
  if (!confirm(`ลบรายรับรายจ่ายทั้งหมด ${n} รายการ และสลิปที่รอยืนยัน?

การตั้งค่า รอบเดือน และงบยังอยู่
ถ้ายังไม่ได้สำรองข้อมูล ให้กด "ยกเลิก" แล้วกด "ส่งออกไฟล์สำรอง" ก่อน`)) return;
  if (!confirm('ยืนยันอีกครั้ง: ลบแล้วกู้คืนไม่ได้ ถ้าไม่มีไฟล์สำรอง')) return;
  await DB.clearTransactions();
  await reloadSettings();
  S.cycle = Cycle.cycleFor(Date.now());
  toast(`ลบแล้ว ${n} รายการ`);
  location.hash = '#home';
  render();
}

async function wipeAll() {
  if (!confirm('ลบข้อมูลทั้งหมด (รายการ งบ และการตั้งค่า)?')) return;
  if (!confirm('ยืนยันอีกครั้ง: ลบแล้วกู้คืนไม่ได้ ถ้าไม่มีไฟล์สำรอง')) return;
  await DB.wipe();
  await Mood.clearModel().catch(() => {});
  await Lock.clearVideo();
  await DB.ensureSeed();
  await reloadSettings();
  S.cycle = Cycle.cycleFor(Date.now());
  toast('ลบข้อมูลแล้ว');
  location.hash = '#home';
  render();
}

// Forgot the PIN: everything on this device goes (the bot address and SYNC_KEY too, so whoever has the phone
// cannot pull the data back), then it can be restored from the cloud copy by entering them again.
async function forgotPin() {
  if (!confirm(`ลืม PIN?

ต้องลบข้อมูลทั้งหมดในเครื่องนี้ แล้วตั้งค่าใหม่
ถ้าเคยเปิดสำรองอัตโนมัติบนคลาวด์ไว้ กู้คืนได้ภายหลัง: ตั้งค่า → สลิปอัตโนมัติ → ใส่ที่อยู่เซิร์ฟเวอร์บอทและรหัส SYNC_KEY แล้วแอปจะถามว่าจะกู้ข้อมูลจากคลาวด์ไหม`)) return;
  if (!confirm('ยืนยันอีกครั้ง: ลบข้อมูลในเครื่องนี้ทั้งหมด')) return;
  await DB.wipe();
  await Mood.clearModel().catch(() => {});
  await Lock.clearVideo();
  Lock.clear();
  reloadApp();
}
// Separate so the test page can skip the reload
function reloadApp() {
  location.replace(location.pathname);
}

// Settings: the PIN
async function pinCard() {
  const on = Lock.isSet();
  const d = Lock.delay();
  const v = on ? await Lock.videoInfo().catch(() => null) : null;
  const bio = Lock.bioSet();
  const sup = on && !bio ? await Lock.bioSupport() : null;
  const bioPart = !on ? '' : bio
    ? `<p class="small mt-16">ปลดล็อกด้วย Face ID: <b>เปิดอยู่</b></p><button class="btn block" data-act="bio-off">ปิด Face ID</button>`
    : sup.api ? `<p class="small mt-16">ปลดล็อกด้วยการสแกนหน้าแทนการกด PIN (ยังใช้ PIN ได้เสมอ)</p>
        ${sup.platform === false ? '<p class="muted small">เครื่องแจ้งว่าไม่พบ Face ID สำหรับเว็บ แต่ iPhone บางรุ่นแจ้งแบบนี้ทั้งที่ใช้ได้ ลองกดดูได้</p>' : ''}
        <button class="btn primary block" data-act="bio-on">เปิด Face ID</button>`
    : '<p class="muted small mt-16">Face ID: เบราว์เซอร์นี้ไม่มีระบบ passkey (ต้องเปิดผ่าน https)</p>';
  const videoPart = `<div class="pin-video-set">
      <p class="small">พื้นหลังหน้า PIN: <b>${v ? U.esc(v.name) : 'สีตามธีม'}</b>${v ? ` <span class="muted">(${(v.size / 1048576).toFixed(1)} MB เก็บในเครื่องนี้เท่านั้น)</span>` : ''}</p>
      ${v && v.duration ? `<label class="field"><span>เล่นวนถึงวินาทีที่ <b id="pin-loop-val">${(v.loopEnd || v.duration).toFixed(1)}</b> จาก ${v.duration.toFixed(1)} (ตัดท้ายคลิปออก)</span>
        <input id="pin-loop" type="range" min="1" max="${v.duration.toFixed(1)}" step="0.5" value="${(v.loopEnd || v.duration).toFixed(1)}"></label>` : ''}
      <div class="btn-row">
        <button class="btn" data-act="pin-video">${v ? 'เปลี่ยนวิดีโอ' : 'ใช้วิดีโอเป็นพื้นหลัง'}</button>
        ${v ? '<button class="btn danger" data-act="pin-video-off">ลบวิดีโอ</button>' : ''}
      </div>
      <input id="pin-video-file" type="file" accept="video/*" hidden>
    </div>`;
  return `<section class="card" id="pin-card">
    <h2>${Icon('phone', 'h-ico')} รหัส PIN</h2>
    ${on ? `<p class="small">เปิดใช้อยู่ ถามรหัสทุกครั้งที่เปิดแอป และเมื่อออกไปแอปอื่นนานเกิน:</p>
      <div class="pin-delay seg" role="group" aria-label="ถามใหม่เมื่อออกไปนาน">${[[0, 'ทันที'], [60, '1 นาที'], [300, '5 นาที']].map(([s, name]) =>
        `<button type="button" data-act="pin-delay" data-s="${s}" class="${s === d ? 'on' : ''}" aria-pressed="${s === d}">${name}</button>`).join('')}</div>
      <div class="btn-row">
        <button class="btn" data-act="pin-change">เปลี่ยน PIN</button>
        <button class="btn danger" data-act="pin-off">ปิด PIN</button>
      </div>
      ${bioPart}
      ${videoPart}`
    : `<p class="muted small">ตั้งรหัส 6 หลัก แล้วแอปจะถามก่อนแสดงข้อมูลทุกครั้ง รหัสเก็บแบบเข้ารหัสไว้ในเครื่องนี้เท่านั้น ถ้าลืม ต้องลบข้อมูลในเครื่องแล้วกู้จากคลาวด์</p>
      <button class="btn primary block" data-act="pin-setup">ตั้งรหัส PIN</button>`}
  </section>`;
}

async function pickPinVideo(file) {
  toast('กำลังเก็บวิดีโอ…');
  try {
    const v = await Lock.setVideo(file);
    toast(v.duration ? 'ใช้วิดีโอเป็นพื้นหลังแล้ว ลองปิดแล้วเปิดแอปดู' : 'เก็บวิดีโอแล้ว แต่เครื่องนี้อ่านความยาวคลิปไม่ได้');
  } catch (err) {
    toast(err.message || 'ใช้วิดีโอนี้ไม่ได้');
  }
  render();
}

async function pinAction(kind) {
  const done = await ({ setup: Lock.setup, change: Lock.change, off: Lock.disable })[kind]();
  if (done) toast({ setup: 'ตั้งรหัส PIN แล้ว', change: 'เปลี่ยน PIN แล้ว', off: 'ปิด PIN แล้ว' }[kind]);
  render();
}

// ---------- bottom sheets ----------

function openSheet(html) {
  const root = $('#sheet-root');
  root.innerHTML = `<div class="backdrop" data-act="close-sheet"></div><div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  root.hidden = false;
  document.body.classList.add('sheet-open');
  return $('.sheet', root);
}

function closeSheet() {
  const root = $('#sheet-root');
  root.hidden = true;
  root.innerHTML = '';
  document.body.classList.remove('sheet-open');
}

async function openTxSheet(id) {
  const t = id ? await DB.get('transactions', id) : null;
  let type = t ? t.type : 'expense';

  const sheet = openSheet(`
    <div class="sheet-head"><h2>${t ? 'แก้ไขรายการ' : 'เพิ่มรายการ'}</h2><button class="icon-btn" data-act="close-sheet" aria-label="ปิด">${Icon('close')}</button></div>
    <form id="tx-form" autocomplete="off">
      <div class="seg" role="tablist">
        <button type="button" data-type="expense">รายจ่าย</button>
        <button type="button" data-type="income">รายรับ</button>
      </div>
      <div class="amount-wrap"><span>฿</span><input id="f-amount" inputmode="decimal" placeholder="0" value="${t ? U.amountInput(t.amount) : ''}" aria-label="จำนวนเงิน"></div>
      <p class="muted small center">พิมพ์บวกกันได้ เช่น 45+30+12</p>
      <label class="field"><span>รายละเอียด</span><input id="f-note" placeholder="ไม่ใส่ก็ได้ เช่น ค่าข้าว, เงินเดือน" maxlength="100" value="${U.esc(t ? t.note || '' : '')}"></label>
      <label class="field"><span>วันและเวลา</span><input id="f-date" type="datetime-local" value="${U.toLocalInput(t ? t.date : Date.now())}"></label>
      <button type="submit" class="btn primary block">บันทึก</button>
      ${t ? '<button type="button" class="btn danger block" id="f-del">ลบรายการนี้</button>' : ''}
    </form>`);

  function drawType() {
    sheet.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.type === type));
  }
  drawType();

  sheet.querySelector('.seg').addEventListener('click', e => {
    const b = e.target.closest('button[data-type]');
    if (!b) return;
    type = b.dataset.type;
    drawType();
  });

  $('#tx-form', sheet).addEventListener('submit', async e => {
    e.preventDefault();
    const amount = U.parseAmount($('#f-amount', sheet).value);
    if (!(amount > 0)) {
      $('#f-amount', sheet).focus();
      return toast('ใส่จำนวนเงินให้ถูกต้อง');
    }
    const date = new Date($('#f-date', sheet).value).getTime();
    if (Number.isNaN(date)) return toast('วันเวลาไม่ถูกต้อง');
    const now = Date.now();
    await DB.put('transactions', {
      ...(t || { createdAt: now }),
      type, amount, date,
      note: $('#f-note', sheet).value.trim(),
      updatedAt: now,
    });
    closeSheet();
    toast(t ? 'แก้ไขแล้ว' : `บันทึก ${U.baht(amount)} แล้ว`);
    if (date < S.cycle.start || date >= S.cycle.end) S.cycle = Cycle.cycleFor(date);
    render();
  });

  const del = $('#f-del', sheet);
  if (del) del.addEventListener('click', async () => {
    if (!confirm('ลบรายการนี้?')) return;
    await DB.del('transactions', t.id);
    closeSheet();
    toast('ลบแล้ว');
    render();
  });

  if (!t) $('#f-amount', sheet).focus();
}

// ---------- misc UI ----------

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function route() {
  const v = location.hash.replace('#', '');
  S.view = VIEWS.includes(v) ? v : 'mood';
  closeSheet();
  window.scrollTo(0, 0);
  // Animate the new screen in, but not later re-renders of the same screen
  const view = $('#view');
  view.classList.add('enter');
  clearTimeout(route.t);
  route.t = setTimeout(() => view.classList.remove('enter'), 700);
  render();
}

function moveCycle(n) {
  S.cycle = n === 0 ? Cycle.cycleFor(Date.now()) : Cycle.shift(S.cycle, n);
  render();
}

function bindGlobal() {
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id ? Number(el.dataset.id) : null;
    const actions = {
      prev: () => moveCycle(-1),
      next: () => moveCycle(1),
      today: () => moveCycle(0),
      add: () => openTxSheet(null),
      'edit-tx': () => openTxSheet(id),
      'close-sheet': closeSheet,
      'chart-days': () => { localStorage.setItem('chartDays', el.dataset.days); render(); },
      export: () => exportBackup().catch(err => toast(`สำรองไม่สำเร็จ: ${err.message}`)),
      import: () => $('#import-file').click(),
      wipe: wipeAll,
      'clear-txs': clearTransactions,
      'slip-inbox': openSlipInbox,
      'slip-sync': () => syncSlips(),
      'cloud-backup': cloudBackupNow,
      'cloud-restore': () => { closeSheet(); openCloudRestore(); },
      'char-pick': () => $('#char-file').click(),
      'char-reset': resetCharacter,
      theme: () => setTheme(el.dataset.themeKey),
      tone: () => setTone(el.dataset.toneKey),
      'pin-setup': () => pinAction('setup'),
      'pin-change': () => pinAction('change'),
      'pin-off': () => pinAction('off'),
      'pin-delay': () => { Lock.setDelay(Number(el.dataset.s)); render(); },
      'pin-video': () => $('#pin-video-file').click(),
      'bio-on': async () => {
        const r = await Lock.bioEnable();
        if (r === true) toast('เปิด Face ID แล้ว ลองปิดแล้วเปิดแอปดู');
        else if (r) alert(r); // stays until read: the phone's message tells what to fix
        render();
      },
      'bio-off': () => { Lock.bioDisable(); toast('ปิด Face ID แล้ว'); render(); },
      'pin-video-off': async () => { await Lock.clearVideo(); toast('ลบวิดีโอแล้ว'); render(); },
      'char-retry': () => { Mood.retryModel(); location.hash = '#mood'; },
    };
    if (actions[act]) {
      e.preventDefault();
      actions[act]();
    }
  });

  document.addEventListener('submit', e => {
    if (e.target.id === 'budget-form') { e.preventDefault(); saveBudget(e.target); }
    if (e.target.id === 'cycle-form') { e.preventDefault(); saveCycleSettings(e.target); }
    if (e.target.id === 'line-form') { e.preventDefault(); saveLineSettings(e.target); }
  });

  document.addEventListener('change', e => {
    if (e.target.id === 'cloud-auto') setCloudAuto(e.target.checked);
    if (e.target.id === 'import-file' && e.target.files[0]) {
      importBackup(e.target.files[0]);
      e.target.value = '';
    }
    if (e.target.id === 'pin-video-file' && e.target.files[0]) {
      pickPinVideo(e.target.files[0]);
      e.target.value = '';
    }
    if (e.target.id === 'pin-loop') Lock.setLoopEnd(Number(e.target.value)).then(() => toast('บันทึกแล้ว'));
    if (e.target.id === 'char-file' && e.target.files[0]) {
      pickCharacter(e.target.files[0]);
      e.target.value = '';
    }
    if (e.target.dataset.charMood) {
      Mood.setClip(e.target.dataset.charMood, Number(e.target.value)).then(() => toast('บันทึกท่าแล้ว'));
    }
  });

  // The PIN video's loop point: show the number while dragging (saved on release, in 'change')
  document.addEventListener('input', e => {
    if (e.target.id === 'pin-loop' && $('#pin-loop-val')) $('#pin-loop-val').textContent = Number(e.target.value).toFixed(1);
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('#sheet-root').hidden) closeSheet();
  });

  // No pinch zoom: Safari ignores user-scalable=no, but lets its pinch gesture be cancelled
  for (const g of ['gesturestart', 'gesturechange']) document.addEventListener(g, e => e.preventDefault(), { passive: false });

  window.addEventListener('hashchange', route);

  // Swipe left/right on the page to change cycle
  let sx = 0, sy = 0, tracking = false;
  const main = $('#view');
  main.addEventListener('touchstart', e => {
    // Not on the 3D man: dragging there turns him around
    tracking = S.view !== 'settings' && !e.target.closest('input, select, textarea, svg, canvas');
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
  }, { passive: true });
  main.addEventListener('touchend', e => {
    if (!tracking) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 50) moveCycle(dx < 0 ? 1 : -1);
  }, { passive: true });

  // Re-render the chart width after rotating the phone
  let rt = null;
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => { if (S.view === 'home') render(); }, 250);
  });

  // Coming back to the app after a while: the cycle may have rolled over, and new slips may be waiting
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // After Lock's own handler: if it asks for the PIN again, this waits for the unlock
    setTimeout(() => {
      if (Lock.isLocked()) return;
      if ($('#sheet-root').hidden) render();
      syncSlips({ quiet: true });
    }, 0);
  });
}

async function boot() {
  if (window.beforeBoot) await window.beforeBoot();
  await DB.ensureSeed();
  await DB.migrateNoCategories();
  await reloadSettings();
  S.cycle = Cycle.cycleFor(Date.now());
  Cloud.init();
  renderTabs();
  bindGlobal();
  // PIN first (when one is set): nothing is shown until it is right
  await Lock.gate({
    onLock: () => { if (typeof Mood !== 'undefined') Mood.unmount(); },
    onUnlock: () => { render(); syncSlips({ quiet: true }); },
    onForgot: forgotPin,
  });
  // Opening the app starts on the mood tab. Installed iPhones keep the old start address (#home), so it is changed here too;
  // an address for another tab (list, budget, settings) still opens that tab.
  const first = location.hash.replace('#', '');
  if (first === 'home' || !VIEWS.includes(first)) history.replaceState(null, '', '#mood');
  route();
  syncSlips({ quiet: true });

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

boot().catch(err => {
  $('#view').innerHTML = `<section class="empty"><p>เปิดแอปไม่สำเร็จ</p><p class="muted small">${U.esc(err && err.message)}</p></section>`;
});
