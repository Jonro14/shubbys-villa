'use strict';

/* Extension of the villa app: the page in this folder loads this file BEFORE ../app.js; app.js then calls the hooks below.
 * Everything else is the villa app itself (same bookings, sign-in and sync). The EXPENSES typed here live in their own
 * database on this device and are shared only with her other devices through their own cloud collection. Spec: docs/ (not published). The helpers (h, button, ask,
 * barChart...) come from app.js and are only used when a hook runs, after both files are loaded. */

(() => {
  const EXPENSES_DB = 'shubbys_villa_ext_expenses';     // NEVER rename: it holds her expenses
  const EXPENSES_APP = 'shubbys_villa_ext_expenses';    // name inside the expenses backup file
  const DATA_VERSION = 2;                                // bump + add a migration when the expense record changes
  const MIGRATIONS = { 1: (e) => ({ ...e, paidBack: 0 }) };   // 2 (2026-12-21): a monthly expense can be paid back little by little
  const CATEGORIES = ['Household', 'Cleaning', 'Security', 'Peace', 'Other'];
  const EXTRA = 'Extra expenses';                       // the one kind of every monthly expense (decision 79); not a choice
  const BACKUP_DAYS = 30;
  const KIND_COLOURS = 8;                                // colours for the kinds in Charts (bar-cat0..7), then they repeat
  const DEFAULT_KIND = EXTRA;                            // the kind drawn at first
  // One-time tidy (user, 2026-12-19): her December 2026 expenses typed as "expenses of the day" all belong to bookings. Each
  // expense of that month that is linked to no booking and was last changed before this version was published is linked to
  // the booking of its day (bookingForDay). Anything changed later is her choice and is never touched.
  const RELINK_MONTH = '2026-12';
  const RELINK_BEFORE = '2026-12-19T12:22:00Z';   // the moment this version was published

  const store = { expenses: [], meta: { customCategories: [], lastBackup: null, expSync: { cursor: null, known: {} }, expDeleted: {}, extrasSent: {} },
    db: null, broken: false };
  let draft = null;                                      // the expense being typed
  let kindsPicked = null;                                // kinds chosen in Charts (null = the default)

  // ---------------------------------------------------------------- data

  const cleanText = (v) => (v === null || v === undefined ? '' : String(v).trim());
  const sum = (list) => list.reduce((total, e) => total + e.amount, 0);
  const byExpenseDate = (a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt);

  /** Fills defaults. Returns null if the record has no valid date or amount. */
  function normalizeExpense(raw) {
    if (!raw || typeof raw !== 'object' || !isDate(raw.date)) return null;
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const now = new Date().toISOString();
    return {
      ...raw,
      id: cleanText(raw.id) || newId(),
      date: raw.date,
      amount: Math.round(amount),
      category: cleanText(raw.category) || 'Other',
      note: cleanText(raw.note),
      bookingId: cleanText(raw.bookingId),                // '' = a general expense, not for one booking
      paidBack: Math.min(Math.round(amount), Math.max(0, Math.round(Number(raw.paidBack)) || 0)),   // only used by monthly expenses
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || raw.createdAt || now,
    };
  }

  function migrate(raw, fromVersion) {
    let e = raw;
    for (let v = fromVersion; v < DATA_VERSION; v++) e = MIGRATIONS[v](e);
    return e;
  }

  /** An expense for a booking belongs to that booking's start date, whenever it was typed (decision 44). Display only: the stored record is not rewritten. */
  const dated = (e) => {
    const b = e.bookingId ? findBooking(e.bookingId) : null;
    return b && b.startDate !== e.date ? { ...e, date: b.startDate } : e;
  };
  const datedExpenses = () => store.expenses.map(dated);

  const categoryOptions = () => unique([...CATEGORIES, ...store.meta.customCategories, ...store.expenses.map((e) => e.category)])
    .filter((c) => c !== EXTRA);       // Extra expenses is not a choice: every monthly expense has it
  const expensesOf = (bookingId) => store.expenses.filter((e) => e.bookingId === bookingId).sort(byExpenseDate);
  /** A monthly expense belongs to no booking (or to one that was removed); it counts in the month of its date. */
  const isMonthly = (e) => !findBooking(e.bookingId);
  const monthlyOf = (month) => store.expenses.filter((e) => isMonthly(e) && e.date.startsWith(month)).sort(byExpenseDate);
  const monthlyAll = () => store.expenses.filter(isMonthly);
  /** What an expense costs her for real (decision 81): a monthly expense is a loan to the villa, so only the part NOT paid back yet counts. */
  const netOf = (e) => (isMonthly(e) ? Math.max(0, e.amount - e.paidBack) : e.amount);
  const sumNet = (list) => list.reduce((total, e) => total + netOf(e), 0);
  /** The kind of an expense: a monthly one is always Extra expenses (decision 79); the stored category is not rewritten. */
  const categoryOf = (e) => (isMonthly(e) ? EXTRA : e.category);
  /** A monthly expense in the shape of the villa app's boxes (app.js extraBox). */
  const asExtra = (e) => ({ id: e.id, month: dated(e).date.slice(0, 7), amount: e.amount, paidBack: e.paidBack, note: e.note });
  const bookingLabel = (b) => `${rangeLabel(b)} · ${b.clientName || b.service}`;
  /** Money received from a booking: the advance, at most what it is worth (a cancelled booking: its advance). */
  const receivedOf = (b) => paidOf(b);          // app.js loads after this file: look it up when called

  // ---------------------------------------------------------------- storage (its own IndexedDB)

  function openDB() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 4000);      // Safari sometimes never answers
      const req = indexedDB.open(EXPENSES_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('expenses')) db.createObjectStore('expenses', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
      req.onerror = () => { clearTimeout(timer); reject(req.error); };
    });
  }

  function idbStore(first) {
    let connection = first;
    const attempt = (name, mode, work) => new Promise((resolve, reject) => {
      const tx = connection.transaction(name, mode);
      const req = work(tx.objectStore(name));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('not saved'));
    });
    const run = (name, mode, work) => attempt(name, mode, work).catch(async () => {
      connection = await openDB();                         // Safari can drop the connection while the app sleeps
      return attempt(name, mode, work);
    });
    return {
      getAll: () => run('expenses', 'readonly', (s) => s.getAll()),
      save: (list) => run('expenses', 'readwrite', (s) => { list.forEach((e) => s.put(e)); }),
      remove: (id) => run('expenses', 'readwrite', (s) => { s.delete(id); }),
      getMeta: async (key) => {
        const row = await run('meta', 'readonly', (s) => s.get(key));
        return row ? row.value : undefined;
      },
      setMeta: (key, value) => run('meta', 'readwrite', (s) => { s.put({ key, value }); }),
    };
  }

  async function setMeta(key, value) {
    store.meta[key] = value;
    await store.db.setMeta(key, value);
  }

  async function init() {
    try {
      let db;
      for (let attempt = 0; attempt < 2 && !db; attempt++) {
        try { db = idbStore(await openDB()); } catch (e) { if (attempt) throw e; }
      }
      store.db = db;
      const stored = (await db.getMeta('dataVersion')) || DATA_VERSION;
      let list = await db.getAll();
      if (stored < DATA_VERSION) {
        list = list.map((e) => migrate(e, stored));
        await db.save(list);
      }
      if (stored <= DATA_VERSION) await db.setMeta('dataVersion', DATA_VERSION);
      store.expenses = list.map(normalizeExpense).filter(Boolean);
      for (const key of Object.keys(store.meta)) {
        const value = await db.getMeta(key);
        if (value !== undefined) store.meta[key] = value;
      }
    } catch (e) {
      console.warn('Expenses database not available', e);
      store.broken = true;
    }
  }

  async function saveExpense(wanted) {
    // always later than the last change of this expense, so the newest change wins on every device
    const previous = store.expenses.find((x) => x.id === wanted.id)?.updatedAt || store.meta.expDeleted[wanted.id];
    const expense = { ...wanted, updatedAt: previous ? laterThan(previous, wanted.updatedAt) : wanted.updatedAt };
    await store.db.save([expense]);
    store.expenses = [...store.expenses.filter((x) => x.id !== expense.id), expense];
    if (store.meta.expDeleted[expense.id]) {
      const { [expense.id]: gone, ...rest } = store.meta.expDeleted;
      await setMeta('expDeleted', rest);
    }
    syncSoon();
  }

  async function deleteExpense(id) {
    const last = store.expenses.find((e) => e.id === id)?.updatedAt;
    const mark = last ? laterThan(last, new Date().toISOString()) : new Date().toISOString();
    await setMeta('expDeleted', { ...store.meta.expDeleted, [id]: mark });     // the mark travels like a change
    await store.db.remove(id);
    store.expenses = store.expenses.filter((e) => e.id !== id);
    syncSoon();
  }

  // ---------------------------------------------------------------- sharing with her other devices
  // Collection `expenses` in the villa cloud, one document per expense, laid out like the bookings (docs/SYNC.md): id, updatedAt,
  // version, data (the record as text) or deleted, changedAt (server time). The villa app never reads or writes it. The same
  // villa login is used (decision 43), so the security rules of the cloud must allow `expenses` (docs/SYNC.md).

  let fullReadDone = false;                                // false until the first complete read of the cloud list in this session
  const expStatus = { state: 'idle', checked: null };      // idle | ok | offline | denied | error | old

  function parseExpenseDoc(doc) {
    const f = doc.fields || {};
    const id = f.id?.stringValue;
    const at = f.updatedAt?.stringValue;
    if (!id || !at) return null;
    const entry = { id, at, rev: doc.updateTime, changed: f.changedAt?.timestampValue || null, expense: null };
    if (f.deleted?.booleanValue) return entry;
    const version = Number(f.version?.integerValue) || 1;
    if (version > DATA_VERSION) return { ...entry, newer: true };
    try {
      const expense = normalizeExpense(migrate(JSON.parse(f.data.stringValue), version));
      return expense ? { ...entry, expense: { ...expense, id, updatedAt: at } } : null;
    } catch (e) {
      return null;
    }
  }

  async function readExpenseDocs(cursor) {
    const query = { from: [{ collectionId: 'expenses' }], orderBy: [{ field: { fieldPath: 'changedAt' } }] };
    if (cursor) {
      query.where = { fieldFilter: { field: { fieldPath: 'changedAt' }, op: 'GREATER_THAN',
        value: { timestampValue: new Date(millis(cursor) - OVERLAP).toISOString() } } };
    }
    const rows = await cloud(`${DOCS}:runQuery`, { structuredQuery: query });
    return rows.map((row) => row.document && parseExpenseDoc(row.document)).filter(Boolean);
  }

  /** Takes changes from the cloud: for the same expense a change made here and not sent yet wins only if it is later. */
  async function applyRemoteExpenses(entries) {
    const sync = store.meta.expSync;
    const byId = new Map(store.expenses.map((e) => [e.id, e]));
    const deleted = { ...store.meta.expDeleted };
    const seen = {};
    const toSave = [];
    const toRemove = [];
    for (const e of entries) {
      if (e.newer || sync.known[e.id]?.rev === e.rev) continue;
      const mine = byId.get(e.id)?.updatedAt || deleted[e.id];
      const unsentHere = mine && mine !== sync.known[e.id]?.at;
      seen[e.id] = { at: e.at, rev: e.rev };
      if (unsentHere && isLater(mine, e.at)) continue;
      if (e.expense) {
        byId.set(e.id, e.expense);
        delete deleted[e.id];
        toSave.push(e.expense);
      } else {
        if (byId.delete(e.id)) toRemove.push(e.id);
        deleted[e.id] = e.at;
      }
    }
    if (!Object.keys(seen).length) return false;
    store.expenses = [...byId.values()];
    store.meta.expDeleted = deleted;
    await Promise.all([store.db.save(toSave), ...toRemove.map((id) => store.db.remove(id)), store.db.setMeta('expDeleted', deleted)]);
    Object.assign(sync.known, seen);
    return toSave.length + toRemove.length > 0;
  }

  /** Ids of the changes made here that the cloud does not have yet. */
  function unsentExpenses() {
    const { known } = store.meta.expSync;
    const { expDeleted } = store.meta;
    return [...store.expenses.filter((e) => known[e.id]?.at !== e.updatedAt).map((e) => e.id),
      ...Object.keys(expDeleted).filter((id) => known[id]?.at !== expDeleted[id] && !store.expenses.some((e) => e.id === id))];
  }

  /** Sends one expense. If another device changed it first, takes that change into account and tries again. */
  async function sendExpense(id) {
    const sync = store.meta.expSync;
    let took = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const expense = store.expenses.find((x) => x.id === id);
      const at = expense ? expense.updatedAt : store.meta.expDeleted[id];
      if (!at || sync.known[id]?.at === at) return took;
      const fields = { id: { stringValue: id }, updatedAt: { stringValue: at } };
      if (expense) {
        fields.version = { integerValue: String(DATA_VERSION) };
        fields.data = { stringValue: JSON.stringify(expense) };
      } else {
        fields.deleted = { booleanValue: true };           // nothing of the expense stays in the cloud
      }
      const rev = sync.known[id]?.rev;
      try {
        const r = await cloud(`${DOCS}:commit`, { writes: [{
          update: { name: `${DOCS}/expenses/${docId(id)}`, fields },
          updateTransforms: [{ fieldPath: 'changedAt', setToServerValue: 'REQUEST_TIME' }],
          currentDocument: rev ? { updateTime: rev } : { exists: false },
        }] });
        sync.known[id] = { at, rev: r.writeResults[0].updateTime };
        return took;
      } catch (e) {
        if (!['FAILED_PRECONDITION', 'ALREADY_EXISTS', 'ABORTED', 'NOT_FOUND'].includes(e.code)) throw e;
        try {
          const entry = parseExpenseDoc(await cloud(`${DOCS}/expenses/${encodeURIComponent(docId(id))}`));
          if (!entry || entry.newer) throw e;
          took = await applyRemoteExpenses([entry]) || took;
        } catch (again) {
          if (again.status !== 404) throw again;
          delete sync.known[id];
        }
      }
    }
    return took;
  }

  /** Called by the villa sync after each successful run. Its own problems never disturb the bookings. */
  async function afterSync() {
    if (store.broken || !store.db) return;
    const sync = store.meta.expSync;
    try {
      // The first run after the app opens reads the whole list (a few dozen small documents), so nothing that an earlier run
      // missed can stay missed. Later runs ask only for news.
      const entries = await readExpenseDocs(fullReadDone ? sync.cursor : null);
      fullReadDone = true;
      let changed = await applyRemoteExpenses(entries);
      changed = await relinkOldMonthly() || changed;
      const newer = entries.some((e) => e.newer);
      if (!newer) sync.cursor = newestChange(sync.cursor, entries);
      try {
        for (const id of unsentExpenses()) changed = await sendExpense(id) || changed;
      } finally {
        await store.db.setMeta('expSync', sync);
        if (changed) refresh();
      }
      expStatus.state = newer ? 'old' : 'ok';
      expStatus.checked = new Date();
      try {
        await publishExtras();
      } catch (e) {                                          // the list for Peace never disturbs her own expenses
        extrasStatus.state = e.status === 403 || e.code === 'PERMISSION_DENIED' ? 'denied' : 'error';
        if (!e.offline) console.warn('Monthly list for Peace not shared', e.message);
      }
    } catch (e) {
      expStatus.state = e.offline ? 'offline' : (e.status === 403 || e.code === 'PERMISSION_DENIED') ? 'denied' : 'error';
      if (!e.offline) console.warn('Expenses not shared', e.message);
    }
  }

  // ---------------------------------------------------------------- the list for Peace (collection `extras`)
  // Her monthly expenses, with ONLY id, month, amount, paid back and note, are copied to the collection `extras` so the workers'
  // app can show them (decision 79). No category, no booking, no other expense. A monthly expense that is removed or moved to a
  // booking gets a removal mark. Written only here; the villa app only reads it. Needs the `extras` block in the rules (docs/SYNC.md).

  const extrasStatus = { state: 'idle' };                  // idle | ok | denied

  async function publishExtras() {
    const sent = store.meta.extrasSent;
    const wanted = monthlyAll();
    const wantedIds = new Set(wanted.map((e) => e.id));
    const jobs = [];
    for (const e of wanted) {
      if (sent[e.id]?.at !== e.updatedAt) {
        const previous = sent[e.id]?.doc || sent[e.id]?.at;     // the document's time is always later than what Peace has seen
        jobs.push({ id: e.id, at: e.updatedAt, doc: previous ? laterThan(previous, e.updatedAt) : e.updatedAt, fields: { version: { integerValue: '1' },
          data: { stringValue: JSON.stringify({ id: e.id, month: asExtra(e).month, amount: e.amount, paidBack: e.paidBack, note: e.note }) } } });
      }
    }
    for (const [id, mark] of Object.entries(sent)) {
      if (!wantedIds.has(id) && !mark.gone) {
        const doc = laterThan(mark.doc || mark.at, new Date().toISOString());
        jobs.push({ id, at: doc, doc, gone: true, fields: { deleted: { booleanValue: true } } });
      }
    }
    if (!jobs.length) { extrasStatus.state = 'ok'; return; }
    for (let i = 0; i < jobs.length; i += 100) {
      const part = jobs.slice(i, i + 100);
      await cloud(`${DOCS}:commit`, { writes: part.map((j) => ({
        update: { name: `${DOCS}/extras/${docId(j.id)}`, fields: { id: { stringValue: j.id }, updatedAt: { stringValue: j.doc }, ...j.fields } },
        updateTransforms: [{ fieldPath: 'changedAt', setToServerValue: 'REQUEST_TIME' }],
      })) });
      for (const j of part) sent[j.id] = j.gone ? { at: j.at, doc: j.doc, gone: true } : { at: j.at, doc: j.doc };
      await store.db.setMeta('extrasSent', sent);
    }
    extrasStatus.state = 'ok';
  }

  // ---------------------------------------------------------------- the December 2026 tidy (RELINK_MONTH)

  const daysFrom = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);

  /** The booking of a day: the one that starts that day, else the stay whose nights include it, else the stay whose guests left
   *  that morning, else the nearest one in time (the earlier one if equally near). The same rule as her past expenses. */
  function bookingForDay(day) {
    const all = [...state.bookings].sort(byDate);
    const found = all.find((b) => b.startDate === day) || all.find((b) => b.startDate <= day && day <= endOf(b))
      || all.find((b) => isStay(b) && leaveDay(b) === day);
    if (found) return found;
    let best = null;
    let bestGap = Infinity;
    for (const b of all) {             // earlier bookings come first, so they win a tie
      const gap = b.startDate > day ? daysFrom(day, b.startDate) : daysFrom(isStay(b) ? leaveDay(b) : endOf(b), day);
      if (gap < bestGap) { best = b; bestGap = gap; }
    }
    return best;
  }

  /** Links the old December expenses to their bookings (see RELINK_MONTH). Every device does the same, so they agree. */
  async function relinkOldMonthly() {
    const cutoff = Date.parse(RELINK_BEFORE);
    const old = store.expenses.filter((e) => isMonthly(e) && e.date.startsWith(RELINK_MONTH) && Date.parse(e.updatedAt) < cutoff);
    let moved = 0;
    for (const e of old) {
      const b = bookingForDay(e.date);
      if (!b) continue;
      await saveExpense({ ...e, bookingId: b.id, updatedAt: new Date().toISOString() });
      moved++;
    }
    if (moved) toast(`${count(moved, 'December expense')} moved to their bookings`);
    return moved > 0;
  }

  function sharingText() {
    const waiting = unsentExpenses().length;
    if (expStatus.state === 'denied') return 'Not shared with your other devices yet: the sharing of expenses is not switched on in the cloud.';
    if (expStatus.state === 'old') return 'Close the app and open it twice to update it.';
    if (extrasStatus.state === 'denied') return 'Peace cannot see the monthly expenses yet: tell Jon.';
    if (waiting) return `${count(waiting, 'expense change')} waiting to be shared with your other devices.`;
    if (expStatus.state === 'offline') return 'No internet now. News from your other devices comes later.';
    if (expStatus.state === 'error') return 'Sharing expenses does not work right now. Trying again soon.';
    if (!expStatus.checked) return 'Checking…';
    return `Shared with your other devices. Checked at ${pad(expStatus.checked.getHours())}:${pad(expStatus.checked.getMinutes())}.`;
  }

  // ---------------------------------------------------------------- backup, import, CSV (expenses only)

  function backupText() {
    return JSON.stringify({ app: EXPENSES_APP, dataVersion: DATA_VERSION, exportedAt: new Date().toISOString(),
      expenses: [...store.expenses].sort(byExpenseDate) }, null, 2);
  }

  function csvText() {
    const rows = datedExpenses().sort(byExpenseDate).map((e) => {
      const b = e.bookingId ? findBooking(e.bookingId) : null;
      return [e.date, categoryOf(e), e.amount, e.paidBack || '', e.note, b ? bookingLabel(b) : (e.bookingId ? 'Booking removed' : 'Monthly')];
    });
    const lines = [['Date', 'Category', 'Amount', 'Paid back', 'Note', 'Booking'], ...rows].map((row) => row.map(csvCell).join(','));
    return '﻿' + lines.join('\r\n') + '\r\n';
  }

  async function exportExpenses() {
    const done = await shareFile(`expenses-backup-${todayStr()}.json`, backupText(), 'application/json');
    if (!done) return;
    await setMeta('lastBackup', new Date().toISOString());
    toast('Backup made');
    render();
  }

  const exportExpensesCSV = () => shareFile(`expenses-${todayStr()}.csv`, csvText(), 'text/csv');

  function readExpenses(text) {
    let data;
    try {
      data = JSON.parse(text.replace(/^﻿/, ''));
    } catch (e) {
      data = null;
    }
    if (!data || data.app !== EXPENSES_APP || !Array.isArray(data.expenses)) {
      return { error: 'This is not an expenses backup. Choose the file made by "Export expenses" in this app.' };
    }
    const version = Number(data.dataVersion) || 1;
    if (version > DATA_VERSION) return { error: 'This backup is from a newer app. Close the app and open it twice, then try again.' };
    const expenses = data.expenses.map((e) => normalizeExpense(e && migrate(e, version))).filter(Boolean);
    return expenses.length ? { expenses } : { error: 'There are no expenses in this file.' };
  }

  function pickExpensesFile() {
    const input = h('input', {
      type: 'file',
      accept: '.json,application/json,text/plain',
      class: 'hidden',
      onchange: async () => {
        const file = input.files[0];
        input.remove();
        if (file) await importExpenses(await file.text());
      },
    });
    document.body.append(input);
    input.click();
  }

  async function importExpenses(text) {
    const result = readExpenses(text);
    if (result.error) return tell('Not imported', result.error);
    const ok = await ask(`Add ${count(result.expenses.length, 'expense')}?`, 'They are added to the ones you have. Nothing is deleted.',
      [{ label: 'Add', value: true, cls: 'primary' }]);
    if (!ok) return undefined;
    const byId = new Map(store.expenses.map((e) => [e.id, e]));
    const gone = store.meta.expDeleted;
    const now = new Date().toISOString();
    const toSave = result.expenses.filter((e) => !byId.has(e.id) || isLater(e.updatedAt, byId.get(e.id).updatedAt))
      .map((e) => (gone[e.id] ? { ...e, updatedAt: laterThan(gone[e.id], now) } : e));      // importing a removed expense brings it back
    await store.db.save(toSave);
    store.expenses = [...store.expenses.filter((e) => !toSave.some((x) => x.id === e.id)), ...toSave];
    if (toSave.some((e) => gone[e.id])) await setMeta('expDeleted', Object.fromEntries(Object.entries(gone).filter(([id]) => !toSave.some((e) => e.id === id))));
    syncSoon();
    render();
    return tell('Done', `${count(toSave.length, 'expense')} added or updated, ${result.expenses.length - toSave.length} already there.`);
  }

  const backupIsOld = () => store.expenses.length > 0 && (!store.meta.lastBackup
    || Date.now() - Date.parse(store.meta.lastBackup) > BACKUP_DAYS * 86400000);

  // ---------------------------------------------------------------- expense cards (booking details and List)

  /** An expense on its booking's page: amount, kind and note (no date of its own); tap it to change it. */
  function expenseCard(e) {
    return h('button', { type: 'button', class: 'card expense' + (dated(e).date < state.today ? ' past' : ''), onclick: () => openExpense(e) },
      h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, fullMoney(e.amount)), h('span', { class: 'tag' }, e.category)),
      e.note ? h('span', { class: 'card-guests' }, e.note) : null);
  }

  // ---------------------------------------------------------------- monthly expenses (box above the calendar, its page)

  /** Above the calendar grid: the total of the month's own expenses in one slim box; tap it to see and add them. */
  function calTop(month) {
    const total = sum(monthlyOf(month));
    return h('button', { type: 'button', class: 'card month-box', onclick: () => go({ name: 'monthExpenses', month }),
      'aria-label': `Monthly expenses, ${monthName(month)}: ${fullMoney(total)}` },
    h('span', { class: 'month-box-label' }, 'Monthly expenses'),
    h('span', { class: 'badge spent' + (total ? '' : ' none') }, shortMoney(total)),
    h('span', { class: 'month-box-go', 'aria-hidden': 'true' }, '›'));
  }

  /** The page of the box: ALL monthly expenses as boxes (what is still to pay back first), the same as Peace sees, but she can
   *  tap one to change it. `month` is only where a new one starts. */
  function monthExpensesScreen() {
    const { month } = state.screen;
    const list = monthlyAll().map(asExtra);
    return [header('Monthly expenses', () => go({ name: 'calendar' })), h('main', null,
      h('p', { class: 'muted' }, 'Costs you paid first and get back little by little. Peace sees this list too.'),
      extraOpenList(list, editExtra),
      button('Add a monthly expense', () => openExpense(null, '', month), 'primary'),
      h('p', { class: 'muted' }, 'An expense for one booking: open that booking and add it there.'),
      extraHistoryButton(list, () => go({ name: 'monthExpensesHistory', month })))];
  }

  const editExtra = (x) => openExpense(store.expenses.find((e) => e.id === x.id));

  /** The history of fully paid back costs: small lines, tap one to check or change it. */
  function monthHistoryScreen() {
    return extraHistoryPage(monthlyAll().map(asExtra), editExtra, () => go({ name: 'monthExpenses', month: state.screen.month }));
  }

  // ---------------------------------------------------------------- add / edit form

  /** `month` = the month a new monthly expense belongs to (it has no day of its own). An expense of a booking gets the
   *  question "For which booking?"; a monthly one only "Month" (decision 61). */
  function openExpense(expense, bookingId = '', month = state.today.slice(0, 7)) {
    draft = expense ? { ...expense, amountText: String(expense.amount), paidBackText: expense.paidBack ? String(expense.paidBack) : '',
      newCategory: '', month: dated(expense).date.slice(0, 7) }
      : { id: '', date: '', amountText: '', paidBackText: '', category: CATEGORIES[0], newCategory: '', note: '', bookingId, month };
    if (draft.category === EXTRA) draft.category = 'Other';       // chosen again if she moves it to a booking
    draft.forBooking = Boolean(findBooking(draft.bookingId));
    go({ name: 'expenseForm', back: state.screen });          // where to go back to: the booking page or the month's page
  }

  /** Back to where the form was opened; a monthly expense moved to another month opens that month's page. */
  const backTarget = () => {
    const back = state.screen.back || { name: 'calendar' };
    return back.name === 'monthExpenses' && draft && !findBooking(draft.bookingId) ? { ...back, month: draft.month } : back;
  };

  /** The months offered for a monthly expense: a year back and a year ahead (and its own month, if further). */
  function monthOptions(current) {
    const now = state.today.slice(0, 7);
    const list = [];
    for (let i = -12; i <= 12; i++) list.push(addMonths(now, i));
    return unique([...list, current]).sort();
  }

  const monthSelect = (d) => h('select', { id: 'f-month', value: d.month, onchange: (e) => { d.month = e.target.value; } },
    monthOptions(d.month).map((m) => h('option', { value: m }, monthName(m))));

  function field(label, control, extra) {
    return h('div', { class: 'field' }, h('label', null, label), control, extra);
  }

  function expenseFormScreen() {
    const d = draft;
    const back = backTarget();
    const options = categoryOptions();
    const bookings = [...state.bookings].sort(byDate).reverse();
    const select = h('select', {
      id: 'f-category',
      value: options.includes(d.category) ? d.category : NEW_OPTION,
      onchange: (e) => { d.category = e.target.value; render(); },
    }, options.map((o) => h('option', { value: o }, o)), h('option', { value: NEW_OPTION }, 'New category (write it)'));
    const newCategory = d.category === NEW_OPTION
      ? h('input', { id: 'f-newCategory', type: 'text', placeholder: 'Category name', value: d.newCategory,
        oninput: (e) => { d.newCategory = e.target.value; } }) : null;
    const bookingSelect = h('select', { id: 'f-booking', value: d.bookingId, onchange: (e) => { d.bookingId = e.target.value; render(); } },
      h('option', { value: '' }, 'Monthly expense (no booking)'),
      d.bookingId && !findBooking(d.bookingId) ? h('option', { value: d.bookingId }, 'A booking that was removed') : null,
      bookings.map((b) => h('option', { value: b.id }, bookingLabel(b))));
    return [header(d.id ? 'Edit expense' : 'New expense', () => go(back)), h('main', { class: 'form' },
      // no date: an expense for a booking sits on the booking's start date, a monthly expense belongs to its month
      field('Amount (TZS)', h('input', { id: 'f-amount', type: 'text', inputmode: 'numeric', autocomplete: 'off',
        placeholder: 'e.g. 45000 or 45k', value: d.amountText, oninput: (e) => { d.amountText = e.target.value; } }),
      h('div', { class: 'error', id: 'e-amount' })),
      // a monthly expense has no category (it is always Extra expenses) but is paid back little by little (decision 79)
      findBooking(d.bookingId) ? field('Category', select, newCategory) : field('Paid back so far (TZS)',
        h('input', { id: 'f-paidBack', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 0 or 100k',
          value: d.paidBackText, oninput: (e) => { d.paidBackText = e.target.value; } }),
      [h('div', { class: 'error', id: 'e-paidBack' }), button('All paid back', paidBackAll, 'secondary')]),
      d.forBooking ? field('For which booking?', bookingSelect, findBooking(d.bookingId)
        ? h('p', { class: 'muted' }, 'It is counted on the day this booking starts.') : null) : null,
      findBooking(d.bookingId) ? null : field('Month', monthSelect(d)),
      field('Note', h('input', { id: 'f-note', type: 'text', autocomplete: 'off', value: d.note, oninput: (e) => { d.note = e.target.value; } })),
      d.id ? button('Delete this expense', confirmDeleteExpense, 'danger-outline') : null),
    h('div', { class: 'savebar' }, button('Cancel', () => go(back), 'quiet'), button('Save', submitExpense, 'primary'))];
  }

  /** "All paid back": the whole amount is paid back, saved at once. */
  function paidBackAll() {
    const amount = parseMoney(draft.amountText);
    if (!(amount > 0)) { document.getElementById('e-amount').textContent = 'Write the amount first, for example 45000 or 45k.'; return; }
    draft.paidBackText = String(amount);
    submitExpense();
  }

  async function submitExpense() {
    const d = draft;
    const amount = parseMoney(d.amountText);
    const booking = findBooking(d.bookingId);
    if (booking) d.date = booking.startDate;
    else if (!(d.date || '').startsWith(d.month)) d.date = d.month + '-01';       // a monthly expense: its month is what counts
    if (!(amount > 0)) { document.getElementById('e-amount').textContent = 'Write the amount, for example 45000 or 45k.'; return; }
    let paidBack = 0;
    if (!booking) {
      paidBack = parseMoney(d.paidBackText) || 0;
      const problem = Number.isNaN(parseMoney(d.paidBackText)) ? 'Write the money paid back in numbers, for example 100k.'
        : paidBack > amount ? 'Paid back cannot be more than the amount.' : '';
      if (problem) { document.getElementById('e-paidBack').textContent = problem; return; }
    }
    let category = d.category === NEW_OPTION ? cleanText(d.newCategory) || 'Other' : d.category;
    category = categoryOptions().find((o) => o.toLowerCase() === category.toLowerCase()) || category;   // 'household' = 'Household'
    if (!booking) category = EXTRA;                                // every monthly expense is Extra expenses
    else if (category.toLowerCase() === EXTRA.toLowerCase()) category = 'Other';
    const now = new Date().toISOString();
    const expense = normalizeExpense({ id: d.id || newId(), date: d.date, amount, paidBack, category, note: d.note, bookingId: d.bookingId,
      createdAt: d.createdAt || now, updatedAt: now });
    try {
      await saveExpense(expense);
      if (booking && !CATEGORIES.includes(category) && !store.meta.customCategories.includes(category)) {
        await setMeta('customCategories', unique([...store.meta.customCategories, category]));     // offered again next time
      }
    } catch (e) {
      console.error(e);
      await tell('Not saved', 'The expense could not be saved. Close the app completely, open it again and try once more.');
      return;
    }
    const back = backTarget();
    draft = null;
    go(back);
    toast(!expense.bookingId && expense.paidBack >= expense.amount ? 'Saved. Moved to history' : 'Saved');
  }

  async function confirmDeleteExpense() {
    const d = draft;
    const booking = findBooking(d.bookingId);
    const ok = await ask('Delete this expense?', `${fullMoney(d.amount)} · ${booking ? d.category : EXTRA} · ${booking ? dayLabel(booking.startDate) : monthName(d.month)}`,
      [{ label: 'Yes, delete', value: true, cls: 'danger' }]);
    if (!ok) return;
    await deleteExpense(d.id);
    const back = backTarget();
    draft = null;
    go(back);
    toast('Deleted');
  }

  // ---------------------------------------------------------------- hooks used by app.js

  /** Under the details of a booking: its expenses and what is left. */
  function detail(b) {
    const list = expensesOf(b.id);
    const spent = sum(list);
    const received = receivedOf(b);
    return h('section', { class: 'chart-card' },
      h('h2', null, 'Expenses'),
      h('p', { class: 'chart-note' }, 'Only you see this.'),
      list.length ? [
        h('div', { class: 'totals' }, tile('Received', chartMoney(received)), tile('Spent', chartMoney(spent)),
          tile('Profit', chartMoney(received - spent))),
        list.map(expenseCard)] : h('p', { class: 'chart-note' }, 'No expenses for this booking yet.'),
      button('Add an expense for this booking', () => openExpense(null, b.id, b.startDate.slice(0, 7)), 'secondary'));
  }

  /** The second bar of the villa's Money chart: what was spent in each month. */
  function moneySide() {
    const all = datedExpenses();
    return { name: 'Spent', cls: 'bar-spent', of: (r) => sumNet(all.filter((e) => e.date.startsWith(r.month))) };
  }

  /** Cards of the Charts tab. `months` = the months of the view, `stats` = the villa's numbers for them. */
  function charts({ stats, chosen, span }) {
    const all = datedExpenses();                  // an expense of a booking counts in the month the booking starts
    // The profit of a month: what was received, minus its bookings' expenses, minus its monthly expenses.
    const rows = stats.rows.map((r) => {
      const inMonth = all.filter((e) => e.date.startsWith(r.month));
      const monthly = sumNet(inMonth.filter(isMonthly));          // only the part not paid back yet (decision 81)
      const booking = sum(inMonth.filter((e) => !isMonthly(e)));
      return { ...r, booking, monthly, real: r.received - booking - monthly };
    });
    const shown = chosen ? rows.filter((r) => r.month === chosen.month) : rows;
    const inView = all.filter((e) => shown.some((r) => e.date.startsWith(r.month)));
    const total = (key) => shown.reduce((n, r) => n + r[key], 0);
    const real = total('real');
    const legend = (cls, text) => h('span', null, h('i', { class: 'key-box ' + cls, 'aria-hidden': 'true' }), text);

    // One bar per month, as tall as the money received, split into what is left and the two kinds of expense.
    const profitChart = barChart({
      rows, max: niceMax(Math.max(0, ...rows.map((r) => Math.max(r.booking + r.monthly, r.received))), 100000), fmt: chartMoney,
      parts: (r) => [[Math.max(0, r.real), 'bar-real'], [r.booking, 'bar-exp-book'], [r.monthly, 'bar-exp-month']],
      note: (r) => ({ text: chartMoney(r.real), cls: r.real < 0 ? 'loss' : '' }),
      label: (r) => `${monthName(r.month)}: raw profit ${fullMoney(r.received)}, booking expenses ${fullMoney(r.booking)}, `
        + `monthly expenses ${fullMoney(r.monthly)}, real profit ${fullMoney(r.real)}`,
      caption: 'Real profit per month',
    });

    // Expenses by category: one bar per month, a colour for each kind chosen (Extra expenses to start with). The bar of Extra
    // expenses is split in two: what was paid back already (the kind's colour) and what is still to be returned (red, decision 80).
    const kinds = unique([EXTRA, ...categoryOptions()]).map((name) => ({ name, total: sum(all.filter((e) => categoryOf(e) === name)) }))
      .filter((c) => c.total > 0).sort((a, b) => b.total - a.total).map((c) => c.name);
    let picked = (kindsPicked || [DEFAULT_KIND]).filter((k) => kinds.includes(k));
    if (!picked.length && kinds.length) picked = [kinds[0]];
    const colour = (i) => 'bar-cat' + (i % KIND_COLOURS);
    const toggle = (name) => {
      const now = picked.includes(name) ? picked.filter((k) => k !== name) : [...picked, name];
      if (!now.length) { toast('Keep at least one kind.'); return; }
      kindsPicked = now;
      redrawKeepingPlace();
    };
    const kindIn = (list, kind) => list.filter((e) => categoryOf(e) === kind);
    const owedOf = (list) => list.reduce((n, e) => n + Math.max(0, e.amount - e.paidBack), 0);
    // the pieces of one month's bar: [value, class] for each kind (two for Extra expenses)
    const piecesOf = (month) => picked.flatMap((k, i) => {
      const list = kindIn(all.filter((e) => e.date.startsWith(month)), k);
      return k === EXTRA ? [[sum(list) - owedOf(list), colour(i)], [owedOf(list), 'bar-owed']] : [[sum(list), colour(i)]];
    });
    const kindRows = rows.map((r) => ({ ...r, pieces: piecesOf(r.month) }));
    const kindChart = barChart({
      rows: kindRows, max: niceMax(Math.max(0, ...kindRows.map((r) => r.pieces.reduce((n, p) => n + p[0], 0))), 100000), fmt: chartMoney,
      parts: (r) => r.pieces,
      label: (r) => `${monthName(r.month)}: ${picked.map((k) => {
        const list = kindIn(all.filter((e) => e.date.startsWith(r.month)), k);
        return `${k} ${fullMoney(sum(list))}` + (k === EXTRA ? `, still to be returned ${fullMoney(owedOf(list))}` : '');
      }).join(', ')}`,
      caption: 'Expenses per month by kind',
    });
    const kindTotals = picked.map((k) => sum(kindIn(inView, k)));
    const owedInView = owedOf(kindIn(inView, EXTRA));

    return [
      chartCard('Profit', 'Each bar is the raw profit (money received), split. The number on it is the real profit. Monthly expenses count only the part not paid back yet. Only you see this.',
        profitChart,
        h('div', { class: 'legend' }, legend('bar-real', 'Real profit'), legend('bar-exp-book', 'Booking expenses'),
          legend('bar-exp-month', 'Monthly expenses')),
        h('p', { class: 'part' }, span),
        h('div', { class: 'totals' }, tile('Raw profit', chartMoney(total('received'))),
          tile('Booking expenses', chartMoney(total('booking'))), tile('Monthly expenses', chartMoney(total('monthly')))),
        h('p', { class: 'real-profit' + (real < 0 ? ' loss' : '') }, h('small', null, 'Real profit'), h('b', null, fullMoney(real)))),
      chartCard('Expenses by category', 'Choose the kinds to see together.',
        kinds.length ? [
          h('div', { class: 'chips' }, kinds.map((name) => button(name, () => toggle(name),
            'filter' + (picked.includes(name) ? ' active' : ''), { 'aria-pressed': String(picked.includes(name)) }))),
          kindChart,
          h('div', { class: 'legend' }, picked.map((k, i) => (k === EXTRA
            ? [legend(colour(i), 'Extra expenses (paid back)'), legend('bar-owed', 'Still to be returned')] : legend(colour(i), k)))),
          h('p', { class: 'part' }, span),
          h('div', { class: 'totals kinds' }, picked.map((k, i) => (k === EXTRA
            ? [tile(k, chartMoney(kindTotals[i])), tile('Still to be returned', chartMoney(owedInView))] : tile(k, chartMoney(kindTotals[i]))))),
          picked.length > 1 ? h('p', { class: 'chart-note' }, `Together: ${chartMoney(kindTotals.reduce((n, v) => n + v, 0))}`) : null]
          : h('p', { class: 'chart-note' }, 'No expenses yet.')),
    ];
  }

  function backup() {
    return h('div', { class: 'ext-backup' },
      h('h3', { class: 'part' }, 'Your expenses'),
      h('p', { class: 'muted' }, 'Shared only with your own devices. Make a backup of them too: the bookings '
        + 'are backed up above.'),
      h('p', { class: 'sync-line' }, sharingText()),
      h('p', { class: 'muted' }, `${count(store.expenses.length, 'expense')} · Last backup: ${store.meta.lastBackup
        ? dayLabel(todayFrom(store.meta.lastBackup), true) : 'never'}`),
      button('Export expenses', exportExpenses, 'primary'),
      button('Import expenses', pickExpensesFile, 'secondary'),
      button('Export expenses to Excel (CSV)', exportExpensesCSV, 'secondary'));
  }

  // ---- the "Expenses" field of the booking form: the total of this booking's expenses (one entry: editable; several: read only)

  const formValues = (bookingId) => {
    const mine = bookingId ? expensesOf(bookingId) : [];
    return { extExpense: mine.length ? String(sum(mine)) : '', extCount: mine.length };
  };

  function formField() {
    const v = state.draft.values;
    if (v.extCount > 1) {
      return field('Expenses (only you see this)', h('p', { class: 'muted' },
        `${fullMoney(Number(v.extExpense))} in ${v.extCount} entries. Change them on the booking page.`));
    }
    return moneyField('extExpense', 'Expenses (only you see this)', () => {});
  }

  const formErrors = (v) => (Number.isNaN(parseMoney(v.extExpense)) ? [['extExpense', 'Write the expenses in numbers.']] : []);

  /** After the booking is saved: its one expense is created, changed or (asked first) removed. */
  async function afterSave(booking, v) {
    if (v.extCount > 1 || store.broken) return;
    const amount = parseMoney(v.extExpense) || 0;
    const mine = expensesOf(booking.id);
    const before = mine.length ? mine[0].amount : 0;
    if (amount === before) return;
    try {
      if (amount > 0) {
        const now = new Date().toISOString();
        await saveExpense(normalizeExpense(mine.length ? { ...mine[0], amount, updatedAt: now }
          : { id: newId(), date: booking.startDate, amount, category: 'Other', bookingId: booking.id, createdAt: now, updatedAt: now }));
      } else if (await ask('Remove the expense of this booking?', `${fullMoney(before)} · ${mine[0].category}`,
        [{ label: 'Yes, remove', value: true, cls: 'danger' }])) {
        await deleteExpense(mine[0].id);
      }
    } catch (e) {
      console.error(e);
      await tell('Expense not saved', 'The booking is saved, but its expense is not. Open the booking and try again.');
    }
  }

  /** Next to the name in a booking box (Calendar and List): what is still due (yellow) and the money received (green). */
  function cardTop(b) {
    const status = moneyStatus(b);
    const received = receivedOf(b);
    const parts = [status && status.cls !== 'paid' && status.cls !== 'cancelled' ? badge(b) : null,
      isCancelled(b) ? h('span', { class: 'badge cancelled' }, 'Cancelled') : null,
      received > 0 ? h('span', { class: 'badge paid' }, shortMoney(received)) : null].filter(Boolean);
    return parts.length ? h('span', { class: 'badge-row' }, parts) : null;
  }

  /** In the lower row of a booking box: the red box with the booking's expenses (the villa's own badge is shown by cardTop). */
  function cardBadges(b) {
    const spent = sum(expensesOf(b.id));
    return spent > 0 ? h('span', { class: 'badge spent' }, shortMoney(spent)) : null;
  }

  const todayFrom = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  window.villaExt = {
    dbName: 'shubbys_villa_ext',              // this app's own copy of the bookings: NEVER rename
    title: "Shubby's Villa +",
    formScreens: ['expenseForm'],
    screens: { expenseForm: expenseFormScreen, monthExpenses: monthExpensesScreen, monthExpensesHistory: monthHistoryScreen },
    afterSync,
    formValues,
    formField,
    formErrors,
    afterSave,
    overall: ({ received }) => {                  // the Overall card of Charts: all expenses and the profit so far
      const spent = sumNet(store.expenses);
      return h('div', { class: 'totals' }, tile('Spent', chartMoney(spent)), tile('Real profit', chartMoney(received - spent)),
        tile('Margin', received > 0 ? Math.round((received - spent) / received * 100) + '%' : '–'));
    },
    calTop,
    // One red triangle: on the first day of a booking that has expenses (the check-in day of a sleep-over).
    dayMark: (day) => (state.bookings.some((b) => b.startDate === day && expensesOf(b.id).length)
      ? h('i', { class: 'exp-mark', 'aria-hidden': 'true' }) : null),
    cardTop,
    cardBadges,
    init,
    detail,
    charts,
    moneySide,
    backup,
    ownsExtras: true,                          // this page keeps the monthly expenses itself: it does not read the list made for Peace
    banners: () => (expStatus.state === 'denied' || extrasStatus.state === 'denied' ? h('div', { class: 'banner' },
      h('span', null, expStatus.state === 'denied' ? 'Your expenses are not shared with your other devices yet. Tell Jon.'
        : 'Peace cannot see the monthly expenses yet. Tell Jon.')) : backupIsOld() ? h('div', { class: 'banner' },
      h('span', null, store.meta.lastBackup ? 'No backup of your expenses for over 30 days.' : 'No backup of your expenses yet.'),
      button('Backup now', exportExpenses, 'small')) : null),
  };
})();
