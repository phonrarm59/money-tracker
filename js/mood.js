'use strict';
// The "อารมณ์" tab: a little 3D man looking at his phone. His mood follows the money left this cycle
// (MOODS in app.js). Built from simple shapes with three.js (js/vendor, MIT licence), which is loaded
// only when this tab is first opened. One renderer is kept for the whole session: leaving the tab only
// stops the animation, and coming back moves the same canvas into the new page.
//
// Axes: the man faces +z (the camera). Arm and leg pivots rotate about x (negative = swing forward) and
// z (positive raises the arm on the +x side outward).
//
// Instead of him, the user can pick their own model (.glb) in Settings. It is kept only on this device,
// in its own small database (never in backups or the cloud copy), and plays one of its own animations
// per mood.

const Mood = (() => {
  const THREE_URL = new URL('vendor/three.module.min.js', document.currentScript.src).href;
  const LOADER_URL = new URL('vendor/GLTFLoader.js', document.currentScript.src).href;
  // Test pages set MONEY_DB_NAME, so their model database is separate too
  const MODEL_DB = (window.MONEY_DB_NAME || 'money-db') + '-character';
  const MOOD_KEYS = ['ecstatic', 'happy', 'neutral', 'sad', 'miserable'];
  const FIG_HEIGHT = 2.4; // a model is scaled to about the built-in man's height
  let T = null;
  let loading = null;
  let ctx = null; // everything three.js, built once
  let stage = null;
  let resizeObs = null;
  let raf = 0;
  let state = { mood: 'neutral', label: '', amount: '', emoji: '🙂' };
  let meta; // the user's model without its bytes: { name, size, savedAt, clips: [{ name, duration }], map: { mood: clip index or -1 } }, null for none, undefined before reading
  let parsed = null; // promise of { savedAt, gltf } for that model

  const COLORS = {
    skin: 0xf6caa8, hair: 0x2a1d17, shirt: 0xdc2626, shirtDark: 0xb91c1c, pants: 0x334155,
    shoe: 0x1f1a1a, phone: 0x1f1a1a, mouth: 0x7f1d1d, brow: 0x2a1d17, blush: 0xfb7185,
    tear: 0x60a5fa, cloud: 0x94a3b8, coin: 0xfbbf24, ground: 0xffe4e6,
  };

  // ---------- building the scene ----------

  function mat(color, extra = {}) {
    return new T.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05, ...extra });
  }
  function mesh(geo, material, x = 0, y = 0, z = 0) {
    const m = new T.Mesh(geo, material);
    m.position.set(x, y, z);
    return m;
  }
  function group(parent, x = 0, y = 0, z = 0) {
    const g = new T.Group();
    g.position.set(x, y, z);
    parent.add(g);
    return g;
  }
  const capsule = (r, len) => new T.CapsuleGeometry(r, len, 6, 14);
  const sphere = (r, w = 20, h = 14) => new T.SphereGeometry(r, w, h);

  // An arm hanging from a shoulder pivot; returns { shoulder, elbow, hand }
  function arm(parent, x, shirt, skin) {
    const shoulder = group(parent, x, 0.72, 0);
    shoulder.add(mesh(capsule(0.095, 0.26), shirt, 0, -0.18, 0));
    const elbow = group(shoulder, 0, -0.38, 0);
    elbow.add(mesh(capsule(0.08, 0.24), skin, 0, -0.17, 0));
    const hand = group(elbow, 0, -0.38, 0);
    hand.add(mesh(sphere(0.095), skin));
    return { shoulder, elbow, hand };
  }

  function leg(parent, x, pants, shoe) {
    const hip = group(parent, x, 0, 0);
    hip.add(mesh(capsule(0.12, 0.52), pants, 0, -0.4, 0));
    const foot = mesh(sphere(0.13), shoe, 0, -0.8, 0.07);
    foot.scale.set(1, 0.6, 1.5);
    hip.add(foot);
    return hip;
  }

  // The phone's screen: the money left, drawn on a canvas
  function drawScreen() {
    const c = ctx.screenCanvas;
    const g = c.getContext('2d');
    const W = c.width, H = c.height;
    g.clearRect(0, 0, W, H);
    const bg = g.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#ef4444');
    bg.addColorStop(1, '#9f1239');
    g.fillStyle = bg;
    g.fillRect(0, 0, W, H);
    g.fillStyle = 'rgba(255,255,255,0.12)';
    g.beginPath();
    g.arc(W * 0.95, H * 0.95, W * 0.6, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.font = '600 30px "Noto Sans Thai", sans-serif';
    g.fillText(state.label, W / 2, H * 0.3);
    // Shrink long amounts so they fit the screen
    let size = 62;
    do {
      g.font = `800 ${size}px "Noto Sans Thai", sans-serif`;
      size -= 4;
    } while (g.measureText(state.amount).width > W * 0.88 && size > 20);
    g.fillText(state.amount, W / 2, H * 0.47);
    g.font = '120px sans-serif';
    g.fillText(state.emoji, W / 2, H * 0.82);
    ctx.screenTex.needsUpdate = true;
  }

  function build() {
    const renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.className = 'mood-canvas';

    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(32, 1, 0.1, 50);

    scene.add(new T.HemisphereLight(0xffffff, 0xfbcfe8, 1.7));
    const sun = new T.DirectionalLight(0xffffff, 2.2);
    sun.position.set(3, 6, 5);
    scene.add(sun);
    const rim = new T.DirectionalLight(0xfecaca, 1.2);
    rim.position.set(-4, 3, -4);
    scene.add(rim);

    const skin = mat(COLORS.skin);
    const shirt = mat(COLORS.shirt);
    const pants = mat(COLORS.pants);
    const shoe = mat(COLORS.shoe);
    const dark = mat(COLORS.hair, { roughness: 0.8 });

    // Ground: a soft disc and a shadow that shrinks while he is in the air
    const ground = mesh(new T.CircleGeometry(1.5, 48), mat(COLORS.ground, { roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
    const shadow = mesh(new T.CircleGeometry(0.55, 32), new T.MeshBasicMaterial({ color: 0x7f1d1d, transparent: true, opacity: 0.16 }), 0, 0.005, 0);
    shadow.rotation.x = -Math.PI / 2;
    scene.add(shadow);

    const rig = group(scene); // turned by dragging
    const body = group(rig, 0, 0.95, 0); // the hips; moves up and down
    const legs = [leg(body, 0.17, pants, shoe), leg(body, -0.17, pants, shoe)];

    const spine = group(body); // bends forward when sad
    const torso = mesh(capsule(0.3, 0.42), shirt, 0, 0.42, 0);
    torso.scale.set(1, 1, 0.78);
    spine.add(torso);
    const collar = mesh(new T.TorusGeometry(0.15, 0.03, 8, 24), mat(COLORS.shirtDark), 0, 0.79, 0);
    collar.rotation.x = Math.PI / 2;
    spine.add(collar);
    const armR = arm(spine, 0.4, shirt, skin); // +x side
    const armL = arm(spine, -0.4, shirt, skin); // -x side, holds the phone

    const neck = group(spine, 0, 0.82, 0);
    neck.add(mesh(capsule(0.08, 0.06), skin, 0, 0.04, 0));
    const head = group(neck, 0, 0.36, 0);
    head.add(mesh(sphere(0.33, 32, 24), skin));
    const hair = mesh(new T.SphereGeometry(0.345, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.5), dark);
    hair.rotation.x = -0.55; // tipped back so the fringe stays above the eyes
    head.add(hair);
    for (const x of [-0.33, 0.33]) head.add(mesh(sphere(0.07), skin, x, 0, 0));

    // Face
    const eyeMat = mat(0x111111, { roughness: 0.3 });
    const eyes = [mesh(sphere(0.042), eyeMat, 0.12, 0.04, 0.3), mesh(sphere(0.042), eyeMat, -0.12, 0.04, 0.3)];
    eyes.forEach(e => head.add(e));
    // Closed happy eyes: little arches (^ ^)
    const arch = new T.TorusGeometry(0.045, 0.014, 6, 16, Math.PI);
    const happyEyes = [mesh(arch, eyeMat, 0.12, 0.03, 0.31), mesh(arch, eyeMat, -0.12, 0.03, 0.31)];
    happyEyes.forEach(e => head.add(e));
    const browGeo = new T.BoxGeometry(0.11, 0.024, 0.02);
    const brows = [mesh(browGeo, mat(COLORS.brow), 0.12, 0.15, 0.3), mesh(browGeo, mat(COLORS.brow), -0.12, 0.15, 0.3)];
    brows.forEach(b => head.add(b));
    const mouthMat = mat(COLORS.mouth, { roughness: 0.4 });
    const arcGeo = new T.TorusGeometry(0.075, 0.016, 8, 20, Math.PI);
    const smile = mesh(arcGeo, mouthMat, 0, -0.08, 0.3);
    smile.rotation.z = Math.PI; // ∪
    const frown = mesh(arcGeo, mouthMat, 0, -0.15, 0.3); // ∩
    const flat = mesh(new T.BoxGeometry(0.11, 0.02, 0.02), mouthMat, 0, -0.12, 0.31);
    const open = mesh(new T.CircleGeometry(0.1, 24, Math.PI, Math.PI), mouthMat, 0, -0.07, 0.315); // D-shaped grin
    open.rotation.x = -0.15;
    [smile, frown, flat, open].forEach(m => head.add(m));
    const blushMat = new T.MeshBasicMaterial({ color: COLORS.blush, transparent: true, opacity: 0.5 });
    const blush = [mesh(new T.CircleGeometry(0.05, 16), blushMat, 0.2, -0.05, 0.28), mesh(new T.CircleGeometry(0.05, 16), blushMat, -0.2, -0.05, 0.28)];
    blush[0].rotation.y = 0.5;
    blush[1].rotation.y = -0.5;
    blush.forEach(b => head.add(b));
    const tearMat = mat(COLORS.tear, { roughness: 0.1, transparent: true, opacity: 0.9 });
    const tears = [0.12, -0.12].map(x => {
      const t = mesh(sphere(0.022, 10, 8), tearMat, x, 0, 0.31);
      t.scale.set(1, 1.4, 1);
      t.userData.x = x;
      head.add(t);
      return t;
    });

    // Phone in the -x hand; its screen (+z) is turned to his face or, when he shows it off, to the camera
    const phone = group(armL.hand, 0, -0.06, 0.05);
    phone.add(mesh(new T.BoxGeometry(0.27, 0.48, 0.035), mat(COLORS.phone, { roughness: 0.3 })));
    const screenCanvas = document.createElement('canvas');
    screenCanvas.width = 256;
    screenCanvas.height = 448;
    const screenTex = new T.CanvasTexture(screenCanvas);
    screenTex.colorSpace = T.SRGBColorSpace;
    phone.add(mesh(new T.PlaneGeometry(0.24, 0.44), new T.MeshBasicMaterial({ map: screenTex, toneMapped: false }), 0, 0, 0.0185));

    // Rain cloud for the worst mood
    const cloud = group(head, 0, 0.75, 0);
    const cloudMat = mat(COLORS.cloud, { roughness: 1 });
    for (const [x, y, r] of [[0, 0, 0.2], [0.2, -0.04, 0.15], [-0.2, -0.04, 0.15], [0.1, 0.1, 0.14], [-0.1, 0.08, 0.13]]) cloud.add(mesh(sphere(r, 14, 10), cloudMat, x, y, 0));
    const drops = Array.from({ length: 8 }, (_, i) => {
      const d = mesh(new T.CylinderGeometry(0.012, 0.012, 0.09, 6), tearMat, (i / 7 - 0.5) * 0.45, -0.2, (i % 2 ? 0.06 : -0.06));
      d.userData.offset = i / 8;
      cloud.add(d);
      return d;
    });

    // Gold coins raining down for the best mood
    const coinGeo = new T.CylinderGeometry(0.09, 0.09, 0.025, 20);
    const coinMat = mat(COLORS.coin, { metalness: 0.7, roughness: 0.25, emissive: 0x7c4a03, emissiveIntensity: 0.25 });
    const coins = Array.from({ length: 14 }, (_, i) => {
      const c = group(scene);
      const face = mesh(coinGeo, coinMat);
      face.rotation.x = Math.PI / 2; // flat side toward the camera; the group spins it like a tossed coin
      c.add(face);
      c.userData = { a: (i / 14) * Math.PI * 2, r: 0.7 + (i % 3) * 0.25, speed: 0.6 + (i % 4) * 0.15, offset: i / 14 };
      return c;
    });

    ctx = {
      renderer, scene, camera, rig, body, spine, neck, head, armR, armL, legs, phone, screenCanvas, screenTex,
      eyes, happyEyes, brows, smile, frown, flat, open, blush, tears, cloud, drops, coins, shadow,
      cur: null, clock: new T.Clock(), spin: 0, spinVel: 0, dragging: false,
    };
    bindDrag(renderer.domElement);
  }

  // Drag sideways to turn him around; he turns back slowly on his own
  function bindDrag(el) {
    let lastX = 0;
    el.addEventListener('pointerdown', e => { ctx.dragging = true; lastX = e.clientX; el.setPointerCapture(e.pointerId); });
    el.addEventListener('pointermove', e => {
      if (!ctx.dragging) return;
      ctx.spinVel = (e.clientX - lastX) * 0.012;
      ctx.spin += ctx.spinVel;
      lastX = e.clientX;
    });
    const end = () => { ctx.dragging = false; };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // ---------- poses ----------

  // Target joint angles for a mood at time t. Missing joints default to 0.
  function pose(mood, t) {
    // The -x arm holds the phone in front of his chest (lSz > 0 brings it in toward the middle)
    const p = { bodyY: 0, spineX: 0, neckX: 0.3, neckZ: 0, rSx: 0, rSz: 0.12, rEx: 0, lSx: -0.85, lSz: 0.5, lEx: -1.15, hipX: 0, legSpread: 0, show: false };
    const breathe = Math.sin(t * 2) * 0.02;
    switch (mood) {
      case 'ecstatic': {
        const hop = Math.abs(Math.sin(t * 5));
        Object.assign(p, {
          bodyY: hop * 0.45, neckX: -0.15, neckZ: Math.sin(t * 5) * 0.12,
          rSx: -0.2, rSz: 2.5 + Math.sin(t * 10) * 0.25, rEx: -0.5,
          lSx: -0.2, lSz: -2.5 - Math.sin(t * 10) * 0.25, lEx: -0.5,
          legSpread: hop * 0.25, show: true,
        });
        break;
      }
      case 'happy': {
        const pump = Math.max(0, Math.sin(t * 3.2));
        Object.assign(p, {
          bodyY: Math.abs(Math.sin(t * 3.2)) * 0.08, neckX: 0.15 - pump * 0.2, neckZ: Math.sin(t * 1.6) * 0.08,
          rSx: -0.4 - pump * 2.2, rSz: 0.35, rEx: -0.6 - pump * 1.2,
        });
        break;
      }
      case 'neutral':
        Object.assign(p, { spineX: 0.04 + breathe, neckX: 0.38, neckZ: Math.sin(t * 0.7) * 0.05 });
        break;
      case 'sad':
        Object.assign(p, {
          spineX: 0.22 + breathe, neckX: 0.6, neckZ: Math.sin(t * 0.8) * 0.12,
          rSx: 0.05, rSz: 0.05, lSx: -0.6, lSz: 0.45, lEx: -0.9,
        });
        break;
      case 'miserable':
        Object.assign(p, {
          bodyY: -0.72, hipX: -1.45, spineX: 0.32 + Math.sin(t * 6) * 0.03, neckX: 0.42, neckZ: Math.sin(t * 1.3) * 0.1,
          rSx: -0.9, rSz: 0.25, rEx: -0.5, lSx: -0.75, lSz: 0.35, lEx: -0.7,
        });
        break;
    }
    return p;
  }

  function face(mood, t) {
    const c = ctx;
    const blink = mood !== 'ecstatic' && (t % 3.6) < 0.12;
    const showHappyEyes = mood === 'ecstatic';
    c.eyes.forEach(e => { e.visible = !showHappyEyes; e.scale.y = blink ? 0.15 : 1; });
    c.happyEyes.forEach(e => { e.visible = showHappyEyes; });
    c.smile.visible = mood === 'happy';
    c.open.visible = mood === 'ecstatic';
    c.flat.visible = mood === 'neutral';
    c.frown.visible = mood === 'sad' || mood === 'miserable';
    c.frown.scale.set(1, mood === 'sad' ? 0.55 : 1, 1);
    c.blush.forEach(b => { b.visible = mood === 'ecstatic' || mood === 'happy'; });
    // Brows: raised when happy, inner ends up when sad
    const tilt = { ecstatic: 0, happy: 0, neutral: 0, sad: 0.3, miserable: 0.45 }[mood];
    const lift = { ecstatic: 0.04, happy: 0.02, neutral: 0, sad: 0.01, miserable: 0.02 }[mood];
    c.brows[0].rotation.z = -tilt;
    c.brows[1].rotation.z = tilt;
    c.brows.forEach(b => { b.position.y = 0.15 + lift; });
    // Tears run down from the eyes
    c.tears.forEach((tear, i) => {
      const on = mood === 'miserable' || (mood === 'sad' && i === 0);
      tear.visible = on;
      if (!on) return;
      const k = ((t * (mood === 'miserable' ? 0.9 : 0.45)) + i * 0.5) % 1;
      tear.position.set(tear.userData.x * (1 + k * 0.25), -0.02 - k * 0.3, 0.3 - k * 0.04);
      tear.material.opacity = 0.9 * (1 - k * 0.7);
    });
    c.cloud.visible = mood === 'miserable';
    c.drops.forEach(d => {
      const k = (t * 1.6 + d.userData.offset) % 1;
      d.position.y = -0.2 - k * 0.5;
      d.visible = c.cloud.visible && k < 0.85;
    });
    c.coins.forEach(coin => {
      coin.visible = mood === 'ecstatic';
      if (!coin.visible) return;
      const u = coin.userData;
      const k = (t * u.speed * 0.5 + u.offset) % 1;
      coin.position.set(Math.cos(u.a + t * 0.3) * u.r, 3.2 - k * 3.3, Math.sin(u.a + t * 0.3) * u.r * 0.6);
      coin.rotation.set(0.3, t * 4 + u.a, 0);
    });
  }

  function apply(p, dt) {
    const c = ctx;
    if (!c.cur) c.cur = { ...p };
    const k = Math.min(1, dt * 7);
    for (const key of Object.keys(p)) if (typeof p[key] === 'number') c.cur[key] += (p[key] - c.cur[key]) * k;
    const q = c.cur;
    c.body.position.y = 0.95 + q.bodyY;
    c.spine.rotation.x = q.spineX;
    c.neck.rotation.set(q.neckX, 0, q.neckZ);
    c.armR.shoulder.rotation.set(q.rSx, 0, q.rSz);
    c.armR.elbow.rotation.x = q.rEx;
    c.armL.shoulder.rotation.set(q.lSx, 0, q.lSz);
    c.armL.elbow.rotation.x = q.lEx;
    c.legs[0].rotation.set(q.hipX, 0, q.legSpread);
    c.legs[1].rotation.set(q.hipX, 0, -q.legSpread);
    const air = Math.max(0, q.bodyY);
    c.shadow.scale.setScalar(1 - Math.min(air, 0.5) * 0.8);
    c.shadow.material.opacity = 0.16 * (1 - Math.min(air, 0.5));
    // Phone screen faces his eyes, or the camera when he is showing it off
    c.scene.updateMatrixWorld();
    const target = new T.Vector3();
    c.head.localToWorld(target.set(0, 0.04, 0.3));
    // Between his eyes and the camera, so the screen is also partly visible to us; facing us when showing off
    target.lerp(c.camera.position, p.show ? 1 : 0.3);
    c.phone.lookAt(target);
  }

  function frame() {
    raf = requestAnimationFrame(frame);
    const c = ctx;
    const dt = Math.min(c.clock.getDelta(), 0.1);
    const t = c.clock.elapsedTime;
    if (!c.dragging) {
      c.spinVel *= 0.92;
      c.spin += c.spinVel;
      c.spin *= 0.97; // drifts back to facing the camera
    }
    c.rig.rotation.y = c.spin + Math.sin(t * 0.4) * 0.18;
    if (c.fig) {
      playFor(state.mood);
      c.fig.mixer.update(dt);
    } else {
      apply(pose(state.mood, t), dt);
    }
    face(state.mood, t); // also the rain cloud and the coins, which the user's model gets too
    c.renderer.render(c.scene, c.camera);
  }

  // ---------- the user's own model ----------

  function modelDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(MODEL_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  // Runs fn(store) in one transaction; resolves with the result of the request fn returns
  async function modelTx(mode, fn) {
    const db = await modelDb();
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

  async function loadGltf(data) {
    if (!T) T = await (loading || (loading = import(THREE_URL)));
    const { GLTFLoader } = await import(LOADER_URL);
    return new GLTFLoader().parseAsync(data, '');
  }

  // Which animation fits a mood, from its name; anything else gets the idle one (or the first)
  const HINTS = {
    ecstatic: /victory|win|cheer|celebrat|dance|jump|joy|excite/i,
    happy: /happy|smile|wave|clap|cheer|joy/i,
    neutral: /idle|stand|std|breath|wait|rest/i,
    sad: /sad|tired|exhaust|sigh|lose|lost|defeat/i,
    miserable: /cry|kneel|sit|defeat|lose|lost|death|die|dead/i,
  };
  function guessMap(clips) {
    const find = re => clips.findIndex(c => re.test(c.name));
    const idle = clips.length ? Math.max(0, find(HINTS.neutral)) : -1;
    return Object.fromEntries(MOOD_KEYS.map(k => {
      const i = find(HINTS[k]);
      return [k, i >= 0 ? i : idle];
    }));
  }

  async function modelInfo() {
    if (meta === undefined) meta = (await modelTx('readonly', s => s.get('info')).catch(() => null)) || null;
    return meta;
  }

  // Checks and keeps a picked .glb file; resolves with its info
  async function saveModel(file) {
    const data = await file.arrayBuffer();
    const magic = new TextDecoder().decode(new Uint8Array(data, 0, Math.min(4, data.byteLength)));
    if (magic !== 'glTF') throw new Error('ไฟล์นี้ไม่ใช่โมเดล .glb');
    let gltf;
    try {
      gltf = await loadGltf(data);
    } catch (err) {
      throw new Error(`เปิดโมเดลไม่ได้: ${err.message || err}`);
    }
    let meshes = 0;
    gltf.scene.traverse(o => { if (o.isMesh) meshes++; });
    if (!meshes) throw new Error('ไฟล์นี้ไม่มีตัวโมเดล');
    const clips = gltf.animations.map(a => ({ name: a.name || '', duration: a.duration }));
    const info = { name: file.name || 'model.glb', size: data.byteLength, savedAt: Date.now(), clips, map: guessMap(clips) };
    try {
      await modelTx('readwrite', s => { s.put(data, 'data'); return s.put(info, 'info'); });
    } catch (err) {
      throw new Error(err && err.name === 'QuotaExceededError' ? 'พื้นที่ในเครื่องไม่พอเก็บไฟล์นี้' : `บันทึกโมเดลไม่ได้: ${err && err.message}`);
    }
    meta = info;
    parsed = Promise.resolve({ savedAt: info.savedAt, gltf });
    parsed.savedAt = info.savedAt;
    if (ctx && stage) showFigure(await parsed);
    return info;
  }

  // Which of the model's animations plays for a mood (-1: stand still)
  async function setClip(mood, index) {
    const info = await modelInfo();
    if (!info) return;
    info.map = { ...info.map, [mood]: index };
    await modelTx('readwrite', s => s.put(info, 'info'));
  }

  // Back to the built-in man; the file is deleted from this device
  async function clearModel() {
    await modelTx('readwrite', s => { s.delete('data'); return s.delete('info'); });
    meta = null;
    parsed = null;
    if (ctx) showFigure(null);
  }

  // Shows the user's model (loaded once per session) or the built-in man
  async function ensureFigure() {
    const info = await modelInfo();
    if (!info) return showFigure(null);
    if (!parsed || parsed.savedAt !== info.savedAt) {
      const p = modelTx('readonly', s => s.get('data')).then(loadGltf).then(gltf => ({ savedAt: info.savedAt, gltf }));
      p.savedAt = info.savedAt;
      p.catch(() => { if (parsed === p) parsed = null; });
      parsed = p;
    }
    showFigure(await parsed);
  }

  function disposeTree(obj) {
    obj.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      for (const m of [].concat(o.material || [])) {
        for (const v of Object.values(m)) if (v && v.isTexture) v.dispose();
        m.dispose();
      }
    });
  }

  function showFigure(loaded) {
    const c = ctx;
    if (c.fig && c.fig.src === loaded) return;
    if (c.fig) {
      c.fig.mixer.stopAllAction();
      c.rig.remove(c.fig.holder);
      if (!loaded || c.fig.src.gltf !== loaded.gltf) disposeTree(c.fig.holder);
      c.fig = null;
    }
    c.body.visible = !loaded;
    if (!loaded) {
      c.head.add(c.cloud);
      c.cloud.position.set(0, 0.75, 0);
      c.cloud.scale.setScalar(1);
      return;
    }
    const model = loaded.gltf.scene;
    const clips = loaded.gltf.animations;
    const holder = new T.Group();
    holder.add(model);
    c.rig.add(holder);
    const mixer = new T.AnimationMixer(model);
    // Measure it in its idle pose (or as it comes), then scale it to his height with its feet on the ground
    model.position.set(0, 0, 0);
    model.scale.setScalar(1);
    const idle = clips[meta && meta.map ? meta.map.neutral : -1];
    if (idle) {
      mixer.clipAction(idle).play();
      mixer.update(0);
    }
    holder.updateMatrixWorld(true);
    const box = new T.Box3().setFromObject(model, true);
    mixer.stopAllAction();
    const size = box.getSize(new T.Vector3());
    const k = FIG_HEIGHT / (size.y || 1);
    model.scale.setScalar(k);
    model.position.set(-(box.min.x + box.max.x) / 2 * k, -box.min.y * k, -(box.min.z + box.max.z) / 2 * k);
    model.traverse(o => { if (o.isMesh) o.frustumCulled = false; }); // animated parts can leave their bind-pose bounds
    holder.add(c.cloud);
    c.cloud.position.set(0, FIG_HEIGHT + 0.45, 0);
    c.cloud.scale.setScalar(1.3);
    c.fig = { src: loaded, holder, mixer, clips, action: null, index: null };
  }

  // Cross-fades to the animation chosen for this mood
  function playFor(mood) {
    const f = ctx.fig;
    const index = meta && meta.map && Number.isInteger(meta.map[mood]) ? meta.map[mood] : -1;
    if (f.index === index) return;
    f.index = index;
    const next = f.clips[index] ? f.mixer.clipAction(f.clips[index]) : null;
    if (next) next.reset().setLoop(T.LoopRepeat, Infinity).fadeIn(0.35).play();
    if (f.action && f.action !== next) f.action.fadeOut(0.35);
    f.action = next;
  }

  function fit() {
    if (!ctx || !stage) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    ctx.renderer.setSize(w, h, false);
    ctx.camera.aspect = w / h;
    // Keep his whole body in view on narrow screens
    ctx.camera.position.set(0, 1.75, Math.max(7.4, 7.4 * (0.9 / ctx.camera.aspect)));
    ctx.camera.lookAt(0, 1.5, 0);
    ctx.camera.updateProjectionMatrix();
  }

  // ---------- public ----------

  // Shows him in el (an empty element sized by CSS) with { mood, label, amount, emoji }
  async function mount(el, next) {
    stage = el;
    state = { ...state, ...next };
    try {
      if (!T) T = await (loading || (loading = import(THREE_URL)));
      if (stage !== el) return; // left the tab while loading
      if (!ctx) build();
    } catch (err) {
      console.error('mood scene', err);
      el.classList.add('mood-failed');
      el.insertAdjacentHTML('beforeend', `<div class="mood-fallback" aria-hidden="true">${state.emoji}</div>`);
      return;
    }
    try {
      await ensureFigure();
    } catch (err) {
      console.error('own model', err); // keep the built-in man
      showFigure(null);
    }
    if (stage !== el) return;
    el.classList.add('mood-ready');
    el.prepend(ctx.renderer.domElement);
    if (document.fonts && document.fonts.load) await document.fonts.load('800 40px "Noto Sans Thai"').catch(() => {});
    drawScreen();
    if (resizeObs) resizeObs.disconnect();
    resizeObs = new ResizeObserver(fit);
    resizeObs.observe(el);
    fit();
    cancelAnimationFrame(raf);
    ctx.clock.getDelta();
    frame();
  }

  // Changes the mood without rebuilding
  function set(next) {
    state = { ...state, ...next };
    if (ctx) drawScreen();
  }

  // What is on screen, for the test pages
  function figure() {
    if (!ctx || !ctx.fig) return { own: false, clip: null };
    return { own: true, clip: ctx.fig.action ? ctx.fig.action.getClip().name : null };
  }

  // Leaving the tab: stop drawing
  function unmount() {
    cancelAnimationFrame(raf);
    raf = 0;
    if (resizeObs) resizeObs.disconnect();
    resizeObs = null;
    stage = null;
  }

  return { mount, set, unmount, modelInfo, saveModel, setClip, clearModel, figure };
})();
