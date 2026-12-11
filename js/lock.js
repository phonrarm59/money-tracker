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

  // ---------- background video for the lock screen (Settings), kept only on this device ----------
  // In its own small database, so it is never in backups or the cloud copy. It plays muted on a loop,
  // back to the start at loopEnd seconds (to cut an ending such as a watermark card).

  const mediaDb = () => `${window.MONEY_DB_NAME || 'money-db'}-media`;
  function mediaOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(mediaDb(), 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function mediaTx(mode, fn) {
    const db = await mediaOpen();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('files', mode);
        const req = fn(tx.objectStore('files'));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('aborted'));
      });
    } finally {
      db.close();
    }
  }
  let video; // { name, size, type, duration, loopEnd } or null; undefined before reading
  let videoUrl = null;

  async function videoInfo() {
    if (video === undefined) video = (await mediaTx('readonly', st => st.get('pinVideoInfo')).catch(() => null)) || null;
    return video;
  }
  async function videoSrc() {
    if (!videoUrl) {
      const info = await videoInfo();
      const data = info && await mediaTx('readonly', st => st.get('pinVideo'));
      if (!data) return null;
      videoUrl = URL.createObjectURL(new Blob([data], { type: info.type }));
    }
    return videoUrl;
  }
  // Length in seconds, or null if the browser cannot read it
  function probeDuration(url) {
    return new Promise(resolve => {
      const v = document.createElement('video');
      const done = d => { clearTimeout(t); v.removeAttribute('src'); resolve(Number.isFinite(d) && d > 0 ? d : null); };
      const t = setTimeout(() => done(null), 6000);
      v.preload = 'metadata';
      v.muted = true;
      v.onloadedmetadata = () => done(v.duration);
      v.onerror = () => done(null);
      v.src = url;
    });
  }
  async function setVideo(file) {
    if (!/^video\//.test(file.type) && !/\.(mp4|m4v|mov|webm)$/i.test(file.name)) throw new Error('ไฟล์นี้ไม่ใช่วิดีโอ');
    if (file.size > 40 * 1024 * 1024) throw new Error('วิดีโอใหญ่เกินไป (เกิน 40 MB)');
    const data = await file.arrayBuffer();
    const type = file.type || 'video/mp4';
    const url = URL.createObjectURL(new Blob([data], { type }));
    const duration = await probeDuration(url);
    const info = { name: file.name || 'video.mp4', size: file.size, type, duration, loopEnd: duration };
    try {
      await mediaTx('readwrite', st => { st.put(data, 'pinVideo'); return st.put(info, 'pinVideoInfo'); });
    } catch (err) {
      URL.revokeObjectURL(url);
      throw new Error(err && err.name === 'QuotaExceededError' ? 'พื้นที่ในเครื่องไม่พอเก็บวิดีโอนี้' : `บันทึกวิดีโอไม่ได้: ${err && err.message}`);
    }
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = url;
    video = info;
    return info;
  }
  async function setLoopEnd(sec) {
    const info = await videoInfo();
    if (!info) return;
    info.loopEnd = sec;
    await mediaTx('readwrite', st => st.put(info, 'pinVideoInfo'));
  }
  async function clearVideo() {
    await mediaTx('readwrite', st => { st.delete('pinVideo'); return st.delete('pinVideoInfo'); }).catch(() => {});
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = null;
    video = null;
  }

  // Puts the video behind the keypad (when one is set)
  async function addVideo(root) {
    const info = await videoInfo().catch(() => null);
    const src = info && await videoSrc().catch(() => null);
    if (!src || !root.isConnected) return;
    const v = document.createElement('video');
    v.className = 'pin-video';
    v.muted = true;
    v.loop = true;
    v.autoplay = true;
    v.playsInline = true;
    for (const a of ['muted', 'playsinline', 'autoplay', 'loop']) v.setAttribute(a, '');
    v.setAttribute('aria-hidden', 'true');
    if (info.loopEnd && info.duration && info.loopEnd < info.duration - 0.2) {
      v.addEventListener('timeupdate', () => { if (v.currentTime >= info.loopEnd) v.currentTime = 0; });
    }
    v.src = src;
    root.prepend(v);
    root.classList.add('pin-has-video');
    v.play().catch(() => {}); // a phone in low-power mode may refuse: the theme colours stay
  }

  // ---------- Face ID (a passkey on this device) ----------
  // Turned on in Settings after the PIN. The phone keeps a passkey for this site; unlocking asks it to sign a
  // fresh random challenge with the face (or fingerprint) check required. With no server, the answer is checked
  // here: right kind, our challenge and site, and the "user verified" flag set by the phone.

  const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = str => unb64(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  const bioSet = () => Boolean(read('bio'));

  // What the browser says: api (passkeys exist here at all) and platform (it reports a face/fingerprint check on
  // this device). iOS can report platform: false from a home-screen app and still do Face ID, so only api is
  // needed to try.
  async function bioSupport() {
    const api = Boolean(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create && window.isSecureContext);
    let platform = null;
    if (api && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) {
      try { platform = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); } catch { platform = null; }
    }
    return { api, platform };
  }
  const bioAvailable = async () => (await bioSupport()).api;

  // Asks the phone; resolves true when the face check passed, false otherwise (cancelled, failed, not set)
  async function bioCheck() {
    const rec = read('bio');
    if (!rec) return false;
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    try {
      const cred = await navigator.credentials.get({ publicKey: {
        challenge, rpId: location.hostname, userVerification: 'required', timeout: 60000,
        allowCredentials: [{ type: 'public-key', id: unb64url(rec.id), transports: ['internal'] }],
      } });
      const client = JSON.parse(new TextDecoder().decode(cred.response.clientDataJSON));
      const flags = new Uint8Array(cred.response.authenticatorData)[32];
      return client.type === 'webauthn.get' && client.challenge === b64url(challenge)
        && client.origin === location.origin && b64url(cred.rawId) === rec.id && (flags & 0x04) !== 0;
    } catch {
      return false;
    }
  }

  // Settings: the PIN first, then the phone makes the passkey. Resolves true when done, or a message
  async function bioEnable() {
    if (!(await bioAvailable())) return 'เบราว์เซอร์นี้ไม่มีระบบ passkey จึงใช้ Face ID ไม่ได้';
    if (!(await askCurrent('ใส่ PIN เพื่อเปิด Face ID'))) return false;
    try {
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { id: location.hostname, name: 'งบรายเดือน' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'งบรายเดือน', displayName: 'งบรายเดือน' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
        timeout: 60000,
      } });
      write('bio', { id: b64url(cred.rawId) });
      return true;
    } catch (err) {
      // The phone's own words, so the cause shows (e.g. iCloud Keychain off, or no passcode set)
      if (err && err.name === 'NotAllowedError') return 'ยกเลิกแล้ว หรือ iPhone ไม่อนุญาต (ลองเปิด iCloud Keychain / รหัสผ่าน ในการตั้งค่า iPhone แล้วลองใหม่)';
      return `เปิด Face ID ไม่ได้ (${err && err.name}: ${err && err.message})`;
    }
  }
  const bioDisable = () => write('bio', null);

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
        ${opts.onBio ? '<button type="button" data-pin="bio" class="pin-bio"><span aria-hidden="true">🙂</span> สแกนหน้า (Face ID)</button>' : ''}
        ${opts.cancel ? '<button type="button" data-pin="cancel" class="pin-cancel">ยกเลิก</button>' : ''}
      </div>`;
    document.body.appendChild(root);
    if (opts.video) addVideo(root);
    const $ = s => root.querySelector(s);
    let entry = '';
    let busy = false;
    let bioRunning = false;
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
      async function press(k, quiet = false) {
        if (busy) return;
        if (k === 'cancel') return close(null);
        if (k === 'forgot') return opts.onForgot && opts.onForgot();
        if (k === 'bio') { // the face check (allowed even while PIN tries are blocked); the PIN keys stay usable meanwhile
          if (bioRunning) return;
          bioRunning = true;
          const ok = await opts.onBio();
          bioRunning = false;
          if (!root.isConnected) return; // the PIN got there first
          if (ok) return close(true);
          if (!quiet) msg('สแกนหน้าไม่ผ่าน ใส่ PIN แทนได้'); // the automatic try may just need a tap first
          return;
        }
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
        // Not the Face ID button: Safari only asks for a face from a full tap (its click)
        if (!b || e.pointerType === 'mouse' || b.dataset.pin === 'bio') return;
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
      // The lock screen asks for the face straight away; if the phone wants a tap first, the button is there
      if (opts.onBio && opts.bioAuto) setTimeout(() => { if (root.isConnected) press('bio', true); }, 300);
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
      title, sub: 'ใส่รหัส PIN 6 หลัก', cancel, forgot: !cancel, guard: true, onForgot: onForgot, video: !cancel,
      onBio: !cancel && bioSet() ? async () => { const ok = await bioCheck(); if (ok) write('pinFails', null); return ok; } : null,
      bioAuto: true,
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
    write('bio', null);
    write('pinFails', null);
    write('pinDelay', null);
    cover(false);
  }

  return { isSet, isLocked: () => locked, gate, lockNow, setup, change, disable, clear, delay, setDelay, videoInfo, setVideo, setLoopEnd, clearVideo, bioSet, bioAvailable, bioSupport, bioEnable, bioDisable };
})();
