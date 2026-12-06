'use strict';

/* Extension of the villa app: the page in this folder loads this file BEFORE ../app.js; app.js then calls the hooks below.
 * Everything else is the villa app itself (same bookings, sign-in and sync). The EXPENSES typed here live only on this phone,
 * in their own database, and are never sent anywhere. Spec: docs/ (not published). The helpers (h, button, ask,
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

  const store = { expenses: [], meta: { customCategories: [], lastBackup: null }, db: null, broken: false };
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

  async function saveExpense(expense) {
    await store.db.save([expense]);
    store.expenses = [...store.expenses.filter((x) => x.id !== expense.id), expense];
  }

  async function deleteExpense(id) {
    await store.db.remove(id);
    store.expenses = store.expenses.filter((e) => e.id !== id);
  }

  // ---------------------------------------------------------------- backup, import, CSV (expenses only)

  function backupText() {
    return JSON.stringify({ app: EXPENSES_APP, dataVersion: DATA_VERSION, exportedAt: new Date().toISOString(),
      expenses: [...store.expenses].sort(byExpenseDate) }, null, 2);
  }

  function csvText() {
    const rows = [...store.expenses].sort(byExpenseDate).map((e) => {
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
    const toSave = result.expenses.filter((e) => !byId.has(e.id) || isLater(e.updatedAt, byId.get(e.id).updatedAt));
    await store.db.save(toSave);
    store.expenses = [...store.expenses.filter((e) => !toSave.some((x) => x.id === e.id)), ...toSave];
    render();
    return tell('Done', `${count(toSave.length, 'expense')} added or updated, ${result.expenses.length - toSave.length} already there.`);
  }

  const backupIsOld = () => store.expenses.length > 0 && (!store.meta.lastBackup
    || Date.now() - Date.parse(store.meta.lastBackup) > BACKUP_DAYS * 86400000);

  // ---------------------------------------------------------------- expense cards (booking details and List)

  function expenseCard(e, showBooking = true) {
    const b = e.bookingId ? findBooking(e.bookingId) : null;
    return h('button', { type: 'button', class: 'card expense' + (e.date < state.today ? ' past' : ''), onclick: () => openExpense(e) },
      h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, dayLabel(e.date)), h('span', { class: 'tag' }, e.category)),
      h('span', { class: 'card-row' }, h('span', { class: 'card-name' }, fullMoney(e.amount))),
      showBooking && e.bookingId ? h('span', { class: 'card-guests' }, b ? 'For ' + bookingLabel(b) : 'For a booking that was removed') : null,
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
    const bookingSelect = h('select', { id: 'f-booking', value: d.bookingId, onchange: (e) => { d.bookingId = e.target.value; } },
      h('option', { value: '' }, 'General (not for one booking)'),
      d.bookingId && !findBooking(d.bookingId) ? h('option', { value: d.bookingId }, 'A booking that was removed') : null,
      bookings.map((b) => h('option', { value: b.id }, bookingLabel(b))));
    return [header(d.id ? 'Edit expense' : 'New expense', () => go(back)), h('main', { class: 'form' },
      field('Date', h('input', { id: 'f-date', type: 'date', value: d.date, oninput: (e) => { d.date = e.target.value; } })),
      field('Amount (TZS)', h('input', { id: 'f-amount', type: 'text', inputmode: 'numeric', autocomplete: 'off',
        placeholder: 'e.g. 45000 or 45k', value: d.amountText, oninput: (e) => { d.amountText = e.target.value; } }),
      h('div', { class: 'error', id: 'e-amount' })),
      field('Category', select, newCategory),
      field('For which booking?', bookingSelect),
      field('Note', h('input', { id: 'f-note', type: 'text', autocomplete: 'off', value: d.note, oninput: (e) => { d.note = e.target.value; } })),
      d.id ? button('Delete this expense', confirmDeleteExpense, 'danger-outline') : null),
    h('div', { class: 'savebar' }, button('Cancel', () => go(back), 'quiet'), button('Save', submitExpense, 'primary'))];
  }

  async function submitExpense() {
    const d = draft;
    const amount = parseMoney(d.amountText);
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
    const ok = await ask('Delete this expense?', `${fullMoney(d.amount)} · ${d.category} · ${dayLabel(d.date)}`,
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
    const rows = stats.rows.map((r) => ({ ...r, spent: sum(store.expenses.filter((e) => e.date.startsWith(r.month))) }));
    const shown = chosen ? rows.filter((r) => r.month === chosen.month) : rows;
    const inView = store.expenses.filter((e) => shown.some((r) => e.date.startsWith(r.month)));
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
    const kindIn = (month, kind) => sum(store.expenses.filter((e) => e.category === kind && e.date.startsWith(month)));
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
      h('p', { class: 'muted' }, 'Only on this phone. Make a backup of them too: the shared bookings '
        + 'are backed up above.'),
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
    dayDetails: (day) => {
      const list = store.expenses.filter((e) => e.date === day).sort(byExpenseDate);
      return list.length ? [h('h3', { class: 'part' }, 'Expenses this day'), list.map((e) => expenseCard(e))] : null;
    },
    dayMark: (day) => (store.expenses.some((e) => e.date === day) ? h('i', { class: 'exp-mark', 'aria-hidden': 'true' }) : null),
    init,
    detail,
    charts,
    backup,
    banners: () => (backupIsOld() ? h('div', { class: 'banner' },
      h('span', null, store.meta.lastBackup ? 'No backup of your expenses for over 30 days.' : 'No backup of your expenses yet.'),
      button('Backup now', exportExpenses, 'small')) : null),
  };
})();
