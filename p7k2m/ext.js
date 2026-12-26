'use strict';

/* Extension of the villa app: the page in this folder loads this file BEFORE ../app.js; app.js then calls the hooks below.
 * Everything else is the villa app itself (same bookings, sign-in and sync). The EXPENSES typed here live in their own
 * database on this device and are shared with the other signed-in devices through their own cloud collection. Spec: docs/ (not published). The helpers (h, button, ask,
 * barChart...) come from app.js and are only used when a hook runs, after both files are loaded. */

(() => {
  // Decision 85: the workers' page loads this file too, so both pages have the same Calendar, bookings and expenses. The owner's
  // page (address with /p7k2m/) keeps the profit side of the Charts and its own bookings database; the workers' page does not.
  const OWNER = location.pathname.includes('/p7k2m/');
  const EXPENSES_DB = 'shubbys_villa_ext_expenses';     // NEVER rename: it holds her expenses
  const EXPENSES_APP = 'shubbys_villa_ext_expenses';    // name inside the expenses backup file
  const DATA_VERSION = 7;                                // bump + add a migration when the expense record changes
  // 2 (2026-12-21): a monthly expense can be paid back little by little. 3 (decision 85): `paidBackBase` = what was already paid back
  // when the fund started; only paybacks above it leave the fund. 4 (decisions 86-87): `kind` of an expense without a booking:
  // 'fund' = paid with the fund, 'loan' = the owner paid it first and the fund pays her back, 'own' = the owner's own money.
  // 5 (decision 88): Funds has exact days: `paybacks` = [{ date, amount }] of a 'loan' since the fund started; a 'fund' cost has a category.
  // 6 (decision 92): `paidBy` of a 'loan' = who paid it first, 'Shubila' (the owner) or 'Peace'.
  // 7 (decision 96): `paidBy` also says who paid an expense of a booking (Peace unless written); kind 'give' = money one gave the other.
  const MIGRATIONS = { 1: (e) => ({ ...e, paidBack: 0 }), 2: (e) => {
      const base = Math.max(0, Math.round(Number(e.paidBack)) || 0);
      // a cost with something already paid back is sent again (new updatedAt), so every device learns its base
      return { ...e, paidBackBase: base, updatedAt: base > 0 ? new Date().toISOString() : e.updatedAt };
    }, 3: (e) => ({ ...e, kind: 'loan' }),              // every older one was a cost to pay back
    // version 4 only knew the month (stored as its 1st day): take the day it was typed, if it is in that month
    4: (e) => (e.kind === 'fund' && e.date.endsWith('-01') && String(e.createdAt).startsWith(e.date.slice(0, 7))
      ? { ...e, date: e.createdAt.slice(0, 10) } : e),
    5: (e) => ({ ...e, paidBy: 'Shubila' }),
    6: (e) => (e.bookingId ? { ...e, paidBy: 'Peace' } : e) };         // until then only the owner could pay first
  const FUNDS = 'Funds';                                 // booking expense that puts money INTO the fund (was "Emergency + umeme")
  const FUND_START = '2026-12-21';                       // the fund had FUND_OPENING that day; only bookings from then on feed it
  const FUND_OPENING = 102000;
  const FUND_KINDS = ['Umeme', 'Supplies', 'Cleaning', 'Repairs', 'Other'];      // categories of what the fund pays, + own ones
  const PAYERS = ['Shubila', 'Peace'];                   // who can pay a cost first, to be paid back by the fund; the first one is the owner
  const backTo = (e) => 'Paid back to ' + e.paidBy;      // the line of the paybacks among the totals by category
  const CATEGORIES = ['Fruits and drinks', 'Cleaning', 'Security', 'Peace', FUNDS, 'Other'];
  const EXTRA = 'Extra expenses';                       // category of every cost of the Funds section; not a choice
  const OWN = 'Monthly expenses';                       // stored category of the owner's own-money expenses without a category (all before v42): NEVER rename; not a choice
  const OWN_NAME = 'General Expenses';                  // the name she sees for them (decision 94)
  const OWN_KINDS = ['Gas', 'Wifi', 'Pool', 'Water'];   // categories of the general expenses, + the ones she adds (decision 95)
  const BACKUP_DAYS = 30;
  // Decision 96: what is left of a booking after its expenses is split, 30% for Peace and the rest for Shubila.
  const PEACE = 'Peace';                                 // her name among PAYERS, and the category of her part
  const PEACE_TENTHS = 3;
  const SPLIT_START = '2026-12-18';                      // bookings before this day were split by hand and stay as they are
  const BALANCE_START = '2026-12-21';                    // what Peace owed for everything before this day is BALANCE_OPENING
  const BALANCE_OPENING = 714500;
  const KIND_COLOURS = 8;                                // colours for the kinds in Charts (bar-cat0..7), then they repeat
  const DEFAULT_KIND = 'Peace';                          // the kind drawn at first
  // One-time tidy (user, 2026-12-19): her December 2026 expenses typed as "expenses of the day" all belong to bookings. Each
  // expense of that month that is linked to no booking and was last changed before this version was published is linked to
  // the booking of its day (bookingForDay). Anything changed later is her choice and is never touched.
  const RELINK_MONTH = '2026-12';
  const RELINK_BEFORE = '2026-12-19T12:22:00Z';   // the moment this version was published

  const store = { expenses: [], meta: { customCategories: [], lastBackup: null, expSync: { cursor: null, known: {} }, expDeleted: {} },
    db: null, broken: false };
  let draft = null;                                      // the expense being typed
  let kindsPicked = null;                                // kinds chosen in Charts (null = the default)

  // ---------------------------------------------------------------- data

  const cleanText = (v) => (v === null || v === undefined ? '' : String(v).trim());
  const sum = (list) => list.reduce((total, e) => total + e.amount, 0);
  const byExpenseDate = (a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt);

  /** The dated paybacks of a cost, made to add up to `total`: too much is taken off the last ones, what is missing gets `day`. */
  function fitPaybacks(list, total, day) {
    const out = [];
    let left = total;
    for (const p of Array.isArray(list) ? list : []) {
      const amount = Math.min(left, Math.round(Number(p?.amount)) || 0);
      if (amount > 0 && isDate(p.date)) { out.push({ date: p.date, amount }); left -= amount; }
    }
    if (left > 0) out.push({ date: day > FUND_START ? day : FUND_START, amount: left });
    return out;
  }

  const kindName = (category) => (/emerg.*umeme/i.test(category) ? FUNDS : /^(household|fruits? (and|&) drinks?)$/i.test(category) ? CATEGORIES[0] : category);      // old names, still stored

  /** Fills defaults. Returns null if the record has no valid date or amount. */
  function normalizeExpense(raw) {
    if (!raw || typeof raw !== 'object' || !isDate(raw.date)) return null;
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const now = new Date().toISOString();
    const kind = ['fund', 'own', 'give'].includes(raw.kind) && !cleanText(raw.bookingId) ? raw.kind : 'loan';
    const back = kind === 'fund' ? amount : kind !== 'loan' ? 0 : Number(raw.paidBack);       // the fund owes nothing for what it paid itself
    const paidBack = Math.min(Math.round(amount), Math.max(0, Math.round(back) || 0));
    const paidBackBase = Math.min(paidBack, Math.max(0, Math.round(Number(raw.paidBackBase)) || 0));
    return {
      ...raw,
      id: cleanText(raw.id) || newId(),
      date: raw.date,
      amount: Math.round(amount),
      category: kindName(cleanText(raw.category)) || 'Other',
      note: cleanText(raw.note),
      bookingId: cleanText(raw.bookingId),                // '' = a general expense, not for one booking
      kind,                                               // only used without a booking
      paidBack,
      paidBackBase,
      paidBy: PAYERS.includes(raw.paidBy) ? raw.paidBy : cleanText(raw.bookingId) ? PEACE : PAYERS[0],      // of a 'loan', a booking's expense or a 'give'
      paybacks: kind === 'loan' ? fitPaybacks(raw.paybacks, paidBack - paidBackBase, String(raw.updatedAt || now).slice(0, 10)) : [],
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
  /** An expense whose booking is gone counts nowhere, as if deleted with it (decision 91); it counts again if the booking comes back. */
  const isLive = (e) => !e.bookingId || Boolean(findBooking(e.bookingId));
  const datedExpenses = () => store.expenses.filter((e) => isLive(e) && !isGive(e)).map(dated);

  const categoryOptions = () => unique([...CATEGORIES, ...store.meta.customCategories, ...store.expenses.filter((e) => e.bookingId).map((e) => e.category)].map(kindName))
    .filter((c) => c !== EXTRA && c !== OWN && c !== OWN_NAME);       // not choices: costs without a booking have them
  const expensesOf = (bookingId) => store.expenses.filter((e) => e.bookingId === bookingId).sort(byExpenseDate);
  /** Without a booking: a cost of the Funds section, or the owner's own (`isOwn`). */
  const isMonthly = (e) => !e.bookingId;
  const isOwn = (e) => e.kind === 'own' && !e.bookingId;
  /** Money one gave the other: no expense, it only moves the balance between them. */
  const isGive = (e) => e.kind === 'give' && !e.bookingId;
  /** The category of a general expense ('' = none, the older ones), and the ones to choose from. */
  const ownKind = (e) => (e.category === OWN ? '' : e.category);
  const ownKinds = () => unique([...OWN_KINDS, ...store.expenses.filter(isOwn).map(ownKind)]);
  const ownOf = (month) => store.expenses.filter((e) => isOwn(e) && e.date.startsWith(month)).sort(byExpenseDate).reverse();
  const loans = () => store.expenses.filter((e) => isMonthly(e) && e.kind === 'loan');
  /** The workers' page never shows nor keeps the owner's own expenses (decision 87). */
  const mayKeep = (e) => OWNER || !isOwn(e);

  /** The category of a cost the fund paid (older ones have none). */
  const fundKind = (e) => ([EXTRA, OWN, ''].includes(e.category) ? 'Other' : e.category);
  const fundCosts = () => store.expenses.filter((e) => isMonthly(e) && e.kind === 'fund');
  const fundKinds = () => unique([...FUND_KINDS, ...[...fundCosts(), ...loans()].map(fundKind)]);

  /** Every movement of the fund since FUND_START, newest first: { date, amount, type: 'in' | 'out' | 'back', e }. */
  function fundMoves() {
    const ins = datedExpenses().filter((e) => e.category === FUNDS && !isMonthly(e) && e.date >= FUND_START);
    // the money is in the fund from the day it was written, also for a booking still to come (decision 91)
    const written = (e) => { const day = todayFrom(e.createdAt); return day > FUND_START ? day : FUND_START; };
    return [...ins.map((e) => ({ date: written(e), amount: e.amount, type: 'in', e })),
      ...fundCosts().map((e) => ({ date: e.date, amount: e.amount, type: 'out', e })),
      ...loans().flatMap((e) => e.paybacks.map((p) => ({ ...p, type: 'back', e })))]
      .sort((a, b) => b.date.localeCompare(a.date) || b.e.createdAt.localeCompare(a.e.createdAt));
  }

  /** Put in, spent, paid back and what is left, of all movements or of some. `start` = the money there was before them. */
  function fundSums(moves, start = FUND_OPENING) {
    const of = (type) => moves.reduce((n, m) => n + (m.type === type ? m.amount : 0), 0);
    const f = { start, putIn: of('in'), spent: of('out'), back: of('back') };
    return { ...f, left: start + f.putIn - f.spent - f.back };
  }

  /** The fund in the months `from` to `to` ('2026-12'); nothing before the month it started. */
  function fundPeriod(moves, from, to) {
    if (to < FUND_START.slice(0, 7)) return fundSums([], 0);
    const month = (m) => m.date.slice(0, 7);
    return fundSums(moves.filter((m) => month(m) >= from && month(m) <= to), fundSums(moves.filter((m) => month(m) < from)).left);
  }
  /** What an expense costs her for real (decision 81): a cost of the Funds section only counts for the part NOT paid by the fund yet; the rest in full. */
  const netOf = (e) => (isGive(e) ? 0 : !isMonthly(e) ? e.amount : e.kind === 'loan' && e.paidBy !== PAYERS[0] ? 0       // Peace's money, not hers (decision 92)
    : Math.max(0, e.amount - e.paidBack));
  const sumNet = (list) => list.reduce((total, e) => total + netOf(e), 0);
  /** The category shown: without a booking it is fixed; the stored one is not rewritten. */
  const categoryOf = (e) => (isOwn(e) ? OWN_NAME : isMonthly(e) ? EXTRA : e.category);
  /** A cost to pay back in the shape of the villa app's boxes (app.js extraBox). */
  const asExtra = (e) => ({ id: e.id, date: dated(e).date, amount: e.amount, paidBack: e.paidBack, note: e.note || (fundKind(e) === 'Other' ? '' : fundKind(e)), by: e.paidBy });
  /** The name of a cost of Funds: its notes, else its category. */
  const titleOf = (e) => asExtra(e).note || 'Extra cost';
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
    if (!window.indexedDB) { store.broken = true; return; }          // the villa part then works from its fallback; no warning needed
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
      store.expenses = list.map(normalizeExpense).filter((x) => x && mayKeep(x));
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

  // ---------------------------------------------------------------- sharing with the other devices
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
      if (e.expense && !mayKeep(e.expense)) {               // not for this page; not marked as known (the owner's page may share this database)
        if (byId.delete(e.id)) toRemove.push(e.id);
        continue;
      }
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
    if (!Object.keys(seen).length && !toRemove.length) return false;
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
      changed = await settleAll() || changed;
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
    const old = store.expenses.filter((e) => isMonthly(e) && e.kind === 'loan' && e.date.startsWith(RELINK_MONTH) && Date.parse(e.updatedAt) < cutoff);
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
    if (expStatus.state === 'denied') return 'Not shared with the other devices yet: the sharing of expenses is not switched on in the cloud.';
    if (expStatus.state === 'old') return 'Close the app and open it twice to update it.';
    if (waiting) return `${count(waiting, 'expense change')} waiting to be shared with the other devices.`;
    if (expStatus.state === 'offline') return 'No internet now. News from the other devices comes later.';
    if (expStatus.state === 'error') return 'Sharing expenses does not work right now. Trying again soon.';
    if (!expStatus.checked) return 'Checking…';
    return `Shared with the other devices. Checked at ${pad(expStatus.checked.getHours())}:${pad(expStatus.checked.getMinutes())}.`;
  }

  // ---------------------------------------------------------------- backup, import, CSV (expenses only)

  function backupText() {
    return JSON.stringify({ app: EXPENSES_APP, dataVersion: DATA_VERSION, exportedAt: new Date().toISOString(),
      expenses: [...store.expenses].sort(byExpenseDate) }, null, 2);
  }

  function csvText() {
    const rows = store.expenses.map(dated).sort(byExpenseDate).map((e) => {
      const b = e.bookingId ? findBooking(e.bookingId) : null;
      return [e.date, isGive(e) ? 'Money given' : (isOwn(e) && ownKind(e)) || categoryOf(e), e.amount, e.paidBack || '', e.note, b ? bookingLabel(b) : (e.bookingId ? 'Booking removed' : isOwn(e) ? OWN_NAME : isGive(e) ? 'Given by ' + e.paidBy : e.kind === 'fund' ? 'Funds: paid by the fund' : 'Funds: paid by ' + e.paidBy)];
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
    const expenses = data.expenses.map((e) => normalizeExpense(e && migrate(e, version))).filter((x) => x && mayKeep(x));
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
    await settleAll();
    syncSoon();
    render();
    return tell('Done', `${count(toSave.length, 'expense')} added or updated, ${result.expenses.length - toSave.length} already there.`);
  }

  const backupIsOld = () => store.expenses.length > 0 && (!store.meta.lastBackup
    || Date.now() - Date.parse(store.meta.lastBackup) > BACKUP_DAYS * 86400000);

  // ---------------------------------------------------------------- expense cards (booking details and List)

  /** An expense on its booking's page: amount, kind and note (no date of its own); tap it to change it, unless it is only to look at. */
  function expenseCard(e, look) {
    const cls = 'card expense' + (dated(e).date < state.today ? ' past' : '');
    return h(look ? 'div' : 'button', look ? { class: cls } : { type: 'button', class: cls, onclick: () => openExpense(e) },
      h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, fullMoney(e.amount)), h('span', { class: 'tag' }, e.category)),
      e.paidBy !== PEACE && e.category !== PEACE ? h('span', { class: 'card-guests' }, `Paid by ${e.paidBy}`) : null,
      e.note ? h('span', { class: 'card-guests' }, e.note) : null);
  }

  /** One line of a list: what, small text under it, amount. Without `onclick` it is only to look at. */
  const line = (what, small, amount, cls, onclick) => h(onclick ? 'button' : 'div', onclick ? { type: 'button', class: 'hist-line', onclick } : { class: 'hist-line' },
    h('span', { class: 'hist-what' }, what, h('small', null, small)), h('b', { class: cls }, amount));

  // ---------------------------------------------------------------- monthly expenses: the owner's own money (her page only)

  /** Above the calendar grid: the month's total of what she paid with her own money; tap it to see and add. */
  function calTop(month) {
    const total = sum(ownOf(month));
    return h('button', { type: 'button', class: 'card month-box', onclick: () => go({ name: 'monthExpenses', month }),
      'aria-label': `${OWN_NAME}, ${monthName(month)}: ${fullMoney(total)}` },
    h('span', { class: 'month-box-label' }, OWN_NAME),
    h('span', { class: 'badge spent' + (total ? '' : ' none') }, shortMoney(total)),
    h('span', { class: 'month-box-go', 'aria-hidden': 'true' }, '›'));
  }

  /** The page of the box: the expenses of that month, one row each, newest day first. */
  function monthExpensesScreen() {
    const { month } = state.screen;
    const list = ownOf(month);
    return [header(OWN_NAME, () => go({ name: 'calendar' })), h('main', null,
      h('p', { class: 'muted' }, 'Paid with your own money (wifi, allowance...). They come off your profit. Only you see them.'),
      h('div', { class: 'totals' }, tile(monthName(month), fullMoney(sum(list)))),
      button('Add a general expense', () => openExpense(null, { kind: 'own', month }), 'primary'),
      list.length ? list.map((e) => line(ownKind(e) || e.note || 'Expense', dayLabel(e.date) + (e.note && ownKind(e) ? ` · ${e.note}` : ''), chartMoney(e.amount), 'out', () => openExpense(e)))
        : h('p', { class: 'muted' }, 'Nothing in this month yet.'))];
  }

  // ---------------------------------------------------------------- the Funds tab (decision 86)
  // Two things are done here (decision 100): add an expense and pay one back. Mistakes are corrected on the page of the cost (101, 102).
  // Money in: booking expenses of the kind "Funds". Money out: costs paid by the fund, and paybacks of costs Shubila or Peace paid first.

  /** Who paid, each with its own colour. */
  const PAID_BY = [['fund', 'The fund'], ...PAYERS.map((who) => [who.toLowerCase(), who])];
  const paidByKey = (e) => (e.kind === 'fund' ? 'fund' : e.paidBy.toLowerCase());
  const dot = (key) => h('i', { class: 'mark ' + key, 'aria-hidden': 'true' });

  /** A line of the calendar: a cost with who paid it, or money the fund paid back (not a new expense). */
  const costLine = (e) => line([dot(paidByKey(e)), fundKind(e)], (e.kind === 'fund' ? 'Paid by the fund' : `Paid by ${e.paidBy}`) + (e.note ? ` · ${e.note}` : ''),
    chartMoney(e.amount), 'out', () => seeCost(e));
  const backLine = (m) => line(titleOf(m.e), `${backTo(m.e)} from the fund, not a new expense`, chartMoney(m.amount), 'in', () => seeCost(m.e));

  /** A month with a mark for each thing of a day. `view` = { month, day } ('' = now) keeps what was chosen; `inDay(day)` = { text, cls, marks, label }
   *  or null; `lines(day)` = what is under the grid. */
  function monthCalendar(view, inDay, legend, lines) {
    const now = state.today.slice(0, 7);
    const month = view.month || now;
    const days = [];
    for (let d = month + '-01'; d.startsWith(month); d = addDays(d, 1)) days.push({ d, has: inDay(d) });
    const last = days.filter((x) => x.has).pop();
    const day = view.day.startsWith(month) ? view.day : month === now ? state.today : last ? last.d : month + '-01';
    const show = (next, chosen) => { view.month = next; view.day = chosen; redrawKeepingPlace(); };
    return [h('div', { class: 'cal-head' },
      button('‹', () => show(addMonths(month, -1), ''), 'round', { 'aria-label': 'Previous month' }),
      h('h2', null, monthName(month)),
      button('›', () => show(addMonths(month, 1), ''), 'round', { 'aria-label': 'Next month' })),
    h('div', { class: 'cal-grid' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => h('span', { class: 'weekday' }, d)),
      Array.from({ length: (toUTC(month + '-01').getUTCDay() + 6) % 7 }, () => h('span')),
      days.map(({ d, has }) => h('button', { type: 'button', 'data-day': d, onclick: () => show(month, d),
        class: 'day' + (has ? ' booked' : '') + (d === state.today ? ' today' : '') + (d === day ? ' selected' : ''),
        'aria-label': `${dayLabel(d, true)}: ${has ? has.label : 'nothing'}` },
      h('span', null, String(Number(d.slice(8)))),
      has ? h('span', { class: 'marks' }, has.marks.map(dot)) : null,
      has && has.text ? h('span', { class: 'day-spent ' + (has.cls || '') }, has.text) : null))),
    h('div', { class: 'legend' }, legend.map(([key, name]) => h('span', null, dot(key), name))),
    h('h3', { class: 'part' }, dayLabel(day, true)),
    lines(day)];
  }

  /** What the fund still has to pay back, to both together. */
  function owedHero(owed) {
    const left = (list) => list.reduce((n, x) => n + x.amount - x.paidBack, 0);
    return h('section', { class: 'fund-hero owed' },
      h('small', null, 'Still to pay back'), h('b', null, fullMoney(left(owed))),
      h('span', null, PAYERS.map((who) => `${who} ${group(left(owed.filter((x) => x.by === who)))}`).join(' · ')));
  }

  function fundsScreen() {
    const moves = fundMoves();
    const f = fundSums(moves);
    const owed = loans().map(asExtra);
    return [header('Funds'), h('main', { class: 'funds' },
      h('section', { class: 'fund-hero' + (f.left < 0 ? ' low' : '') },
        h('small', null, 'In the fund now'), h('b', null, fullMoney(f.left)),
        h('span', null, `Started with ${fullMoney(FUND_OPENING)} on ${dayLabel(FUND_START, true)}`)),
      owedHero(owed),
      h('div', { class: 'totals' }, tile('Put in', chartMoney(f.putIn)), tile('Spent', chartMoney(f.spent)), tile('Paid back', chartMoney(f.back))),
      h('p', { class: 'muted' }, 'Put in = the "Funds" expenses you write in the bookings.'),
      button('Add an expense', () => openExpense(null, { kind: 'fund' }), 'primary'),
      PAYERS.map((who) => chartCard('To pay back to ' + who, `${who} paid these first. Tap one to pay it back from the fund.`,
        extraOpenList(owed.filter((x) => x.by === who), openPayBack))),
      extraHistoryButton(owed, () => go({ name: 'fundHistory' })),
      h('h3', { class: 'part' }, 'Expenses'),
      fundCalendar())];
  }

  const fundView = { month: '', day: '' };

  /** At the end of Funds: its costs by day, whoever paid them; under it the chosen day and who paid how much in the month. */
  function fundCalendar() {
    const month = fundView.month || state.today.slice(0, 7);
    const costs = store.expenses.filter((e) => isMonthly(e) && ['fund', 'loan'].includes(e.kind) && e.date.startsWith(month)).sort(byExpenseDate).reverse();
    const backs = fundMoves().filter((m) => m.type === 'back' && m.date.startsWith(month));
    const by = (key) => sum(costs.filter((e) => paidByKey(e) === key));
    const back = backs.reduce((n, m) => n + m.amount, 0);
    const kinds = unique(costs.map(fundKind)).map((name) => ({ name, value: sum(costs.filter((e) => fundKind(e) === name)) })).sort((a, b) => b.value - a.value);
    return [monthCalendar(fundView, (day) => {
      const mine = costs.filter((e) => e.date === day);
      const who = PAID_BY.filter(([key]) => mine.some((e) => paidByKey(e) === key));
      return mine.length ? { text: chartMoney(sum(mine)), marks: who.map(([key]) => key), label: `${fullMoney(sum(mine))}, paid by ${who.map(([, name]) => name).join(', ')}` } : null;
    }, PAID_BY, (day) => {
      const lines = [...costs.filter((e) => e.date === day).map(costLine), ...backs.filter((m) => m.date === day).map(backLine)];
      return lines.length ? lines : h('p', { class: 'muted' }, 'Nothing spent this day.');
    }),
    chartCard(`Who paid in ${monthName(month)}`, '',
      h('div', { class: 'totals' }, PAID_BY.map(([key, name]) => tile(name, chartMoney(by(key))))),
      h('div', { class: 'totals' }, tile('Together', fullMoney(sum(costs)))),
      back ? h('p', { class: 'chart-note' }, `The fund also paid back ${fullMoney(back)} this month. It is not a new expense.`) : null),
    kinds.length ? chartCard('What it was for', '', barRows(kinds.map((k) => ({ label: h('span', { class: 'hrow-name' }, k.name), value: k.value, text: chartMoney(k.value) })))) : null];
  }

  // ---- paying back a cost somebody paid first: only the amount to return is typed, always from the fund, dated today

  const inFund = () => Math.max(0, fundSums(fundMoves()).left);
  const fundShort = () => `The fund only has ${group(inFund())}.`;
  let payBack = null;                                      // { id, text }

  function openPayBack(x) {
    payBack = { id: x.id, text: '' };
    go({ name: 'payBack' });
  }

  /** The amount: Shubila's app corrects all, Peace's app what the fund or Peace paid (decision 101). Deleting is for both (102). */
  const mayCorrect = (e) => OWNER || e.kind === 'fund' || e.paidBy === PEACE;

  function payBackScreen() {
    const e = store.expenses.find((x) => x.id === payBack.id);
    const back = () => go({ name: 'funds' });
    if (!e) return [header('Pay back', back), h('main', null, h('p', { class: 'muted' }, 'This cost was deleted on another device.'))];
    const left = e.amount - e.paidBack;
    const most = Math.min(left, inFund());                 // never more than the fund has
    return [header(`Pay back to ${e.paidBy}`, back), h('main', { class: 'form' },
      h('dl', null, row('What', titleOf(e)), row(`${e.paidBy} paid`, fullMoney(e.amount)),
        e.paidBack ? row('Returned before', fullMoney(e.paidBack)) : null, row('Still to return', fullMoney(left)), boxButton(correctButton(e))),
      field('How much is returned now? (TZS)', h('input', { id: 'f-return', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 45000 or 45k',
        value: payBack.text, oninput: (ev) => { payBack.text = ev.target.value; } }),
      [h('div', { class: 'error', id: 'e-return' }), most ? button(`${most < left ? 'What the fund has' : 'All'}: ${group(most)}`, () => { payBack.text = String(most); render(); }, 'secondary') : null]),
      h('p', { class: 'muted' }, `It comes out of the fund, which has ${fullMoney(fundSums(fundMoves()).left)} now.`),
      paybackLines(e), deleteCostButton(e, back)),
    h('div', { class: 'savebar' }, button('Cancel', back, 'quiet'), button('Pay back', submitPayBack, 'primary'))];
  }

  // ---- mistakes in Funds and S&P: both apps correct them (decision 102)

  const seeCost = (e, back = 'funds') => go({ name: 'cost', id: e.id, back });
  const gone = (title, back) => [header(title, back), h('main', null, h('p', { class: 'muted' }, 'This was deleted on another device.'))];
  const payerOf = (e) => (e.kind === 'fund' ? 'the fund' : e.paidBy);

  const correctButton = (e) => (!mayCorrect(e) ? null
    : button(`Correct what ${payerOf(e)} paid`, () => { fix = String(e.amount); go({ name: 'correct', id: e.id, back: state.screen }); }, 'secondary'));

  /** Each time the fund paid something back, with its own Delete: the money goes back into the fund. */
  const paybackLines = (e) => (e.paybacks.length ? [h('h3', { class: 'part' }, `Paid back to ${e.paidBy}`), e.paybacks.map((p) => h('div', { class: 'hist-line' },
    h('span', { class: 'hist-what' }, fullMoney(p.amount), h('small', null, dayLabel(p.date, true))),
    button('Delete', () => deletePayback(e.id, p), 'small', { 'aria-label': `Delete the ${group(p.amount)} paid back` })))] : null);

  /** Asks, then runs `action`. Returns true if it was done. */
  async function sureDelete(question, text, action) {
    if (!await ask(question, text, [{ label: 'Yes, delete', value: true, cls: 'danger' }])) return false;
    try {
      await action();
    } catch (err) {
      console.error(err);
      await tell('Not deleted', 'Could not delete. Try again.');
      return false;
    }
    toast('Deleted');
    return true;
  }

  async function deletePayback(id, p) {
    const done = await sureDelete('Delete this money paid back?', `${fullMoney(p.amount)} · ${dayLabel(p.date, true)}. It goes back into the fund.`, async () => {
      const e = store.expenses.find((x) => x.id === id);     // it may have changed on another device meanwhile
      const at = e ? e.paybacks.findIndex((x) => x.date === p.date && x.amount === p.amount) : -1;
      if (at < 0) return;
      await saveExpense(normalizeExpense({ ...e, paidBack: e.paidBack - p.amount, paybacks: e.paybacks.filter((_, i) => i !== at), updatedAt: new Date().toISOString() }));
    });
    if (done) redrawKeepingPlace();
  }

  const deleteCostButton = (e, back) => button('Delete this expense', async () => {
    const fromFund = fundMoves().filter((m) => m.e.id === e.id).reduce((n, m) => n + m.amount, 0);
    const text = `${fullMoney(e.amount)} · ${titleOf(e)} · ${dayLabel(e.date, true)}.${fromFund ? ` ${fullMoney(fromFund)} goes back into the fund.` : ''}`;
    if (await sureDelete('Delete this expense?', text, () => deleteExpense(e.id))) back();
  }, 'danger-outline');

  /** A cost tapped in the calendar or the history of Funds: all that is written about it, and how to correct it. */
  function costScreen() {
    const e = store.expenses.find((x) => x.id === state.screen.id);
    const to = state.screen.back;
    const back = () => go({ name: to });
    if (!e) return gone('Expense', back);
    const loan = e.kind === 'loan';
    return [header('Expense', back), h('main', { class: 'detail' }, h('dl', null,
      row('Amount', fullMoney(e.amount)), row('Day', dayLabel(e.date, true)), row('Paid by', loan ? e.paidBy : 'The fund'),
      row('Category', fundKind(e)), row('Notes', e.note),
      loan ? row('Paid back', fullMoney(e.paidBack)) : null, loan ? row('Still to pay back', fullMoney(e.amount - e.paidBack)) : null, boxButton(correctButton(e))),
    loan ? paybackLines(e) : null, deleteCostButton(e, back))];
  }

  let fix = '';                                            // the corrected amount being typed

  /** Only the amount of a cost of Funds; nothing is paid back here. */
  function correctScreen() {
    const e = store.expenses.find((x) => x.id === state.screen.id);
    const to = state.screen.back;
    const back = () => go(to);
    if (!e) return gone('Expense', () => go({ name: 'funds' }));
    const loan = e.kind === 'loan';
    return [header(`Correct what ${payerOf(e)} paid`, back), h('main', { class: 'form' },
      h('dl', null, row('What', titleOf(e)), loan && e.paidBack ? row('Returned before', fullMoney(e.paidBack)) : null),
      field(`${loan ? e.paidBy : 'The fund'} paid (TZS)`, h('input', { id: 'f-paid', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 45000 or 45k',
        value: fix, oninput: (ev) => { fix = ev.target.value; } }), h('div', { class: 'error', id: 'e-paid' }))),
    h('div', { class: 'savebar' }, button('Cancel', back, 'quiet'), button('Save', () => submitCorrection(e.id, back), 'primary'))];
  }

  async function submitCorrection(id, back) {
    const e = store.expenses.find((x) => x.id === id);
    const amount = parseMoney(fix);
    const most = e && e.kind === 'fund' ? Math.max(e.amount, e.amount + fundSums(fundMoves()).left) : Infinity;      // what it took is there again
    const problem = !e ? 'This was deleted on another device.' : !(amount > 0) ? 'Write the amount, for example 45000 or 45k.'
      : e.kind === 'loan' && amount < e.paidBack ? `Not less than ${group(e.paidBack)}: that is already returned.`
        : amount > most ? `The fund can only pay ${group(most)}.` : '';
    if (problem) { document.getElementById('e-paid').textContent = problem; return; }
    try {
      await saveExpense(normalizeExpense({ ...e, amount, updatedAt: new Date().toISOString() }));
    } catch (err) {
      await tell('Not saved', 'Could not save. Try again.');
      return;
    }
    back();
    toast('Saved');
  }

  let returning = false;                                   // a double tap must not pay it back twice
  async function submitPayBack() {
    const e = store.expenses.find((x) => x.id === payBack.id);
    const amount = parseMoney(payBack.text);
    const problem = !e ? 'This cost was deleted on another device.' : !(amount > 0) ? 'Write the amount, for example 45000 or 45k.'
      : amount > e.amount - e.paidBack ? `Not more than ${group(e.amount - e.paidBack)}.` : amount > inFund() ? fundShort() : '';
    if (problem) { const at = document.getElementById('e-return'); if (at) at.textContent = problem; return; }
    if (returning) return;
    returning = true;
    try {
      await saveExpense(normalizeExpense({ ...e, paidBack: e.paidBack + amount, paybacks: [...e.paybacks, { date: state.today, amount }], updatedAt: new Date().toISOString() }));
      go({ name: 'funds' });
      toast(amount === e.amount - e.paidBack ? 'Paid back. Moved to history' : 'Paid back');
    } catch (err) {
      await tell('Not saved', 'Could not save. Try again.');
    } finally {
      returning = false;
    }
  }

  /** The history of fully paid back costs: small lines, tap one for its details. */
  const fundHistoryScreen = () => extraHistoryPage(loans().map(asExtra), (x) => seeCost(x, 'fundHistory'), () => go({ name: 'funds' }));

  // ---------------------------------------------------------------- Peace and Shubila: the split and the balance (decision 96)
  // Split of a booking, once all its expenses are written (`closed`): what is left goes 30% to Peace, the rest to Shubila. The part
  // of Peace is an expense with a fixed id, so two devices never write it twice, and it is worked out again when anything changes.
  // Balance: each one keeps the money they got, minus the expenses they paid, minus their own part; the difference is owed.

  const partId = (b) => 'part-' + b.id;
  /** The expenses written in a booking, without the part of Peace the app worked out. */
  const writtenOf = (b) => expensesOf(b.id).filter((e) => e.id !== partId(b));
  /** 'Shubby' and 'Shubila' are the same person; '' = somebody else or not written. */
  const personOf = (name) => (/^peace/i.test(name) ? PEACE : /^shub/i.test(name) ? PAYERS[0] : '');
  const signed = (n) => (n < 0 ? '−' : '') + group(Math.abs(n));

  function splitOf(b) {
    const costs = expensesOf(b.id).filter((e) => e.category !== PEACE);
    const spent = sum(costs);
    const left = priceOf(b) - spent;
    const peace = Math.max(0, Math.round(left * PEACE_TENTHS / 10));       // whole shillings; a loss is never charged to her
    return { costs, spent, left, peace, shubila: left - peace };
  }

  /** Writes, corrects or removes the part of Peace of every closed booking. Returns true if something changed. */
  async function settleAll() {
    if (store.broken || !store.db) return false;
    let changed = false;
    for (const b of state.bookings) {
      const mine = store.expenses.find((e) => e.id === partId(b));
      if (!b.closed && !mine) continue;
      const want = b.closed ? splitOf(b).peace : 0;
      if ((mine ? mine.amount : 0) === want) continue;
      const now = new Date().toISOString();
      if (want) {
        await saveExpense(normalizeExpense({ id: partId(b), date: b.startDate, category: PEACE, bookingId: b.id, createdAt: now, ...mine, amount: want, updatedAt: now }));
      } else await deleteExpense(mine.id);
      changed = true;
    }
    return changed;
  }

  /** A booking that is shared with the steps of `stepsBox`: not the ones split by hand, nor an empty one (blocked days). */
  const hasSteps = (b) => b.startDate >= SPLIT_START && (b.closed || priceOf(b) > 0 || expensesOf(b.id).length > 0);
  const unknownPayments = (b) => (b.startDate < BALANCE_START ? [] : paymentsOf(b).filter((p) => !personOf(p.to)));

  /** The box "Booking checklist": what is done, what is missing with its button. */
  function stepsBox(b, look) {
    if (!hasSteps(b)) return null;
    const due = dueOf(b);
    const step = (done, text, label, action, cls = 'primary') => h('div', { class: 'step' + (done ? ' done' : '') },
      h('span', { class: 'step-mark', 'aria-hidden': 'true' }, done ? '✓' : ''), h('span', null, text),
      done || look ? null : button(label, action, cls));
    const s = splitOf(b);
    const counted = b.startDate >= BALANCE_START && !waitingFor(b);
    return chartCard('Booking checklist', '',
      noPrice(b) ? step(false, 'No price written', 'Write the price', () => openForm(b)) : step(!due, isCancelled(b) ? 'Cancelled, the advance is kept' : due ? `${group(due)} still due` : 'Fully paid', 'Mark fully paid', () => markPaid(b), 'paid-btn'),
      unknownPayments(b).length ? step(false, 'Who got the money?', 'Write who got it', () => writeWho(b)) : null,
      step(b.closed, b.closed ? 'All expenses are in' : 'Are all expenses written?', 'All expenses are in', () => closeExpenses(b)),
      b.closed ? [noPrice(b) ? null : h('div', { class: 'totals' }, tile('Peace 30%', signed(s.peace)), tile('Shubila 70%', signed(s.shubila))),
        noPrice(b) ? null : h('p', { class: 'chart-note' }, `${signed(priceOf(b))} − ${signed(s.spent)} of expenses = ${signed(s.left)} to share.`),
        h('p', { class: 'chart-note' }, b.startDate < BALANCE_START ? 'Already in the start amount of S&P.'
          : counted ? 'It is in the balance (S&P).' : 'Not in the balance yet: finish the steps above.'),
        look ? null : button('Expenses are not finished', () => reopenExpenses(b), 'secondary')]
        : h('p', { class: 'chart-note' }, 'When every step is done, the app shares the money and changes the balance in S&P.'));
  }

  /** Asks who got each payment where it is not written. Returns the fields to save, or null if she stops. */
  async function askWho(b) {
    const who = {};
    for (const p of unknownPayments(b)) {
      who[p.key] = await ask(`Who got the ${fullMoney(p.amount)}?`, `${b.clientName} paid it. It is needed for the balance.`,
        PAID_TO.map((name) => ({ label: showName(name) + ' got it', value: name, cls: 'primary' })));
      if (!who[p.key]) return null;
    }
    return who;
  }

  async function writeWho(b) {
    const who = await askWho(b);
    const latest = findBooking(b.id);
    if (!who || !latest) return;
    try {
      await saveBooking({ ...latest, ...who, updatedAt: new Date().toISOString() });
      redrawKeepingPlace();
      toast('Saved');
    } catch (e) {
      await tell('Not saved', 'Could not save. Try again.');
    }
  }

  async function closeExpenses(b) {
    const who = await askWho(b);
    if (!who) return;
    const s = splitOf(b);
    const byHand = expensesOf(b.id).filter((e) => e.category === PEACE && e.id !== partId(b));
    const ok = await ask('Are all expenses in?', noPrice(b) ? 'The money is shared when the price is written.' : `${fullMoney(priceOf(b))} − ${signed(s.spent)} of expenses = ${signed(s.left)}. Peace gets ${signed(s.peace)}, Shubila ${signed(s.shubila)}.`
      + (byHand.length ? ` This replaces the ${signed(sum(byHand))} written for Peace by hand.` : ''),
    [{ label: 'Yes, all are in', value: true, cls: 'primary' }]);
    const latest = findBooking(b.id);                      // it may have changed on another device meanwhile
    if (!ok || !latest) return;
    try {
      for (const e of byHand) await deleteExpense(e.id);
      await saveBooking({ ...latest, ...who, closed: true, updatedAt: new Date().toISOString() });
      redrawKeepingPlace();
      const { total } = balance();
      toast(noPrice(b) ? 'Saved' : waitingFor(findBooking(b.id)) || b.startDate < BALANCE_START ? 'Money shared' : `${owesText(total)}${total ? ' ' + group(Math.abs(total)) : ''}`);
    } catch (e) {
      console.error(e);
      await tell('Not saved', 'Could not save. Try again.');
    }
  }

  async function reopenExpenses(b) {
    const ok = await ask('Expenses not finished?', 'The parts of Peace and Shubila are taken away until you say again that all expenses are in.',
      [{ label: 'Yes, not finished', value: true, cls: 'primary' }]);
    const latest = findBooking(b.id);
    if (!ok || !latest) return;
    try {
      await saveBooking({ ...latest, closed: false, updatedAt: new Date().toISOString() });
      redrawKeepingPlace();
    } catch (e) {
      await tell('Not saved', 'Could not save. Try again.');
    }
  }

  /** Why a booking is not in the balance yet, or ''. */
  const noPrice = (b) => b.price === null && !isCancelled(b);
  const waitingFor = (b) => (!b.closed ? 'expenses not finished' : noPrice(b) ? 'no price written' : dueOf(b) ? `${group(dueOf(b))} still due`
    : paymentsOf(b).some((p) => !personOf(p.to)) ? 'write who got the money' : '');

  /** What a finished booking moves: above 0, Peace gives it to Shubila. */
  function shareRow(b) {
    const s = splitOf(b);
    const got = paymentsOf(b).filter((p) => personOf(p.to) === PEACE).reduce((n, p) => n + p.amount, 0);
    const paid = sum(s.costs.filter((e) => e.paidBy === PEACE));
    return { date: b.startDate, b, amount: got - paid - s.peace };
  }

  /** The balance, seen from Shubila: above 0, Peace owes her. `rows` = what moved it, newest first. */
  function balance() {
    const ours = state.bookings.filter((b) => b.startDate >= BALANCE_START && (priceOf(b) || expensesOf(b.id).length)).sort(byDate).reverse();
    const rows = ours.filter((b) => !waitingFor(b)).map(shareRow);
    const gives = store.expenses.filter(isGive).map((e) => ({ date: e.date, e, amount: e.paidBy === PEACE ? -e.amount : e.amount }));
    const all = [...rows, ...gives].sort((a, b) => b.date.localeCompare(a.date));
    return { rows: all, total: all.reduce((n, r) => n + r.amount, BALANCE_OPENING) };
  }

  const owesText = (total) => (total > 0 ? 'Peace owes Shubila' : total < 0 ? 'Shubila owes Peace' : 'Nobody owes anything');
  const balanceHero = (total) => h('section', { class: 'fund-hero' + (total ? ' low' : '') },
    h('small', null, owesText(total)), h('b', null, fullMoney(Math.abs(total))));

  const shareView = { month: '', day: '' };

  /** The S&P tab (Shubila and Peace): who owes whom, and a calendar of what moved it. Only "Write money given" writes; the rest is to look at, and money given can be deleted. */
  function balanceScreen() {
    const { rows, total } = balance();
    const month = shareView.month || state.today.slice(0, 7);
    const inMonth = rows.filter((r) => r.date.startsWith(month));
    const totalOf = (list) => list.reduce((n, r) => n + r.amount, 0);
    const gaveBy = (who) => sum(inMonth.filter((r) => r.e && r.e.paidBy === who).map((r) => r.e));
    const atEnd = BALANCE_OPENING + totalOf(rows.filter((r) => r.date.slice(0, 7) <= month));
    const at = (day) => ({ owed: [...(day === BALANCE_START ? [{ amount: BALANCE_OPENING }] : []), ...rows.filter((r) => r.b && r.date === day)],
      given: rows.filter((r) => r.e && r.date === day) });
    const side = (n) => (n > 0 ? 'owes-peace' : n < 0 ? 'owes-shubila' : '');
    return [header('S&P'), h('main', { class: 'funds' },
      balanceHero(total),
      button('Write money given', () => openGive(), 'primary'),
      monthCalendar(shareView, (day) => {
        const { owed, given } = at(day);
        if (!owed.length && !given.length) return null;
        const n = totalOf(owed);
        const gave = sum(given.map((r) => r.e));
        return { text: chartMoney(owed.length ? Math.abs(n) : gave), cls: owed.length ? side(n) : 'given', marks: [side(n), given.length && 'given'].filter(Boolean),
          label: [owed.length && `${owesText(n)} ${fullMoney(Math.abs(n))}`, given.length && `money given ${fullMoney(gave)}`].filter(Boolean).join(', ') };
      }, [['owes-peace', 'Peace owes Shubila'], ['owes-shubila', 'Shubila owes Peace'], ['given', 'Money given']], (day) => {
        const { owed, given } = at(day);
        const lines = [
          ...owed.map(({ b, amount }) => line(b ? b.clientName || b.service : `Before ${dayLabel(BALANCE_START, true)}`, owesText(amount), group(Math.abs(amount)), side(amount),
            b && (() => go({ name: 'detail', id: b.id, from: 'balance' })))),
          ...given.map(({ e }) => line(`${e.paidBy} gave money`, e.note, group(e.amount), 'given', () => go({ name: 'gift', id: e.id })))];
        return lines.length ? lines : h('p', { class: 'muted' }, 'Nothing this day.');
      }),
      month >= BALANCE_START.slice(0, 7) ? chartCard(monthName(month), '',
        h('div', { class: 'totals' }, tile('Peace gave', chartMoney(gaveBy(PEACE))), tile('Shubila gave', chartMoney(gaveBy(PAYERS[0])))),
        h('div', { class: 'totals' }, tile(`${owesText(atEnd)} (end of the month)`, fullMoney(Math.abs(atEnd))))) : null)];
  }

  /** Money given, tapped in the calendar of S&P: its details and Delete. */
  function giftScreen() {
    const e = store.expenses.find((x) => x.id === state.screen.id);
    const back = () => go({ name: 'balance' });
    if (!e) return gone('Money given', back);
    return [header('Money given', back), h('main', { class: 'detail' }, h('dl', null,
      row('Who gave it', e.paidBy), row('Amount', fullMoney(e.amount)), row('Day', dayLabel(e.date, true)), row('Notes', e.note)),
    button('Delete', async () => {
      if (await sureDelete('Delete this money given?', `${fullMoney(e.amount)} · ${dayLabel(e.date, true)}. The balance changes.`, () => deleteExpense(e.id))) back();
    }, 'danger-outline'))];
  }

  // ---- the form of money one gave the other

  let gift = null;

  function openGive() {
    gift = { date: state.today, amountText: '', note: '', paidBy: balance().total < 0 ? PAYERS[0] : PEACE };
    go({ name: 'giveForm', back: state.screen });
  }

  const whoButtons = (chosen, choose) => h('div', { class: 'segment payer' }, [PEACE, PAYERS[0]].map((who) => button(who, () => choose(who),
    who === chosen ? 'active' : '', { 'aria-pressed': String(who === chosen) })));

  function giveFormScreen() {
    const g = gift;
    const back = () => { const to = state.screen.back; gift = null; go(to); };
    const { total } = balance();
    const all = g.paidBy === PEACE ? total : -total;            // offered only to the one who owes
    return [header('Money given', back), h('main', { class: 'form' },
      field('Who gave it?', whoButtons(g.paidBy, (who) => { g.paidBy = who; render(); }),
        h('p', { class: 'muted' }, `${g.paidBy} gave it to ${g.paidBy === PEACE ? PAYERS[0] : PEACE}.`)),
      field('Amount (TZS)', h('input', { id: 'f-amount', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 45000 or 45k',
        value: g.amountText, oninput: (ev) => { g.amountText = ev.target.value; } }),
      [h('div', { class: 'error', id: 'e-amount' }), all > 0 ? button(`All: ${group(all)}`, () => { g.amountText = String(all); render(); }, 'secondary') : null]),
      field('Day', h('input', { id: 'f-day', type: 'date', value: g.date, onchange: (ev) => { g.date = ev.target.value; } }), h('div', { class: 'error', id: 'e-day' })),
      field('Notes', h('textarea', { id: 'f-note', rows: 3, value: g.note, placeholder: 'Anything else useful', oninput: (ev) => { g.note = ev.target.value; } }))),
    h('div', { class: 'savebar' }, button('Cancel', back, 'quiet'), button('Save', async () => {
      if (g.saving) return;                                // a double tap must not add it twice
      const amount = parseMoney(g.amountText);
      if (!(amount > 0)) { document.getElementById('e-amount').textContent = 'Write the amount, for example 45000 or 45k.'; return; }
      if (!isDate(g.date) || g.date < BALANCE_START) { document.getElementById('e-day').textContent = `Choose ${dayLabel(BALANCE_START, true)} or later.`; return; }
      const now = new Date().toISOString();
      g.saving = true;
      try {
        await saveExpense(normalizeExpense({ id: newId(), date: g.date, amount, note: g.note, paidBy: g.paidBy, category: 'Money given', kind: 'give', createdAt: now, updatedAt: now }));
      } catch (e) {
        g.saving = false;
        await tell('Not saved', 'Could not save. Try again.');
        return;
      }
      Object.assign(shareView, { month: g.date.slice(0, 7), day: g.date });      // the calendar shows it
      back();
      toast('Saved');
    }, 'primary'))];
  }

  // ---------------------------------------------------------------- add / edit form

  /** A new expense is for a booking (`bookingId`), for the Funds section (`kind` 'fund' or 'loan') or the owner's
   *  own (`kind` 'own'). Without a booking it has its own day. An expense of a booking stays in it: the form only reminds which one (decision 99). */
  function openExpense(expense, { bookingId = '', kind = 'fund', month = state.today.slice(0, 7) } = {}) {
    draft = expense ? { ...expense, amountText: String(expense.amount), newCategory: '' }
      : { id: '', date: month === state.today.slice(0, 7) ? state.today : month + '-01', amountText: '',
        category: bookingId ? CATEGORIES[0] : kind === 'own' ? '' : FUND_KINDS[0], newCategory: '', note: '', bookingId, kind, paidBy: bookingId ? PEACE : PAYERS[0] };
    if ([EXTRA, OWN].includes(draft.category)) draft.category = draft.kind === 'own' ? '' : 'Other';
    go({ name: 'expenseForm', back: state.screen });          // where to go back to: the booking page, Funds or the month's page
  }

  /** Back to where the form was opened: on the month the expense has now. */
  const backTarget = () => {
    const back = state.screen.back || { name: 'calendar' };
    if (!draft || !isDate(draft.date)) return back;
    if (back.name === 'monthExpenses') return { ...back, month: draft.date.slice(0, 7) };
    return back;
  };

  function field(label, control, extra) {
    return h('div', { class: 'field' }, h('label', null, label), control, extra);
  }

  function expenseFormScreen() {
    const d = draft;
    const back = backTarget();
    const booking = findBooking(d.bookingId);
    const own = !booking && d.kind === 'own';
    // Peace is no choice (decision 103): the app works out her part. One written by hand before keeps it until the booking is shared.
    const byHand = booking && !booking.closed && store.expenses.some((e) => e.id === d.id && e.category === PEACE);
    const options = booking ? categoryOptions().filter((c) => c !== PEACE || byHand) : own ? ownKinds() : fundKinds();
    if (d.category !== NEW_OPTION && !options.includes(d.category)) d.category = own || booking ? '' : 'Other';       // e.g. Peace, in a booking that is closed
    const select = h('select', {
      id: 'f-category',
      value: d.category,
      onchange: (e) => { d.category = e.target.value; render(); },
    }, d.category === '' ? h('option', { value: '' }, 'Choose') : null, options.filter((o) => o !== 'Other').map((o) => h('option', { value: o }, o)),
    h('option', { value: NEW_OPTION }, 'New category (write it)'),
    options.includes('Other') ? h('option', { value: 'Other' }, 'Other') : null);      // always the last one (decision 104)
    const newCategory = d.category === NEW_OPTION
      ? h('input', { id: 'f-newCategory', type: 'text', placeholder: 'Category name', value: d.newCategory,
        oninput: (e) => { d.newCategory = e.target.value; } }) : null;
    const payer = (kind, label) => {
      const on = d.kind === kind && (kind === 'fund' || d.paidBy === label);
      return button(label, () => { d.kind = kind; if (kind === 'loan') d.paidBy = label; render(); }, on ? 'active' : '', { 'aria-pressed': String(on) });
    };
    const dayInput = (id, key) => h('input', { id: 'f-' + id, type: 'date', value: d[key], onchange: (ev) => { d[key] = ev.target.value; } });
    return [header(d.id ? 'Edit expense' : 'New expense', () => go(back)), h('main', { class: 'form' },
      // no date for a booking's expense: it sits on the booking's start date
      booking ? h('dl', { class: 'for-booking' }, row('Booking', bookingLabel(booking))) : null,
      field('Amount (TZS)', h('input', { id: 'f-amount', type: 'text', inputmode: 'numeric', autocomplete: 'off',
        placeholder: 'e.g. 45000 or 45k', value: d.amountText, oninput: (ev) => { d.amountText = ev.target.value; } }),
      h('div', { class: 'error', id: 'e-amount' })),
      booking ? field('Category', select, [newCategory, h('div', { class: 'error', id: 'e-category' })]) : null,
      booking && d.category !== PEACE ? field('Who paid?', whoButtons(d.paidBy, (who) => { d.paidBy = who; render(); })) : null,
      booking ? null : field('Day', dayInput('day', 'date'), h('div', { class: 'error', id: 'e-day' })),
      booking || own ? null : field('Who paid?', h('div', { class: 'segment payer' }, payer('fund', 'The fund'), PAYERS.map((who) => payer('loan', who))),
        h('p', { class: 'muted' }, d.kind === 'fund' ? 'It comes off the fund now.' : `The fund has to pay it back to ${d.paidBy}.`)),
      booking ? null : field('Category', select, [newCategory, h('div', { class: 'error', id: 'e-category' })]),
      // the notes of a cost somebody paid first are its title in the boxes
      field('Notes', h('textarea', { id: 'f-note', rows: 3, autocomplete: 'off', value: d.note,
        placeholder: !booking && d.kind === 'loan' ? 'What it was, and anything else useful' : 'Anything else useful', oninput: (ev) => { d.note = ev.target.value; } })),
      d.id ? button('Delete this expense', confirmDeleteExpense, 'danger-outline') : null),
    h('div', { class: 'savebar' }, button('Cancel', () => go(back), 'quiet'), button('Save', submitExpense, 'primary'))];
  }

  let savingExpense = false;                               // a double tap must not add it twice
  async function submitExpense() {
    if (savingExpense) return;
    savingExpense = true;
    try { await saveDraft(); } finally { savingExpense = false; }
  }

  async function saveDraft() {
    const d = draft;
    const amount = parseMoney(d.amountText);
    const booking = findBooking(d.bookingId);
    const own = !booking && d.kind === 'own';
    if (d.bookingId && !booking) { await tell('Not saved', 'This booking was deleted on another device.'); return; }
    if (booking) d.date = booking.startDate;
    if (!(amount > 0)) { document.getElementById('e-amount').textContent = 'Write the amount, for example 45000 or 45k.'; return; }
    const tooEarly = `The fund started on ${dayLabel(FUND_START, true)}. Choose that day or later.`;
    const dayProblem = booking ? '' : !isDate(d.date) ? 'Choose the day.' : d.kind === 'fund' && d.date < FUND_START ? tooEarly : '';
    if (dayProblem) { document.getElementById('e-day').textContent = dayProblem; return; }
    if (!booking && d.kind === 'fund' && amount > inFund()) {
      document.getElementById('e-amount').textContent = `${fundShort()} If somebody else paid, choose who under "Who paid?".`;
      return;
    }
    // the category is needed; an older general expense without it may stay so
    if ((own || booking) && !(d.category === NEW_OPTION ? cleanText(d.newCategory) : d.category || store.expenses.some((e) => e.id === d.id && isOwn(e)))) {
      document.getElementById('e-category').textContent = d.category === NEW_OPTION ? 'Write the category.' : 'Choose the category.';
      return;
    }
    if (booking && d.category === NEW_OPTION && cleanText(d.newCategory).toLowerCase() === PEACE.toLowerCase()) {
      document.getElementById('e-category').textContent = 'The part of Peace is worked out by the app. Write another category.';
      return;
    }
    let category = d.category === NEW_OPTION ? cleanText(d.newCategory) || 'Other' : d.category;
    category = (booking ? categoryOptions() : own ? ownKinds() : fundKinds()).find((o) => o.toLowerCase() === category.toLowerCase()) || category;   // 'household' = 'Household'
    category = kindName(category);
    if (own && !category) category = OWN;
    else if ([EXTRA, OWN, OWN_NAME].some((c) => c.toLowerCase() === category.toLowerCase())) category = 'Other';
    const now = new Date().toISOString();
    const expense = normalizeExpense({ id: d.id || newId(), date: d.date, amount, paidBack: 0, paidBackBase: d.paidBackBase, paidBy: d.paidBy, paybacks: d.paybacks || [], category, note: d.note, bookingId: booking || d.kind === 'loan' ? d.bookingId : '', kind: booking ? 'loan' : d.kind,
      createdAt: d.createdAt || now, updatedAt: now });
    try {
      await saveExpense(expense);
      await settleAll();
      if (booking && !CATEGORIES.includes(category) && !store.meta.customCategories.includes(category)) {
        await setMeta('customCategories', unique([...store.meta.customCategories, category]));     // offered again next time
      }
    } catch (e) {
      console.error(e);
      await tell('Not saved', 'The expense could not be saved. Close the app completely, open it again and try once more.');
      return;
    }
    const back = backTarget();
    if (back.name === 'funds') Object.assign(fundView, { month: expense.date.slice(0, 7), day: expense.date });      // the calendar shows it
    draft = null;
    go(back);
    toast('Saved');
  }

  async function confirmDeleteExpense() {
    const d = draft;
    const booking = findBooking(d.bookingId);
    const ok = await ask('Delete this expense?', `${fullMoney(d.amount)} · ${booking ? d.category : d.note || (d.kind === 'own' ? OWN_NAME : EXTRA)} · ${booking ? dayLabel(booking.startDate) : dayLabel(dated(d).date, true)}`,
      [{ label: 'Yes, delete', value: true, cls: 'danger' }]);
    if (!ok) return;
    await deleteExpense(d.id);
    await settleAll();
    const back = backTarget();
    draft = null;
    go(back);
    toast('Deleted');
  }

  // ---------------------------------------------------------------- hooks used by app.js

  /** Added to the question before a booking is deleted: what happens to its expenses. */
  function deleteNote(b) {
    const list = writtenOf(b);
    if (!list.length) return '';
    const inFund = fundMoves().filter((m) => m.type === 'in' && m.e.bookingId === b.id).reduce((n, m) => n + m.amount, 0);
    return `Its ${count(list.length, 'expense')} (${fullMoney(sum(list))}) ${list.length === 1 ? 'is' : 'are'} deleted too.`
      + (inFund ? ` ${fullMoney(inFund)} comes off the fund.` : '')
      + (isCancelled(b) ? '' : ' To keep them, use "Mark as cancelled" instead.');
  }

  /** After a booking is deleted: its expenses go too. One left behind by a problem counts nowhere (`isLive`). */
  async function afterDelete(id) {
    for (const e of expensesOf(id)) await deleteExpense(e.id);
  }

  /** Under the details of a booking: its expenses and what is left. `look` = opened from S&P, nothing can be changed. */
  function detail(b, look) {
    const list = expensesOf(b.id);
    const spent = sum(list);
    const received = receivedOf(b);
    const part = sum(list.filter((e) => e.id === partId(b)));      // the part of Peace the app worked out: apart, it is not in the list
    return [h('section', { class: 'chart-card' },
      h('h2', null, 'Expenses'),
      list.length ? [
        h('div', { class: 'totals' }, OWNER ? tile('Received', chartMoney(received)) : null, tile('Spent', chartMoney(spent - part)),
          OWNER && !part ? tile('Profit', chartMoney(received - spent)) : null),
        OWNER && part ? h('div', { class: 'totals' }, tile('For Peace', chartMoney(part)), tile('Profit', chartMoney(received - spent))) : null,
        writtenOf(b).map((e) => expenseCard(e, look))] : h('p', { class: 'chart-note' }, 'No expenses for this booking yet.'),
      look ? null : button('Add an expense for this booking', () => openExpense(null, { bookingId: b.id, month: b.startDate.slice(0, 7) }), 'secondary')),
    stepsBox(b, look)];
  }

  /** The second bar of the villa's Money chart: what was spent in each month. */
  function moneySide() {
    if (!OWNER) return null;
    const all = datedExpenses();
    return { name: 'Spent', cls: 'bar-spent', of: (r) => sumNet(all.filter((e) => e.date.startsWith(r.month))) };
  }

  /** The fund per month (both pages): left bar = what there was + what was put in, right bar = what went out, the number = what is left. */
  function fundChart(chosen, stats, span) {
    const moves = fundMoves();
    const rows = stats.rows.map((r) => ({ month: r.month, coming: r.coming, ...fundPeriod(moves, r.month, r.month) }));
    const f = chosen ? rows.find((r) => r.month === chosen.month) : fundPeriod(moves, rows[0].month, rows[rows.length - 1].month);
    const key = (cls, text) => h('span', null, h('i', { class: 'key-box ' + cls, 'aria-hidden': 'true' }), text);
    return chartCard('Funds', 'Left bar: what there was, plus what was put in. Right bar: what went out. The number is what is left at the end of the month.',
      barChart({
        rows, max: niceMax(Math.max(0, ...rows.map((r) => Math.max(Math.max(0, r.start) + r.putIn, r.spent + r.back))), 100000), fmt: chartMoney,
        parts: (r) => [[Math.max(0, r.start), 'bar-fund'], [r.putIn, 'bar-paid']],
        beside: (r) => [[r.spent, 'bar-fund-out'], [r.back, 'bar-fund-back']],
        note: (r) => ({ text: chartMoney(r.left), cls: r.left < 0 ? 'loss' : '' }),
        label: (r) => `${monthName(r.month)}: at the start ${fullMoney(r.start)}, put in ${fullMoney(r.putIn)}, spent ${fullMoney(r.spent)}, `
          + `paid back ${fullMoney(r.back)}, left ${fullMoney(r.left)}`,
        caption: 'Funds per month',
      }),
      h('div', { class: 'legend' }, key('bar-fund', 'At the start'), key('bar-paid', 'Put in'), key('bar-fund-out', 'Spent'), key('bar-fund-back', 'Paid back')),
      h('p', { class: 'part' }, span),
      h('div', { class: 'totals' }, tile('At the start', chartMoney(f.start)), tile('Put in', chartMoney(f.putIn))),
      h('div', { class: 'totals' }, tile('Spent', chartMoney(f.spent)), tile('Paid back', chartMoney(f.back))),
      h('p', { class: 'real-profit' + (f.left < 0 ? ' loss' : '') }, h('small', null, 'Left in the fund'), h('b', null, fullMoney(f.left))));
  }

  /** Cards of the Charts tab. `months` = the months of the view, `stats` = the villa's numbers for them. */
  function charts({ stats, chosen, span }) {
    if (!OWNER) return fundChart(chosen, stats, span);        // the workers see no expenses nor profit, only the fund
    const all = datedExpenses();                  // an expense of a booking counts in the month the booking starts
    // The profit of a month: received, minus its bookings' expenses (with what goes to Funds), minus the owner's own monthly
    // expenses, minus what she paid first and the fund has not paid back yet.
    const rows = stats.rows.map((r) => {
      const inMonth = all.filter((e) => e.date.startsWith(r.month));
      const monthly = sum(inMonth.filter(isOwn));
      const owed = sumNet(inMonth.filter((e) => isMonthly(e) && !isOwn(e)));       // only the part not paid back yet (decision 81)
      const booking = sum(inMonth.filter((e) => !isMonthly(e)));
      return { ...r, booking, monthly, owed, real: r.received - booking - monthly - owed };
    });
    const shown = chosen ? rows.filter((r) => r.month === chosen.month) : rows;
    const inView = all.filter((e) => shown.some((r) => e.date.startsWith(r.month)));
    const total = (key) => shown.reduce((n, r) => n + r[key], 0);
    const real = total('real');
    const legend = (cls, text) => h('span', null, h('i', { class: 'key-box ' + cls, 'aria-hidden': 'true' }), text);

    // One bar per month, as tall as the money received, split into what is left and the three kinds of expense.
    const profitChart = barChart({
      rows, max: niceMax(Math.max(0, ...rows.map((r) => Math.max(r.booking + r.monthly + r.owed, r.received))), 100000), fmt: chartMoney,
      parts: (r) => [[Math.max(0, r.real), 'bar-real'], [r.booking, 'bar-exp-book'], [r.monthly, 'bar-exp-month'], [r.owed, 'bar-owed']],
      note: (r) => ({ text: chartMoney(r.real), cls: r.real < 0 ? 'loss' : '' }),
      label: (r) => `${monthName(r.month)}: raw profit ${fullMoney(r.received)}, booking expenses ${fullMoney(r.booking)}, `
        + `general expenses ${fullMoney(r.monthly)}, not paid back yet ${fullMoney(r.owed)}, real profit ${fullMoney(r.real)}`,
      caption: 'Real profit per month',
    });

    // Expenses by category: one bar per month, a colour for each kind chosen (Peace to start with). The bar of Extra
    // expenses is split in two: what the fund paid or paid back already (the kind's colour) and what is still to be returned (red, decision 80).
    const kinds = unique([EXTRA, OWN_NAME, ...categoryOptions()]).map((name) => ({ name, total: sum(all.filter((e) => categoryOf(e) === name)) }))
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
      chartCard('Profit', 'Each bar is the raw profit (money received), split. The number on it is the real profit. What you paid first for the villa only counts until the fund pays you back.',
        profitChart,
        h('div', { class: 'legend' }, legend('bar-real', 'Real profit'), legend('bar-exp-book', 'Booking expenses'),
          legend('bar-exp-month', OWN_NAME), legend('bar-owed', 'Not paid back yet')),
        h('p', { class: 'part' }, span),
        h('div', { class: 'totals' }, tile('Raw profit', chartMoney(total('received'))), tile('Booking expenses', chartMoney(total('booking')))),
        h('div', { class: 'totals' }, tile(OWN_NAME, chartMoney(total('monthly'))), tile('Not paid back yet', chartMoney(total('owed')))),
        h('p', { class: 'real-profit' + (real < 0 ? ' loss' : '') }, h('small', null, 'Real profit'), h('b', null, fullMoney(real)))),
      chartCard('Expenses by category', 'Choose the kinds to see together.',
        kinds.length ? [
          h('div', { class: 'chips' }, kinds.map((name) => button(name, () => toggle(name),
            'filter' + (picked.includes(name) ? ' active' : ''), { 'aria-pressed': String(picked.includes(name)) }))),
          kindChart,
          h('div', { class: 'legend' }, picked.map((k, i) => (k === EXTRA
            ? [legend(colour(i), 'Extra expenses (paid by the fund)'), legend('bar-owed', 'Still to be returned')] : legend(colour(i), k)))),
          h('p', { class: 'part' }, span),
          h('div', { class: 'totals kinds' }, picked.map((k, i) => (k === EXTRA
            ? [tile(k, chartMoney(kindTotals[i])), tile('Still to be returned', chartMoney(owedInView))] : tile(k, chartMoney(kindTotals[i]))))),
          picked.length > 1 ? h('p', { class: 'chart-note' }, `Together: ${chartMoney(kindTotals.reduce((n, v) => n + v, 0))}`) : null]
          : h('p', { class: 'chart-note' }, 'No expenses yet.')),
      fundChart(chosen, stats, span),
    ];
  }

  function backup() {
    return h('div', { class: 'ext-backup' },
      h('h3', { class: 'part' }, OWNER ? 'Your expenses' : 'Expenses'),
      h('p', { class: 'muted' }, 'Make a backup of them too: the bookings '
        + 'are backed up above.'),
      h('p', { class: 'sync-line' }, sharingText()),
      h('p', { class: 'muted' }, `${count(store.expenses.length, 'expense')} · Last backup: ${store.meta.lastBackup
        ? dayLabel(todayFrom(store.meta.lastBackup), true) : 'never'}`),
      button('Export expenses', exportExpenses, 'primary'),
      button('Import expenses', pickExpensesFile, 'secondary'),
      button('Export expenses to Excel (CSV)', exportExpensesCSV, 'secondary'));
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
    const spent = sum(writtenOf(b));                       // the same as "Spent" on its page
    return spent > 0 ? h('span', { class: 'badge spent' }, shortMoney(spent)) : null;
  }

  const todayFrom = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  window.villaExt = {
    dbName: OWNER ? 'shubbys_villa_ext' : undefined,     // the owner's page has its own copy of the bookings: NEVER rename
    title: OWNER ? "Shubby's Villa +" : undefined,
    formScreens: ['expenseForm', 'giveForm', 'payBack', 'correct'],
    screens: { expenseForm: expenseFormScreen, funds: fundsScreen, fundHistory: fundHistoryScreen, cost: costScreen, correct: correctScreen, gift: giftScreen,
      balance: balanceScreen, giveForm: giveFormScreen, payBack: payBackScreen,
      ...(OWNER ? { monthExpenses: monthExpensesScreen } : {}) },
    afterSync,
    deleteNote,
    afterDelete,
    hasSteps,
    bookingSaved: () => settleAll().catch((e) => console.warn('Split not saved', e)),      // the booking is saved; the next sync tries again
    overall: ({ received }) => {                  // the Overall card of Charts (owner only): expenses and the profit so far
      if (!OWNER) return null;
      const spent = sumNet(store.expenses.filter(isLive));
      const real = received - spent;
      return [h('div', { class: 'totals' }, tile('Spent', chartMoney(spent)), tile('Real profit', chartMoney(real)),
        tile('Margin', received > 0 ? Math.round(real / received * 100) + '%' : '–'))];
    },
    calTop: OWNER ? calTop : undefined,
    backupReminder: OWNER,                        // the workers make a backup when they want; nothing asks them to (decision 86)
    // the calendar draws a booking solid only when its expenses are in: both steps of "Booking checklist"; older bookings: one is written
    expensesIn: (b) => (hasSteps(b) ? b.closed && !noPrice(b) : store.expenses.some((e) => e.bookingId === b.id)),
    cardTop,
    cardBadges,
    init,
    detail,
    charts,
    moneySide,
    backup,
    banners: () => (expStatus.state === 'denied' ? h('div', { class: 'banner' },
      h('span', null, 'The expenses are not shared with the other devices yet. Tell Jon.')) : OWNER && backupIsOld() ? h('div', { class: 'banner' },
      h('span', null, store.meta.lastBackup ? 'No backup of your expenses for over 30 days.' : 'No backup of your expenses yet.'),
      button('Backup now', exportExpenses, 'small')) : null),
  };
})();
