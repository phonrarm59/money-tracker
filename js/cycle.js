'use strict';
// Pay cycles. A cycle starts on the pay day at the pay time and ends just before
// the next month's pay day. When a month is shorter than the pay day (e.g. pay day
// 31 in February) the cycle starts on that month's last day instead.
const Cycle = (() => {
  let payDay = 31, payHour = 3, payMinute = 0;

  function configure(s) {
    payDay = s.payDay ?? 31;
    payHour = s.payHour ?? 3;
    payMinute = s.payMinute ?? 0;
  }

  // Start of the cycle that begins in month m (0-based) of year y.
  function startIn(y, m) {
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(payDay, daysInMonth), payHour, payMinute, 0, 0);
  }

  function norm(y, m) {
    return { y: y + Math.floor(m / 12), m: ((m % 12) + 12) % 12 };
  }

  function monthLabel(y, m) {
    return new Date(y, m, 1).toLocaleDateString('th-TH', { month: 'long', year: 'numeric' });
  }

  // Build the cycle that starts in month m of year y.
  function build(y, m) {
    ({ y, m } = norm(y, m));
    const next = norm(y, m + 1);
    const start = startIn(y, m);
    const end = startIn(next.y, next.m);
    // A cycle is named after the month the money is spent in: pay that lands late
    // in a month (day > 15) funds the following month.
    const named = start.getDate() > 15 ? next : { y, m };
    return {
      y, m,
      start: start.getTime(),
      end: end.getTime(),
      key: `${named.y}-${String(named.m + 1).padStart(2, '0')}`,
      label: monthLabel(named.y, named.m),
    };
  }

  function cycleFor(ms) {
    const d = new Date(ms);
    let y = d.getFullYear(), m = d.getMonth();
    if (ms < startIn(y, m).getTime()) ({ y, m } = norm(y, m - 1));
    return build(y, m);
  }

  function shift(c, n) {
    return build(c.y, c.m + n);
  }

  function labelForKey(key) {
    const [y, m] = key.split('-').map(Number);
    return monthLabel(y, m - 1);
  }

  return { configure, build, cycleFor, shift, labelForKey };
})();
