'use strict';
// Slips sent to the LINE bot (worker/slip-bot.js).
// Sync pulls new slips from the worker into a local inbox (settings key "slipInbox") and deletes
// them on the worker, so slip data stays on the server only until the app has it.
// Each slip waits in the inbox until the user confirms it as income or expense.
// A forwarded bank notification arrives in the same shape with direction 'in' or 'out' ("notice"), so it
// is income or expense without needing the user's name. A notice and a slip for the same transfer are
// recognised (same amount, within 15 minutes) and only one of them is kept.

const Line = (() => {
  const TITLES = /^(นางสาว|นาง|นาย|น\.ส\.?|ด\.ช\.?|ด\.ญ\.?|mrs\.?|mr\.?|ms\.?|miss)\s*/i;
  let syncing = null;
  let lastSync = 0;

  // "นาย สมชาย ใ" -> ["สมชาย", "ใ"]; masking characters (*, xxx) are dropped.
  function nameTokens(name) {
    const s = String(name || '').toLowerCase().trim().replace(TITLES, '');
    return s.split(/\s+/)
      .map(t => t.replace(/[.*]+/g, '').replace(/x{2,}$/, ''))
      .filter(Boolean);
  }

  // Slips often shorten or mask the surname, so a shortened slip token matches when it is a prefix of the full one.
  function sameName(slipName, myName) {
    const s = nameTokens(slipName), m = nameTokens(myName);
    if (!s.length || !m.length || s[0].length < 2) return false;
    if (!(s[0] === m[0] || m[0].startsWith(s[0]))) return false;
    if (s.length < 2 || m.length < 2) return true;
    return m[1].startsWith(s[1]) || s[1].startsWith(m[1]);
  }

  function myNameList(settings) {
    return String(settings.myNames || '').split(/[,\n]/).map(x => x.trim()).filter(Boolean);
  }

  const isNotice = slip => slip.direction === 'in' || slip.direction === 'out';

  // 'income' | 'expense' | 'self' (between own accounts) | 'unknown'
  function classify(slip, names) {
    if (slip.direction === 'in') return 'income';
    if (slip.direction === 'out') return 'expense';
    const isMe = n => names.some(my => sameName(n, my));
    const fromMe = isMe(slip.sender_name), toMe = isMe(slip.receiver_name);
    if (fromMe && toMe) return 'self';
    if (toMe) return 'income';
    if (fromMe) return 'expense';
    return 'unknown';
  }

  // "2026-12-07T14:05" in local time -> ms; falls back when the slip had no readable date.
  function slipTime(slip) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(slip.datetime || '');
    if (!m) return slip.receivedAt;
    let y = Number(m[1]);
    if (y > new Date().getFullYear() + 100) y -= 543; // Buddhist-era year left unconverted
    const ms = new Date(y, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
    return Number.isNaN(ms) ? slip.receivedAt : ms;
  }

  function slipKey(slip) {
    return slip.ref ? `ref:${slip.ref}` : `line:${slip.id}`;
  }

  // A bank notification and a slip (or an entry typed in by hand) for the same transfer
  const TWIN_MS = 15 * 60 * 1000;
  // { notice, amount (satang), time } for a slip from the server or a saved transaction
  function twinInfo(x) {
    if ('slipKey' in x || 'createdAt' in x) return { notice: Boolean(x.fromNotice), amount: x.amount, time: x.date };
    return { notice: isNotice(x), amount: Math.round(Number(x.amount) * 100), time: slipTime(x) };
  }
  // The first unused entry of pool that is the other kind (notice vs not), same amount, close in time
  function findTwin(info, pool) {
    return pool.find(p => !p.used && p.info.notice !== info.notice && p.info.amount === info.amount
      && Math.abs(p.info.time - info.time) <= TWIN_MS);
  }

  function configured(settings) {
    return Boolean(settings.lineUrl && settings.lineKey);
  }

  async function call(settings, path, init = {}) {
    const res = await fetch(settings.lineUrl.replace(/\/+$/, '') + path, {
      ...init,
      headers: { Authorization: `Bearer ${settings.lineKey}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    if (res.status === 401) throw new Error('รหัสเชื่อมต่อไม่ถูกต้อง');
    if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับ ${res.status}`);
    return res.json();
  }

  // Every change to the inbox goes through here, one at a time, so a sync and quick taps on
  // save/skip cannot overwrite each other. fn gets the current inbox and returns the new one.
  let inboxQueue = Promise.resolve();
  function updateInbox(fn) {
    const run = inboxQueue.then(async () => {
      const next = await fn([...((await DB.getSettings()).slipInbox || [])]);
      await DB.setSetting('slipInbox', next);
      return next;
    });
    inboxQueue = run.catch(() => {});
    return run;
  }

  // Returns the number of new slips added to the inbox.
  async function sync(settings) {
    if (!configured(settings)) return 0;
    if (syncing) return syncing;
    syncing = (async () => {
      const { slips } = await call(settings, '/slips');
      lastSync = Date.now();
      if (!slips.length) return 0;
      let added = 0;
      await updateInbox(async inbox => {
        const known = new Set(inbox.map(slipKey));
        // Saved in the last 60 days: the only ones a slip or notice that arrives now could duplicate
        const recent = (await DB.range(Date.now() - 60 * 86400000, Date.now() + 86400000));
        for (const t of await DB.getAll('transactions')) if (t.slipKey) known.add(t.slipKey);
        const pool = [...recent, ...inbox].map(x => ({ info: twinInfo(x) }));
        for (const s of slips) {
          if (known.has(slipKey(s))) continue;
          known.add(slipKey(s));
          const info = twinInfo(s);
          const twin = findTwin(info, pool);
          if (twin) { twin.used = true; continue; } // the same transfer already came in the other way
          pool.push({ info });
          inbox.push(s);
          added++;
        }
        return inbox;
      });
      await call(settings, '/ack', { method: 'POST', body: JSON.stringify({ ids: slips.map(s => s.id) }) });
      return added;
    })();
    try {
      return await syncing;
    } finally {
      syncing = null;
    }
  }

  return {
    nameTokens, sameName, myNameList, classify, slipTime, slipKey, configured, sync, updateInbox,
    isNotice, twinInfo, findTwin,
    get lastSync() { return lastSync; },
  };
})();

// ---------- app glue (uses globals from app.js) ----------

async function syncSlips({ quiet = false } = {}) {
  if (!Line.configured(S.settings)) {
    if (!quiet) toast('ยังไม่ได้ตั้งค่าบอท LINE');
    return;
  }
  if (quiet && Date.now() - Line.lastSync < 20000) return;
  try {
    const added = await Line.sync(S.settings);
    const saved = await autoSaveSlips();
    await reloadSettings();
    const waiting = (S.settings.slipInbox || []).length;
    if (saved) toast(`บันทึกสลิปให้อัตโนมัติ ${saved} รายการ${waiting ? ` · รอตรวจ ${waiting}` : ''}`);
    else if (added) toast(`ได้สลิปใหม่ ${added} รายการ รอตรวจ`);
    else if (!quiet) toast('ไม่มีสลิปใหม่');
    if ((added || saved || !quiet) && $('#sheet-root').hidden) render();
  } catch (err) {
    if (!quiet) toast(`ดึงสลิปไม่สำเร็จ: ${err.message}`);
  }
}

function slipBanner() {
  const n = (S.settings.slipInbox || []).length;
  if (!n) return '';
  return banner('receipt', `<b>มีสลิปรอยืนยัน ${n} รายการ</b> — แตะเพื่อตรวจและบันทึก`, 'href="#" data-act="slip-inbox"', 'slip-banner');
}

function slipTransaction(slip, type, amount, source) {
  const now = Date.now();
  const other = type === 'income' ? slip.sender_name : slip.receiver_name;
  const notice = Line.isNotice(slip);
  // A notice often has no name: fall back to "เงินเข้า · SCB" rather than an empty note
  const parts = [other, slip.memo].filter(Boolean);
  if (!parts.length && notice) parts.push(slip.direction === 'in' ? 'เงินเข้า' : 'เงินออก', slip.bank);
  return {
    type, amount, date: Line.slipTime(slip),
    note: parts.filter(Boolean).join(' · ').slice(0, 100),
    slipKey: Line.slipKey(slip), source,
    ...(notice ? { fromNotice: true } : {}),
    createdAt: now, updatedAt: now,
  };
}

// Saves slips where the user's own name is clearly the sender or the receiver, and bank notices
// (which say in or out themselves). Slips between the user's own accounts, or without the user's name,
// stay in the inbox.
async function autoSaveSlips() {
  if (S.settings.slipAutoSave === false) return 0;
  const names = Line.myNameList(S.settings);
  let saved = 0;
  await Line.updateInbox(async inbox => {
    const keep = [];
    for (const slip of inbox) {
      const kind = Line.classify(slip, names);
      const amount = Math.round(Number(slip.amount) * 100);
      if (!((kind === 'income' || kind === 'expense') && amount > 0)) { keep.push(slip); continue; }
      await DB.put('transactions', slipTransaction(slip, kind, amount, 'line-auto'));
      saved++;
    }
    return keep;
  });
  return saved;
}

function lineSettingsCard() {
  const s = S.settings;
  const n = (s.slipInbox || []).length;
  return `<form id="line-form" class="card" autocomplete="off">
    <h2>${Icon('receipt', 'h-ico')} สลิปอัตโนมัติ</h2>
    <p class="muted small">ส่งรูปสลิป หรือส่งต่อข้อความแจ้งเตือนเงินเข้า-ออกจาก LINE ของธนาคาร ให้บอท LINE (หรือใช้คำสั่งลัดบน iPhone) แล้วแอปจะดึงยอดมาให้ วิธีตั้งค่าดูในไฟล์ README</p>
    <label class="field"><span>ที่อยู่เซิร์ฟเวอร์บอท</span><input name="lineUrl" type="url" inputmode="url" placeholder="https://slip-bot.xxxx.workers.dev" value="${U.esc(s.lineUrl)}"></label>
    <label class="field"><span>รหัสเชื่อมต่อ (SYNC_KEY)</span><input name="lineKey" type="password" value="${U.esc(s.lineKey)}"></label>
    <label class="field"><span>ชื่อบัญชีของฉัน ตามที่ขึ้นในสลิป</span><input name="myNames" placeholder="เช่น สมชาย ใจดี, SOMCHAI JAIDEE" value="${U.esc(s.myNames)}"></label>
    <p class="muted small">ใส่ได้หลายชื่อ คั่นด้วยจุลภาค ถ้าชื่อคุณเป็นผู้รับจะนับเป็นรายรับ ถ้าเป็นผู้โอนจะนับเป็นรายจ่าย</p>
    <label class="check"><input type="checkbox" name="slipAutoSave" ${s.slipAutoSave === false ? '' : 'checked'}> บันทึกให้ทันทีเมื่อเจอชื่อฉันในสลิป (แก้ยอดทีหลังได้ในหน้ารายการ) สลิปที่ไม่แน่ใจจะรอให้ตรวจเหมือนเดิม</label>
    <div class="btn-row">
      <button type="submit" class="btn primary">บันทึก</button>
      <button type="button" class="btn" data-act="slip-sync">ดึงสลิปตอนนี้</button>
    </div>
    ${n ? `<button type="button" class="btn block mt-8" data-act="slip-inbox">ดูสลิปรอยืนยัน (${n})</button>` : ''}
  </form>`;
}

async function saveLineSettings(form) {
  const url = form.lineUrl.value.trim();
  if (url && !/^https:\/\//i.test(url)) return toast('ที่อยู่ต้องขึ้นต้นด้วย https://');
  await Promise.all([
    DB.setSetting('lineUrl', url),
    DB.setSetting('lineKey', form.lineKey.value.trim()),
    DB.setSetting('myNames', form.myNames.value.trim()),
    DB.setSetting('slipAutoSave', form.slipAutoSave.checked),
  ]);
  await reloadSettings();
  toast('บันทึกแล้ว');
  if (Line.configured(S.settings)) {
    syncSlips();
    cloudAfterConnect();
  }
}

function openSlipInbox() {
  const inbox = S.settings.slipInbox || [];
  if (!inbox.length) return toast('ไม่มีสลิปรอยืนยัน');
  const names = Line.myNameList(S.settings);
  const items = inbox.map(slip => {
    const kind = Line.classify(slip, names);
    return { slip, kind, type: kind === 'income' ? 'income' : 'expense' };
  });

  const hint = {
    income: '',
    expense: '',
    self: 'โอนระหว่างบัญชีของคุณเอง ปกติไม่ต้องบันทึก',
    unknown: names.length ? 'ไม่พบชื่อคุณในสลิป ตรวจว่าเป็นรายรับหรือรายจ่าย' : 'ยังไม่ได้ใส่ชื่อของคุณในตั้งค่า แอปจึงเดาเป็นรายจ่ายไว้ก่อน',
  };

  const sheet = openSheet(`
    <div class="sheet-head"><h2>สลิปรอยืนยัน (${items.length})</h2><button class="icon-btn" data-act="close-sheet" aria-label="ปิด">${Icon('close')}</button></div>
    <ul class="slip-list">${items.map((it, i) => {
      const s = it.slip;
      return `<li class="slip" data-i="${i}">
        <div class="seg" role="tablist">
          <button type="button" data-type="expense">รายจ่าย</button>
          <button type="button" data-type="income">รายรับ</button>
        </div>
        ${hint[it.kind] ? `<p class="note">${hint[it.kind]}</p>` : ''}
        <div class="slip-amount"><span>฿</span><input inputmode="decimal" value="${U.esc(String(s.amount))}" aria-label="จำนวนเงิน"></div>
        <div class="slip-meta small">
          ${Line.isNotice(s)
            ? `<div><b>${s.direction === 'in' ? 'แจ้งเตือนเงินเข้า' : 'แจ้งเตือนเงินออก'}</b>${s.sender_name || s.receiver_name ? ` · ${U.esc(s.sender_name || s.receiver_name)}` : ''}</div>`
            : `<div><span class="muted">จาก</span> ${U.esc(s.sender_name || '-')}</div>
          <div><span class="muted">ถึง</span> ${U.esc(s.receiver_name || '-')}</div>`}
          <div class="muted">${U.esc(U.fmtDT(Line.slipTime(s)))}${s.bank ? ` · ${U.esc(s.bank)}` : ''}${s.memo ? ` · ${U.esc(s.memo)}` : ''}</div>
        </div>
        <div class="btn-row">
          <button type="button" class="btn primary" data-slip="save">บันทึก</button>
          <button type="button" class="btn" data-slip="skip">ไม่บันทึก</button>
        </div>
      </li>`;
    }).join('')}</ul>
    ${items.length > 1 ? '<button type="button" class="btn primary block" data-slip="save-all">บันทึกทั้งหมดตามที่เลือก</button>' : ''}`);

  function draw(li) {
    const it = items[Number(li.dataset.i)];
    li.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.type === it.type));
  }
  sheet.querySelectorAll('.slip').forEach(draw);

  async function finish(indexes, save) {
    const done = new Set();
    const left = await Line.updateInbox(async inbox => {
      for (const i of indexes) {
        const it = items[i];
        // Already handled (e.g. a double tap): never save the same slip twice
        if (!inbox.some(s => s.id === it.slip.id)) continue;
        if (save) {
          const li = sheet.querySelector(`.slip[data-i="${i}"]`);
          const amount = U.parseAmount(li.querySelector('.slip-amount input').value);
          if (!(amount > 0)) { toast('ใส่จำนวนเงินให้ถูกต้อง'); li.scrollIntoView({ block: 'center' }); break; }
          await DB.put('transactions', slipTransaction(it.slip, it.type, amount, 'line'));
        }
        done.add(it.slip.id);
        inbox = inbox.filter(s => s.id !== it.slip.id);
      }
      return inbox;
    });
    items.forEach((it, i) => {
      if (done.has(it.slip.id)) sheet.querySelector(`.slip[data-i="${i}"]`)?.remove();
    });
    await reloadSettings();
    if (!done.size) return;
    toast(save ? `บันทึกแล้ว ${done.size} รายการ` : 'ข้ามแล้ว');
    if (!left.length) {
      closeSheet();
    } else {
      $('.sheet-head h2', sheet).textContent = `สลิปรอยืนยัน (${left.length})`;
      const all = $('[data-slip="save-all"]', sheet);
      if (all && left.length < 2) all.remove();
    }
    render();
  }

  sheet.addEventListener('click', e => {
    const li = e.target.closest('.slip');
    const typeBtn = e.target.closest('.seg button[data-type]');
    if (li && typeBtn) {
      items[Number(li.dataset.i)].type = typeBtn.dataset.type;
      return draw(li);
    }
    const act = e.target.closest('[data-slip]');
    if (!act) return;
    if (act.dataset.slip === 'save-all') return finish(items.map((_, i) => i), true);
    if (li) finish([Number(li.dataset.i)], act.dataset.slip === 'save');
  });
}
