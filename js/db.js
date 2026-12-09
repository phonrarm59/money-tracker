'use strict';
// IndexedDB storage. Everything lives on this device only.
//   transactions: {id, type:'expense'|'income', amount (satang), date (ms), note, createdAt, updatedAt,
//                  slipKey?, source?: 'line'|'line-auto'}  (slipKey marks a transaction made from a slip)
//                  Data from version 1.2 and earlier may also have categoryId; it is no longer used.
//   categories:   kept only so old backups still import; the app no longer uses categories
//   budgets:      {cycle:'YYYY-MM', total (satang|null), cats:{}}  (cats: per-category budgets from 1.2, ignored)
//   settings:     {key, value}
const DB = (() => {
  const NAME = 'money-db';
  const VERSION = 1;
  const STORES = ['transactions', 'categories', 'budgets', 'settings'];
  let dbp = null;

  const DEFAULT_SETTINGS = {
    payDay: 31, payHour: 3, payMinute: 0, lastBackup: null,
    // LINE slip bot: worker URL, its SYNC_KEY, the user's names as printed on slips, slips awaiting confirmation
    lineUrl: '', lineKey: '', myNames: '', slipInbox: [], slipAutoSave: true,
    cloudAuto: true, // upload a backup to the bot's server after every change (js/cloud.js)
  };

  // Called after every write, so the cloud backup knows there is something new to upload.
  const listeners = [];
  function changed() {
    for (const f of listeners) {
      try { f(); } catch (e) { console.error(e); }
    }
  }

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      // Test pages set window.MONEY_DB_NAME so they never touch real data.
      const req = indexedDB.open(window.MONEY_DB_NAME || NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        const tx = db.createObjectStore('transactions', { keyPath: 'id', autoIncrement: true });
        tx.createIndex('date', 'date');
        db.createObjectStore('categories', { keyPath: 'id', autoIncrement: true });
        db.createObjectStore('budgets', { keyPath: 'cycle' });
        db.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  const wrap = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const done = tx => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('aborted'));
  });

  async function store(name, mode = 'readonly') {
    return (await open()).transaction(name, mode).objectStore(name);
  }

  function clean(obj) {
    const o = { ...obj };
    if (o.id == null) delete o.id;
    return o;
  }

  return {
    async getAll(name) { return wrap((await store(name)).getAll()); },
    async get(name, key) { return wrap((await store(name)).get(key)); },
    onChange(f) { listeners.push(f); },
    async put(name, val) {
      const r = await wrap((await store(name, 'readwrite')).put(clean(val)));
      changed();
      return r;
    },
    async del(name, key) {
      const r = await wrap((await store(name, 'readwrite')).delete(key));
      changed();
      return r;
    },
    async count(name) { return wrap((await store(name)).count()); },

    // Transactions with from <= date < to
    async range(from, to) {
      const s = await store('transactions');
      return wrap(s.index('date').getAll(IDBKeyRange.bound(from, to, false, true)));
    },

    async getSettings() {
      const rows = await this.getAll('settings');
      const s = { ...DEFAULT_SETTINGS };
      for (const r of rows) s[r.key] = r.value;
      return s;
    },

    async setSetting(key, value) { return this.put('settings', { key, value }); },

    async ensureSeed() {
      if (await this.get('settings', 'seeded')) return;
      await this.setSetting('seeded', true);
    },

    // Version 1.3 dropped categories. A transaction with no note gets its old category name as the
    // note, so "อาหาร" etc. is not lost. Safe to run again: it only fills empty notes.
    async migrateNoCategories() {
      const cats = new Map((await this.getAll('categories')).map(c => [c.id, c.name]));
      if (!cats.size) return 0;
      const db = await open();
      const tx = db.transaction('transactions', 'readwrite');
      const os = tx.objectStore('transactions');
      let count = 0;
      const all = await wrap(os.getAll());
      for (const t of all) {
        if (t.note || !cats.has(t.categoryId)) continue;
        os.put({ ...t, note: cats.get(t.categoryId) });
        count++;
      }
      await done(tx);
      if (count) changed();
      return count;
    },

    async exportAll() {
      const out = { app: 'money', format: 1, exportedAt: new Date().toISOString() };
      for (const s of STORES) out[s] = await this.getAll(s);
      return out;
    },

    // Replaces everything with the backup's contents, in one atomic transaction.
    async importAll(data) {
      if (!data || data.app !== 'money' || !STORES.every(s => Array.isArray(data[s]))) {
        throw new Error('ไฟล์นี้ไม่ใช่ไฟล์สำรองของแอปนี้');
      }
      const db = await open();
      const tx = db.transaction(STORES, 'readwrite');
      for (const s of STORES) {
        const os = tx.objectStore(s);
        os.clear();
        for (const row of data[s]) os.put(row);
      }
      await done(tx);
      changed();
    },

    // Deletes every income/expense entry and the slips waiting for confirmation; settings and budgets stay.
    async clearTransactions() {
      const db = await open();
      const tx = db.transaction(['transactions', 'settings'], 'readwrite');
      tx.objectStore('transactions').clear();
      tx.objectStore('settings').put({ key: 'slipInbox', value: [] });
      await done(tx);
      changed();
    },

    async wipe() {
      const db = await open();
      const tx = db.transaction(STORES, 'readwrite');
      for (const s of STORES) tx.objectStore(s).clear();
      await done(tx);
      changed();
    },
  };
})();
