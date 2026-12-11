'use strict';
// PIN lock: a 6-digit PIN asked before the app shows anything, again after it has been in the background for
// a while, and to change or turn off the PIN in Settings.
//
// The PIN itself is never stored: only a PBKDF2-SHA256 hash with a random salt, in localStorage on this
// device (not in IndexedDB, so it is never in backups or the cloud copy). It keeps out someone who picks up
// the phone; the data itself is not encrypted.
//
// Forgetting the PIN: the app (onForgot) deletes everything on this device, then the data can come back from
// the cloud copy with the bot's address and SYNC_KEY.

const Lock = (() => {
  const LEN = 6;
  const ITER = 150000;
  const MAX_TRIES = 5; // then a wait: 30 s, doubling each further miss, at most 15 min
  // Test and demo pages set MONEY_DB_NAME (some after this file loads), so their keys are separate too
  const key = name => `${window.MONEY_DB_NAME || 'money-db'}:${name}`;
  let locked = false;
  let hiddenAt = 0;
  let onUnlock = null;
  let onLock = null;
  let onForgot = null;

  // ---------- storage ----------

  function read(name) {
    try { return JSON.parse(localStorage.getItem(key(name))); } catch { return null; }
  }
  function write(name, value) {
    try {
      if (value === null) localStorage.removeItem(key(name));
      else localStorage.setItem(key(name), JSON.stringify(value));
    } catch { /* private mode */ }
  }
  const isSet = () => Boolean(read('pin'));
  const delay = () => { const d = read('pinDelay'); return d === null ? 60 : d; }; // seconds in the background before asking again
  const setDelay = s => write('pinDelay', s);

  const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  async function hash(pin, salt, iter) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, 256);
    return b64(bits);
  }

  async function save(pin) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    write('pin', { salt: b64(salt), hash: await hash(pin, salt, ITER), iter: ITER });
    write('pinFails', null);
  }

  // How long to wait before the next try, in ms (0: may try now)
  function waitLeft() {
    const f = read('pinFails');
    return f && f.until ? Math.max(0, f.until - Date.now()) : 0;
  }

  // Checks a PIN, counting misses; resolves true/false, or 'wait' while tries are blocked
  async function check(pin) {
    if (waitLeft()) return 'wait';
    const rec = read('pin');
    if (!rec) return true;
    const ok = (await hash(pin, unb64(rec.salt), rec.iter)) === rec.hash;
    if (ok) { write('pinFails', null); return true; }
    const f = read('pinFails') || { count: 0 };
    f.count += 1;
    if (f.count >= MAX_TRIES) f.until = Date.now() + Math.min(15 * 60, 30 * 2 ** (f.count - MAX_TRIES)) * 1000;
    write('pinFails', f);
    return false;
  }

  function triesLeft() {
    const f = read('pinFails');
    return Math.max(0, MAX_TRIES - (f ? f.count : 0));
  }

  // ---------- the keypad ----------

  // Shows a full-screen keypad. opts: { title, sub, cancel (allow closing), forgot (show "ลืม PIN"),
  // guard (checking the PIN: keys are off while tries are blocked), onPin(pin) }
  // onPin resolves to true (done: close), or a message to show and clear the dots for another try.
  function pad(opts) {
    const root = document.createElement('div');
    root.className = 'pin-screen';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', opts.forgot ? 'forgot' : '', '0', 'back'];
    root.innerHTML = `
      <div class="pin-box">
        <div class="pin-icon" aria-hidden="true">🔒</div>
        <h1 class="pin-title"></h1>
        <p class="pin-sub"></p>
        <div class="pin-dots" aria-hidden="true">${'<i></i>'.repeat(LEN)}</div>
        <p class="pin-msg" role="alert"></p>
        <div class="pin-keys">${keys.map(k => k === '' ? '<span></span>'
          : k === 'back' ? '<button type="button" data-pin="back" class="pin-k pin-k-text" aria-label="ลบ">⌫</button>'
          : k === 'forgot' ? '<button type="button" data-pin="forgot" class="pin-k pin-k-text">ลืม PIN</button>'
          : `<button type="button" data-pin="${k}" class="pin-k">${k}</button>`).join('')}</div>
        ${opts.cancel ? '<button type="button" data-pin="cancel" class="pin-cancel">ยกเลิก</button>' : ''}
      </div>`;
    document.body.appendChild(root);
    const $ = s => root.querySelector(s);
    let entry = '';
    let busy = false;
    let timer = 0;
    const setText = (title, sub) => { $('.pin-title').textContent = title; $('.pin-sub').textContent = sub || ''; };
    setText(opts.title, opts.sub);
    const dots = () => root.querySelectorAll('.pin-dots i').forEach((d, i) => d.classList.toggle('on', i < entry.length));
    const msg = text => { $('.pin-msg').textContent = text || ''; };

    // While tries are blocked: count down and keep the keys off
    function showWait() {
      clearInterval(timer);
      const tick = () => {
        const left = waitLeft();
        root.classList.toggle('pin-waiting', left > 0);
        if (!left) { clearInterval(timer); msg(''); return; }
        msg(`ใส่ผิดหลายครั้ง ลองใหม่ได้ใน ${Math.ceil(left / 1000)} วินาที`);
      };
      tick();
      timer = setInterval(tick, 500);
    }
    if (opts.guard && waitLeft()) showWait();

    return new Promise(resolve => {
      const close = value => {
        clearInterval(timer);
        document.removeEventListener('keydown', onKey);
        root.remove();
        resolve(value);
      };
      async function press(k) {
        if (busy) return;
        if (k === 'cancel') return close(null);
        if (k === 'forgot') return opts.onForgot && opts.onForgot();
        if (opts.guard && waitLeft()) return showWait();
        if (k === 'back') { entry = entry.slice(0, -1); dots(); return; }
        if (!/^\d$/.test(k) || entry.length >= LEN) return;
        entry += k;
        dots();
        msg('');
        if (entry.length < LEN) return;
        busy = true;
        const result = await opts.onPin(entry, { setText });
        busy = false;
        if (result === true) return close(true);
        entry = '';
        dots();
        if (result) {
          root.classList.remove('pin-shake');
          void root.offsetWidth; // restart the shake
          root.classList.add('pin-shake');
          msg(result);
        }
        if (opts.guard && waitLeft()) showWait();
      }
      // A key counts as soon as the finger touches it, so fast taps (the same digit twice too) all register
      // and never turn into a zoom; the click that follows a touch is then skipped.
      let touchedAt = 0;
      root.addEventListener('pointerdown', e => {
        const b = e.target.closest('[data-pin]');
        if (!b || e.pointerType === 'mouse') return;
        e.preventDefault();
        touchedAt = Date.now();
        press(b.dataset.pin);
      });
      root.addEventListener('click', e => {
        const b = e.target.closest('[data-pin]');
        if (!b || Date.now() - touchedAt < 800) return;
        press(b.dataset.pin);
      });
      function onKey(e) {
        if (/^\d$/.test(e.key)) press(e.key);
        else if (e.key === 'Backspace') press('back');
        else if (e.key === 'Escape' && opts.cancel) press('cancel');
      }
      document.addEventListener('keydown', onKey);
    });
  }

  const wrongText = () => {
    if (waitLeft()) return 'ใส่ผิดหลายครั้ง';
    const n = triesLeft();
    return n <= 2 ? `PIN ไม่ถูกต้อง (เหลืออีก ${n} ครั้ง)` : 'PIN ไม่ถูกต้อง';
  };

  // Asks for the current PIN; resolves true when right, null when cancelled
  function askCurrent(title, cancel = true) {
    return pad({
      title, sub: 'ใส่รหัส PIN 6 หลัก', cancel, forgot: !cancel, guard: true, onForgot: onForgot,
      onPin: async pin => {
        const r = await check(pin);
        return r === true ? true : r === 'wait' ? 'ใส่ผิดหลายครั้ง' : wrongText();
      },
    });
  }

  // ---------- locking ----------

  function cover(on) {
    document.documentElement.classList.toggle('locked', on);
  }

  // Shows the lock screen; resolves when the right PIN is in
  async function lockNow() {
    if (!isSet() || locked) return;
    locked = true;
    cover(true);
    if (onLock) onLock();
    await askCurrent('ปลดล็อกแอป', false);
    locked = false;
    cover(false);
    if (onUnlock) onUnlock();
  }

  // At start: resolves once unlocked (at once when no PIN is set)
  async function gate(opts = {}) {
    onUnlock = opts.onUnlock || null;
    onLock = opts.onLock || null;
    onForgot = opts.onForgot || null;
    // Leaving the app: hide what is on screen (the app switcher keeps a snapshot) and note the time;
    // back after `delay` seconds or more: ask again
    document.addEventListener('visibilitychange', () => {
      if (!isSet()) return;
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        cover(true);
      } else if (!locked) {
        if (Date.now() - hiddenAt >= delay() * 1000) lockNow();
        else cover(false);
      }
    });
    if (!isSet()) { cover(false); return; }
    const before = onUnlock;
    onUnlock = null; // the first unlock just lets start-up go on
    await lockNow();
    onUnlock = before;
  }

  // ---------- Settings ----------

  async function setup() {
    let first = '';
    const done = await pad({
      title: 'ตั้งรหัส PIN', sub: 'ใส่ตัวเลข 6 หลักที่จำได้', cancel: true,
      onPin: async (pin, { setText }) => {
        if (!first) {
          first = pin;
          setText('ยืนยันรหัส PIN', 'ใส่ตัวเลข 6 หลักเดิมอีกครั้ง');
          return '';
        }
        if (pin !== first) {
          first = '';
          setText('ตั้งรหัส PIN', 'ใส่ตัวเลข 6 หลักที่จำได้');
          return 'PIN สองครั้งไม่ตรงกัน เริ่มใหม่';
        }
        await save(pin);
        return true;
      },
    });
    return Boolean(done);
  }

  async function change() {
    if (!(await askCurrent('ใส่ PIN เดิม'))) return false;
    return setup();
  }

  async function disable() {
    if (!(await askCurrent('ใส่ PIN เพื่อปิด'))) return false;
    clear();
    return true;
  }

  function clear() {
    write('pin', null);
    write('pinFails', null);
    write('pinDelay', null);
    cover(false);
  }

  return { isSet, isLocked: () => locked, gate, lockNow, setup, change, disable, clear, delay, setDelay };
})();
