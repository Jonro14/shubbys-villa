'use strict';

/* Extension of the villa app: the page in this folder loads this file BEFORE ../app.js; app.js then calls the hooks below.
 * Everything else is the villa app itself (same bookings, sign-in and sync). The EXPENSES typed here live in their own
 * database on this device and are shared only with her other devices through their own cloud collection. Spec: docs/ (not published). The helpers (h, button, ask,
 * barChart...) come from app.js and are only used when a hook runs, after both files are loaded. */

(() => {
  const EXPENSES_DB = 'shubbys_villa_ext_expenses';     // NEVER rename: it holds her expenses
  const EXPENSES_APP = 'shubbys_villa_ext_expenses';    // name inside the expenses backup file
  const DATA_VERSION = 1;                                // bump + add a migration when the expense record changes
  const MIGRATIONS = {};                                 // { 1: (expense) => expenseInVersion2 }
  const CATEGORIES = ['Household', 'Cleaning', 'Security', 'Peace', 'Other'];
  const BACKUP_DAYS = 30;
  const MAX_KINDS = 3;                                   // kinds of expense drawn together in Charts
  const DEFAULT_KIND = 'Peace';                          // the kind drawn at first

  const store = { expenses: [], meta: { customCategories: [], lastBackup: null, expSync: { cursor: null, known: {} }, expDeleted: {} },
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

  const categoryOptions = () => unique([...CATEGORIES, ...store.meta.customCategories, ...store.expenses.map((e) => e.category)]);
  const expensesOf = (bookingId) => store.expenses.filter((e) => e.bookingId === bookingId).sort(byExpenseDate);
  const bookingLabel = (b) => `${rangeLabel(b)} · ${b.clientName || b.service}`;
  /** Money received from a booking: the advance, at most the price. */
  const receivedOf = (b) => Math.min(b.advance || 0, b.price > 0 ? b.price : 0);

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
    } catch (e) {
      expStatus.state = e.offline ? 'offline' : (e.status === 403 || e.code === 'PERMISSION_DENIED') ? 'denied' : 'error';
      if (!e.offline) console.warn('Expenses not shared', e.message);
    }
  }

  function sharingText() {
    const waiting = unsentExpenses().length;
    if (expStatus.state === 'denied') return 'Not shared with your other devices yet: the sharing of expenses is not switched on in the cloud.';
    if (expStatus.state === 'old') return 'Close the app and open it twice to update it.';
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
      return [e.date, e.category, e.amount, e.note, b ? bookingLabel(b) : (e.bookingId ? 'Booking removed' : 'General')];
    });
    const lines = [['Date', 'Category', 'Amount', 'Note', 'Booking'], ...rows].map((row) => row.map(csvCell).join(','));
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

  /** An expense of a booking shows the booking, not a date of its own (on the booking page: just the amount). */
  function expenseCard(raw, showBooking = true) {
    const e = dated(raw);
    const b = e.bookingId ? findBooking(e.bookingId) : null;
    const top = b ? (showBooking ? 'For ' + bookingLabel(b) : fullMoney(e.amount)) : dayLabel(e.date);
    return h('button', { type: 'button', class: 'card expense' + (e.date < state.today ? ' past' : ''), onclick: () => openExpense(raw) },
      h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, top), h('span', { class: 'tag' }, e.category)),
      b && !showBooking ? null : h('span', { class: 'card-row' }, h('span', { class: 'card-name' }, fullMoney(e.amount))),
      !b && e.bookingId ? h('span', { class: 'card-guests' }, 'For a booking that was removed') : null,
      e.note ? h('span', { class: 'card-guests' }, e.note) : null);
  }

  // ---------------------------------------------------------------- add / edit form

  function openExpense(expense, bookingId = '', date = todayStr()) {
    draft = expense ? { ...expense, amountText: String(expense.amount), newCategory: '' }
      : { id: '', date, amountText: '', category: CATEGORIES[0], newCategory: '', note: '', bookingId };
    go({ name: 'expenseForm', from: state.screen.name, bookingId: state.screen.id });          // where to go back to
  }

  /** Where the expense form returns to: the booking page, the Calendar or the List. */
  const backTarget = () => (state.screen.from === 'detail' ? { name: 'detail', id: state.screen.bookingId, from: 'list' }
    : { name: state.screen.from === 'calendar' ? 'calendar' : 'list' });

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
      h('option', { value: '' }, 'General (not for one booking)'),
      d.bookingId && !findBooking(d.bookingId) ? h('option', { value: d.bookingId }, 'A booking that was removed') : null,
      bookings.map((b) => h('option', { value: b.id }, bookingLabel(b))));
    return [header(d.id ? 'Edit expense' : 'New expense', () => go(back)), h('main', { class: 'form' },
      // an expense for a booking has no date of its own: it sits on the booking's start date
      findBooking(d.bookingId) ? null
        : field('Date', h('input', { id: 'f-date', type: 'date', value: d.date, oninput: (e) => { d.date = e.target.value; } })),
      field('Amount (TZS)', h('input', { id: 'f-amount', type: 'text', inputmode: 'numeric', autocomplete: 'off',
        placeholder: 'e.g. 45000 or 45k', value: d.amountText, oninput: (e) => { d.amountText = e.target.value; } }),
      h('div', { class: 'error', id: 'e-amount' })),
      field('Category', select, newCategory),
      field('For which booking?', bookingSelect, findBooking(d.bookingId)
        ? h('p', { class: 'muted' }, 'It is counted on the day this booking starts.') : null),
      field('Note', h('input', { id: 'f-note', type: 'text', autocomplete: 'off', value: d.note, oninput: (e) => { d.note = e.target.value; } })),
      d.id ? button('Delete this expense', confirmDeleteExpense, 'danger-outline') : null),
    h('div', { class: 'savebar' }, button('Cancel', () => go(back), 'quiet'), button('Save', submitExpense, 'primary'))];
  }

  async function submitExpense() {
    const d = draft;
    const amount = parseMoney(d.amountText);
    const booking = findBooking(d.bookingId);
    if (booking) d.date = booking.startDate;
    if (!isDate(d.date)) { toast('Choose the date'); return; }
    if (!(amount > 0)) { document.getElementById('e-amount').textContent = 'Write the amount, for example 45000 or 45k.'; return; }
    let category = d.category === NEW_OPTION ? cleanText(d.newCategory) || 'Other' : d.category;
    category = categoryOptions().find((o) => o.toLowerCase() === category.toLowerCase()) || category;   // 'household' = 'Household'
    const now = new Date().toISOString();
    const expense = normalizeExpense({ id: d.id || newId(), date: d.date, amount, category, note: d.note, bookingId: d.bookingId,
      createdAt: d.createdAt || now, updatedAt: now });
    try {
      await saveExpense(expense);
      if (!CATEGORIES.includes(category) && !store.meta.customCategories.includes(category)) {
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
    toast('Saved');
  }

  async function confirmDeleteExpense() {
    const d = draft;
    const ok = await ask('Delete this expense?', `${fullMoney(d.amount)} · ${d.category} · ${dayLabel(dated(d).date)}`,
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
        list.map((e) => expenseCard(e, false))] : h('p', { class: 'chart-note' }, 'No expenses for this booking yet.'),
      button('Add an expense for this booking', () => {
        draft = { id: '', date: todayStr(), amountText: '', category: CATEGORIES[0], newCategory: '', note: '', bookingId: b.id };
        go({ name: 'expenseForm', from: 'detail', bookingId: b.id });
      }, 'secondary'));
  }

  /** Cards of the Charts tab. `months` = the months of the view, `stats` = the villa's numbers for them. */
  function charts({ stats, chosen, span }) {
    const all = datedExpenses();                  // an expense of a booking counts in the month the booking starts
    const rows = stats.rows.map((r) => ({ ...r, spent: sum(all.filter((e) => e.date.startsWith(r.month))) }));
    const shown = chosen ? rows.filter((r) => r.month === chosen.month) : rows;
    const inView = all.filter((e) => shown.some((r) => e.date.startsWith(r.month)));
    const spent = sum(inView);
    const received = shown.reduce((n, r) => n + r.received, 0);
    const legend = (cls, text) => h('span', null, h('i', { class: 'key-box ' + cls, 'aria-hidden': 'true' }), text);

    const profitChart = barChart({
      rows, max: niceMax(Math.max(0, ...rows.map((r) => Math.max(r.spent, r.received))), 100000), fmt: chartMoney, grouped: true,
      parts: (r) => [[r.received, 'bar-paid'], [r.spent, 'bar-due']],
      label: (r) => `${monthName(r.month)}: received ${fullMoney(r.received)}, spent ${fullMoney(r.spent)}`, caption: 'Received and spent per month',
    });

    // Expenses by category: one bar per month, a colour for each kind chosen (up to 3; Peace to start with).
    const kinds = categoryOptions().map((name) => ({ name, total: sum(store.expenses.filter((e) => e.category === name)) }))
      .filter((c) => c.total > 0).sort((a, b) => b.total - a.total).map((c) => c.name);
    let picked = (kindsPicked || [DEFAULT_KIND]).filter((k) => kinds.includes(k));
    if (!picked.length && kinds.length) picked = [kinds[0]];
    const colours = ['bar-cat0', 'bar-cat1', 'bar-cat2'];
    const toggle = (name) => {
      if (!picked.includes(name) && picked.length >= MAX_KINDS) { toast(`Up to ${MAX_KINDS} kinds at a time. Tap one to remove it first.`); return; }
      const now = picked.includes(name) ? picked.filter((k) => k !== name) : [...picked, name];
      if (!now.length) { toast('Keep at least one kind.'); return; }
      kindsPicked = now;
      redrawKeepingPlace();
    };
    const kindIn = (month, kind) => sum(all.filter((e) => e.category === kind && e.date.startsWith(month)));
    const kindRows = rows.map((r) => ({ ...r, kinds: picked.map((k) => kindIn(r.month, k)) }));
    const kindChart = barChart({
      rows: kindRows, max: niceMax(Math.max(0, ...kindRows.map((r) => r.kinds.reduce((n, v) => n + v, 0))), 100000), fmt: chartMoney,
      parts: (r) => r.kinds.map((v, i) => [v, colours[i]]),
      label: (r) => `${monthName(r.month)}: ${picked.map((k, i) => `${k} ${fullMoney(r.kinds[i])}`).join(', ')}`,
      caption: 'Expenses per month by kind',
    });
    const kindTotals = picked.map((k) => sum(inView.filter((e) => e.category === k)));

    return [
      chartCard('Profit', 'Money received minus expenses. Only you see this.',
        profitChart,
        h('div', { class: 'legend' }, legend('bar-paid', 'Received'), legend('bar-due', 'Spent')),
        h('p', { class: 'part' }, span),
        h('div', { class: 'totals' }, tile('Received', chartMoney(received)), tile('Spent', chartMoney(spent)),
          tile('Profit', chartMoney(received - spent)))),
      chartCard('Expenses by category', `Choose up to ${MAX_KINDS} kinds to see together.`,
        kinds.length ? [
          h('div', { class: 'chips' }, kinds.map((name) => button(name, () => toggle(name),
            'filter' + (picked.includes(name) ? ' active' : ''), { 'aria-pressed': String(picked.includes(name)) }))),
          kindChart,
          h('div', { class: 'legend' }, picked.map((k, i) => legend(colours[i], k))),
          h('p', { class: 'part' }, span),
          h('div', { class: 'totals' }, picked.map((k, i) => tile(k, chartMoney(kindTotals[i])))),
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

  /** Expenses linked to no booking (or to one that was removed) on a day. */
  const independentOn = (day) => store.expenses.filter((e) => e.date === day && !findBooking(e.bookingId)).sort(byExpenseDate);

  /** The right side of a booking box (Calendar and List): money received in green, expenses in red. What is still due keeps its own badge. */
  function cardBadges(b) {
    const status = moneyStatus(b);
    const received = receivedOf(b);
    const spent = sum(expensesOf(b.id));
    const money = [status && status.cls !== 'paid' ? badge(b) : null,
      received > 0 ? h('span', { class: 'badge paid' }, shortMoney(received)) : null].filter(Boolean);
    const rows = [money.length ? h('span', { class: 'badge-row' }, money) : null,
      spent > 0 ? h('span', { class: 'badge-row' }, h('span', { class: 'badge spent' }, shortMoney(spent))) : null].filter(Boolean);
    return rows.length ? h('span', { class: 'card-badges' }, rows) : null;      // due + received on one line, expenses below
  }

  /** The List: expenses that belong to no booking, among the bookings by date. `when` = 'coming' | 'past'. */
  const listExtras = (when) => store.expenses.filter((e) => !findBooking(e.bookingId) && (e.date < state.today) === (when === 'past'))
    .map((e) => ({ date: e.date, node: expenseCard(e) }));

  /** The + button of the List and of the Calendar (the chosen day): a booking or an expense. */
  function onAdd(screenName) {
    if (screenName !== 'list' && screenName !== 'calendar') return false;
    const day = screenName === 'calendar' ? state.calDay : '';
    ask('What do you want to add?', '', [
      { label: 'A booking', value: 'booking', cls: 'primary' },
      { label: 'An expense', value: 'expense', cls: 'secondary' }]).then((what) => {
      if (what === 'booking') openForm(null, day);
      else if (what === 'expense') openExpense(null, '', day || todayStr());
    });
    return true;
  }

  const todayFrom = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  window.villaExt = {
    dbName: 'shubbys_villa_ext',              // this app's own copy of the bookings: NEVER rename
    title: "Shubby's Villa +",
    formScreens: ['expenseForm'],
    screens: { expenseForm: expenseFormScreen },
    onAdd,
    afterSync,
    formValues,
    formField,
    formErrors,
    afterSave,
    listExtras,
    overall: ({ received }) => {                  // the Overall card of Charts: all expenses and the profit so far
      const spent = sum(store.expenses);
      return h('div', { class: 'totals' }, tile('Spent', chartMoney(spent)), tile('Profit', chartMoney(received - spent)),
        tile('Margin', received > 0 ? Math.round((received - spent) / received * 100) + '%' : '–'));
    },
    // Under the calendar only the independent expenses of the day, with their total; a booking's expenses are in its box (cardBadges).
    dayDetails: (day) => {
      const list = independentOn(day);
      // one compact box: title and total, then one tappable line per expense
      return list.length ? h('section', { class: 'exp-box' },
        h('div', { class: 'exp-head' }, h('h3', null, 'Expenses of the day'), h('span', { class: 'exp-total' }, fullMoney(sum(list)))),
        list.map((e) => h('button', { type: 'button', class: 'exp-line', onclick: () => openExpense(e) },
          h('span', { class: 'exp-what' }, e.note ? `${e.category} · ${e.note}` : e.category), h('b', null, fullMoney(e.amount))))) : null;
    },
    // Left corner: an independent expense on this day. Right corner: the day is inside a booking that has expenses.
    dayMark: (day) => [independentOn(day).length ? h('i', { class: 'exp-mark left', 'aria-hidden': 'true' }) : null,
      bookingsOn(day).some((b) => expensesOf(b.id).length) ? h('i', { class: 'exp-mark right', 'aria-hidden': 'true' }) : null],
    cardBadges,
    init,
    detail,
    charts,
    backup,
    banners: () => (expStatus.state === 'denied' ? h('div', { class: 'banner' },
      h('span', null, 'Your expenses are not shared with your other devices yet. Tell Jon.')) : backupIsOld() ? h('div', { class: 'banner' },
      h('span', null, store.meta.lastBackup ? 'No backup of your expenses for over 30 days.' : 'No backup of your expenses yet.'),
      button('Backup now', exportExpenses, 'small')) : null),
  };
})();
