'use strict';
// Automatic backup to the slip bot's server (worker/slip-bot.js: POST /backup, GET /backup, GET /backups).
// A few seconds after any change to the data, the whole export is uploaded. The server keeps the latest
// copy plus older copies for 30 days (one per day, and one whenever another device or a much smaller
// upload replaces it), so a bad upload can still be undone.
//
// Each install has a random device id. A device uploads on its own only once it is "linked": the server
// copy is empty or came from this device, or the user restored from it or chose to overwrite it.
// That stops a fresh install, or a phone whose data was wiped, from replacing a good backup with nothing.
//
// This bookkeeping lives in localStorage, not IndexedDB, so recording it is not itself a change to upload.

const Cloud = (() => {
  const DELAY = 4000;
  const LS = { at: 'cloudBackupAt', dirty: 'cloudDirty', linked: 'cloudLinked', device: 'cloudDevice', other: 'cloudOther' };
  let timer = null;
  let running = null;
  let seq = 0; // bumped on every change, to tell whether a change landed during an upload

  function deviceId() {
    let id = localStorage.getItem(LS.device);
    if (!id) {
      id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem(LS.device, id);
    }
    return id;
  }

  const settings = () => S.settings;
  const configured = () => Line.configured(settings());
  const auto = () => configured() && settings().cloudAuto !== false;
  const lastAt = () => Number(localStorage.getItem(LS.at)) || null;
  const isDirty = () => localStorage.getItem(LS.dirty) === '1';
  const linked = () => localStorage.getItem(LS.linked) === '1';

  // The server copy from another device that stopped automatic uploads, or null
  function other() {
    try {
      return JSON.parse(localStorage.getItem(LS.other));
    } catch {
      return null;
    }
  }

  async function call(path, init = {}) {
    const s = settings();
    let res;
    try {
      res = await fetch(s.lineUrl.replace(/\/+$/, '') + path, {
        ...init,
        headers: { Authorization: `Bearer ${s.lineKey}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      });
    } catch {
      throw new Error('ติดต่อเซิร์ฟเวอร์ไม่ได้ ตรวจอินเทอร์เน็ต หรืออัปเดตโค้ดบอทใน Cloudflare ให้เป็นตัวล่าสุด');
    }
    if (res.status === 401) throw new Error('รหัสเชื่อมต่อไม่ถูกต้อง');
    if (res.status === 404) throw new Error(path.startsWith('/backups') ? 'เซิร์ฟเวอร์บอทยังเป็นโค้ดรุ่นเก่า อัปเดตโค้ดใน Cloudflare ก่อน' : 'ไม่พบข้อมูลสำรองนี้');
    if (res.status === 413) throw new Error('ข้อมูลใหญ่เกินกว่าที่เซิร์ฟเวอร์รับได้');
    if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับ ${res.status}`);
    return res.json();
  }

  function schedule(ms = DELAY) {
    clearTimeout(timer);
    if (!auto()) return;
    timer = setTimeout(() => backup({ quiet: true }).catch(err => console.warn('cloud backup', err)), ms);
  }

  function changed() {
    seq++;
    localStorage.setItem(LS.dirty, '1');
    schedule();
  }

  // { latest, snaps } as stored on the server; latest is null when nothing was uploaded yet
  const info = () => call('/backups');

  // quiet: the automatic upload (skips when there is nothing to upload or the server copy is another device's)
  // force: upload even though the server copy is another device's (the server keeps that copy as an older one)
  // Returns 'saved', 'skipped' or 'other'.
  async function backup({ quiet = false, force = false } = {}) {
    if (!configured()) {
      if (quiet) return 'skipped';
      throw new Error('ยังไม่ได้ใส่ที่อยู่เซิร์ฟเวอร์บอทและรหัสเชื่อมต่อ');
    }
    if (quiet && !auto()) return 'skipped';
    if (running) {
      if (quiet) return running;
      await running.catch(() => {});
    }
    running = (async () => {
      if (!force && !linked()) {
        const { latest } = await info();
        if (latest && latest.device !== deviceId()) {
          localStorage.setItem(LS.other, JSON.stringify(latest));
          return 'other';
        }
        localStorage.setItem(LS.linked, '1');
      }
      const data = await DB.exportAll();
      if (quiet && !data.transactions.length) return 'skipped'; // never replace a server copy with an empty one on its own
      const startSeq = seq;
      await call(`/backup?device=${encodeURIComponent(deviceId())}`, { method: 'POST', body: JSON.stringify(data) });
      localStorage.setItem(LS.at, String(Date.now()));
      localStorage.setItem(LS.linked, '1');
      localStorage.removeItem(LS.other);
      if (seq === startSeq) localStorage.removeItem(LS.dirty);
      else schedule();
      return 'saved';
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  // Replaces all data on this device with a server copy ('' = the latest one).
  // This device's server address, key and auto setting are kept, whatever the copy says.
  async function restore(id) {
    const s = settings();
    const keep = { lineUrl: s.lineUrl, lineKey: s.lineKey, cloudAuto: s.cloudAuto };
    const data = await call(`/backup${id ? `?id=${encodeURIComponent(id)}` : ''}`);
    clearTimeout(timer);
    await DB.importAll(data);
    await DB.migrateNoCategories();
    for (const [k, v] of Object.entries(keep)) await DB.setSetting(k, v);
    // The restored data is now this device's. The upload that the writes above scheduled records that on
    // the server; the copy it replaces is kept there as an older copy.
    localStorage.setItem(LS.linked, '1');
    localStorage.removeItem(LS.other);
    return data;
  }

  // After the server address and key are entered: the server copy, if it belongs to another device
  // and this device is not linked yet; otherwise null.
  async function foreignCopy() {
    if (!configured() || linked()) return null;
    const { latest } = await info();
    if (!latest || latest.device === deviceId()) return null;
    localStorage.setItem(LS.other, JSON.stringify(latest));
    return latest;
  }

  function init() {
    DB.onChange(changed);
    // Upload what changed while the app was closed, and make the first upload after turning this on.
    if (auto() && (isDirty() || !lastAt())) schedule(1500);
    // Leaving the app: upload now rather than in a few seconds, when the phone may have suspended it.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && isDirty() && auto()) {
        clearTimeout(timer);
        backup({ quiet: true }).catch(() => {});
      }
    });
  }

  return { init, backup, restore, info, foreignCopy, schedule, deviceId, lastAt, isDirty, other };
})();

// ---------- app glue (uses globals from app.js) ----------

function cloudCard() {
  const s = S.settings;
  const title = `<h2>${Icon('cloud', 'h-ico ok')} สำรองอัตโนมัติบนคลาวด์</h2>`;
  if (!Line.configured(s)) {
    return `<section class="card">${title}
      <p class="muted small">ใส่ "ที่อยู่เซิร์ฟเวอร์บอท" และ "รหัสเชื่อมต่อ" ในหัวข้อสลิปอัตโนมัติด้านบนก่อน แล้วแอปจะสำรองข้อมูลขึ้นเซิร์ฟเวอร์ของคุณบน Cloudflare ให้เองทุกครั้งที่ข้อมูลเปลี่ยน</p>
    </section>`;
  }
  const at = Cloud.lastAt();
  const other = Cloud.other();
  const status = other
    ? `<p class="note">ข้อมูลบนคลาวด์มาจากเครื่องอื่น (${other.count} รายการ, สำรองเมื่อ ${U.esc(U.fmtDT(other.savedAt))}) จึงยังไม่สำรองทับ<br>กด <b>กู้คืนจากคลาวด์</b> เพื่อดึงข้อมูลนั้นมาเครื่องนี้ หรือกด <b>สำรองตอนนี้</b> เพื่อใช้ข้อมูลของเครื่องนี้แทน</p>`
    : `<p class="small">สำรองล่าสุด: <b>${at ? U.esc(U.fmtDT(at)) : 'ยังไม่เคย'}</b>${Cloud.isDirty() && at ? ' <span class="muted">· มีการเปลี่ยนแปลงรอส่ง</span>' : ''}</p>`;
  return `<section class="card">${title}
    ${status}
    <label class="check"><input type="checkbox" id="cloud-auto" ${s.cloudAuto === false ? '' : 'checked'}> สำรองให้อัตโนมัติทุกครั้งที่ข้อมูลเปลี่ยน</label>
    <p class="muted small">เก็บบนเซิร์ฟเวอร์บอทของคุณเอง ฉบับล่าสุด และฉบับย้อนหลังวันละ 1 ชุด นาน 30 วัน ถ้าเปลี่ยนเครื่อง ใส่ที่อยู่เซิร์ฟเวอร์และรหัสเชื่อมต่อเดิม แล้วกดกู้คืน</p>
    <div class="btn-row">
      <button type="button" class="btn primary" data-act="cloud-backup">สำรองตอนนี้</button>
      <button type="button" class="btn" data-act="cloud-restore">กู้คืนจากคลาวด์</button>
    </div>
  </section>`;
}

function cloudBanner() {
  const other = Line.configured(S.settings) && Cloud.other();
  if (!other) return '';
  return banner('cloud', `<b>พบข้อมูลสำรองบนคลาวด์ ${other.count} รายการ</b> — แตะเพื่อกู้คืนมาที่เครื่องนี้`, 'href="#" data-act="cloud-restore"', 'slip-banner');
}

async function cloudBackupNow() {
  const other = Cloud.other();
  const n = await DB.count('transactions');
  if (other && !confirm(`ข้อมูลบนคลาวด์มาจากเครื่องอื่น (${other.count} รายการ)\nสำรองข้อมูลของเครื่องนี้ (${n} รายการ) ทับเลยไหม?\n\nฉบับเดิมยังเก็บไว้เป็นฉบับย้อนหลัง 30 วัน`)) return;
  if (!n && !confirm('เครื่องนี้ยังไม่มีรายการเลย สำรองข้อมูลว่างขึ้นคลาวด์ไหม?')) return;
  try {
    const r = await Cloud.backup({ force: Boolean(other) });
    toast(r === 'other' ? 'ข้อมูลบนคลาวด์มาจากเครื่องอื่น ดูรายละเอียดในหน้าตั้งค่า' : `สำรองขึ้นคลาวด์แล้ว ${n} รายการ`);
  } catch (err) {
    toast(`สำรองไม่สำเร็จ: ${err.message}`);
  }
  render();
}

async function restoreFromCloud(copy) {
  try {
    await Cloud.restore(copy.id || '');
  } catch (err) {
    return toast(`กู้คืนไม่สำเร็จ: ${err.message}`);
  }
  await reloadSettings();
  S.cycle = Cycle.cycleFor(Date.now());
  closeSheet();
  toast(`กู้คืนแล้ว ${copy.count} รายการ`);
  location.hash = '#home';
  render();
}

async function openCloudRestore() {
  let list;
  try {
    list = await Cloud.info();
  } catch (err) {
    return toast(`โหลดรายการไม่สำเร็จ: ${err.message}`);
  }
  const me = Cloud.deviceId();
  const copies = [list.latest && { ...list.latest, id: '' }, ...(list.snaps || [])].filter(Boolean);
  if (!copies.length) return toast('ยังไม่มีข้อมูลสำรองบนคลาวด์');

  const sheet = openSheet(`
    <div class="sheet-head"><h2>กู้คืนจากคลาวด์</h2><button class="icon-btn" data-act="close-sheet" aria-label="ปิด">${Icon('close')}</button></div>
    <p class="muted small">เลือกฉบับที่ต้องการ ข้อมูลในเครื่องนี้ตอนนี้จะถูกแทนที่ทั้งหมด</p>
    <ul class="tx-list">${copies.map((c, i) => `<li><button type="button" class="tx" data-copy="${i}">
      <span class="tx-icon in">${Icon('download')}</span>
      <span class="tx-main"><span class="tx-cat">${c.id ? 'ฉบับย้อนหลัง' : 'ฉบับล่าสุด'}</span><span class="tx-note">${c.device === me ? 'เครื่องนี้' : 'เครื่องอื่น'}</span></span>
      <span class="tx-right"><span class="tx-amt">${c.count} รายการ</span><span class="tx-time">${U.esc(U.fmtDT(c.savedAt))}</span></span>
    </button></li>`).join('')}</ul>`);

  sheet.addEventListener('click', e => {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    const c = copies[Number(b.dataset.copy)];
    if (!confirm(`กู้คืนข้อมูล ${c.count} รายการ (สำรองเมื่อ ${U.fmtDT(c.savedAt)})?\n\nข้อมูลที่มีอยู่ในเครื่องนี้ตอนนี้จะถูกแทนที่ทั้งหมด`)) return;
    restoreFromCloud(c);
  });
}

// Right after the server address and key are saved: a new phone offers to bring the data back.
async function cloudAfterConnect() {
  let copy;
  try {
    copy = await Cloud.foreignCopy();
  } catch {
    return; // an older bot without backup support: slips still work, the cloud card explains the rest
  }
  if (!copy) return;
  const n = await DB.count('transactions');
  if (!n && confirm(`พบข้อมูลสำรองบนคลาวด์ ${copy.count} รายการ (สำรองเมื่อ ${U.fmtDT(copy.savedAt)})\nกู้คืนมาที่เครื่องนี้เลยไหม?`)) {
    return restoreFromCloud({ ...copy, id: '' });
  }
  render();
}

async function setCloudAuto(on) {
  await DB.setSetting('cloudAuto', on);
  await reloadSettings();
  toast(on ? 'เปิดสำรองอัตโนมัติแล้ว' : 'ปิดสำรองอัตโนมัติแล้ว');
  if (on) Cloud.schedule(500);
}
