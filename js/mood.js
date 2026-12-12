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
  // Test and demo pages set MONEY_DB_NAME (some after this file loads), so their model database is separate too
  const modelDbName = () => (window.MONEY_DB_NAME || 'money-db') + '-character';
  const MOOD_KEYS = ['ecstatic', 'happy', 'neutral', 'sad', 'miserable'];
  const FIG_HEIGHT = 2.7; // a model (hair included) is scaled to about the built-in man's size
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

  // Colours that follow the app's theme (html data-theme): his clothes, the ground and the phone screen
  function themed() {
    const dark = document.documentElement.dataset.tone === 'dark';
    if (document.documentElement.dataset.theme === 'fighter') {
      return { shirt: 0xf97316, shirtDark: 0x1d4ed8, pants: 0x1e3a8a, ground: dark ? 0x6b5a3e : 0xf5deb3, screen: ['#1d4ed8', '#172554'] };
    }
    return { shirt: COLORS.shirt, shirtDark: COLORS.shirtDark, pants: COLORS.pants, ground: dark ? 0x3a2a30 : COLORS.ground, screen: ['#ef4444', '#9f1239'] };
  }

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
    const [from, to] = themed().screen;
    bg.addColorStop(0, from);
    bg.addColorStop(1, to);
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
    const look = themed();
    const shirt = mat(look.shirt);
    const pants = mat(look.pants);
    const shoe = mat(COLORS.shoe);
    const dark = mat(COLORS.hair, { roughness: 0.8 });

    // Ground: a soft disc and a shadow that shrinks while he is in the air
    const ground = mesh(new T.CircleGeometry(1.5, 48), mat(look.ground, { roughness: 1 }));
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
    const collar = mesh(new T.TorusGeometry(0.15, 0.03, 8, 24), mat(look.shirtDark), 0, 0.79, 0);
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
      mats: { shirt, pants, collar: collar.material, ground: ground.material },
      hairMat: dark, fx: buildPower(scene), power: null, camBase: new T.Vector3(0, 1.75, 7.4),
    };
    bindDrag(renderer.domElement);
  }

  // Drag sideways to turn him around (he turns back slowly on his own); a tap powers him up
  function bindDrag(el) {
    let lastX = 0, downX = 0, downY = 0, downAt = 0;
    el.addEventListener('pointerdown', e => {
      ctx.dragging = true;
      lastX = downX = e.clientX;
      downY = e.clientY;
      downAt = Date.now();
      try { el.setPointerCapture(e.pointerId); } catch { /* a pointer the browser no longer tracks */ }
    });
    el.addEventListener('pointermove', e => {
      if (!ctx.dragging) return;
      ctx.spinVel = (e.clientX - lastX) * 0.012;
      ctx.spin += ctx.spinVel;
      lastX = e.clientX;
    });
    el.addEventListener('pointerup', e => {
      ctx.dragging = false;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) < 10 && Date.now() - downAt < 450) powerUp();
    });
    el.addEventListener('pointercancel', () => { ctx.dragging = false; });
  }

  // ---------- powering up (tap the character) ----------
  // A golden flame aura, two light pillars, rocks lifting off the ground, a dust ring, a gold light on him and a
  // shaking camera, for POWER_TIME seconds; meanwhile he takes the 'power' pose (see pose and figPose).
  const POWER_TIME = 3.6;

  function flameTexture() {
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 128;
    const g = c.getContext('2d');
    g.translate(32, 80);
    g.scale(1, 2.2); // a tall teardrop from a round glow
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, 30);
    grad.addColorStop(0, 'rgba(255,255,240,1)');
    grad.addColorStop(0.35, 'rgba(255,230,90,0.9)');
    grad.addColorStop(0.7, 'rgba(255,170,20,0.35)');
    grad.addColorStop(1, 'rgba(255,140,0,0)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(0, 0, 30, 0, Math.PI * 2);
    g.fill();
    const tex = new T.CanvasTexture(c);
    tex.colorSpace = T.SRGBColorSpace;
    return tex;
  }
  function beamTexture() {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 256;
    const g = c.getContext('2d');
    const across = g.createLinearGradient(0, 0, 32, 0);
    across.addColorStop(0, 'rgba(255,220,80,0)');
    across.addColorStop(0.5, 'rgba(255,250,200,1)');
    across.addColorStop(1, 'rgba(255,220,80,0)');
    g.fillStyle = across;
    g.fillRect(0, 0, 32, 256);
    g.globalCompositeOperation = 'destination-in';
    const along = g.createLinearGradient(0, 0, 0, 256);
    along.addColorStop(0, 'rgba(0,0,0,0)');
    along.addColorStop(0.25, 'rgba(0,0,0,1)');
    along.addColorStop(1, 'rgba(0,0,0,1)');
    g.fillStyle = along;
    g.fillRect(0, 0, 32, 256);
    const tex = new T.CanvasTexture(c);
    tex.colorSpace = T.SRGBColorSpace;
    return tex;
  }

  function buildPower(scene) {
    const root = group(scene);
    root.visible = false;
    const glowMat = extra => new T.SpriteMaterial({ map: flameTexture(), color: 0xffe066, blending: T.AdditiveBlending, transparent: true, depthWrite: false, ...extra });
    // Flames rising around the body
    const flames = Array.from({ length: 46 }, (_, i) => {
      const sp = new T.Sprite(glowMat({}));
      sp.userData = { a: (i / 46) * Math.PI * 2 + (i % 3) * 0.4, r: 0.42 + (i % 5) * 0.09, h: (i % 7) * 0.33, speed: 0.9 + (i % 4) * 0.25, offset: (i * 0.37) % 1 };
      root.add(sp);
      return sp;
    });
    // A big soft glow behind him
    const halo = new T.Sprite(glowMat({ color: 0xffd23f }));
    halo.position.set(0, 1.45, -0.4);
    root.add(halo);
    // Light pillars on both sides, far behind
    const beamMat = new T.MeshBasicMaterial({ map: beamTexture(), color: 0xfff1a8, blending: T.AdditiveBlending, transparent: true, depthWrite: false, side: T.DoubleSide });
    const beams = [-1.55, 1.55].map(x => {
      const b = mesh(new T.PlaneGeometry(0.42, 9), beamMat, x, 4.4, -2);
      root.add(b);
      return b;
    });
    // Rocks lifting off the ground
    const rockMat = new T.MeshStandardMaterial({ color: 0xa0703f, roughness: 0.95, flatShading: true });
    const rocks = Array.from({ length: 9 }, (_, i) => {
      const r = mesh(new T.DodecahedronGeometry(0.1 + (i % 3) * 0.07, 0), rockMat);
      const a = (i / 9) * Math.PI * 2 + 0.3;
      r.userData = { a, dist: 1.25 + (i % 3) * 0.3, top: 1.2 + (i % 4) * 0.55, spin: 1 + (i % 3) };
      root.add(r);
      return r;
    });
    // A dust ring spreading on the ground
    const ring = mesh(new T.RingGeometry(0.6, 0.85, 48), new T.MeshBasicMaterial({ color: 0xfff3c4, transparent: true, depthWrite: false, blending: T.AdditiveBlending }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.02;
    root.add(ring);
    const light = new T.PointLight(0xffc533, 0, 6);
    light.position.set(0, 1.5, 1.2);
    root.add(light);
    return { root, flames, halo, beams, rocks, ring, light, gold: new T.Color(0xffd23f) };
  }

  // 0 → 1 → 0 over the power-up
  function powerLevel(now) {
    const p = ctx.power;
    if (!p) return 0;
    const e = now - p.start;
    if (e > POWER_TIME) { ctx.power = null; return 0; }
    const up = Math.min(1, e / 0.35), down = Math.min(1, (POWER_TIME - e) / 0.5);
    return Math.min(up, down);
  }

  function drawPower(pw, now) {
    const c = ctx, fx = c.fx;
    fx.root.visible = pw > 0.001;
    if (!fx.root.visible) {
      c.camera.position.copy(c.camBase);
      return;
    }
    const e = now - c.power.start;
    const flick = 0.85 + Math.sin(now * 37) * 0.08 + Math.sin(now * 23) * 0.07;
    for (const sp of fx.flames) {
      const u = sp.userData;
      const k = (now * u.speed + u.offset) % 1;
      const shrink = 1 - k * 0.65;
      const z = Math.sin(u.a + now * 0.6) * u.r * 0.7 * shrink - 0.12;
      sp.position.set(Math.cos(u.a + now * 0.6) * u.r * 1.1 * shrink, u.h + k * 1.3, z);
      sp.scale.set(0.42 * shrink * pw, 1.05 * shrink * pw, 1);
      // Flames in front of him are fainter, so the aura wraps around him instead of hiding him
      sp.material.opacity = (1 - k) * 0.75 * pw * flick * (z > 0 ? 0.3 : 1);
    }
    fx.halo.scale.set(3.1 * pw * flick, 4.2 * pw * flick, 1);
    fx.halo.material.opacity = 0.55 * pw;
    fx.beams.forEach((b, i) => { b.material.opacity = pw * (0.55 + Math.sin(now * 19 + i) * 0.2); b.scale.x = 0.8 + Math.sin(now * 11 + i * 2) * 0.25; });
    for (const r of fx.rocks) {
      const u = r.userData;
      const lift = Math.min(1, e / 2.2);
      const y = u.top * (1 - (1 - lift) ** 3) + Math.sin(now * 3 + u.a) * 0.05;
      r.position.set(Math.cos(u.a) * u.dist, y, Math.sin(u.a) * u.dist * 0.8 - 0.3);
      r.rotation.set(now * u.spin, now * u.spin * 0.7, 0);
      r.scale.setScalar(Math.max(0.001, Math.min(1, pw * 1.5)));
    }
    const rk = (now * 1.4) % 1;
    fx.ring.scale.setScalar(1 + rk * 1.6);
    fx.ring.material.opacity = (1 - rk) * 0.5 * pw;
    fx.light.intensity = 4.5 * pw * flick;
    // The camera shakes
    const sh = 0.035 * pw;
    c.camera.position.set(c.camBase.x + (Math.random() - 0.5) * sh, c.camBase.y + (Math.random() - 0.5) * sh, c.camBase.z);
  }

  function powerUp() {
    if (!ctx) return;
    ctx.power = { start: ctx.clock.elapsedTime };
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
      case 'power': { // knees bent wide, fists at his hips, chest out, head back, shaking
        const shake = (Math.sin(t * 47) + Math.sin(t * 31)) * 0.015;
        Object.assign(p, {
          bodyY: -0.13, spineX: -0.16 + shake, neckX: -0.32, neckZ: shake * 2,
          rSx: 0.35, rSz: 0.55, rEx: -1.45, lSx: 0.35, lSz: -0.55, lEx: -1.45, legSpread: 0.38, noPhone: true,
        });
        break;
      }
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
    const blink = mood !== 'ecstatic' && mood !== 'power' && (t % 3.6) < 0.12;
    const showHappyEyes = mood === 'ecstatic';
    c.eyes.forEach(e => { e.visible = !showHappyEyes; e.scale.y = blink ? 0.15 : 1; });
    c.happyEyes.forEach(e => { e.visible = showHappyEyes; });
    c.smile.visible = mood === 'happy';
    c.open.visible = mood === 'ecstatic' || mood === 'power';
    c.flat.visible = mood === 'neutral';
    c.frown.visible = mood === 'sad' || mood === 'miserable';
    c.frown.scale.set(1, mood === 'sad' ? 0.55 : 1, 1);
    c.blush.forEach(b => { b.visible = mood === 'ecstatic' || mood === 'happy'; });
    // Brows: raised when happy, inner ends up when sad
    const tilt = { ecstatic: 0, happy: 0, neutral: 0, sad: 0.3, miserable: 0.45, power: -0.4 }[mood];
    const lift = { ecstatic: 0.04, happy: 0.02, neutral: 0, sad: 0.01, miserable: 0.02, power: -0.01 }[mood];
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
    c.phone.visible = !p.noPhone;
  }

  function frame() {
    raf = requestAnimationFrame(frame);
    const c = ctx;
    const dt = Math.min(c.clock.getDelta(), 0.1);
    const t = typeof state.t === 'number' ? state.t : c.clock.elapsedTime; // state.t: a fixed moment, for checking poses
    if (!c.dragging) {
      c.spinVel *= 0.92;
      c.spin += c.spinVel;
      c.spin *= 0.97; // drifts back to facing the camera
    }
    c.rig.rotation.y = c.spin + Math.sin(t * 0.4) * 0.18;
    const now = c.clock.elapsedTime;
    const pw = powerLevel(now);
    const powering = Boolean(c.power);
    // His hair turns gold while powering up
    c.hairMat.color.setHex(COLORS.hair).lerp(c.fx.gold, pw);
    c.hairMat.emissive.setHex(0xb45309).multiplyScalar(pw * 0.6);
    if (c.fig) {
      if (powering && c.fig.rig) {
        if (c.fig.index !== 'power') { c.fig.mixer.stopAllAction(); c.fig.action = null; c.fig.index = 'power'; }
        poseFigure(c.fig, 'power', now, dt);
      } else {
        playFor(state.mood);
        if (c.fig.index === POSE) poseFigure(c.fig, state.mood, t, dt);
        else c.fig.mixer.update(dt);
      }
      // Drawn for a while without crashing the page: no need to hold it back next time
      if (!c.fig.fine && ++c.fig.frames > 30) { c.fig.fine = true; markFine(); }
    } else {
      apply(pose(powering ? 'power' : state.mood, powering ? now : t), dt);
    }
    face(powering ? 'power' : state.mood, t); // also the rain cloud and the coins, which the user's model gets too
    drawPower(pw, now);
    c.renderer.render(c.scene, c.camera);
  }

  // ---------- the user's own model ----------

  function modelDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(modelDbName(), 1);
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

  // ---------- making a model light enough for a phone ----------
  // Game models can carry dozens of 2048px textures: about 1 GB once decoded, which crashes a phone's
  // browser. Before keeping a model, identical images are shared and each image is shrunk (one at a
  // time, so memory stays low): the more detail in the file, the larger it stays.
  const SHRUNK = 1; // meta.shrunk: version of this step the stored copy has been through

  function imageSide(bytes) {
    if (bytes > 100000) return 1024;
    if (bytes > 20000) return 512;
    return 256;
  }

  async function decodeImage(blob) {
    if (window.createImageBitmap) return createImageBitmap(blob);
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function shrinkImage(bytes, mime) {
    const img = await decodeImage(new Blob([bytes], { type: mime || 'image/png' }));
    const w = img.width, h = img.height;
    const k = Math.min(1, imageSide(bytes.length) / Math.max(w, h));
    if (k === 1) {
      if (img.close) img.close();
      return null; // already small: keep it as it is
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    if (img.close) img.close();
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    canvas.width = canvas.height = 0;
    return new Uint8Array(await blob.arrayBuffer());
  }

  // Returns a new .glb (ArrayBuffer) with shared, smaller images; the rest of the file is unchanged
  async function shrinkGlb(data) {
    const dv = new DataView(data);
    const jsonLen = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, jsonLen)));
    const binStart = 20 + jsonLen + 8;
    const binLen = data.byteLength > binStart ? dv.getUint32(20 + jsonLen, true) : 0;
    const images = json.images || [];
    if (!images.some(im => im.bufferView !== undefined)) return data;
    const parts = [new Uint8Array(data, binStart, binLen)];
    let end = binLen;
    const seen = new Map(); // image bytes → first image index with them
    const sameAs = [];
    for (let i = 0; i < images.length; i++) {
      const im = images[i];
      if (im.bufferView === undefined) continue;
      const view = json.bufferViews[im.bufferView];
      const bytes = new Uint8Array(data, binStart + (view.byteOffset || 0), view.byteLength);
      const key = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', bytes))).join(',');
      if (seen.has(key)) { sameAs[i] = seen.get(key); continue; }
      seen.set(key, i);
      const small = await shrinkImage(bytes, im.mimeType);
      if (!small) continue;
      const pad = (4 - (end % 4)) % 4;
      if (pad) parts.push(new Uint8Array(pad));
      end += pad;
      json.bufferViews.push({ buffer: 0, byteOffset: end, byteLength: small.length });
      im.bufferView = json.bufferViews.length - 1;
      im.mimeType = 'image/png';
      parts.push(small);
      end += small.length;
    }
    // Textures of a repeated image use the first copy, so it is decoded once
    for (const t of json.textures || []) if (sameAs[t.source] !== undefined) t.source = sameAs[t.source];
    const pad = (4 - (end % 4)) % 4;
    if (pad) parts.push(new Uint8Array(pad));
    end += pad;
    json.buffers[0].byteLength = end;
    let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
    const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
    const total = 12 + 8 + jsonBytes.length + jsonPad + 8 + end;
    const out = new Uint8Array(total);
    const o = new DataView(out.buffer);
    o.setUint32(0, 0x46546C67, true);
    o.setUint32(4, 2, true);
    o.setUint32(8, total, true);
    o.setUint32(12, jsonBytes.length + jsonPad, true);
    o.setUint32(16, 0x4E4F534A, true);
    out.set(jsonBytes, 20);
    out.fill(0x20, 20 + jsonBytes.length, 20 + jsonBytes.length + jsonPad);
    let at = 20 + jsonBytes.length + jsonPad;
    o.setUint32(at, end, true);
    o.setUint32(at + 4, 0x004E4942, true);
    at += 8;
    for (const p of parts) { out.set(p, at); at += p.length; }
    jsonBytes = null;
    return out.buffer;
  }

  // A model that crashed the page last time is not loaded again (the app opens on this tab, so it would crash every time)
  const tryKey = () => modelDbName() + ':loading';
  function blocked(info) {
    try { return localStorage.getItem(tryKey()) === String(info.savedAt); } catch { return false; }
  }
  function markTrying(info) {
    try { localStorage.setItem(tryKey(), String(info.savedAt)); } catch { /* private mode */ }
  }
  function markFine() {
    try { localStorage.removeItem(tryKey()); } catch { /* private mode */ }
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
    let data = await file.arrayBuffer();
    const magic = new TextDecoder().decode(new Uint8Array(data, 0, Math.min(4, data.byteLength)));
    if (magic !== 'glTF') throw new Error('ไฟล์นี้ไม่ใช่โมเดล .glb');
    let gltf;
    try {
      data = await shrinkGlb(data);
      gltf = await loadGltf(data);
    } catch (err) {
      throw new Error(`เปิดโมเดลไม่ได้: ${err.message || err}`);
    }
    let meshes = 0;
    gltf.scene.traverse(o => { if (o.isMesh) meshes++; });
    if (!meshes) throw new Error('ไฟล์นี้ไม่มีตัวโมเดล');
    const clips = gltf.animations.map(a => ({ name: a.name || '', duration: a.duration }));
    const rig = findRig(gltf.scene);
    const map = rig ? Object.fromEntries(MOOD_KEYS.map(k => [k, POSE])) : guessMap(clips);
    const info = { name: file.name || 'model.glb', size: file.size || data.byteLength, savedAt: Date.now(), clips, map, posable: Boolean(rig), shrunk: SHRUNK };
    try {
      await modelTx('readwrite', s => { s.put(data, 'data'); return s.put(info, 'info'); });
    } catch (err) {
      throw new Error(err && err.name === 'QuotaExceededError' ? 'พื้นที่ในเครื่องไม่พอเก็บไฟล์นี้' : `บันทึกโมเดลไม่ได้: ${err && err.message}`);
    }
    meta = info;
    parsed = Promise.resolve({ savedAt: info.savedAt, gltf, rig });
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

  // True when the model crashed the page last time and the built-in man is shown instead
  async function modelBlocked() {
    const info = await modelInfo();
    return Boolean(info && blocked(info));
  }
  function retryModel() {
    markFine();
  }

  // Back to the built-in man; the file is deleted from this device
  async function clearModel() {
    markFine();
    await modelTx('readwrite', s => { s.delete('data'); return s.delete('info'); });
    meta = null;
    parsed = null;
    if (ctx) showFigure(null);
  }

  // Shows the user's model (loaded once per session) or the built-in man
  async function ensureFigure() {
    const info = await modelInfo();
    if (!info || blocked(info)) return showFigure(null);
    if (!parsed || parsed.savedAt !== info.savedAt) {
      markTrying(info); // cleared once it has been drawn for a while (frame)
      const p = (async () => {
        let data = await modelTx('readonly', s => s.get('data'));
        if (info.shrunk !== SHRUNK) { // kept before this step existed
          data = await shrinkGlb(data);
          info.shrunk = SHRUNK;
          await modelTx('readwrite', s => { s.put(data, 'data'); return s.put(info, 'info'); });
        }
        return { savedAt: info.savedAt, gltf: await loadGltf(data) };
      })();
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
    // Its skeleton, at rest, before anything moves it (once per file)
    if (loaded.rig === undefined) loaded.rig = findRig(model);
    if (meta && meta.posable === undefined) {
      // Saved before the app had its own poses: use them if the skeleton is known
      meta.posable = Boolean(loaded.rig);
      if (meta.posable) meta.map = Object.fromEntries(MOOD_KEYS.map(k => [k, POSE]));
      modelTx('readwrite', st => st.put(meta, 'info')).catch(() => {});
    }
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
    c.fig = { src: loaded, holder, model, mixer, clips, rig: loaded.rig, action: null, index: null, cur: null, frames: 0, fine: false };
  }

  // ---------- the app's own poses for a model with a known skeleton ----------
  // Each bone is turned so it points where the pose says, in the model's own axes (x: its left,
  // y: up, z: forward), whatever way the bone itself is set up. Then the hips move so the lowest of
  // knees and feet is back on the ground.

  const RIGS = [
    { // fighting-game style names
      hips: 'WAIST', spine: ['SPINE1', 'SPINE2', 'SPINE3'], neck: 'NECK', head: 'HEAD',
      clav: ['CLAVICLE_L', 'CLAVICLE_R'], arm: [['SHOULDER_L', 'ELBOW_L', 'WRIST_L'], ['SHOULDER_R', 'ELBOW_R', 'WRIST_R']],
      leg: [['THIGH_L', 'CLANK_L', 'TOE1_L', 'TOE2_L'], ['THIGH_R', 'CLANK_R', 'TOE1_R', 'TOE2_R']],
    },
    { // Mixamo
      hips: 'mixamorigHips', spine: ['mixamorigSpine', 'mixamorigSpine1', 'mixamorigSpine2'], neck: 'mixamorigNeck', head: 'mixamorigHead',
      clav: ['mixamorigLeftShoulder', 'mixamorigRightShoulder'],
      arm: [['mixamorigLeftArm', 'mixamorigLeftForeArm', 'mixamorigLeftHand'], ['mixamorigRightArm', 'mixamorigRightForeArm', 'mixamorigRightHand']],
      leg: [['mixamorigLeftUpLeg', 'mixamorigLeftLeg', 'mixamorigLeftFoot', 'mixamorigLeftToeBase'], ['mixamorigRightUpLeg', 'mixamorigRightLeg', 'mixamorigRightFoot', 'mixamorigRightToeBase']],
    },
  ];
  const POSE = -2; // in meta.map: the app's own pose instead of one of the file's animations

  // Finds the bones of one of RIGS in the model and remembers its rest pose; null if none fits
  function findRig(model) {
    model.updateMatrixWorld(true);
    for (const names of RIGS) {
      const get = n => model.getObjectByName(n);
      const all = [names.hips, ...names.spine, names.neck, names.head, ...names.clav, ...names.arm.flat(), ...names.leg.flat()];
      if (!all.every(get)) continue;
      const rig = {
        hips: get(names.hips), spine: names.spine.map(get), neck: get(names.neck), head: get(names.head),
        clav: names.clav.map(get), arm: names.arm.map(a => a.map(get)), leg: names.leg.map(l => l.map(get)), fingers: [[], []],
      };
      const local = o => model.worldToLocal(o.getWorldPosition(new T.Vector3()));
      // Which side is its left (+x for a model facing +z)
      rig.side = Math.sign(local(rig.arm[0][0]).x) || 1;
      // Fingers: every bone under each hand, curled about the axis across the finger and the palm (palm down at rest)
      rig.arm.forEach((a, s) => a[2].traverse(o => {
        if (o === a[2] || !o.isBone || /EFFECT|TWIST|END/i.test(o.name)) return;
        const kid = o.children.find(k => k.isBone);
        const from = (kid ? o : o.parent);
        const dir = local(kid || o).sub(local(from)).normalize();
        if (!dir.lengthSq()) return;
        const axis = dir.cross(new T.Vector3(0, -1, 0)).normalize(); // in the model's axes
        const toBone = o.getWorldQuaternion(new T.Quaternion()).invert().multiply(model.getWorldQuaternion(new T.Quaternion()));
        rig.fingers[s].push({ bone: o, axis: axis.applyQuaternion(toBone), thumb: /THUMB/i.test(o.name) });
      }));
      const touched = [rig.hips, ...rig.spine, rig.neck, rig.head, ...rig.clav, ...rig.arm.flat(), ...rig.leg.flat(), ...rig.fingers.flat().map(f => f.bone)];
      rig.rest = touched.map(b => [b, b.quaternion.clone(), b.position.clone()]);
      rig.lowest = Math.min(...rig.leg.flatMap(l => l.slice(1)).map(b => local(b).y));
      rig.hipH = local(rig.hips).y - rig.lowest;
      return rig;
    }
    return null;
  }

  function restRig(rig) {
    for (const [b, q, p] of rig.rest) { b.quaternion.copy(q); b.position.copy(p); }
  }

  const tmp = { v1: null, v2: null, v3: null, q1: null, q2: null, q3: null, mq: null };
  // Turns bone b by D (in world space), keeping its parent where it is: local = parent⁻¹ · D · world
  function turnWorld(b, D) {
    const W = b.getWorldQuaternion(tmp.q2);
    const P = b.parent.getWorldQuaternion(tmp.q3);
    b.quaternion.copy(P.invert().multiply(D.multiply(W)));
  }
  function turn(b, axis, angle) {
    if (!angle) return;
    turnWorld(b, tmp.q1.setFromAxisAngle(tmp.v3.copy(axis).applyQuaternion(tmp.mq), angle));
  }
  // Points the bone from b to its child c along dir ([x, y, z] in the model's axes)
  function aim(b, c, dir) {
    const from = b.getWorldPosition(tmp.v1);
    const cur = c.getWorldPosition(tmp.v2).sub(from).normalize();
    const want = tmp.v3.fromArray(dir).normalize().applyQuaternion(tmp.mq);
    turnWorld(b, tmp.q1.setFromUnitVectors(cur, want));
  }

  // Target pose for a mood at time t; [x, y, z] directions are for its left side (x is mirrored for the right).
  // Each mood has a base motion plus gestures ("beats") that come and go on a loop, so he is never still.
  const ease = (a, b, x) => { const u = Math.min(1, Math.max(0, (x - a) / (b - a))); return u * u * (3 - 2 * u); };
  // 0 → 1 → 0 over [a, b], fading in and out over `fade` seconds
  const beat = (x, a, b, fade = 0.5) => ease(a, a + fade, x) * (1 - ease(b - fade, b, x));
  function blend(p, g, w) {
    if (w <= 0) return;
    for (const k of Object.keys(g)) {
      p[k] = Array.isArray(g[k]) ? p[k].map((v, i) => v + (g[k][i] - v) * w) : p[k] + (g[k] - p[k]) * w;
    }
  }

  function figPose(mood, t) {
    const breathe = Math.sin(t * 2) * 0.015;
    const p = {
      hop: 0, hipX: 0, twist: 0, roll: 0, spin: 0,
      bend: 0.02 + breathe, neckX: 0, neckZ: Math.sin(t * 0.7) * 0.04, lookY: 0, clavF: 0, clavD: 0,
      upL: [0.22, -1, 0.03], foreL: [0.12, -1, 0.12], upR: [0.22, -1, 0.03], foreR: [0.12, -1, 0.12], curlL: 0.5, curlR: 0.5,
      thighL: [0.06, -1, 0], shinL: [0.03, -1, -0.02], footL: [0, -0.53, 0.85],
      thighR: [0.06, -1, 0], shinR: [0.03, -1, -0.02], footR: [0, -0.53, 0.85],
    };
    switch (mood) {
      case 'ecstatic': { // jumping and kicking, a spin in the air, then a victory V
        const c = t % 7;
        const hop = Math.abs(Math.sin(t * 5));
        const kick = Math.sin(t * 5);
        const wave = Math.sin(t * 10) * 0.2;
        Object.assign(p, {
          hop: hop * 0.25, bend: -0.12, neckX: -0.25, neckZ: Math.sin(t * 5) * 0.1, twist: kick * 0.15,
          upL: [0.5, 0.85, 0.15], foreL: [0.35 + wave, 0.95, 0.1], upR: [0.5, 0.85, 0.15], foreR: [0.35 - wave, 0.95, 0.1], curlL: 1.5, curlR: 1.5,
          thighL: [0.15, -0.9, 0.45 * Math.max(0, kick)], shinL: [0.1, -1, -0.5 * Math.max(0, kick)],
          thighR: [0.15, -0.9, 0.45 * Math.max(0, -kick)], shinR: [0.1, -1, -0.5 * Math.max(0, -kick)],
        });
        // A big jump with a full turn
        const sp = beat(c, 2.6, 4.4, 0.3);
        p.spin = ease(2.9, 4.1, c) * Math.PI * 2 * (c < 4.4 ? 1 : 0);
        blend(p, { hop: 0.42 * Math.sin(Math.PI * ease(2.8, 4.2, c)), thighL: [0.1, -0.7, 0.6], shinL: [0.05, -1, -0.8], thighR: [0.1, -0.7, 0.6], shinR: [0.05, -1, -0.8], twist: 0 }, sp);
        // Land in a wide stance, arms in a V
        blend(p, {
          hop: 0, twist: 0, neckX: -0.35, bend: -0.18,
          upL: [0.65, 0.75, 0.1], foreL: [0.6, 0.8, 0.05], upR: [0.65, 0.75, 0.1], foreR: [0.6, 0.8, 0.05],
          thighL: [0.35, -1, 0], shinL: [0.25, -1, 0], thighR: [0.35, -1, 0], shinR: [0.25, -1, 0],
        }, beat(c, 4.6, 6.6));
        break;
      }
      case 'happy': { // a bouncy step on the spot, a "yes!" fist pump, then both arms up
        const c = t % 8;
        const step = Math.sin(t * 4);
        const up = s => Math.max(0, s);
        Object.assign(p, {
          hop: Math.abs(step) * 0.05, twist: step * 0.14, roll: step * 0.04, neckX: -0.05 + Math.abs(step) * 0.06, lookY: Math.sin(t * 0.9) * 0.2,
          upL: [0.25, -0.95, -step * 0.4], foreL: [0.15, -0.5, 0.75], upR: [0.25, -0.95, step * 0.4], foreR: [0.15, -0.5, 0.75], curlL: 1.2, curlR: 1.2,
          thighL: [0.08, -1, up(step) * 0.5], shinL: [0.05, -1, -up(step) * 0.7],
          thighR: [0.08, -1, up(-step) * 0.5], shinR: [0.05, -1, -up(-step) * 0.7],
        });
        const pump = up(Math.sin(t * 6));
        blend(p, { upR: [0.45, -0.75, 0.5], foreR: [0.1, 0.95 - pump * 0.5, 0.35 + pump * 0.6], curlR: 1.6, neckX: -0.1 + pump * 0.12, twist: -0.2, lookY: 0 }, beat(c, 0.3, 2.8));
        blend(p, { upL: [0.4, 0.9, 0.1], foreL: [0.3, 1, 0], upR: [0.4, 0.9, 0.1], foreR: [0.3, 1, 0], curlL: 1.6, curlR: 1.6, hop: 0.12 * Math.abs(Math.sin(t * 6)), neckX: -0.3, lookY: 0 }, beat(c, 4.4, 6.6));
        break;
      }
      case 'neutral': { // shifting his weight and looking around; hands on hips, a head scratch, a stretch
        const c = t % 12;
        const sway = Math.sin(t * 1.1);
        Object.assign(p, {
          hipX: sway * 0.04, roll: sway * 0.05, twist: Math.sin(t * 0.55) * 0.08, lookY: Math.sin(t * 0.5) * 0.45,
          upL: [0.2, -1, 0.03 + Math.sin(t * 1.1) * 0.06], upR: [0.2, -1, 0.03 - Math.sin(t * 1.1) * 0.06],
          thighL: [0.06, -1, Math.max(0, -sway) * 0.15], shinL: [0.03, -1, -Math.max(0, -sway) * 0.25],
          thighR: [0.06, -1, Math.max(0, sway) * 0.15], shinR: [0.03, -1, -Math.max(0, sway) * 0.25],
        });
        blend(p, { upL: [0.6, -0.7, -0.3], foreL: [-0.55, -0.75, 0.35], upR: [0.6, -0.7, -0.3], foreR: [-0.55, -0.75, 0.35], curlL: 1.2, curlR: 1.2, bend: -0.05 }, beat(c, 0, 2.6));
        blend(p, { upR: [0.6, 0.55, 0.35], foreR: [-0.5, 0.6, -0.1], curlR: 0.9, neckZ: -0.15, lookY: 0.1, neckX: 0.1 }, beat(c, 3.6, 6.2));
        blend(p, {
          upL: [0.25, 1, 0], foreL: [0.1, 1, 0], upR: [0.25, 1, 0], foreR: [0.1, 1, 0], curlL: 0.2, curlR: 0.2,
          bend: -0.2, neckX: -0.25, lookY: 0, hop: 0.03, hipX: 0, roll: 0,
        }, beat(c, 7.6, 10.2));
        break;
      }
      case 'sad': { // slumped and swaying; a deep sigh, wiping an eye, kicking at the ground
        const c = t % 9;
        Object.assign(p, {
          bend: 0.3 + breathe, neckX: 0.55, neckZ: Math.sin(t * 0.8) * 0.08, clavF: 0.25, clavD: 0.15,
          hipX: Math.sin(t * 0.6) * 0.03, roll: Math.sin(t * 0.6) * 0.04, lookY: Math.sin(t * 0.35) * 0.2,
          upL: [0.08, -1, 0.2], foreL: [0.02, -1, 0.3], upR: [0.08, -1, 0.2], foreR: [0.02, -1, 0.3], curlL: 0.3, curlR: 0.3,
        });
        const sigh = Math.sin(Math.PI * ease(0.8, 3.2, c));
        blend(p, { clavD: -0.25, bend: 0.12, neckX: 0.25 }, sigh);
        blend(p, { upR: [0.3, -0.4, 0.85], foreR: [-0.45, 0.85, 0.25], curlR: 0.6, neckX: 0.4, lookY: 0 }, beat(c, 4, 6.2));
        const swing = Math.sin(t * 7);
        blend(p, { thighR: [0.08, -1, 0.25 + swing * 0.2], shinR: [0.05, -1, 0.35 + swing * 0.3], hipX: -0.03 }, beat(c, 6.6, 8.6));
        break;
      }
      case 'power': { // a wide, low stance, fists clenched at the hips, chest out, head back, shaking with effort
        const shake = (Math.sin(t * 47) + Math.sin(t * 31)) * 0.012;
        Object.assign(p, {
          hop: 0, hipX: 0, twist: 0, roll: 0, bend: -0.16 + shake, neckX: -0.32, neckZ: shake * 2, lookY: 0, clavF: -0.1, clavD: -0.05,
          upL: [0.55, -0.8, -0.22], foreL: [0.05, -0.9, 0.45], upR: [0.55, -0.8, -0.22], foreR: [0.05, -0.9, 0.45], curlL: 1.7, curlR: 1.7,
          thighL: [0.38, -0.88, 0.28], shinL: [0.22, -1, -0.18], thighR: [0.38, -0.88, 0.28], shinR: [0.22, -1, -0.18],
        });
        break;
      }
      case 'miserable': { // on his knees, shoulders shaking; hands over his face, pounding the ground
        const c = t % 8;
        const sob = Math.sin(t * 14) * 0.05;
        Object.assign(p, {
          bend: 0.45 + Math.sin(t * 6) * 0.03, neckX: 0.5, neckZ: Math.sin(t * 1.3) * 0.08, clavF: 0.3, clavD: 0.2 + sob,
          upL: [0.15, -1, 0.35], foreL: [0.05, -0.55, 0.85], upR: [0.15, -1, 0.35], foreR: [0.05, -0.55, 0.85], curlL: 0.4, curlR: 0.4,
          thighL: [0.12, -1, 0.15], shinL: [0.04, -0.12, -1], footL: [0, -0.15, -1],
          thighR: [0.12, -1, 0.15], shinR: [0.04, -0.12, -1], footR: [0, -0.15, -1],
        });
        blend(p, {
          upL: [0.2, -0.45, 0.85], foreL: [-0.5, 0.75, 0.45], upR: [0.2, -0.45, 0.85], foreR: [-0.5, 0.75, 0.45],
          curlL: 0.3, curlR: 0.3, bend: 0.6, neckX: 0.55, clavD: 0.1 + sob * 2,
        }, beat(c, 0.8, 3.6));
        const pound = Math.abs(Math.sin(t * 6));
        blend(p, { upR: [0.25, -0.5, 0.8], foreR: [0.05, -1 + pound * 1.1, 0.4], curlR: 1.6, bend: 0.7, neckX: 0.4 }, beat(c, 4.6, 7));
        break;
      }
    }
    return p;
  }

  function lerpPose(cur, p, k) {
    for (const key of Object.keys(p)) {
      if (key === 'spin') cur.spin = p.spin; // a full turn: not smoothed (it would unwind)
      else if (Array.isArray(p[key])) cur[key] = cur[key].map((v, i) => v + (p[key][i] - v) * k);
      else cur[key] += (p[key] - cur[key]) * k;
    }
  }

  function poseFigure(f, mood, t, dt) {
    const target = figPose(mood, t);
    if (!f.cur) f.cur = JSON.parse(JSON.stringify(target));
    lerpPose(f.cur, target, Math.min(1, dt * 6));
    const q = f.cur, r = f.rig, model = f.model;
    if (!tmp.v1) for (const k of Object.keys(tmp)) tmp[k] = k[0] === 'v' ? new T.Vector3() : new T.Quaternion();
    restRig(r);
    model.updateMatrixWorld(true);
    tmp.mq = model.getWorldQuaternion(tmp.mq);
    const X = new T.Vector3(1, 0, 0), Y = new T.Vector3(0, 1, 0), Z = new T.Vector3(0, 0, 1);
    const side = (d, s) => [d[0] * r.side * (s ? -1 : 1), d[1], d[2]];
    f.holder.rotation.y = q.spin;
    turn(r.hips, Y, q.twist);
    turn(r.hips, Z, q.roll * r.side);
    r.spine.forEach(b => turn(b, X, q.bend / r.spine.length));
    turn(r.spine[r.spine.length - 1], Y, -q.twist * 0.6); // the chest turns back a little against the hips
    turn(r.neck, X, q.neckX);
    turn(r.head, Y, q.lookY);
    turn(r.head, Z, q.neckZ);
    r.clav.forEach((b, s) => {
      const m = (s ? -1 : 1) * r.side;
      turn(b, Y, -q.clavF * m);
      turn(b, Z, -q.clavD * m);
    });
    r.arm.forEach(([up, fore, hand], s) => {
      aim(up, fore, side(s ? q.upR : q.upL, s));
      aim(fore, hand, side(s ? q.foreR : q.foreL, s));
    });
    r.fingers.forEach((list, s) => {
      const curl = s ? q.curlR : q.curlL;
      for (const fg of list) fg.bone.quaternion.multiply(tmp.q1.setFromAxisAngle(fg.axis, curl * (fg.thumb ? 0.4 : 1)));
    });
    r.leg.forEach(([thigh, knee, ankle, toe], s) => {
      aim(thigh, knee, side(s ? q.thighR : q.thighL, s));
      aim(knee, ankle, side(s ? q.shinR : q.shinL, s));
      aim(ankle, toe, side(s ? q.footR : q.footL, s));
    });
    // Back on the ground (kneeling lowers the hips), then the hop
    const local = b => model.worldToLocal(b.getWorldPosition(tmp.v1)).y;
    const lowest = Math.min(...r.leg.flatMap(l => l.slice(1)).map(local));
    const hips = model.worldToLocal(r.hips.getWorldPosition(tmp.v2));
    hips.y += r.lowest - lowest + q.hop * r.hipH;
    hips.x += q.hipX * r.hipH * r.side;
    r.hips.position.copy(r.hips.parent.worldToLocal(model.localToWorld(hips)));
    // The rain cloud follows the head (lower when kneeling)
    const head = f.holder.worldToLocal(r.head.getWorldPosition(tmp.v1));
    ctx.cloud.position.set(head.x, head.y + 0.95, head.z);
  }

  // Cross-fades to the animation chosen for this mood
  function playFor(mood) {
    const f = ctx.fig;
    let index = meta && meta.map && Number.isInteger(meta.map[mood]) ? meta.map[mood] : -1;
    if (index === POSE && !f.rig) index = -1;
    if (f.index === index) return;
    const wasPosing = f.index === POSE || f.index === 'power';
    f.index = index;
    if (index === POSE) {
      f.mixer.stopAllAction();
      f.action = null;
      return;
    }
    if (wasPosing) { // the file's animations start from the rest pose
      restRig(f.rig);
      f.holder.rotation.y = 0;
    }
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
    ctx.camBase.set(0, 1.75, Math.max(7.4, 7.4 * (0.9 / ctx.camera.aspect))); // the power-up shakes it around here
    ctx.camera.position.copy(ctx.camBase);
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

  // The theme changed: recolour without rebuilding
  function restyle() {
    if (!ctx) return;
    const look = themed();
    for (const k of ['shirt', 'pants', 'ground']) ctx.mats[k].color.setHex(look[k]);
    ctx.mats.collar.color.setHex(look.shirtDark);
    drawScreen();
  }

  // What is on screen, for the test pages
  function figure() {
    if (!ctx || !ctx.fig) return { own: false, clip: null };
    if (ctx.fig.index === POSE) return { own: true, clip: 'app-pose' };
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

  return { mount, set, unmount, restyle, powerUp, powering: () => Boolean(ctx && ctx.power), modelInfo, saveModel, setClip, clearModel, modelBlocked, retryModel, figure, POSE };
})();
