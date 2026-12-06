'use strict';

/* Shubby's Villa - OWNER app. Expenses that only the owner sees: they live on this phone only (no sign-in, no sharing) and
 * are NOT part of the villa app. Spec: docs/OWNER.md. Same look as the villa app (it uses ../style.css).
 * Sections: constants, helpers, dates, money, data, storage, state, backup, screens (expenses, form, charts, backup), start-up. */

// ---------------------------------------------------------------- constants

const APP_ID = 'shubbys_villa_owner';   // database and backup name: NEVER rename
const DATA_VERSION = 1;                 // bump + add a migration when the record changes
const MIGRATIONS = {};                  // { 1: (expense) => expenseInVersion2 }
const VILLA_APP_ID = 'shubbys_villa';   // the villa backup file this app can read the income from
const CATEGORIES = ['Household', 'Cleaning', 'Security', 'Peace', 'Other'];
const NEW_OPTION = '__new';
const CURRENCY = 'TZS';
const BACKUP_DAYS = 30;
const CHART_SPANS = [6, 12];
const SVG_NS = 'http://www.w3.org/2000/svg';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---------------------------------------------------------------- DOM helpers

/** Builds an element. Text is always set as text, so imported data cannot inject HTML. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  const props = attrs || {};
  for (const [key, val] of Object.entries(props)) {
    if (val === null || val === undefined || val === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), val);
    else if (key === 'class') el.className = val;
    else if (key !== 'value') el.setAttribute(key, val === true ? '' : val);
  }
  append(el, children);
  if (props.value !== undefined) el.value = props.value;   // after the options of a <select>
  return el;
}

function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
}

function fill(el, ...children) {
  el.textContent = '';
  append(el, children);
}

function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val === null || val === undefined || val === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), val);
    else el.setAttribute(key, val);
  }
  append(el, children);
  return el;
}

function button(label, onclick, cls, extra) {
  return h('button', { type: 'button', class: 'btn ' + (cls || ''), onclick, ...extra }, label);
}

let toastTimer = 0;
function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

/** In-app question. buttons: [{label, value, cls}]. Resolves with the value (Cancel = null). */
function ask(title, text, buttons) {
  return new Promise((resolve) => {
    const close = (value) => { overlay.remove(); resolve(value); };
    const overlay = h('div', { class: 'overlay' },
      h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', null, title),
        text ? h('p', null, text) : null,
        buttons.map((b) => button(b.label, () => close(b.value), b.cls)),
        button('Cancel', () => close(null), 'quiet')));
    document.body.append(overlay);
  });
}

function tell(title, text) {
  return new Promise((resolve) => {
    const overlay = h('div', { class: 'overlay' },
      h('div', { class: 'dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', null, title),
        h('p', null, text),
        button('OK', () => { overlay.remove(); resolve(); }, 'primary')));
    document.body.append(overlay);
  });
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------------------------------------------------------------- dates
// Dates are 'YYYY-MM-DD' strings. Date objects are used in UTC only, to avoid time zone shifts.

const pad = (n) => String(n).padStart(2, '0');
const toUTC = (s) => new Date(s + 'T00:00:00Z');
const fromUTC = (d) => d.toISOString().slice(0, 10);

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = toUTC(s);
  return !Number.isNaN(d.getTime()) && fromUTC(d) === s;
}

function addDays(s, n) {
  const d = toUTC(s);
  d.setUTCDate(d.getUTCDate() + n);
  return fromUTC(d);
}

function addMonths(month, n) {          // month: 'YYYY-MM'
  const d = toUTC(month + '-01');
  d.setUTCMonth(d.getUTCMonth() + n);
  return fromUTC(d).slice(0, 7);
}

const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
const monthName = (month) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
const shortMonth = (m) => MONTHS[Number(m.slice(5, 7)) - 1].slice(0, 3);
const shortMonthYear = (m) => `${shortMonth(m)} ${m.slice(0, 4)}`;
const monthLength = (m) => daysBetween(m + '-01', addMonths(m, 1) + '-01');

function dayLabel(s) {
  const d = toUTC(s);
  const text = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
  return s.slice(0, 4) !== todayStr().slice(0, 4) ? `${text} ${s.slice(0, 4)}` : text;
}

// ---------------------------------------------------------------- money

const group = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fullMoney = (n) => `${CURRENCY} ${group(n)}`;

