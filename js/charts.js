'use strict';
// Small hand-made charts (no library, works offline).
const Charts = (() => {
  // "Nice" step for axis ticks: 1, 2, 2.5 or 5 x 10^n
  function niceStep(rough) {
    if (rough <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(rough)));
    const f = rough / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }

  // Daily spending columns. buckets: [{start (ms), value (satang)}]
  // opts: {width, ref (satang per day or null), today (index or -1)}
  function daily(buckets, { width, ref, today }) {
    const W = Math.max(260, Math.round(width));
    const H = 170, padL = 44, padR = 6, padT = 16, padB = 24;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const n = buckets.length;
    const maxV = Math.max(...buckets.map(b => b.value), ref || 0, 1);
    const step = niceStep(maxV / 2);
    const top = Math.ceil(maxV / step) * step;
    const y = v => padT + plotH - (v / top) * plotH;
    const slot = plotW / n;
    const barW = Math.max(2, Math.min(24, slot - 2));

    let s = `<svg class="daily" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img"
      aria-label="ยอดใช้จ่ายรายวัน สูงสุด ${U.esc(U.baht(Math.max(...buckets.map(b => b.value))))}">`;
    s += `<defs><linearGradient id="bar-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="bar-top"/><stop offset="1" class="bar-bottom"/></linearGradient></defs>`;

    // Gridlines + y ticks
    for (let v = 0; v <= top + 1e-9; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      s += `<line x1="${padL}" x2="${W - padR}" y1="${yy}" y2="${yy}" class="${v === 0 ? 'axis' : 'grid'}"/>`;
      s += `<text x="${padL - 6}" y="${yy + 4}" text-anchor="end" class="tick">${U.compact(v)}</text>`;
    }

    // Columns: 4px rounded top, square at the baseline
    const y0 = y(0);
    buckets.forEach((b, i) => {
      if (b.value <= 0) return;
      const x = padL + i * slot + (slot - barW) / 2;
      const yt = y(b.value);
      const r = Math.min(4, barW / 2, y0 - yt);
      s += `<path class="col" data-i="${i}" d="M${x},${y0} V${yt + r} Q${x},${yt} ${x + r},${yt} H${x + barW - r} Q${x + barW},${yt} ${x + barW},${yt + r} V${y0} Z"/>`;
    });

    // Reference line: planned average per day
    if (ref) {
      const yr = Math.round(y(ref)) + 0.5;
      s += `<line x1="${padL}" x2="${W - padR}" y1="${yr}" y2="${yr}" class="ref"/>`;
      s += `<text x="${W - padR}" y="${yr - 5}" text-anchor="end" class="ref-label">งบเฉลี่ย ${U.esc(U.baht(Math.floor(ref / 100) * 100))}/วัน</text>`;
    }

    // X labels: every day for a week, otherwise every 7 or 14 days (counted back from the last day), plus today
    const every = n <= 7 ? 1 : n <= 31 ? 7 : 14;
    const gap = every === 1 ? 1 : 3;
    buckets.forEach((b, i) => {
      const isToday = i === today;
      if ((n - 1 - i) % every !== 0 && !isToday) return;
      if (!isToday && today >= 0 && Math.abs(i - today) < gap) return; // avoid colliding with "today"
      const cx = padL + i * slot + slot / 2;
      const d = new Date(b.start);
      const label = isToday ? 'วันนี้' : d.getDate() === 1 || i === 0 ? U.esc(d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })) : d.getDate();
      s += `<text x="${cx}" y="${H - 6}" text-anchor="middle" class="tick${isToday ? ' today' : ''}">${label}</text>`;
    });

    s += `<rect class="hover-band" x="0" y="${padT}" width="${slot}" height="${plotH}" visibility="hidden"/>`;
    s += `</svg>`;
    return { svg: s, geom: { W, padL, slot, n } };
  }

  // Tap/hover tooltip for the daily chart.
  function bindDaily(wrap, buckets, geom) {
    const svg = wrap.querySelector('svg');
    const tip = wrap.querySelector('.tip');
    const band = svg.querySelector('.hover-band');
    let hideTimer = null;

    function show(e) {
      const rect = svg.getBoundingClientRect();
      const x = (e.clientX - rect.left) * (geom.W / rect.width);
      const i = Math.floor((x - geom.padL) / geom.slot);
      if (i < 0 || i >= geom.n) return hide();
      const b = buckets[i];
      band.setAttribute('x', geom.padL + i * geom.slot);
      band.setAttribute('visibility', 'visible');
      tip.innerHTML = `<div class="muted">${U.esc(new Date(b.start).toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' }))}</div><b>${U.esc(U.baht(b.value))}</b>`;
      tip.hidden = false;
      const cx = (geom.padL + (i + 0.5) * geom.slot) * (rect.width / geom.W);
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.max(0, Math.min(rect.width - tw, cx - tw / 2))}px`;
      clearTimeout(hideTimer);
      if (e.pointerType === 'touch') hideTimer = setTimeout(hide, 2500);
    }
    function hide() {
      tip.hidden = true;
      band.setAttribute('visibility', 'hidden');
    }
    svg.addEventListener('pointerdown', show);
    svg.addEventListener('pointermove', show);
    svg.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') hide(); });
  }

  return { daily, bindDaily, niceStep };
})();
