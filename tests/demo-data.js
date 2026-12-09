'use strict';
// Test-only: fills the database with sample data for the current cycle before the app boots.
// Used by tests/demo.html. Query: ?sheet opens the add sheet after boot.
// Separate database: the demo wipes its data on every load and must never touch the real one.
window.MONEY_DB_NAME = 'money-demo';
window.beforeBoot = async () => {
  await DB.wipe();
  await DB.ensureSeed();
  Cycle.configure(await DB.getSettings());
  const c = Cycle.cycleFor(Date.now());
  const now = Date.now();

  await DB.put('budgets', { cycle: c.key, total: 1500000, cats: {} });

  const add = (dayOffset, hour, baht, note = '', type = 'expense') => {
    const date = c.start + dayOffset * DAY + (hour - 3) * 3600000;
    if (date >= now) return null;
    return DB.put('transactions', { type, amount: baht * 100, date, note, createdAt: date, updatedAt: date });
  };

  await add(0, 3, 25000, 'เงินเดือน', 'income');
  await add(0, 10, 4500, 'ค่าห้อง ธ.ค.');
  await add(0, 12, 399, 'AIS');
  const days = Math.min(Math.floor((now - c.start) / DAY) + 1, 31);
  for (let d = 0; d < days; d++) {
    await add(d, 8, 45 + (d * 17) % 40, 'ข้าวเช้า');
    await add(d, 12, 60 + (d * 23) % 50, 'ข้าวกลางวัน');
    if (d % 2 === 0) await add(d, 15, 65, 'กาแฟ');
    if (d % 3 === 1) await add(d, 18, 120, 'Grab');
    await add(d, 19, 80 + (d * 31) % 120, 'ข้าวเย็น');
  }
  await add(2, 20, 890, 'Shopee เสื้อ');
  await add(4, 21, 279, 'Netflix');
  await add(5, 14, 150, 'ยาแก้หวัด');
  await add(3, 9, 500, 'ขายของมือสอง', 'income');
};

if (location.search.includes('sheet')) {
  // Opens the add sheet as soon as the home screen has been drawn
  const tryOpen = () => (document.querySelector('.hero') ? openTxSheet(null) : setTimeout(tryOpen, 100));
  window.addEventListener('DOMContentLoaded', tryOpen);
}