/** 1.2M, 180K, 950; a minus sign for negative numbers. */
function chartMoney(n) {
  const v = Math.round(Math.abs(n));
  const sign = n < 0 && v > 0 ? '−' : '';
  if (v >= 1000000) return sign + String(Math.round(v / 100000) / 10) + 'M';
  if (v >= 1000) return sign + String(Math.round(v / 100) / 10) + 'K';
  return sign + String(v);
}

/** Reads what she typed: '180000', '180,000', '180.000' or '180k'. '' -> null, nonsense -> NaN. */
function parseMoney(text) {
  const t = String(text).replace(/\s/g, '').toLowerCase();
  if (t === '') return null;
  const k = /^(\d+(?:[.,]\d+)?)k$/.exec(t);
  if (k) return Math.round(Number(k[1].replace(',', '.')) * 1000);
  if (/^\d+$/.test(t) || /^\d{1,3}([.,]\d{3})+$/.test(t)) return Number(t.replace(/[.,]/g, ''));
  return NaN;
}

// ---------------------------------------------------------------- data model

function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const cleanText = (v) => (v === null || v === undefined ? '' : String(v).trim());
const isLater = (a, b) => (Date.parse(a) || 0) > (Date.parse(b) || 0);

function unique(list) {
  const seen = new Map();
  for (const item of list) {
    const text = cleanText(item);
    if (text && !seen.has(text.toLowerCase())) seen.set(text.toLowerCase(), text);
  }
  return [...seen.values()];
}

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
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
  };
}

function migrate(raw, fromVersion) {
  let e = raw;
  for (let v = fromVersion; v < DATA_VERSION; v++) e = MIGRATIONS[v](e);
  return e;
}

/** Adds `incoming` to `existing`. Same id: the most recently changed one wins. */
function mergeExpenses(existing, incoming) {
  const byId = new Map(existing.map((e) => [e.id, e]));
  const result = { toSave: [], added: 0, updated: 0, same: 0 };
  for (const e of incoming) {
    const old = byId.get(e.id);
    if (!old) result.added++;
    else if (isLater(e.updatedAt, old.updatedAt)) result.updated++;
    else { result.same++; continue; }
    byId.set(e.id, e);
    result.toSave.push(e);
  }
  return result;
}

// ---------------------------------------------------------------- storage (IndexedDB)

