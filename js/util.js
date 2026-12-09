'use strict';
// Shared helpers. Money is stored as integer satang (1 baht = 100 satang).
const DAY = 86400000;

const U = {
  esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },

  // 123456 -> "฿1,234.56", 120000 -> "฿1,200"
  baht(satang, { sign = false } = {}) {
    const v = Math.round(satang) / 100;
    const abs = Math.abs(v).toLocaleString('th-TH', {
      minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
      maximumFractionDigits: 2,
    });
    const pre = v < 0 ? '-' : sign && v > 0 ? '+' : '';
    return `${pre}฿${abs}`;
  },

  // Short axis label: 2000 -> "2,000", 15000 -> "15K"
  compact(satang) {
    const v = satang / 100;
    if (v >= 1e6) return `${+(v / 1e6).toFixed(1)}M`;
    if (v >= 1e4) return `${+(v / 1e3).toFixed(1)}K`;
    return v.toLocaleString('th-TH', { maximumFractionDigits: 0 });
  },

  // Accepts "120", "1,250.50", "120+35+12" -> satang, or NaN when invalid.
  parseAmount(str) {
    const s = String(str || '').replace(/[,\s฿]/g, '');
    if (!/^\d+(\.\d{0,2})?(\+\d+(\.\d{0,2})?)*$/.test(s)) return NaN;
    return s.split('+').reduce((sum, part) => sum + Math.round(parseFloat(part) * 100), 0);
  },

  // Satang -> plain input text ("1250.5")
  amountInput(satang) {
    if (satang == null) return '';
    return String(Math.round(satang) / 100);
  },

  pad: n => String(n).padStart(2, '0'),

  // ms -> "YYYY-MM-DDTHH:MM" in local time, for <input type="datetime-local">
  toLocalInput(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${U.pad(d.getMonth() + 1)}-${U.pad(d.getDate())}T${U.pad(d.getHours())}:${U.pad(d.getMinutes())}`;
  },

  fmtDT(ms) {
    const d = new Date(ms);
    return `${d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })} ${U.pad(d.getHours())}:${U.pad(d.getMinutes())}`;
  },

  fmtTime(ms) {
    const d = new Date(ms);
    return `${U.pad(d.getHours())}:${U.pad(d.getMinutes())}`;
  },

  fmtDayHeader(ms) {
    return new Date(ms).toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' });
  },

  dayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${U.pad(d.getMonth() + 1)}-${U.pad(d.getDate())}`;
  },

  pct(x) {
    return `${Math.round(x * 100)}%`;
  },
};