function openDB() {
  return new Promise((resolve, reject) => {
    // Safari sometimes never answers the first open: give up after a while and retry.
    const timer = setTimeout(() => reject(new Error('timeout')), 4000);
    const req = indexedDB.open(APP_ID, 1);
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
  // Safari can drop the connection while the app sleeps: reopen and repeat once (all actions are repeatable).
  const run = (name, mode, work) => attempt(name, mode, work).catch(async () => {
    connection = await openDB();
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

// ---------------------------------------------------------------- state

let db = null;
const state = {
  expenses: [],
  // income: { 'YYYY-MM': { price, received } } read from a villa backup (only totals, no names); incomeFrom: that file's date
  meta: { customCategories: [], lastBackup: null, appVersion: null, income: {}, incomeFrom: null },
  version: '',
  broken: false,
  screen: { name: 'expenses' },
  today: todayStr(),
  span: 6,                              // months in the chart view: 6, or 12 = the calendar year
  chartStart: '',                       // first month of the charts ('' = the default for the view)
  chartMonth: null,                     // chosen month ('' = none, null = not chosen yet: this month)
  listScroll: 0,
  draft: null,
  from: 'expenses',                      // the screen the form was opened from
};

async function setMeta(key, value) {
  state.meta[key] = value;
  await db.setMeta(key, value);
}

async function loadData() {
  const stored = (await db.getMeta('dataVersion')) || DATA_VERSION;
  let list = await db.getAll();
  if (stored < DATA_VERSION) {           // runs once after an update that changed the record
    list = list.map((e) => migrate(e, stored));
    await db.save(list);
  }
  if (stored <= DATA_VERSION) await db.setMeta('dataVersion', DATA_VERSION);
  state.expenses = list.map(normalizeExpense).filter(Boolean);
  for (const key of Object.keys(state.meta)) {
    const value = await db.getMeta(key);
    if (value !== undefined) state.meta[key] = value;
  }
}

const findExpense = (id) => state.expenses.find((e) => e.id === id);
const byDate = (a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt);
const categoryOptions = () => unique([...CATEGORIES, ...state.meta.customCategories, ...state.expenses.map((e) => e.category)]);

async function saveExpense(expense) {
  await db.save([expense]);
  state.expenses = [...state.expenses.filter((x) => x.id !== expense.id), expense];
}

async function deleteExpense(id) {
  await db.remove(id);
  state.expenses = state.expenses.filter((e) => e.id !== id);
}

// ---------------------------------------------------------------- backup, import, CSV

function backupText() {
  return JSON.stringify({
    app: APP_ID,
    dataVersion: DATA_VERSION,
    exportedAt: new Date().toISOString(),
    expenses: [...state.expenses].sort(byDate),
  }, null, 2);
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t]/.test(text)) text = "'" + text;      // never let a spreadsheet run it as a formula
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvText() {
  const rows = [...state.expenses].sort(byDate).map((e) => [e.date, e.category, e.amount, e.note]);
  const lines = [['Date', 'Category', 'Amount', 'Note'], ...rows].map((row) => row.map(csvCell).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';        // BOM: Excel then reads UTF-8
}

/** iOS share sheet when possible, normal download otherwise. false = the sheet was closed. */
async function shareFile(name, content, type) {
  const file = new File([content], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
    }
  }
  const url = URL.createObjectURL(file);
  const link = h('a', { href: url, download: name, target: '_blank', rel: 'noopener' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

async function exportBackup() {
  const done = await shareFile(`owner-backup-${todayStr()}.json`, backupText(), 'application/json');
  if (!done) return;
  await setMeta('lastBackup', new Date().toISOString());
  toast('Backup made');
  render();
}

const exportCSV = () => shareFile(`owner-expenses-${todayStr()}.csv`, csvText(), 'text/csv');

function parseJSON(text) {
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    return null;
  }
}

/** The expenses of an owner backup file, or { error }. */
function readBackup(text) {
  const data = parseJSON(text);
  if (!data || data.app !== APP_ID || !Array.isArray(data.expenses)) {
    return { error: 'This is not an owner backup. Choose another file.' };
  }
  const version = Number(data.dataVersion) || 1;
  if (version > DATA_VERSION) return { error: 'This backup is from a newer app. Close the app and open it twice, then try again.' };
  const expenses = data.expenses.map((e) => normalizeExpense(e && migrate(e, version))).filter(Boolean);
  if (!expenses.length) return { error: 'There are no expenses in this file.' };
  return { expenses };
}

function pickFile(onText) {
  const input = h('input', {
    type: 'file',
    accept: '.json,application/json,text/plain',
    class: 'hidden',
    onchange: async () => {
      const file = input.files[0];
      input.remove();
      if (file) onText(await file.text(), file);
    },
  });
  document.body.append(input);
  input.click();
}

async function importBackup(text) {
  const result = readBackup(text);
  if (result.error) return tell('Not imported', result.error);
  const ok = await ask(`Add ${count(result.expenses.length, 'expense')}?`, 'They are added to the ones you have. Nothing is deleted.',
    [{ label: 'Add', value: true, cls: 'primary' }]);
  if (!ok) return undefined;
  const merge = mergeExpenses(state.expenses, result.expenses);
  await db.save(merge.toSave);
  state.expenses = [...state.expenses.filter((e) => !merge.toSave.some((x) => x.id === e.id)), ...merge.toSave];
  render();
  return tell('Done', `${count(merge.added, 'expense')} added, ${merge.updated} updated, ${merge.same} already there.`);
}

// ---------------------------------------------------------------- income from a villa backup

/** The pieces of a booking inside each month: [{ month, days }]. Money is shared between months by the days (nights). */
function monthShares(startDate, endDate) {
  const last = endDate || startDate;
  const shares = [];
  for (let month = startDate.slice(0, 7); month <= last.slice(0, 7); month = addMonths(month, 1)) {
    const from = startDate > month + '-01' ? startDate : month + '-01';
    const monthEnd = addDays(addMonths(month, 1) + '-01', -1);
    shares.push({ month, days: daysBetween(from, last < monthEnd ? last : monthEnd) + 1 });
  }
  return shares;
}

/** Income per month from the bookings of a villa backup: only totals are kept, never names or phones. */
function incomeFromVilla(bookings) {
  const income = {};
  for (const b of bookings) {
    if (!b || !isDate(b.startDate)) continue;
    const end = isDate(b.endDate) && b.endDate > b.startDate ? b.endDate : b.startDate;
    const price = Number(b.price) > 0 ? Math.round(Number(b.price)) : 0;
    const received = Math.min(Math.max(0, Math.round(Number(b.advance) || 0)), price);
    const total = daysBetween(b.startDate, end) + 1;
    for (const s of monthShares(b.startDate, end)) {
      const row = income[s.month] || (income[s.month] = { price: 0, received: 0 });
      row.price += price * s.days / total;
      row.received += received * s.days / total;
    }
  }
  for (const row of Object.values(income)) { row.price = Math.round(row.price); row.received = Math.round(row.received); }
  return income;
}

async function importIncome(text) {
  const data = parseJSON(text);
  if (!data || data.app !== VILLA_APP_ID || !Array.isArray(data.bookings)) {
    return tell('Not imported', "This is not a Shubby's Villa backup. Open the villa app, tap Backup, Export backup, and choose that file.");
  }
  const income = incomeFromVilla(data.bookings);
  const months = Object.keys(income).sort();
  if (!months.length) return tell('Not imported', 'There are no bookings in this file.');
  const ok = await ask('Use this income?', `Money from ${count(data.bookings.length, 'booking')}, ${shortMonthYear(months[0])} to `
    + `${shortMonthYear(months[months.length - 1])}. Only the totals per month are kept, no names. It replaces the income you loaded before.`,
  [{ label: 'Use it', value: true, cls: 'primary' }]);
  if (!ok) return undefined;
  await setMeta('income', income);
  await setMeta('incomeFrom', todayStr());
  render();
  return tell('Done', 'The Charts tab now shows profit.');
}

// ---------------------------------------------------------------- navigation

function go(screen) {
  if (state.screen.name === 'expenses') state.listScroll = window.scrollY;
  state.screen = screen;
  render();
  window.scrollTo(0, screen.name === 'expenses' ? state.listScroll : 0);
}

const TABS = [['expenses', 'Expenses', 'list'], ['charts', 'Charts', 'charts'], ['backup', 'Backup', 'backup']];

function render() {
  const root = document.getElementById('app');
  const name = state.screen.name;
  const main = TABS.some(([tab]) => tab === name);
  fill(root, SCREENS[name]());
  if (main && name !== 'backup') append(root, [addButton()]);
  if (main) append(root, [tabBar()]);
  document.body.classList.toggle('with-tabs', main);
}

function redrawKeepingPlace() {
  const top = window.scrollY;
  render();
  window.scrollTo(0, top);
}

function header(title, back) {
  return h('header', { class: 'top' }, back ? button('‹ Back', back, 'back') : null, h('h1', null, title));
}

function tabBar() {
  return h('nav', { class: 'tabs' }, TABS.map(([name, label, icon]) => h('button', {
    type: 'button',
    class: 'tab tab-' + icon + (state.screen.name === name ? ' active' : ''),
    onclick: () => go({ name }),
  }, h('span', { class: 'tab-icon', 'aria-hidden': 'true' }), label)));
}

function addButton() {
  return h('button', { type: 'button', class: 'fab', 'aria-label': 'Add expense', onclick: () => openForm(null) }, '+');
}

// ---------------------------------------------------------------- expenses screen

const sum = (list) => list.reduce((total, e) => total + e.amount, 0);

function backupIsOld() {
  if (!state.expenses.length) return false;
  if (!state.meta.lastBackup) return true;
  return Date.now() - Date.parse(state.meta.lastBackup) > BACKUP_DAYS * 86400000;
}

function card(e) {
  return h('button', { type: 'button', class: 'card', onclick: () => openForm(e) },
    h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, dayLabel(e.date)), h('span', { class: 'tag' }, e.category)),
    h('span', { class: 'card-row' }, h('span', { class: 'card-name' }, fullMoney(e.amount))),
    e.note ? h('span', { class: 'card-guests' }, e.note) : null);
}

function expensesScreen() {
  const list = [...state.expenses].sort(byDate).reverse();
  const months = unique(list.map((e) => e.date.slice(0, 7)));
  const banner = backupIsOld() ? h('div', { class: 'banner' },
    h('span', null, state.meta.lastBackup ? 'No backup for over 30 days.' : 'No backup yet.'),
    button('Backup now', exportBackup, 'small')) : null;
  const body = list.length ? months.map((month) => {
    const mine = list.filter((e) => e.date.startsWith(month));
    return h('section', { class: 'month' }, h('h2', null, monthName(month)),
      h('div', { class: 'totals' }, h('span', null, h('small', null, 'Spent'), h('b', null, chartMoney(sum(mine)))),
        h('span', null, h('small', null, 'Entries'), h('b', null, String(mine.length)))),
      mine.map(card));
  }) : h('div', { class: 'empty' }, h('p', null, 'No expenses yet.'), h('p', null, 'Tap + to add one.'));
  return [header('Expenses'), h('main', null, banner, body)];
}

// ---------------------------------------------------------------- add / edit form

function openForm(expense) {
  state.draft = expense ? { ...expense, amountText: String(expense.amount) }
    : { id: '', date: todayStr(), amountText: '', category: CATEGORIES[0], note: '', newCategory: '' };
  state.from = state.screen.name;
  state.screen = { name: 'form' };
  render();
  window.scrollTo(0, 0);
}

function closeForm() {
  state.draft = null;
  go({ name: state.from || 'expenses' });
}

function field(label, control, extra) {
  return h('div', { class: 'field' }, h('label', null, label), control, extra);
}

function formScreen() {
  const d = state.draft;
  const options = categoryOptions();
  const select = h('select', {
    id: 'f-category',
    value: options.includes(d.category) ? d.category : NEW_OPTION,
    onchange: (e) => { d.category = e.target.value; render(); },
  }, options.map((o) => h('option', { value: o }, o)), h('option', { value: NEW_OPTION }, 'New category (write it)'));
  const newCategory = d.category === NEW_OPTION
    ? h('input', { id: 'f-newCategory', type: 'text', placeholder: 'Category name', value: d.newCategory,
      oninput: (e) => { d.newCategory = e.target.value; } }) : null;
  return [header(d.id ? 'Edit expense' : 'New expense'), h('main', { class: 'form' },
    field('Date', h('input', { id: 'f-date', type: 'date', value: d.date, oninput: (e) => { d.date = e.target.value; } })),
    field('Amount (TZS)', h('input', { id: 'f-amount', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 45000 or 45k',
      value: d.amountText, oninput: (e) => { d.amountText = e.target.value; } }), h('div', { class: 'error', id: 'e-amount' })),
    field('Category', select, newCategory),
    field('Note', h('input', { id: 'f-note', type: 'text', autocomplete: 'off', value: d.note, oninput: (e) => { d.note = e.target.value; } })),
    d.id ? button('Delete this expense', confirmDelete, 'danger-outline') : null),
  h('div', { class: 'savebar' }, button('Cancel', closeForm, 'quiet'), button('Save', submitForm, 'primary'))];
}

async function submitForm() {
  const d = state.draft;
  const amount = parseMoney(d.amountText);
  const error = document.getElementById('e-amount');
  if (!isDate(d.date)) { toast('Choose the date'); return; }
  if (!(amount > 0)) { error.textContent = 'Write the amount, for example 45000 or 45k.'; return; }
  let category = d.category === NEW_OPTION ? cleanText(d.newCategory) || 'Other' : d.category;
  category = categoryOptions().find((o) => o.toLowerCase() === category.toLowerCase()) || category;   // 'household' = 'Household'
  const now = new Date().toISOString();
  const expense = normalizeExpense({ id: d.id || newId(), date: d.date, amount, category, note: d.note,
    createdAt: d.createdAt || now, updatedAt: now });
  try {
    await saveExpense(expense);
    if (!CATEGORIES.includes(category) && !state.meta.customCategories.includes(category)) {
      await setMeta('customCategories', unique([...state.meta.customCategories, category]));     // offered again next time
    }
  } catch (e) {
    console.error(e);
    await tell('Not saved', 'The expense could not be saved. Close the app completely, open it again and try once more.');
    return;
  }
  state.draft = null;
  go({ name: 'expenses' });
  toast('Saved');
}

async function confirmDelete() {
  const d = state.draft;
  const ok = await ask('Delete this expense?', `${fullMoney(d.amount)} · ${d.category} · ${dayLabel(d.date)}`,
    [{ label: 'Yes, delete', value: true, cls: 'danger' }]);
  if (!ok) return;
  await deleteExpense(d.id);
  state.draft = null;
  go({ name: 'expenses' });
  toast('Deleted');
}

// ---------------------------------------------------------------- charts screen

const chartFirst = () => state.chartStart
  || (state.span === 12 ? state.today.slice(0, 4) + '-01' : addMonths(state.today.slice(0, 7), -1));

/** 1, 2, 5 times a power of ten that is at least v: a tidy top for the axis. */
function niceMax(v, empty) {
  if (!(v > 0)) return empty;
  const pow = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * pow).find((m) => v <= m) || 10 * pow;
}

/** One column per month (tap it to choose the month). `parts(row)` = [[value, class], ...] side by side. */
function barChart({ rows, max, fmt, parts, label, caption }) {
  const [W, H, L, R, T, B] = [340, 190, 40, 4, 22, 28];
  const slot = (W - L - R) / rows.length;
  const barW = Math.min(slot * 0.6, 44);
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const nodes = [0, max / 2, max].map((tick) => [
    svg('line', { class: 'grid', x1: L, x2: W - R, y1: y(tick), y2: y(tick) }),
    svg('text', { x: L - 6, y: y(tick) + 4, 'text-anchor': 'end' }, fmt(tick))]);
  const valueText = (x, top, value) => svg('text', { class: 'val', x, y: Math.max(top - 5, 12), 'text-anchor': 'middle' }, fmt(value));
  rows.forEach((row, i) => {
    const cx = L + slot * i + slot / 2;
    const picked = row.month === state.chartMonth;
    const list = parts(row);
    const w = list.length > 1 ? Math.min(slot * 0.4, 20) : barW;
    const bars = [];
    list.forEach(([value, cls], k) => {
      if (value <= 0) return;
      const x = cx - w * list.length / 2 + w * k;
      bars.push(svg('rect', { class: cls, x, y: y(value), width: w, height: Math.max(1, y(0) - y(value)) }));
      // one bar per month: its value on every month in the 6 month view; two bars: only on the chosen month
      if (list.length === 1 ? (rows.length <= 6 || picked) : (picked && rows.length <= 6)) bars.push(valueText(x + w / 2, y(value), value));
    });
    nodes.push(svg('g', {
      class: 'col' + (row.coming ? ' coming' : '') + (picked ? ' picked' : ''),
      role: 'button',
      tabindex: '0',
      'aria-label': label(row),
      onclick: () => { state.chartMonth = picked ? '' : row.month; redrawKeepingPlace(); },
    },
    picked ? svg('rect', { class: 'sel', x: cx - slot / 2 + 2, y: 2, width: slot - 4, height: H - 4, rx: 8 }) : null,
    svg('rect', { class: 'hit', x: cx - slot / 2, y: 0, width: slot, height: H }),
    bars.length ? bars : svg('rect', { class: 'bar-zero', x: cx - w / 2, y: y(0) - 2, width: w, height: 2 }),
    svg('text', { class: 'month-name', x: cx, y: H - 9, 'text-anchor': 'middle' }, shortMonth(row.month))));
  });
  return svg('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': caption }, nodes);
}

function hBar(part) {
  const width = part > 0 ? Math.max(2, Math.min(100, part * 100)) : 0;
  return svg('svg', { class: 'hbar', viewBox: '0 0 100 10', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    svg('rect', { class: 'track', width: 100, height: 10, rx: 1.4, ry: 5 }),
    width ? svg('rect', { class: 'bar-due', width, height: 10, rx: 1.4, ry: 5 }) : null);
}

const tile = (label, text) => h('span', null, h('small', null, label), h('b', null, text));

function chartCard(title, note, ...content) {
  return h('section', { class: 'chart-card' }, h('h2', null, title), note ? h('p', { class: 'chart-note' }, note) : null, content);
}

function chartsScreen() {
  const head = header('Charts');
  if (!state.expenses.length && !Object.keys(state.meta.income).length) {
    return [head, h('main', null, h('div', { class: 'empty' },
      h('p', null, 'No expenses yet.'), h('p', null, 'Charts appear when you add expenses.')))];
  }
  const first = chartFirst();
  const months = Array.from({ length: state.span }, (_, i) => addMonths(first, i));
  const nowMonth = state.today.slice(0, 7);
  if (state.chartMonth === null) state.chartMonth = months.includes(nowMonth) ? nowMonth : '';
  if (!months.includes(state.chartMonth)) state.chartMonth = '';
  const income = state.meta.income;
  const hasIncome = months.some((m) => income[m]);
  const rows = months.map((month) => ({
    month, coming: month > nowMonth, length: monthLength(month),
    spent: sum(state.expenses.filter((e) => e.date.startsWith(month))),
    earned: income[month] ? income[month].received : 0,
  }));
  const chosen = rows.find((r) => r.month === state.chartMonth);
  const shown = chosen ? [chosen] : rows;
  const range = state.span === 12 ? first.slice(0, 4) : `${shortMonthYear(first)} – ${shortMonthYear(months[months.length - 1])}`;
  const span = chosen ? monthName(chosen.month) : range;
  const spent = shown.reduce((n, r) => n + r.spent, 0);
  const earned = shown.reduce((n, r) => n + r.earned, 0);
  const setSpan = (n) => { state.span = n; state.chartStart = ''; state.chartMonth = null; render(); };
  const move = (n) => { state.chartStart = addMonths(first, n); state.chartMonth = null; render(); };
  const key = (cls, text) => h('span', null, h('i', { class: 'key-box ' + cls, 'aria-hidden': 'true' }), text);

  const spentChart = barChart({
    rows, max: niceMax(Math.max(0, ...rows.map((r) => r.spent)), 100000), fmt: chartMoney,
    parts: (r) => [[r.spent, 'bar-due']],
    label: (r) => `${monthName(r.month)}: spent ${fullMoney(r.spent)}`, caption: 'Expenses per month',
  });
  const profitChart = barChart({
    rows, max: niceMax(Math.max(0, ...rows.map((r) => Math.max(r.spent, r.earned))), 100000), fmt: chartMoney,
    parts: (r) => [[r.earned, 'bar-paid'], [r.spent, 'bar-due']],
    label: (r) => `${monthName(r.month)}: earned ${fullMoney(r.earned)}, spent ${fullMoney(r.spent)}`, caption: 'Earned and spent per month',
  });

  const inView = state.expenses.filter((e) => (chosen ? e.date.startsWith(chosen.month) : months.includes(e.date.slice(0, 7))));
  const byCategory = categoryOptions().map((name) => ({ name, total: sum(inView.filter((e) => e.category === name)),
    n: inView.filter((e) => e.category === name).length })).filter((c) => c.total > 0).sort((a, b) => b.total - a.total);
  const top = Math.max(0, ...byCategory.map((c) => c.total));
  const profit = earned - spent;

  return [head, h('main', { class: 'charts' },
    h('div', { class: 'segment' },
      CHART_SPANS.map((n) => button(n === 12 ? 'Year' : '6 months', () => setSpan(n), state.span === n ? 'active' : ''))),
    h('div', { class: 'cal-head' },
      button('‹', () => move(-state.span), 'round', { 'aria-label': 'Earlier months' }),
      h('h2', null, range),
      button('›', () => move(state.span), 'round', { 'aria-label': 'Later months' })),
    state.chartStart ? button('Go to now', () => { state.chartStart = ''; state.chartMonth = null; render(); }, 'quiet') : null,

    chartCard('Expenses', 'TZS per month. Tap a month to see its numbers.',
      spentChart,
      h('p', { class: 'part' }, span),
      h('div', { class: 'totals' }, tile('Spent', chartMoney(spent)),
        tile('Entries', String(inView.length)),
        tile('Average a month', chosen ? '–' : chartMoney(spent / months.length)))),

    chartCard('Profit', hasIncome ? `Money received from the villa backup of ${state.meta.incomeFrom || 'earlier'}, minus expenses.`
      : 'Load the villa income on the Backup tab to see the profit.',
    hasIncome ? [
      profitChart,
      h('div', { class: 'legend' }, key('bar-paid', 'Earned'), key('bar-due', 'Spent')),
      h('p', { class: 'part' }, span),
      h('div', { class: 'totals' }, tile('Earned', chartMoney(earned)), tile('Spent', chartMoney(spent)),
        tile('Profit', chartMoney(profit)))] : button('Load villa income', () => go({ name: 'backup' }), 'secondary')),

    chartCard('By category', span + '.',
      byCategory.length ? byCategory.map((c) => h('div', { class: 'hrow' },
        h('div', { class: 'hrow-top' }, h('span', { class: 'hrow-name' }, c.name), h('b', null, chartMoney(c.total))),
        hBar(top ? c.total / top : 0),
        h('small', null, count(c.n, 'entry') + ' · ' + Math.round(c.total / spent * 100) + '%')))
        : h('p', { class: 'chart-note' }, 'No expenses in this period.')))];
}

// ---------------------------------------------------------------- backup screen

function backupScreen() {
  const last = state.meta.lastBackup;
  const lastDay = last ? new Date(last) : null;
  const lastText = lastDay ? dayLabel(`${lastDay.getFullYear()}-${pad(lastDay.getMonth() + 1)}-${pad(lastDay.getDate())}`) : 'never';
  const months = Object.keys(state.meta.income).sort();
  return [header('Backup'), h('main', { class: 'backup' },
    h('p', null, 'These expenses are only on this phone. Nobody else can see them. Make a backup now and then and keep it safe.'),
    state.broken ? h('div', { class: 'banner warn' }, 'There is a problem opening your data. Close the app completely and open it again.') : null,
    h('p', { class: 'muted' }, `${count(state.expenses.length, 'expense')} · Last backup: ${lastText}`),
    button('Export backup', exportBackup, 'primary'),
    button('Import backup', () => pickFile(importBackup), 'secondary'),
    button('Export to Excel (CSV)', exportCSV, 'secondary'),
    h('h3', { class: 'part' }, 'Villa income'),
    h('p', { class: 'muted' }, months.length
      ? `Loaded: ${shortMonthYear(months[0])} to ${shortMonthYear(months[months.length - 1])}, on ${state.meta.incomeFrom || '?'}.`
      : 'Not loaded. In the villa app tap Backup, Export backup, and choose that file here. Only the totals per month are kept.'),
    button('Load villa income', () => pickFile(importIncome), 'secondary'),
    h('p', { class: 'version' }, state.version ? 'Version ' + state.version : ''))];
}

const SCREENS = { expenses: expensesScreen, charts: chartsScreen, backup: backupScreen, form: formScreen };

// ---------------------------------------------------------------- start-up

function takeOver(sw, worker) {
  return new Promise((resolve) => {
    const done = (ok) => {
      clearTimeout(timer);
      sw.removeEventListener('controllerchange', changed);
      resolve(ok);
    };
    const changed = () => done(true);
    const timer = setTimeout(() => done(false), 3000);
    sw.addEventListener('controllerchange', changed);
    worker.postMessage({ type: 'activate' });
  });
}

/** Offline support and updates. Returns true if the page is about to reload with a new version. */
async function startServiceWorker() {
  if (!('serviceWorker' in navigator)) return false;
  const sw = navigator.serviceWorker;
  try {
    const old = await sw.getRegistration();
    if (old && old.waiting && sw.controller && await takeOver(sw, old.waiting)) {
      location.reload();
      return true;
    }
    sw.register('sw.js', { updateViaCache: 'none' }).catch((e) => console.warn('No offline mode', e));
    sw.ready.then((reg) => showVersion(reg.active));
  } catch (e) {
    console.warn('No offline mode', e);
  }
  return false;
}

/** The version number lives only in sw.js: ask the worker for it. */
function showVersion(worker) {
  const channel = new MessageChannel();
  channel.port1.onmessage = async (e) => {
    state.version = e.data;
    if (state.meta.appVersion && state.meta.appVersion !== e.data) toast('Updated');
    await setMeta('appVersion', e.data);
    if (state.screen.name === 'backup') render();
  };
  worker.postMessage({ type: 'version' }, [channel.port2]);
}

function onResume() {
  if (document.visibilityState !== 'visible') return;
  navigator.serviceWorker?.getRegistration().then((reg) => reg?.update()).catch(() => {});
  if (state.today === todayStr()) return;
  state.today = todayStr();
  if (state.screen.name !== 'form') render();
}

async function start() {
  if (!window.indexedDB) throw new Error('no database');
  let lastError;
  for (let attempt = 0; attempt < 2 && !db; attempt++) {
    try {
      db = idbStore(await openDB());
    } catch (e) {
      lastError = e;
    }
  }
  if (!db) throw lastError;
  await loadData();
  if (await startServiceWorker()) return;
  render();
  navigator.storage?.persist?.().catch(() => {});
  document.addEventListener('visibilitychange', onResume);
}

start().catch((e) => {
  console.error(e);
  fill(document.getElementById('app'), h('p', { class: 'empty' },
    'The app could not start. Close it completely and open it again. Do not delete the app.'));
});
