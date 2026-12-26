'use strict';

/* Shubby's Villa - offline booking app. Spec: docs/APP_SPEC.md, data: docs/DATA.md. PDF: pdf.js.
 * Sharing between devices: sync.js (docs/SYNC.md).
 * Sections: constants, helpers, dates, money, data model, storage, state, backup,
 * screens (list, calendar, charts, detail, form, backup), start-up. */

// ---------------------------------------------------------------- constants

const APP_ID = 'shubbys_villa';        // database and backup name: NEVER rename
// Optional extension: another page may define window.villaExt (tabs, screens, formScreens, detail, charts, backup,
// banners, title, init, dbName, expensesIn, calTop, overall, cardTop, cardBadges,
// deleteNote, afterDelete) before this file. Both pages load p7k2m/ext.js; without it the app still works, only without expenses.
const ext = window.villaExt || {};
const DB_NAME = ext.dbName || APP_ID;     // an extension may use its own database name
const DATA_VERSION = 5;                // bump + add a migration when the record changes
// Version 2 added `cancelled` (a cancelled booking keeps only its advance). Version 3 (decision 85) added `fundIn` and `fundOut`,
// not used since decision 86 (the fund is fed by expenses of the kind "Funds", ext.js) but kept in the record. Safe to run twice.
const MIGRATIONS = {
  1: (booking) => ({ ...booking, cancelled: booking.cancelled === true }),
  2: (booking) => ({ ...booking, fundIn: cleanNumber(booking.fundIn), fundOut: cleanNumber(booking.fundOut) }),
  // 4 (decision 96): `advance` stays ALL the money received; `restPaid` = the part of it that came later, `restTo` = who got that part;
  // `closed` = all its expenses are written, so the money is split (ext.js)
  3: (booking) => ({ ...booking, restPaid: booking.restPaid || 0, restTo: booking.restTo || '', closed: booking.closed === true }),
  // 5 (decision 98): `overnight` = one night of a service that is normally a day booking; the form asks the check-out day
  4: (booking) => ({ ...booking, overnight: booking.overnight === true }),
};
const LS_BOOKINGS = DB_NAME + '.bookings';
const LS_META = DB_NAME + '.meta';

const SERVICES = ['Gathering', 'Malazi', 'Bridal', 'Party', 'Birthday', 'Baby Shower', 'Airbnb'];
const PAID_TO = ['Peace', 'Shubby'];
const SLEEP_SERVICES = ['Malazi', 'Airbnb'];
const STAY_ROWS = 3;                   // stay lines that fit in a calendar day
const NEW_OPTION = '__new';
const COUNTRY_CODE = '255';            // Tanzania
const CURRENCY = 'TZS';
const BACKUP_DAYS = 30;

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

/** In-app question. buttons: [{label, value, cls}]. Resolves with the value (the dismiss button, 'Cancel', = null). */
function ask(title, text, buttons, dismiss = 'Cancel') {
  return new Promise((resolve) => {
    const close = (value) => { overlay.remove(); resolve(value); };
    const overlay = h('div', { class: 'overlay' },
      h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', null, title),
        text ? h('p', null, text) : null,
        buttons.map((b) => button(b.label, () => close(b.value), b.cls)),
        button(dismiss, () => close(null), 'quiet')));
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

const monthName = (month) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

/** 'Sat 5 Dec' (year added if asked or if it is not this year). */
function dayLabel(s, withYear) {
  const d = toUTC(s);
  const text = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
  const year = s.slice(0, 4);
  return withYear || year !== todayStr().slice(0, 4) ? `${text} ${year}` : text;
}

// The stored end date is the LAST NIGHT; on the screen it is always the check-out day, the day after it (decision 98).
const endOf = (b) => b.endDate || b.startDate;
/** Over: a day booking after its day, a sleep-over after its check-out day. */
const isPast = (b) => (isStay(b) ? leaveDay(b) : endOf(b)) < todayStr();
const dayCount = (b) => Math.round((toUTC(endOf(b)) - toUTC(b.startDate)) / 86400000) + 1;
const overlaps = (a, b) => a.startDate <= endOf(b) && b.startDate <= endOf(a);

// A sleep-over (Malazi, Airbnb, or more than one day): its dates are NIGHTS, guests leave the day after the last one.
const isStay = (b) => Boolean(b.endDate) || b.overnight === true || SLEEP_SERVICES.includes(b.service);
const leaveDay = (b) => addDays(endOf(b), 1);
const stayLabel = (b) => `${count(dayCount(b), 'night')} · leaves ${dayLabel(leaveDay(b))}`;
/** What is stored for a check-out day (nothing, or not after the start = no sleep-over by itself). */
const nightsUntil = (startDate, leave) => (isDate(leave) && leave > startDate
  ? { endDate: addDays(leave, -1) > startDate ? addDays(leave, -1) : null, overnight: true } : { endDate: null, overnight: false });

/** 'Sat 5 Dec', or for a sleep-over arrival and check-out: '10 – 12 Dec'. */
function rangeLabel(b, withYear) {
  if (!isStay(b)) return dayLabel(b.startDate, withYear);
  const last = leaveDay(b);
  const [from, to] = [toUTC(b.startDate), toUTC(last)];
  if (!withYear && b.startDate.slice(0, 7) === last.slice(0, 7)) {
    return `${from.getUTCDate()} – ${to.getUTCDate()} ${MONTHS[to.getUTCMonth()].slice(0, 3)}`;
  }
  const short = (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
  if (!withYear) return `${short(from)} – ${short(to)}`;
  return `${dayLabel(b.startDate, true)} – ${dayLabel(last, true)}`;
}

// ---------------------------------------------------------------- money

const group = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fullMoney = (n) => `${CURRENCY} ${group(n)}`;

function shortMoney(n) {
  if (Math.abs(n) < 1000) return group(n);
  const [whole, decimals] = String(n / 1000).split('.');
  return group(Number(whole)) + (decimals ? '.' + decimals : '') + 'K';
}

const isCancelled = (b) => b.cancelled === true;

/** What a booking is worth. A cancelled one keeps only its advance: nothing is refunded and the rest of the price is gone. */
const priceOf = (b) => (isCancelled(b) ? (b.advance || 0) : (b.price > 0 ? b.price : 0));
/** Money received from a booking: the advance, at most what it is worth. */
const paidOf = (b) => Math.min(b.advance || 0, priceOf(b));

/** The payments of a booking: the first one and the rest, each with who got it. */
const paymentsOf = (b) => {
  const rest = b.restPaid || 0;
  return [{ key: 'paidTo', amount: paidOf(b) - rest, to: b.paidTo }, { key: 'restTo', amount: rest, to: b.restTo }].filter((p) => p.amount > 0);
};
/** Stored as 'Shubby' since the first version, shown as 'Shubila' everywhere. */
const showName = (name) => (name === 'Shubby' ? 'Shubila' : name);
/** Who got the money, in a few words: 'Peace', or 'Peace / Shubila'. */
const paidToText = (b) => unique([b.paidTo, b.restPaid ? b.restTo : ''].map(showName)).join(' / ');

/** Money still to collect. A booking without price never owes anything, a cancelled one nothing. */
const dueOf = (b) => (b.price > 0 && !isCancelled(b) ? Math.max(0, b.price - (b.advance || 0)) : 0);

/** {cls, text} for the badge, or null when there is no price (e.g. blocked days). */
function moneyStatus(b) {
  if (isCancelled(b)) return { cls: 'cancelled', text: b.advance > 0 ? 'Kept ' + shortMoney(b.advance) : 'No advance' };
  if (!(b.price > 0)) return null;
  const due = dueOf(b);
  return due > 0 ? { cls: 'due', text: 'Due ' + shortMoney(due) } : { cls: 'paid', text: 'Paid' };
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

// ---------------------------------------------------------------- phone

function whatsappNumber(phone) {
  const text = String(phone).trim();
  let digits = text.replace(/\D/g, '');
  if (text.startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.length === 10 && digits.startsWith('0')) return COUNTRY_CODE + digits.slice(1);
  if (digits.length === 9 && /^[67]/.test(digits)) return COUNTRY_CODE + digits;
  return digits;
}

const telNumber = (phone) => String(phone).replace(/[^\d+]/g, '');

// ---------------------------------------------------------------- data model

function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

function cleanNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

const cleanText = (v) => (v === null || v === undefined ? '' : String(v).trim());

/** Fills defaults and keeps unknown fields. Returns null if the record has no valid start date. */
function normalizeBooking(raw) {
  if (!raw || typeof raw !== 'object' || !isDate(raw.startDate)) return null;
  const now = new Date().toISOString();
  return {
    ...raw,
    id: cleanText(raw.id) || newId(),
    startDate: raw.startDate,
    endDate: isDate(raw.endDate) && raw.endDate > raw.startDate ? raw.endDate : null,
    service: cleanText(raw.service) || 'Other',
    price: cleanNumber(raw.price),
    advance: cleanNumber(raw.advance),
    cancelled: raw.cancelled === true,
    fundIn: cleanNumber(raw.fundIn),
    fundOut: cleanNumber(raw.fundOut),
    paidTo: cleanText(raw.paidTo),
    restPaid: Math.min(cleanNumber(raw.restPaid) || 0, cleanNumber(raw.advance) || 0),
    restTo: cleanText(raw.restTo),
    closed: raw.closed === true,
    overnight: raw.overnight === true,
    adults: cleanNumber(raw.adults),
    kids: cleanNumber(raw.kids),
    guestsText: cleanText(raw.guestsText),
    notes: cleanText(raw.notes),
    clientName: cleanText(raw.clientName),
    phone: cleanText(raw.phone),
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
  };
}

function migrate(raw, fromVersion) {
  let b = raw;
  for (let v = fromVersion; v < DATA_VERSION; v++) b = MIGRATIONS[v](b);
  return b;
}

/** Is change time `a` after `b`? Compared as times: older records have no milliseconds, so text order can be wrong. */
const isLater = (a, b) => (Date.parse(a) || 0) > (Date.parse(b) || 0);

/** Adds `incoming` to `existing`. Same id: the most recently changed one wins. */
function mergeBookings(existing, incoming) {
  const byId = new Map(existing.map((b) => [b.id, b]));
  const result = { toSave: [], added: 0, updated: 0, same: 0 };
  for (const b of incoming) {
    const old = byId.get(b.id);
    if (!old) result.added++;
    else if (isLater(b.updatedAt, old.updatedAt)) result.updated++;
    else { result.same++; continue; }
    byId.set(b.id, b);
    result.toSave.push(b);
  }
  return result;
}

function unique(list) {
  const seen = new Map();
  for (const item of list) {
    const text = cleanText(item);
    if (text && !seen.has(text.toLowerCase())) seen.set(text.toLowerCase(), text);
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------- storage

function openDB() {
  return new Promise((resolve, reject) => {
    // Safari sometimes never answers the first open: give up after a while and retry.
    const timer = setTimeout(() => reject(new Error('timeout')), 4000);
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('bookings')) db.createObjectStore('bookings', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
    req.onerror = () => { clearTimeout(timer); reject(req.error); };
  });
}

function idbStore(first) {
  let connection = first;
  // One transaction per action: it is saved completely or not at all.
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
    getAll: () => run('bookings', 'readonly', (s) => s.getAll()),
    save: (list) => run('bookings', 'readwrite', (s) => { list.forEach((b) => s.put(b)); }),
    remove: (id) => run('bookings', 'readwrite', (s) => { s.delete(id); }),
    replaceAll: (list) => run('bookings', 'readwrite', (s) => { s.clear(); list.forEach((b) => s.put(b)); }),
    getMeta: async (key) => {
      const row = await run('meta', 'readonly', (s) => s.get(key));
      return row ? row.value : undefined;
    },
    setMeta: (key, value) => run('meta', 'readwrite', (s) => { s.put({ key, value }); }),
  };
}

function readJSON(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value === null ? fallback : value;
  } catch (e) {
    return fallback;
  }
}

/** Fallback when IndexedDB is not available. */
function localStore() {
  const all = () => readJSON(LS_BOOKINGS, []);
  const write = (list) => localStorage.setItem(LS_BOOKINGS, JSON.stringify(list));
  return {
    getAll: async () => all(),
    save: async (list) => {
      const ids = new Set(list.map((b) => b.id));
      write([...all().filter((b) => !ids.has(b.id)), ...list]);
    },
    remove: async (id) => write(all().filter((b) => b.id !== id)),
    replaceAll: async (list) => write(list),
    getMeta: async (key) => readJSON(LS_META, {})[key],
    setMeta: async (key, value) => {
      localStorage.setItem(LS_META, JSON.stringify({ ...readJSON(LS_META, {}), [key]: value }));
    },
  };
}

/** Bookings saved in the fallback on an earlier start are moved back into the database. */
async function recoverFallback(db) {
  const saved = readJSON(LS_BOOKINGS, []);
  if (!saved.length) return;
  const { toSave } = mergeBookings(await db.getAll(), saved);
  await db.save(toSave);
  const meta = readJSON(LS_META, {});
  for (const key of ['customServices', 'customNames']) {
    if (meta[key]) await db.setMeta(key, unique([...(await db.getMeta(key) || []), ...meta[key]]));
  }
  localStorage.removeItem(LS_BOOKINGS);
  localStorage.removeItem(LS_META);
}

async function openStore() {
  for (let attempt = 0; attempt < 2 && window.indexedDB; attempt++) {
    try {
      const db = idbStore(await openDB());
      await recoverFallback(db);
      return { db, safeMode: false };
    } catch (e) {
      console.warn('Database not available', e);
    }
  }
  return { db: localStore(), safeMode: Boolean(window.indexedDB) };
}

// ---------------------------------------------------------------- state

let db = null;
const state = {
  bookings: [],
  meta: { customServices: [], customNames: [], lastBackup: null, appVersion: null,
    account: null, sync: null, deleted: {} },        // sharing, see sync.js
  safeMode: false,
  version: '',
  screen: { name: 'calendar' },
  filters: { search: '', moneyDue: false, service: '', paidTo: '', past: false },
  calMonth: todayStr().slice(0, 7),
  calDay: todayStr(),
  chartStart: '',                       // first month of the year view ('' = this year)
  chartShift: 0,                        // 6 months view: how many months with bookings it is moved from the default
  chartSpan: 6,                         // months in the view: 6, or 12 = the calendar year
  svcMonth: '',                         // month of the Services circle, and of the Length one ('' = this month)
  stayMonth: '',
  chartMonth: null,                     // chosen month ('' = none, null = not chosen yet: this month)
  draft: null,
  scrolls: {},                          // how far down each screen was left
  today: todayStr(),
};

async function setMeta(key, value) {
  state.meta[key] = value;
  await db.setMeta(key, value);
}

async function loadData() {
  const stored = (await db.getMeta('dataVersion')) || DATA_VERSION;
  let list = await db.getAll();
  if (stored < DATA_VERSION) {           // runs once after an update that changed the record
    list = list.map((b) => migrate(b, stored));
    await db.save(list);
  }
  if (stored <= DATA_VERSION) await db.setMeta('dataVersion', DATA_VERSION);
  state.bookings = list.map(normalizeBooking).filter(Boolean);
  for (const key of Object.keys(state.meta)) {
    const value = await db.getMeta(key);
    if (value !== undefined) state.meta[key] = value;
  }
  // A removal that was noted but not finished (app closed in the middle) is finished now.
  const gone = state.bookings.filter((b) => state.meta.deleted[b.id] && !isLater(b.updatedAt, state.meta.deleted[b.id]));
  for (const b of gone) await db.remove(b.id);
  state.bookings = state.bookings.filter((b) => !gone.includes(b));
}

const findBooking = (id) => state.bookings.find((b) => b.id === id);

/** `wanted`, but always later than `previous`: a change made after another one must win, whatever the clocks say. */
function laterThan(previous, wanted) {
  const last = Date.parse(previous);
  return Number.isNaN(last) || isLater(wanted, previous) ? wanted : new Date(last + 1).toISOString();
}

async function forgetDeleted(ids) {
  if (!ids.some((id) => state.meta.deleted[id])) return;
  await setMeta('deleted', Object.fromEntries(Object.entries(state.meta.deleted).filter(([id]) => !ids.includes(id))));
}

async function saveBooking(booking) {
  const previous = findBooking(booking.id)?.updatedAt || state.meta.deleted[booking.id];
  const b = { ...booking, updatedAt: laterThan(previous, booking.updatedAt) };
  await db.save([b]);
  state.bookings = [...state.bookings.filter((x) => x.id !== b.id), b];
  await forgetDeleted([b.id]);
  await ext.bookingSaved?.();
  syncSoon();
}

async function deleteBooking(id) {
  const at = laterThan(findBooking(id)?.updatedAt, new Date().toISOString());
  await setMeta('deleted', { ...state.meta.deleted, [id]: at });       // noted first, so other devices remove it too
  await db.remove(id);
  state.bookings = state.bookings.filter((b) => b.id !== id);
  syncSoon();
}

const serviceOptions = () => unique([...SERVICES, ...state.meta.customServices,
  ...state.bookings.map((b) => b.service)]).filter((s) => s !== 'Other');
const nameOptions = () => unique([...PAID_TO, ...state.meta.customNames,
  ...state.bookings.flatMap((b) => [b.paidTo, b.restTo])]);

const byDate = (a, b) => a.startDate.localeCompare(b.startDate) ||
  endOf(a).localeCompare(endOf(b)) || a.clientName.localeCompare(b.clientName);

// ---------------------------------------------------------------- backup, import, CSV

function backupText() {
  return JSON.stringify({
    app: APP_ID,
    dataVersion: DATA_VERSION,
    exportedAt: new Date().toISOString(),
    bookings: [...state.bookings].sort(byDate),
  }, null, 2);
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t]/.test(text)) text = "'" + text;      // never let a spreadsheet run it as a formula
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvText() {
  const head = ['Start date', 'Check-out', 'Service', 'Client', 'Phone', 'Price', 'Advance',
    'Remaining', 'Paid to', 'Adults', 'Kids', 'Guests', 'Notes', 'Cancelled'];
  const rows = [...state.bookings].sort(byDate).map((b) => [
    b.startDate, isStay(b) ? leaveDay(b) : null, b.service, b.clientName,
    b.phone.replace(/^(0\d{3})(\d{3})(\d{3})$/, '$1 $2 $3'),   // spaces keep the leading 0 in Excel
    // a cancelled booking is worth only its advance (price column), so the columns still add up
    isCancelled(b) ? b.advance || 0 : b.price, b.advance,
    isCancelled(b) ? 0 : (b.price === null ? null : dueOf(b)),
    paidToText(b), b.adults, b.kids, b.guestsText, b.notes, isCancelled(b) ? 'Yes' : '',
  ]);
  const lines = [head, ...rows].map((row) => row.map(csvCell).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';        // BOM: Excel then reads UTF-8
}

/** iOS share sheet when possible, normal download otherwise. false = she closed the sheet. */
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
  const done = await shareFile(`shubbys-villa-backup-${todayStr()}.json`, backupText(), 'application/json');
  if (!done) return;
  await setMeta('lastBackup', new Date().toISOString());
  toast('Backup made');
  render();
}

async function exportCSV() {
  await shareFile(`shubbys-villa-${todayStr()}.csv`, csvText(), 'text/csv');
}

/** The current and coming bookings (never past ones) as a PDF, to send to someone. Filters do not apply. */
async function sharePDF() {
  const list = state.bookings.filter((b) => !isPast(b)).sort(byDate);
  if (!list.length) return tell('Nothing to share', 'There are no current or coming bookings.');
  try {
    await shareFile(`shubbys-villa-bookings-${todayStr()}.pdf`, bookingsPdf(list), 'application/pdf');
  } catch (e) {
    console.error(e);
    await tell('Not made', 'The PDF could not be made. Try again.');
  }
  return undefined;
}

function readBackup(text) {
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    return { error: 'This file cannot be read. Choose a backup file (its name ends in .json).' };
  }
  if (!data || data.app !== APP_ID || !Array.isArray(data.bookings)) {
    return { error: "This is not a Shubby's Villa backup. Choose another file." };
  }
  const version = Number(data.dataVersion) || 1;
  if (version > DATA_VERSION) {
    return { error: 'This backup is from a newer app. Connect to the internet, close the app, open it twice, then try again.' };
  }
  const bookings = data.bookings.map((b) => normalizeBooking(b && migrate(b, version))).filter(Boolean);
  if (!bookings.length) return { error: 'There are no bookings in this file.' };
  return { bookings, skipped: data.bookings.length - bookings.length };
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Import only ever adds or updates: removing everything here would remove it on every device. */
function confirmImport(found) {
  const have = state.bookings.length;
  return ask(have ? `The file has ${count(found, 'booking')}` : `Add ${count(found, 'booking')}?`,
    'They are added on all your devices. Nothing is deleted.',
    [{ label: have ? 'Add to my bookings' : 'Add', value: true, cls: 'primary' }]);
}

async function importFile(file) {
  let result;
  try {
    result = readBackup(await file.text());
  } catch (e) {
    result = { error: 'This file cannot be opened. Try again.' };
  }
  if (result.error) return tell('Not imported', result.error);
  if (!await confirmImport(result.bookings.length)) return undefined;
  const skipped = result.skipped ? ` ${count(result.skipped, 'entry')} without a date could not be read.` : '';
  try {
    // A booking that was deleted and is in the file comes back: stamp it later than its removal.
    const now = new Date().toISOString();
    const { deleted } = state.meta;
    const incoming = result.bookings.map((b) => (deleted[b.id] ? { ...b, updatedAt: laterThan(deleted[b.id], now) } : b));
    const merge = mergeBookings(state.bookings, incoming);
    await db.save(merge.toSave);
    const ids = new Set(merge.toSave.map((b) => b.id));
    state.bookings = [...state.bookings.filter((b) => !ids.has(b.id)), ...merge.toSave];
    await forgetDeleted([...ids]);
    syncSoon();
    go({ name: 'calendar' });
    return tell('Done', `Added: ${merge.added}. Updated: ${merge.updated}. Already there: ${merge.same}.` + skipped);
  } catch (e) {
    return tell('Not imported', 'The bookings could not be saved. Nothing was changed. Try again.');
  }
}

function pickBackupFile() {
  // No "accept" filter: iOS sometimes greys out .json files saved from WhatsApp.
  const input = h('input', { type: 'file', class: 'hidden', id: 'import-file' });
  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.remove();
    if (file) await importFile(file);
  });
  document.getElementById('import-file')?.remove();
  document.body.append(input);
  input.click();
}

function backupIsOld() {
  if (!state.bookings.length) return false;
  if (!state.meta.lastBackup) return true;
  return Date.now() - Date.parse(state.meta.lastBackup) > BACKUP_DAYS * 86400000;
}

// ---------------------------------------------------------------- navigation

/** iPhone Safari slides the page up while the keyboard is open and sometimes does not slide it back: the header and the tab
 *  bar then sit in the wrong place. With no field in use and the page visibly shifted, move the scroll off and on so that
 *  Safari recalculates (the position is kept). */
let straightenTimer = 0;
function straightenSoon() {
  clearTimeout(straightenTimer);
  straightenTimer = setTimeout(() => {
    const vv = window.visualViewport;
    if (!vv || vv.scale > 1.01 || document.activeElement?.matches('input, textarea, select')) return;
    if (Math.abs(vv.offsetTop) < 2 && window.innerHeight - vv.height < 2) return;       // nothing is shifted
    const y = window.scrollY;
    window.scrollTo(0, 0);
    window.scrollTo(0, y);
  }, 120);
}

function go(screen) {
  document.activeElement?.blur?.();       // a field that disappears with the keyboard open leaves the page shifted on iPhone
  const from = state.screen.name;
  state.scrolls[from] = window.scrollY;
  state.screen = screen;
  render();
  // back from a page without tabs (a booking, a form) to a long page: where it was left
  const kept = screen.name === 'list' || (['funds', 'balance'].includes(screen.name) && !TABS.some(([name]) => name === from));
  window.scrollTo(0, kept ? state.scrolls[screen.name] || 0 : 0);
  straightenSoon();
}

const SCREENS = { list: listScreen, calendar: calendarScreen, charts: chartsScreen, detail: detailScreen, form: formScreen, backup: backupScreen,
  signin: signinScreen, ...ext.screens };
// The List has no tab any more (decision 85): its screen stays reachable only by code (tests), so it counts as a main screen.
const TABS = [['calendar', 'Calendar'], ['funds', 'Funds'], ['balance', 'S&P'], ['charts', 'Charts'], ...(ext.tabs || []), ['backup', 'Backup']];

function render() {
  // A device that never signed in shows only the sign-in. (Not when the database failed to open: show that problem.)
  if (!state.meta.account && !state.safeMode) state.screen = { name: 'signin' };
  const root = document.getElementById('app');
  const name = state.screen.name;
  const main = TABS.some(([tab]) => tab === name) || name === 'list';
  fill(root, SCREENS[name]());
  if (main) append(root, [['funds', 'balance'].includes(name) ? null : addButton(), tabBar()]);
  document.body.classList.toggle('with-tabs', main);
}

let refreshResults = null;              // redraws only the cards of the list

/** Draws again after news from another device, without disturbing what she is doing. */
function refresh() {
  const { name, id, from } = state.screen;
  if (name === 'form' || name === 'signin' || ext.formScreens?.includes(name)) return;
  if (name === 'detail' && !findBooking(id)) {
    go({ name: from || 'calendar' });
    toast('Deleted on another device');
  } else if (name === 'list' && document.activeElement?.matches('.search, select.filter')) {
    refreshResults();
  } else render();
}

const versionText = () => (state.version ? 'Version ' + state.version : '');

/** The version is in the top right corner of every screen. */
function header(title, back, action) {
  return h('header', { class: 'top' },
    back ? button('‹ Back', back, 'back') : null,
    h('h1', null, title),
    action,
    h('small', { class: 'top-version' }, versionText()));
}

function tabBar() {
  return h('nav', { class: 'tabs' }, TABS.map(([name, label]) => h('button', {
    type: 'button',
    class: 'tab tab-' + name + (state.screen.name === name ? ' active' : ''),
    onclick: () => go({ name }),
  }, h('span', { class: 'tab-icon', 'aria-hidden': 'true' }), label)));
}

function addButton() {
  return h('button', {
    type: 'button',
    class: 'fab',
    'aria-label': 'Add booking',
    onclick: () => openForm(null, state.screen.name === 'calendar' ? state.calDay : ''),
  }, '+');
}

// ---------------------------------------------------------------- shared pieces

const serviceClass = (service) => 'svc-' + (SERVICES.includes(service) ? service.toLowerCase().replace(/\s/g, '-') : 'other');

function serviceTag(service) {
  return h('span', { class: 'tag ' + serviceClass(service) }, service);
}

function badge(b) {
  const status = moneyStatus(b);
  return status ? h('span', { class: 'badge ' + status.cls }, status.text) : null;
}

function guestsLabel(b) {
  const parts = [];
  if (b.adults) parts.push(count(b.adults, 'adult'));
  if (b.kids) parts.push(count(b.kids, 'kid'));
  if (b.guestsText) parts.push(/^\d+$/.test(b.guestsText) ? count(Number(b.guestsText), 'guest') : b.guestsText);
  return parts.join(' · ');
}

function card(b) {
  return h('button', {
    type: 'button',
    class: 'card' + (isPast(b) ? ' past' : '') + (isCancelled(b) ? ' cancelled' : ''),
    onclick: () => go({ name: 'detail', id: b.id, from: state.screen.name }),
  },
  h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, rangeLabel(b)),
    h('span', { class: 'tag-pair' }, isCancelled(b) ? h('span', { class: 'tag cancelled-tag' }, 'Cancelled') : null, serviceTag(b.service))),
  h('span', { class: 'card-row' }, h('span', { class: 'card-name' }, b.clientName || '(no name)'), ext.cardTop?.(b)),
  h('span', { class: 'card-row' }, h('span', { class: 'card-guests' }, guestsLabel(b)), ext.cardBadges ? ext.cardBadges(b) : badge(b)));
}

// ---------------------------------------------------------------- costs to pay back to who paid first (boxes and history, Funds tab)
// Big costs that are paid first and paid back little by little from the villa's fund. The data lives in ext.js; these are the
// pieces it draws with: { id, date, amount, paidBack, note }.

const extraLeft = (x) => Math.max(0, x.amount - x.paidBack);

/** Total, paid back and still to pay back, of a list. */
function extraSums(list) {
  const amount = list.reduce((n, x) => n + x.amount, 0);
  const paidBack = list.reduce((n, x) => n + Math.min(x.paidBack, x.amount), 0);
  return { amount, paidBack, left: amount - paidBack };
}

/** The three figures of one cost or of many. */
function extraFigures({ amount, paidBack, left }) {
  return h('div', { class: 'totals' },
    tile('Total', chartMoney(amount)), tile('Paid back', chartMoney(paidBack)),
    h('span', { class: left > 0 ? 'owed' : 'settled' }, h('small', null, 'Still to pay back'), h('b', null, chartMoney(left))));
}

/** A box like a booking box. `onTap` opens it to change it. */
function extraBox(x, onTap) {
  const filled = h('i');
  filled.style.width = Math.round(Math.min(x.paidBack, x.amount) / x.amount * 100) + '%';     // not a style="" attribute: the page's security policy refuses those
  const parts = [
    h('span', { class: 'card-row' }, h('span', { class: 'card-date' }, x.note || 'Extra cost'),
      h('span', { class: 'tag' }, dayLabel(x.date, true))),
    extraFigures(extraSums([x])),
    h('span', { class: 'extra-bar', 'aria-hidden': 'true' }, filled)];
  const cls = 'card extra' + (extraLeft(x) ? '' : ' past');
  return onTap ? h('button', { type: 'button', class: cls, onclick: onTap }, parts) : h('div', { class: cls }, parts);
}

/** Boxes of a list: what is still to pay back first, then the settled ones; newest first. */
function extraBoxes(list, onTap) {
  const order = [...list].sort((a, b) => (extraLeft(b) > 0) - (extraLeft(a) > 0) || b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  return order.length ? order.map((x) => extraBox(x, onTap && (() => onTap(x)))) : h('p', { class: 'muted' }, 'Nothing here yet.');
}

/** Open costs (something still to pay back) and settled ones (history). */
const extrasOpen = (list) => list.filter((x) => extraLeft(x) > 0);
const extrasSettled = (list) => list.filter((x) => extraLeft(x) === 0);

/** The history of settled costs: small quiet lines, newest first. `onTap` opens one. */
function extraHistoryLines(list, onTap) {
  const order = [...list].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  return order.map((x) => {
    const parts = [h('span', { class: 'hist-what' }, x.note || 'Extra cost', h('small', null, dayLabel(x.date, true) + (x.by ? ' · ' + x.by : ''))), h('b', null, chartMoney(x.amount))];
    return onTap ? h('button', { type: 'button', class: 'hist-line', onclick: () => onTap(x) }, parts) : h('div', { class: 'hist-line' }, parts);
  });
}

/** What the main page shows: a summary and the boxes of the open costs. */
function extraOpenList(list, onTap) {
  const open = extrasOpen(list);
  return [open.length > 1 ? extraFigures(extraSums(open)) : null,
    open.length ? extraBoxes(open, onTap) : h('p', { class: 'muted' }, 'Nothing to pay back.')];
}

/** The button to the history: only when something is in the history. */
function extraHistoryButton(list, openHistory) {
  const settled = extrasSettled(list);
  return settled.length ? button(`History (${settled.length} paid back)`, openHistory, 'secondary') : null;
}

/** The history page: tap a line for its details. */
function extraHistoryPage(list, onTap, back) {
  const settled = extrasSettled(list);
  return [header('History', back), h('main', null,
    h('p', { class: 'muted' }, 'Costs that are fully paid back.'),
    h('div', { class: 'totals' }, tile('Total paid back', chartMoney(settled.reduce((n, x) => n + x.amount, 0))), tile('Costs', String(settled.length))),
    settled.length ? extraHistoryLines(settled, onTap) : h('p', { class: 'muted' }, 'Nothing here yet.'))];
}

// ---------------------------------------------------------------- list screen

function matchesFilters(b) {
  const f = state.filters;
  if (f.moneyDue && !dueOf(b)) return false;
  if (f.service && b.service !== f.service) return false;
  if (f.paidTo && b.paidTo !== f.paidTo) return false;
  const q = f.search.trim().toLowerCase();
  if (!q) return true;
  const digits = q.replace(/\D/g, '');
  if (digits.length >= 3 && /^[\d\s+]+$/.test(q) && telNumber(b.phone).includes(digits)) return true;
  return [b.clientName, b.phone, b.notes, b.service].join('\n').toLowerCase().includes(q);
}

function monthTotals(list) {
  const sum = (get) => list.reduce((total, b) => total + (get(b) || 0), 0);
  const cell = (label, n) => h('span', null, h('small', null, label), h('b', null, shortMoney(n)));
  return h('div', { class: 'totals' },
    cell('Price', sum(priceOf)),
    cell('Advance', sum((b) => b.advance)),
    cell('Remaining', sum(dueOf)));
}

/** Cards grouped by month. `all` = the bookings the month totals are made of (`past` = newest first). */
function monthGroups(list, all = list, past = false) {
  const months = unique(list.map((b) => b.startDate.slice(0, 7))).sort();
  if (past) months.reverse();
  return months.map((month) => {
    return h('section', { class: 'month' },
      h('h2', null, monthName(month)),
      monthTotals(all.filter((b) => b.startDate.startsWith(month))),
      list.filter((b) => b.startDate.startsWith(month))
        .sort((a, b) => (past ? b.startDate.localeCompare(a.startDate) : a.startDate.localeCompare(b.startDate))).map(card));
  });
}

function listResults() {
  const f = state.filters;
  if (!state.bookings.length) {
    return h('div', { class: 'empty' },
      h('p', null, 'No bookings yet.'),
      h('p', null, 'Tap + to add one.'),
      button('Import backup', pickBackupFile, 'secondary'));
  }
  const all = state.bookings.filter(matchesFilters).sort(byDate);
  const coming = all.filter((b) => !isPast(b));
  const past = all.filter(isPast).reverse();
  const both = f.moneyDue || f.search.trim() !== '';
  // A month total covers the whole month, except in "Money due": there it covers its section (old debts apart).
  const section = (title, list, newestFirst = false) => (list.length
    ? [title ? h('h3', { class: 'part' }, title) : null, monthGroups(list, f.moneyDue ? list : all, newestFirst)] : null);
  let parts;
  if (f.moneyDue) parts = [section('Past – not paid yet', past), section(past.length ? 'Coming up' : '', coming)];
  else if (both) parts = [section('', coming), section('Past', past)];
  else parts = [section('', f.past ? past : coming, f.past)];
  if (parts.flat(Infinity).some(Boolean)) return parts;
  let text = 'Nothing found.';
  if (!both && !f.service && !f.paidTo) text = f.past ? 'No past bookings.' : 'No upcoming bookings.';
  else if (f.moneyDue) text = 'No money due.';
  else if (!both) text = f.past ? 'Nothing in the past.' : 'Nothing coming up. Look in Past.';
  return h('div', { class: 'empty' }, h('p', null, text));
}

function banners() {
  return [
    state.safeMode ? h('div', { class: 'banner warn' },
      'There is a problem opening your bookings. Close the app completely and open it again.') : null,
    syncBanner(),
    ext.banners?.(),
    ext.backupReminder !== false && backupIsOld() ? h('div', { class: 'banner' },
      h('span', null, state.meta.lastBackup ? 'No backup for over 30 days.' : 'No backup yet.'),
      button('Backup now', exportBackup, 'small')) : null,
  ];
}

function filterSelect(label, key, options) {
  return h('select', {
    class: 'filter' + (state.filters[key] ? ' active' : ''),
    'aria-label': label,
    value: state.filters[key],
    onchange: (e) => { state.filters[key] = e.target.value; render(); },
  },
  h('option', { value: '' }, label + ': all'),
  options.map((o) => h('option', { value: o }, o)));
}

function listScreen() {
  const f = state.filters;
  const results = h('div', { id: 'results' });
  const segment = h('div', { class: 'segment' });
  const update = () => {
    fill(results, listResults());
    segment.hidden = f.moneyDue || f.search.trim() !== '' || !state.bookings.length;
  };
  const pastCount = state.bookings.filter(isPast).length;
  append(segment, [
    button('Upcoming', () => { f.past = false; render(); }, f.past ? '' : 'active'),
    button(`Past (${pastCount})`, () => { f.past = true; render(); }, f.past ? 'active' : ''),
  ]);
  const search = h('input', {
    type: 'search',
    class: 'search',
    placeholder: 'Search name, phone, notes',
    'aria-label': 'Search',
    autocomplete: 'off',
    value: f.search,
    oninput: (e) => { f.search = e.target.value; update(); },
  });
  const allOn = !f.moneyDue && !f.service && !f.paidTo;
  const filters = h('div', { class: 'filters' },
    button('All', () => { Object.assign(f, { moneyDue: false, service: '', paidTo: '', search: '' }); render(); },
      'filter' + (allOn ? ' active' : '')),
    button('Money due', () => { f.moneyDue = !f.moneyDue; render(); }, 'filter' + (f.moneyDue ? ' active' : '')),
    filterSelect('Service', 'service', serviceOptions()),
    filterSelect('Paid to', 'paidTo', nameOptions()));
  refreshResults = update;
  update();
  const pdf = state.bookings.length ? button('Share PDF', sharePDF, 'top-action') : null;
  return [header(ext.title || "Shubby's Villa", null, pdf), h('main', null, banners(), search, filters, segment, results)];
}

// ---------------------------------------------------------------- calendar screen

/** What is booked on a day. Cancelled bookings keep their place in the calendar but do not occupy the day. */
const bookingsOn = (day) => state.bookings.filter((b) => !isCancelled(b) && b.startDate <= day && day <= endOf(b)).sort(byDate);
/** Cancelled ones too on the day they would have left, where their grey line ends. */
const cancelledOn = (day) => state.bookings.filter((b) => isCancelled(b) && b.startDate <= day && day <= (isStay(b) ? leaveDay(b) : endOf(b))).sort(byDate);

const leavingOn = (day) => state.bookings.filter((b) => !isCancelled(b) && isStay(b) && leaveDay(b) === day).sort(byDate);

/** Every stay with the row of its line. It keeps the row, and may share it with one that leaves the day it arrives. */
function stayRows() {
  const leaves = [];                    // per row: when its last stay leaves
  return state.bookings.filter(isStay).sort(byDate).map((b) => {
    let row = leaves.findIndex((day) => day <= b.startDate);
    if (row < 0) row = leaves.length;
    leaves[row] = leaveDay(b);
    return { b, row: Math.min(row, STAY_ROWS - 1) };
  });
}

/** Nothing left to do for a booking (decisions 93, 97): it is fully paid and all its expenses are in. Solid in the calendar, else dashed. */
const isDone = (b) => dueOf(b) === 0 && (!ext.expensesIn || ext.expensesIn(b));

/** The pieces of stay lines of one day: from the middle of the arrival day to the middle of the leaving day. */
function stayLines(day, stays) {
  return stays.filter(({ b }) => b.startDate <= day && day <= leaveDay(b)).map(({ b, row }) => {
    let part = 'through';
    if (day === b.startDate) part = 'from';
    else if (day === leaveDay(b)) part = 'to';
    return h('i', { class: `stay ${part} row${row}${b.service === 'Airbnb' ? ' airbnb' : ''}${isCancelled(b) ? ' cancelled' : ''}${isDone(b) ? '' : ' open'}`, 'data-id': b.id });
  });
}

function calendarCell(day, stays) {
  const list = bookingsOn(day);
  const leaving = leavingOn(day).length;
  // one circle for the day bookings of the day: dashed until all are done; grey when there are only cancelled ones
  const active = list.filter((b) => !isStay(b));
  const ones = active.length ? active : cancelledOn(day).filter((b) => !isStay(b));
  const circle = ones.length ? 'day-one' + (active.length ? '' : ' cancelled') + (ones.every(isDone) ? '' : ' open') : null;
  const cls = ['day', list.length ? 'booked' : '', day === state.today ? 'today' : '',
    day === state.calDay ? 'selected' : ''].filter(Boolean).join(' ');
  return h('button', {
    type: 'button',
    class: cls,
    'data-day': day,
    'aria-label': `${dayLabel(day, true)}, ${list.length ? count(list.length, 'booking') : 'free'}`
      + (leaving ? `, ${leaving} leaving` : '') + (list.every(isDone) ? '' : ', money or expenses missing'),
    onclick: () => { state.calDay = day; render(); },
  },
  h('span', { class: circle }, String(Number(day.slice(8)))),
  stayLines(day, stays));
}

function legend() {
  const item = (cls, label) => h('span', null, h('i', { class: cls, 'aria-hidden': 'true' }), label);
  return [h('div', { class: 'legend' },
    item('key-dot', 'Day booking'), item('key-stay', 'Sleep-over'), item('key-stay airbnb', 'Airbnb'),
    state.bookings.some(isCancelled) ? item('key-stay cancelled', 'Cancelled') : null),
  h('p', { class: 'legend-note' }, 'Solid: paid and expenses written. Dashed: something is missing.')];
}

/** Under the calendar: who leaves on the chosen day, then what is booked on it. */
function dayBookings(day) {
  const list = bookingsOn(day);
  const leaving = leavingOn(day);
  const cancelled = cancelledOn(day);
  const note = (text) => h('p', { class: 'day-note' }, text);
  return [
    h('h3', { class: 'part' }, dayLabel(day, true)),
    leaving.length ? [note('Leaving this day'), leaving.map(card)] : null,
    list.length ? [leaving.length ? note('Booked this day') : null, list.map(card)] : h('div', { class: 'empty' },
      h('p', null, leaving.length ? 'Free for a new booking.' : 'Free day.'),
      button('Add booking on this day', () => openForm(null, day), 'secondary')),
    cancelled.length ? [note('Cancelled'), cancelled.map(card)] : null,
  ];
}

function showMonth(month) {
  state.calMonth = month;
  state.calDay = month === state.today.slice(0, 7) ? state.today : month + '-01';
  render();
}

function calendarScreen() {
  const month = state.calMonth;
  const first = month + '-01';
  const blanks = (toUTC(first).getUTCDay() + 6) % 7;              // the week starts on Monday
  const length = Number(addDays(addMonths(month, 1) + '-01', -1).slice(8));
  const cells = [];
  for (let i = 0; i < blanks; i++) cells.push(h('span'));
  const stays = stayRows();
  for (let i = 0; i < length; i++) cells.push(calendarCell(addDays(first, i), stays));
  return [header('Calendar'), h('main', null,
    banners(),
    h('div', { class: 'cal-head' },
      button('‹', () => showMonth(addMonths(month, -1)), 'round', { 'aria-label': 'Previous month' }),
      h('h2', null, monthName(month)),
      button('›', () => showMonth(addMonths(month, 1)), 'round', { 'aria-label': 'Next month' })),
    ext.calTop?.(month),
    h('div', { class: 'cal-grid' },
      ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => h('span', { class: 'weekday' }, d)),
      cells),
    legend(),
    month === state.today.slice(0, 7) ? null : button('Go to today', () => showMonth(state.today.slice(0, 7)), 'quiet'),
    state.bookings.length ? null : h('div', { class: 'empty' }, h('p', null, 'No bookings yet.'),
      button('Import backup', pickBackupFile, 'secondary')),
    dayBookings(state.calDay))];
}

// ---------------------------------------------------------------- charts screen
// Money and nights of a stay are shared between calendar months by the days (nights) that fall in each month.

const SVG_NS = 'http://www.w3.org/2000/svg';

// Words in the notes that count as an "extra" (docs/APP_SPEC.md). Lower case; add a line to count a new one.
const EXTRAS = [
  ['Picnic', /picnic/],
  ['Decoration', /\bdeco|\bdecor|mapambo/],
  ['Honeymoon', /honeymoon/],
  ['Cake', /\bcake|\bkeki\b/],
  ['Photos', /\bphoto|\bpicha\b/],
  ['Music / DJ', /\bdj\b|music|muziki/],
  ['BBQ', /\bbbq|barbecue|nyama choma/],
];

const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
const shortMonth = (m) => MONTHS[Number(m.slice(5, 7)) - 1].slice(0, 3);
const shortMonthYear = (m) => `${shortMonth(m)} ${m.slice(0, 4)}`;
const monthLength = (m) => daysBetween(m + '-01', addMonths(m, 1) + '-01');

/** 1.2M, 180K, 950, -28K. Whole numbers of thousands or one decimal: easy to read on a chart. */
function chartMoney(n) {
  const v = Math.round(Math.abs(n));
  const sign = n < 0 && v > 0 ? '-' : '';
  if (v >= 1000000) return sign + String(Math.round(v / 100000) / 10) + 'M';
  if (v >= 1000) return sign + String(Math.round(v / 100) / 10) + 'K';
  return sign + String(v);
}

/** The pieces of a booking inside the months first..last: [{ month, days, from, to }]. */
function monthShares(b, first, last) {
  const shares = [];
  const end = endOf(b);
  const from = b.startDate.slice(0, 7) > first ? b.startDate.slice(0, 7) : first;
  const to = end.slice(0, 7) < last ? end.slice(0, 7) : last;
  for (let month = from; month <= to; month = addMonths(month, 1)) {
    const a = b.startDate > month + '-01' ? b.startDate : month + '-01';
    const lastDay = addDays(addMonths(month, 1) + '-01', -1);
    const z = end < lastDay ? end : lastDay;
    shares.push({ month, days: daysBetween(a, z) + 1, from: a, to: z });
  }
  return shares;
}

/** First month of the view: 6 months = one month back, so she sees last month and the coming ones; year = January. */
const chartFirst = () => state.chartStart
  || (state.chartSpan === 12 ? state.today.slice(0, 4) + '-01' : addMonths(state.today.slice(0, 7), -1));

/** Everything the charts show for the months of the view. */
function chartStats(months) {
  const [first, last] = [months[0], months[months.length - 1]];
  const nowMonth = state.today.slice(0, 7);
  // Cancelled bookings: their advance counts as money (price and received), but they take no nights or days. They are counted
  // apart: `cancelled` = ids, `cancelDays` = days freed, `kept` = the advances, `lost` = the part of the price that is not paid.
  const rows = months.map((month) => ({ month, price: 0, received: 0, nights: new Set(), days: new Set(), bookings: 0,
    ids: new Set(), cancelled: new Set(), cancelDays: 0, kept: 0, lost: 0, length: monthLength(month), coming: month > nowMonth }));
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const services = new Map();
  const extras = new Map();
  const stays = [];                       // sleep-overs with a price: the average and the longest
  for (const b of state.bookings) {
    const shares = monthShares(b, first, last);
    if (!shares.length) continue;
    const cancelled = isCancelled(b);
    const price = priceOf(b);
    const paid = paidOf(b);
    const notPaid = cancelled && b.price > 0 ? Math.max(0, b.price - (b.advance || 0)) : 0;
    const part = shares.reduce((sum, s) => sum + s.days, 0) / dayCount(b);      // the part inside the view, 0..1
    for (const s of shares) {
      const row = byMonth.get(s.month);
      if (!row) continue;
      row.price += price * s.days / dayCount(b);
      row.received += paid * s.days / dayCount(b);
      if (cancelled) {
        row.cancelled.add(b.id);
        row.cancelDays += s.days;
        row.kept += paid * s.days / dayCount(b);
        row.lost += notPaid * s.days / dayCount(b);
        continue;
      }
      row.bookings++;
      row.ids.add(b.id);
      if (isStay(b)) for (let day = s.from; day <= s.to; day = addDays(day, 1)) row.nights.add(day);
      else row.days.add(b.startDate);
    }
    if (!cancelled && isStay(b) && price > 0) stays.push(b);
    const svc = services.get(b.service) || { service: b.service, bookings: 0, nights: 0, days: 0, price: 0 };
    if (!cancelled) svc.bookings++;
    svc.price += price * part;
    if (!cancelled && isStay(b)) svc.nights += Math.round(part * dayCount(b));
    else if (!cancelled) svc.days += 1;
    services.set(b.service, svc);
    const notes = cancelled ? '' : b.notes.toLowerCase();
    for (const [name, pattern] of EXTRAS) if (pattern.test(notes)) extras.set(name, (extras.get(name) || 0) + 1);
  }
  for (const r of rows) { r.price = Math.round(r.price); r.received = Math.round(r.received); r.kept = Math.round(r.kept); r.lost = Math.round(r.lost);
    r.due = r.price - r.received; }
  return { rows, stays, services: [...services.values()], 
    extras: [...extras].map(([name, n]) => ({ name, n })) };
}

/** 1, 2, 5 times a power of ten that is at least v: a tidy top for the axis. */
function niceMax(v, empty) {
  if (!(v > 0)) return empty;
  const pow = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * pow).find((m) => v <= m) || 10 * pow;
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

/** One column per month (tap it to choose the month). `parts(row)` = [[value, class], ...]: stacked from the bottom up,
 * or side by side when `grouped` (then values are written only on the chosen month, and only in the 6 month view).
 * `beside(row)` adds a second stack next to the first (the number written is the first one's). `note(row)` = {text, cls}
 * replaces the number written over a column. */
function barChart({ rows, max, fmt, parts, label, caption, grouped, beside, note }) {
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
    const bars = [];
    if (grouped) {
      const w = Math.min(slot * 0.4, 20);
      list.forEach(([value, cls], k) => {
        const x = cx - w * list.length / 2 + w * k;
        if (value <= 0) return;
        bars.push(svg('rect', { class: cls, x, y: y(value), width: w, height: Math.max(1, y(0) - y(value)) }));
        if (picked && rows.length <= 6) bars.push(valueText(x + w / 2, y(value), value));
      });
    } else {
      const stack = (items, x, width) => {
        let base = 0;
        for (const [value, cls] of items) {
          if (value > 0) bars.push(svg('rect', { class: cls, x, y: y(base + value), width,
            height: Math.max(1, y(base) - y(base + value)) }));
          base += value;
        }
        return base;
      };
      const w = beside ? Math.min(slot * 0.4, 20) : barW;
      const x = beside ? cx - w : cx - w / 2;
      const top = stack(list, x, w);
      const other = beside ? stack(beside(row), cx, w) : 0;
      if (rows.length <= 6 || picked) {
        const own = note && (top > 0 || other > 0) ? note(row) : null;
        if (own) bars.push(svg('text', { class: 'val ' + own.cls, x: cx, y: Math.max(y(top) - 5, 12), 'text-anchor': 'middle' }, own.text));
        else if (top > 0) bars.push(valueText(x + w / 2, y(top), top));
      }
    }
    const empty = ![...list, ...(beside ? beside(row) : [])].some(([value]) => value > 0);
    nodes.push(svg('g', {
      class: 'col' + (row.coming ? ' coming' : '') + (picked ? ' picked' : ''),
      role: 'button',
      tabindex: '0',
      'aria-label': label(row),
      onclick: () => { state.chartMonth = picked ? '' : row.month; redrawKeepingPlace(); },
    },
    picked ? svg('rect', { class: 'sel', x: cx - slot / 2 + 2, y: 2, width: slot - 4, height: H - 4, rx: 8 }) : null,
    svg('rect', { class: 'hit', x: cx - slot / 2, y: 0, width: slot, height: H }),
    empty ? svg('rect', { class: 'bar-zero', x: cx - barW / 2, y: y(0) - 2, width: barW, height: 2 }) : bars,
    svg('text', { class: 'month-name', x: cx, y: H - 9, 'text-anchor': 'middle' }, shortMonth(row.month))));
  });
  return svg('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': caption }, nodes);
}

function redrawKeepingPlace() {
  const top = window.scrollY;
  render();
  window.scrollTo(0, top);
}

/** A bar made of a track and a fill, `part` = 0..1. `before` (0..1) draws a thin marker: the earlier period. */
function hBar(part, cls = 'fill') {
  const width = part > 0 ? Math.max(2, Math.min(100, part * 100)) : 0;
  return svg('svg', { class: 'hbar', viewBox: '0 0 100 10', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    svg('rect', { class: 'track', width: 100, height: 10, rx: 1.4, ry: 5 }),
    width ? svg('rect', { class: cls, width, height: 10, rx: 1.4, ry: 5 }) : null);
}

/** Whole percentages of a list of numbers; they always add up to 100 (or are all 0). */
function percents(numbers) {
  const all = numbers.reduce((n, v) => n + v, 0);
  if (!all) return numbers.map(() => 0);
  const parts = numbers.map((v, i) => ({ i, exact: v / all * 100, whole: Math.floor(v / all * 100) }));
  const missing = 100 - parts.reduce((n, p) => n + p.whole, 0);
  [...parts].sort((a, b) => (b.exact - b.whole) - (a.exact - a.whole)).slice(0, missing).forEach((p) => { p.whole++; });
  return parts.map((p) => p.whole);
}

/** One circle: groups = [{ name, cls }], numbers = how many of each. */
function donut(groups, numbers, word) {
  const all = numbers.reduce((n, v) => n + v, 0);
  const whole = percents(numbers);
  const several = numbers.filter((v) => v > 0).length > 1;
  let from = 0;
  const slices = groups.map((g, i) => {
    if (!numbers[i]) return null;
    const exact = numbers[i] / all * 100;
    const length = Math.max(0.5, exact - (several ? 0.7 : 0));       // a small gap between two slices
    const slice = svg('circle', { class: 'slice ' + g.cls, cx: 21, cy: 21, r: 15.915, 'stroke-dasharray': `${length} ${100 - length}`, 'stroke-dashoffset': 25 - from });
    from += exact;
    return slice;
  });
  return svg('svg', { class: 'donut', viewBox: '0 0 42 42', role: 'img',
    'aria-label': groups.map((g, i) => (numbers[i] ? `${g.name} ${whole[i]}%` : '')).filter(Boolean).join(', ') || 'Nothing' },
  svg('circle', { class: 'slice-none', cx: 21, cy: 21, r: 15.915 }), slices,
  svg('text', { class: 'donut-n', x: 21, y: 22, 'text-anchor': 'middle' }, String(all)),
  svg('text', { class: 'donut-word', x: 21, y: 26.5, 'text-anchor': 'middle' }, word + (all === 1 ? '' : 's')));
}

/** Two circles side by side, the month chosen with the arrows and everything, with one key for both.
 *  groups = [{ name, cls, month, all }]; key = the state field of the month; more = extra lines of the key [name, month, all]. */
function twoDonuts(groups, word, { key, month, first, last, more = [] }) {
  const move = (n) => { state[key] = addMonths(month, n); redrawKeepingPlace(); };
  const [inMonth, inAll] = [groups.map((g) => g.month), groups.map((g) => g.all)];
  const [monthShare, allShare] = [percents(inMonth), percents(inAll)];
  const row = (cls, name, a, b) => h('div', null, cls ? h('i', { class: cls, 'aria-hidden': 'true' }) : null, h('span', null, name), h('b', null, a), h('b', null, b));
  return [
    h('div', { class: 'cal-head' },
      button('‹', () => move(-1), 'round', { 'aria-label': 'Earlier month', disabled: month <= first }),
      h('h2', null, monthName(month)),
      button('›', () => move(1), 'round', { 'aria-label': 'Later month', disabled: month >= last })),
    h('div', { class: 'donut-row' },
      h('figure', null, donut(groups, inMonth, word), h('figcaption', null, shortMonthYear(month))),
      h('figure', null, donut(groups, inAll, word), h('figcaption', null, 'Overall'))),
    h('div', { class: 'donut-key' },
      h('div', { class: 'donut-top' }, h('span'), h('b', null, shortMonth(month)), h('b', null, 'Overall')),
      groups.map((g, i) => row(g.cls, g.name, g.month ? monthShare[i] + '%' : '–', allShare[i] + '%')),
      more.map((m) => row('', ...m)))];
}

/** Rows with a bar: [{ label, value, text, sub }], the longest bar belongs to the biggest value. */
function barRows(list) {
  const top = Math.max(0, ...list.map((r) => r.value));
  return list.map((r) => h('div', { class: 'hrow' },
    h('div', { class: 'hrow-top' }, r.label, h('b', null, r.text)),
    hBar(top ? r.value / top : 0),
    r.sub ? h('small', null, r.sub) : null));
}

const tile = (label, text) => h('span', null, h('small', null, label), h('b', null, text));

function chartCard(title, note, ...content) {
  return h('section', { class: 'chart-card' }, h('h2', null, title), note ? h('p', { class: 'chart-note' }, note) : null, content);
}

/** Every month from the first booking to the last, with its numbers (the whole business). */
function allTime() {
  const firstMonth = state.bookings.map((b) => b.startDate).reduce((x, y) => (x < y ? x : y)).slice(0, 7);
  const lastMonth = state.bookings.map((b) => endOf(b)).reduce((x, y) => (x > y ? x : y)).slice(0, 7);
  const months = [];
  for (let m = firstMonth; m <= lastMonth && months.length < 240; m = addMonths(m, 1)) months.push(m);
  return { firstMonth, all: chartStats(months) };
}

/** The whole business since the first booking, whatever month or period is chosen above. */
function overallCard(everything) {
  const { firstMonth, all } = everything;
  const sum = (key) => all.rows.reduce((n, r) => n + r[key], 0);
  const withInput = all.rows.filter((r) => r.bookings > 0 || r.cancelled.size > 0);
  const best = all.rows.reduce((top, r) => (!top || r.price > top.price ? r : top), null);
  const days = all.rows.reduce((n, r) => n + r.days.size, 0);
  const perMonth = withInput.length ? sum('price') / withInput.length : 0;
  return chartCard('Overall', `Everything since ${shortMonthYear(firstMonth)}, whatever month or period is chosen above.`,
    h('div', { class: 'totals' }, tile('Bookings', String(state.bookings.filter((b) => !isCancelled(b)).length)),
      tile('Sleep-over nights', String(all.rows.reduce((n, r) => n + r.nights.size, 0))), tile('Day bookings', count(days, 'day'))),
    h('div', { class: 'totals' }, tile('Booked', chartMoney(sum('price'))), tile('Received', chartMoney(sum('received'))),
      tile('Still due', chartMoney(sum('due')))),
    h('div', { class: 'totals' }, tile('Per month', chartMoney(perMonth)),
      tile('Best month', best && best.price ? `${shortMonth(best.month)} ${chartMoney(best.price)}` : '–'),
      tile('Months', String(withInput.length))),
    ext.overall?.({ received: sum('received') }));
}

function chartsScreen() {
  const head = header('Charts');
  if (!state.bookings.length) {
    return [head, h('main', null, h('div', { class: 'empty' },
      h('p', null, 'No bookings yet.'), h('p', null, 'Charts appear when you add bookings.')))];
  }
  const nowMonth = state.today.slice(0, 7);
  const everything = allTime();
  // 6 months: always six, but only months with a booking. They end at the last such month up to 3 months from now, and the
  // arrows move through the months with bookings. Year: the calendar year, 12 months.
  const active = everything.all.rows.filter((r) => r.bookings > 0 || r.cancelled.size > 0).map((r) => r.month);
  let first;
  let months;
  let startIdx = 0;
  if (state.chartSpan === 12) {
    first = chartFirst();
    months = Array.from({ length: 12 }, (_, i) => addMonths(first, i));
  } else {
    const near = active.filter((m) => m <= addMonths(nowMonth, 3));
    const anchor = near.length ? active.indexOf(near[near.length - 1]) : Math.min(5, active.length - 1);
    const end = Math.min(Math.max(anchor + state.chartShift, Math.min(5, active.length - 1)), active.length - 1);
    state.chartShift = end - anchor;
    startIdx = Math.max(0, end - 5);
    months = active.slice(startIdx, end + 1);
    first = months[0];
  }
  if (state.chartMonth === null) state.chartMonth = months.includes(nowMonth) ? nowMonth : '';
  if (!months.includes(state.chartMonth)) state.chartMonth = '';
  const stats = chartStats(months);
  const chosen = stats.rows.find((r) => r.month === state.chartMonth);
  const rows = chosen ? [chosen] : stats.rows;
  const sum = (key) => rows.reduce((n, r) => n + r[key], 0);
  const nights = rows.reduce((n, r) => n + r.nights.size, 0);
  const dayBookings = rows.reduce((n, r) => n + r.days.size, 0);
  const total = rows.reduce((n, r) => n + r.length, 0);
  const lastShown = months[months.length - 1];
  const range = state.chartSpan === 12 ? first.slice(0, 4)
    : (first === lastShown ? shortMonthYear(first) : `${shortMonthYear(first)} – ${shortMonthYear(lastShown)}`);
  const span = chosen ? monthName(chosen.month) : range;
  const setSpan = (n) => { state.chartSpan = n; state.chartStart = ''; state.chartShift = 0; state.chartMonth = null; render(); };
  const move = (n) => {
    if (state.chartSpan === 12) state.chartStart = addMonths(first, n); else state.chartShift += n;
    state.chartMonth = null;
    render();
  };
  const moved = state.chartSpan === 12 ? state.chartStart : state.chartShift !== 0;
  const atStart = state.chartSpan === 6 && startIdx === 0;
  const atEnd = state.chartSpan === 6 && startIdx + months.length >= active.length;

  const side = ext.moneySide?.();               // { name, cls, of(row) }: a second bar next to each month's money
  const moneyChart = barChart({
    rows: stats.rows,
    max: niceMax(Math.max(0, ...stats.rows.map((r) => Math.max(r.price, side ? side.of(r) : 0))), 100000),
    fmt: chartMoney,
    parts: (r) => [[r.received, 'bar-paid'], [r.due, 'bar-due']],
    beside: side && ((r) => [[side.of(r), side.cls]]),
    label: (r) => `${monthName(r.month)}: booked ${fullMoney(r.price)}, received ${fullMoney(r.received)}, due ${fullMoney(r.due)}`
      + (side ? `, ${side.name.toLowerCase()} ${fullMoney(side.of(r))}` : ''),
    caption: 'Money per month',
  });
  // Occupancy: ONE bar per month, never above 100%: each day counts once, as a sleep-over night only, a day booking only, or both.
  const occupancy = (r) => {
    const both = [...r.days].filter((day) => r.nights.has(day)).length;
    return { nightsOnly: r.nights.size - both, both, daysOnly: r.days.size - both };
  };
  const nightsChart = barChart({
    rows: stats.rows,
    max: Math.min(1, niceMax(Math.max(0, ...stats.rows.map((r) => new Set([...r.nights, ...r.days]).size / r.length)), 1)),
    fmt: (v) => Math.round(v * 100) + '%',
    parts: (r) => {
      const o = occupancy(r);
      return [[o.nightsOnly / r.length, 'bar-nights'], [o.both / r.length, 'bar-both'], [o.daysOnly / r.length, 'bar-days']];
    },
    label: (r) => {
      const o = occupancy(r);
      return `${monthName(r.month)}, ${r.length} days: ${count(o.nightsOnly, 'night')} with only a sleep-over, `
        + `${count(o.daysOnly, 'day')} with only a day booking, ${count(o.both, 'day')} with both`;
    },
    caption: 'Occupancy per month',
  });
  // Cancellations: one box with the bookings, the days freed and the money, for the chosen month or the whole view.
  const cancelledIds = new Set(rows.flatMap((r) => [...r.cancelled]));
  const keptIds = new Set(rows.flatMap((r) => [...r.ids]));
  const cancelTop = Math.max(2, Math.ceil(Math.max(0, ...stats.rows.map((r) => r.cancelDays)) / 2) * 2);
  const cancelChart = barChart({
    rows: stats.rows,
    max: cancelTop,
    fmt: (v) => String(Math.round(v)),
    parts: (r) => [[r.cancelDays, 'bar-cancel']],
    label: (r) => `${monthName(r.month)}: ${count(r.cancelled.size, 'booking')} cancelled, ${count(r.cancelDays, 'day')} freed, `
      + `${fullMoney(r.kept)} kept, ${fullMoney(r.lost)} lost`,
    caption: 'Days cancelled per month',
  });
  const key = (cls, text) => h('span', null, h('i', { class: 'key-box ' + cls, 'aria-hidden': 'true' }), text);
  const hint = h('p', { class: 'chart-note' }, 'Tap a month to see its numbers. Lighter bars are months still to come.'
    + (state.chartSpan === 6 ? ' Only months with bookings are shown.' : ''));

  // Services and Length of a sleep-over: each has its own month (arrows) next to everything since the first booking.
  const monthRange = { first: active[0] < nowMonth ? active[0] : nowMonth, last: active[active.length - 1] > nowMonth ? active[active.length - 1] : nowMonth };
  const svcMonth = state.svcMonth || nowMonth;
  const svcNow = new Map(chartStats([svcMonth]).services.map((s) => [s.service, s.bookings]));
  let own = 0;                                             // services she typed herself take the spare colours in turn
  const svcGroups = everything.all.services.filter((s) => s.bookings > 0).sort((a, b) => b.bookings - a.bookings || a.service.localeCompare(b.service))
    .map((s) => ({ name: s.service, cls: SERVICES.includes(s.service) ? serviceClass(s.service) : 'svc-own' + own++ % 4, month: svcNow.get(s.service) || 0, all: s.bookings }));
  // Length: bookings with a price that touch the month, counted with their whole length.
  const stayMonth = state.stayMonth || nowMonth;
  const nightsIn = (stays) => stays.map(dayCount);
  const [lengthNow, lengthAll] = [nightsIn(chartStats([stayMonth]).stays), nightsIn(everything.all.stays)];
  const stayGroups = [1, 2, 3, 4, 5].map((n) => {
    const fits = (x) => (n === 5 ? x >= 5 : x === n);
    return { name: n === 5 ? '5 nights or more' : count(n, 'night'), cls: 'len' + n, month: lengthNow.filter(fits).length, all: lengthAll.filter(fits).length };
  }).filter((g) => g.all);
  const average = (list) => (list.length ? String(Math.round(list.reduce((n, x) => n + x, 0) / list.length * 10) / 10) : '–');
  const longest = (list) => (list.length ? String(Math.max(...list)) : '–');
  const extras = [...stats.extras].sort((a, b) => b.n - a.n).map((e) => ({
    label: h('span', { class: 'hrow-name' }, e.name), value: e.n, text: count(e.n, 'booking') }));
  const none = (text) => h('p', { class: 'chart-note' }, text);

  return [head, h('main', { class: 'charts' },
    h('div', { class: 'segment' },
      button('6 months', () => setSpan(6), state.chartSpan === 6 ? 'active' : ''),
      button('Year', () => setSpan(12), state.chartSpan === 12 ? 'active' : '')),
    h('div', { class: 'cal-head' },
      button('‹', () => move(-state.chartSpan), 'round', { 'aria-label': 'Earlier months', disabled: atStart }),
      h('h2', null, range),
      button('›', () => move(state.chartSpan), 'round', { 'aria-label': 'Later months', disabled: atEnd })),
    moved ? button('Go to now', () => { state.chartStart = ''; state.chartShift = 0; state.chartMonth = null; render(); }, 'quiet') : null,

    chartCard('Money', 'TZS per month. With no advance written, everything counts as still due.',
      moneyChart,
      h('div', { class: 'legend' }, key('bar-paid', 'Received'), key('bar-due', 'Still due'), side ? key(side.cls, side.name) : null),
      h('p', { class: 'part' }, span),
      h('div', { class: 'totals' }, tile('Booked', chartMoney(sum('price'))), tile('Received', chartMoney(sum('received'))),
        tile('Still due', chartMoney(sum('due'))),
        side ? tile(side.name, chartMoney(rows.reduce((n, r) => n + side.of(r), 0))) : null),
      hint),

    ext.charts?.({ months, stats, chosen, span, key }),

    chartCard('Occupancy', 'Share of each month that was booked: nights with guests sleeping over, days with a day booking, and days with both.',
      nightsChart,
      h('div', { class: 'legend' }, key('bar-nights', 'Sleep-over nights'), key('bar-both', 'Both'), key('bar-days', 'Day bookings')),
      h('p', { class: 'part' }, span),
      h('div', { class: 'totals' }, tile('Nights', `${nights} of ${total}`),
        tile('Day bookings', count(dayBookings, 'day')),
        tile('Bookings', String(keptIds.size)))),

    chartCard('Cancellations', 'Days that were booked and then cancelled. The advance is not refunded: it is the only money kept.',
      cancelledIds.size ? [
        cancelChart,
        h('div', { class: 'legend' }, key('bar-cancel', 'Days cancelled')),
        h('p', { class: 'part' }, span),
        h('div', { class: 'totals' }, tile('Bookings cancelled', String(cancelledIds.size)),
          tile('Days freed', String(sum('cancelDays'))),
          tile('Of all bookings', Math.round(cancelledIds.size / (cancelledIds.size + keptIds.size) * 100) + '%')),
        h('div', { class: 'totals' }, tile('Money kept', chartMoney(sum('kept'))), tile('Money lost', chartMoney(sum('lost')))),
        h('p', { class: 'chart-note' }, 'Kept = the advances. Lost = the rest of the price, which does not come in.')]
        : none('No cancellations in these months.')),

    chartCard('Services', 'Share of the bookings.',
      svcGroups.length ? twoDonuts(svcGroups, 'booking', { key: 'svcMonth', month: svcMonth, ...monthRange }) : none('Nothing booked yet.')),

    chartCard('Length of a sleep-over', 'Share of the sleep-overs with a price; blocked days are left out.',
      stayGroups.length ? twoDonuts(stayGroups, 'sleep-over', { key: 'stayMonth', month: stayMonth, ...monthRange,
        more: [['Average nights', average(lengthNow), average(lengthAll)], ['Longest', longest(lengthNow), longest(lengthAll)]] }) : none('No sleep-overs yet.')),

    chartCard('Extras', 'Counted from the words in the notes (picnic, deco, honeymoon, cake…).',
      extras.length ? barRows(extras) : none('No extras found in the notes of these months.')),

    overallCard(everything))];
}

// ---------------------------------------------------------------- detail screen

function row(label, value) {
  return value ? h('div', { class: 'row' }, h('dt', null, label), h('dd', null, value)) : null;
}

/** The button that changes what is written in a box, at the end of that box. */
const boxButton = (control) => (control ? h('div', { class: 'box-button' }, control) : null);

async function markPaid(b) {
  const who = await ask('Mark fully paid?', `${b.clientName}: the whole price, ${fullMoney(b.price)}, is paid. Who got the last ${fullMoney(dueOf(b))}?`,
    PAID_TO.map((name) => ({ label: showName(name) + ' got it', value: name, cls: 'primary' })));
  if (!who) return;
  const latest = findBooking(b.id);                    // it may have changed on another device meanwhile
  if (!latest) return;
  try {
    const before = latest.advance || 0;                // nothing paid before: this is the first and only payment
    const paid = before ? { restPaid: (latest.restPaid || 0) + dueOf(latest), restTo: who } : { paidTo: who };
    await saveBooking({ ...latest, ...paid, advance: latest.price, updatedAt: new Date().toISOString() });
    render();
    toast('Marked as paid');
  } catch (e) {
    await tell('Not saved', 'Could not save. Try again.');
  }
}

/** Cancelled: the advance is kept (nothing is refunded) and the dates become free. */
async function cancelBooking(b) {
  const kept = b.advance > 0 ? `The advance, ${fullMoney(b.advance)}, is kept and not refunded.` : 'No advance was paid, so nothing is kept.';
  const ok = await ask('Cancel this booking?', `${b.clientName}, ${rangeLabel(b, true)}. ${kept} The rest of the price no longer counts and the dates are free again.`,
    [{ label: 'Yes, cancel the booking', value: true, cls: 'danger' }], 'No, keep it');
  if (!ok) return;
  const latest = findBooking(b.id);                    // it may have changed on another device meanwhile
  if (!latest) return;
  try {
    await saveBooking({ ...latest, cancelled: true, updatedAt: new Date().toISOString() });
    render();
    toast('Booking cancelled');
  } catch (e) {
    await tell('Not saved', 'Could not save. Try again.');
  }
}

async function restoreBooking(b) {
  const clash = state.bookings.filter((x) => x.id !== b.id && !isCancelled(x) && overlaps(x, b)).sort(byDate);      // the dates were free meanwhile
  const ok = await ask('Restore this booking?', `${b.clientName}, ${rangeLabel(b, true)}. It counts again with its whole price.`
    + (clash.length ? ` Careful, already booked on these dates: ${clash.map((x) => `${x.clientName} (${rangeLabel(x)})`).join(', ')}.` : ''),
    [{ label: 'Yes, restore it', value: true, cls: 'primary' }], 'No');
  if (!ok) return;
  const latest = findBooking(b.id);
  if (!latest) return;
  try {
    await saveBooking({ ...latest, cancelled: false, updatedAt: new Date().toISOString() });
    render();
    toast('Booking restored');
  } catch (e) {
    await tell('Not saved', 'Could not save. Try again.');
  }
}

async function confirmDelete(b, back) {
  const note = ext.deleteNote?.(b) || '';
  const ok = await ask('Delete this booking?', `${b.clientName}, ${rangeLabel(b, true)}. It is deleted on all your devices.${note ? ' ' + note : ''} This cannot be undone.`,
    [{ label: 'Delete', value: true, cls: 'danger' }]);
  if (!ok) return;
  try {
    await deleteBooking(b.id);
    await ext.afterDelete?.(b.id);
    go({ name: back });
    toast('Deleted');
  } catch (e) {
    await tell('Not deleted', 'Could not delete. Try again.');
  }
}

function contactButtons(b) {
  if (!telNumber(b.phone)) return null;
  return h('div', { class: 'pair' },
    h('a', { class: 'btn primary', href: 'tel:' + telNumber(b.phone) }, 'Call'),
    h('a', {
      class: 'btn whatsapp', href: 'https://wa.me/' + whatsappNumber(b.phone), target: '_blank', rel: 'noopener noreferrer',
    }, 'WhatsApp'));
}

function detailScreen() {
  const b = findBooking(state.screen.id);
  const back = state.screen.from || 'calendar';
  const look = back === 'balance';                          // from S&P: only to look at (decision 100)
  if (!b) return [header('Booking', () => go({ name: back }))];
  const priced = b.price !== null;
  const advance = b.advance === null ? (priced ? fullMoney(0) : '') : fullMoney(b.advance - b.restPaid);   // nothing written = nothing paid
  return [header('Booking', () => go({ name: back })), h('main', { class: 'detail' },
    h('h2', { class: 'name' }, b.clientName || '(no name)'),
    h('div', { class: 'tags' }, isCancelled(b) ? h('span', { class: 'tag cancelled-tag' }, 'Cancelled') : null, serviceTag(b.service), badge(b)),
    h('p', { class: 'when' }, rangeLabel(b, true)),
    isStay(b) ? h('p', { class: 'nights' }, stayLabel(b)) : null,
    contactButtons(b),
    isCancelled(b) ? h('p', { class: 'cancel-note' }, b.advance > 0
      ? `Cancelled. The advance, ${fullMoney(b.advance)}, is kept and is all that counts for this booking.`
      : 'Cancelled. No advance was paid, so nothing counts for this booking.') : null,
    h('dl', null,
      row(isCancelled(b) ? 'Price (not counted)' : 'Price', priced ? fullMoney(b.price) : ''),
      row(isCancelled(b) ? 'Advance kept' : 'Advance', advance),
      row('Paid to', showName(b.paidTo)),
      b.restPaid ? row('Rest paid', fullMoney(b.restPaid)) : null,
      b.restPaid ? row('Rest paid to', showName(b.restTo)) : null,
      isCancelled(b) ? null : row('Remaining', priced ? fullMoney(dueOf(b)) : ''),
      row('Guests', guestsLabel(b)),
      row('Phone', b.phone),
      row('Notes', b.notes),
      look ? null : boxButton(button('Edit', () => openForm(b), 'secondary'))),
    ext.detail?.(b, look),
    look ? null : [dueOf(b) && !ext.hasSteps?.(b) ? button('Mark fully paid', () => markPaid(b), 'paid-btn') : null,
    isCancelled(b) ? button('Restore booking', () => restoreBooking(b), 'secondary')
      : button('Mark as cancelled', () => cancelBooking(b), 'secondary'),
    button('Delete', () => confirmDelete(b, back), 'danger-outline')])];
}

// ---------------------------------------------------------------- add / edit form

const str = (v) => (v === null || v === undefined ? '' : String(v));

function openForm(booking, day) {
  const b = booking || {};
  const values = {
    startDate: b.startDate || day || '',
    endDate: b.id && isStay(b) ? leaveDay(b) : '',         // in the form it is the check-out day
    service: str(b.service),
    newService: '',
    clientName: str(b.clientName),
    phone: str(b.phone),
    price: str(b.price),
    advance: str(b.restPaid ? b.advance - b.restPaid || '' : b.advance),
    paidTo: str(b.paidTo),
    newName: '',
    restPaid: b.restPaid ? String(b.restPaid) : '',
    restTo: str(b.restTo),
    newRestName: '',
    adults: b.adults || 0,
    kids: b.kids || 0,
    guestsText: str(b.guestsText),
    notes: str(b.notes),
  };
  state.draft = { id: b.id || null, values, original: JSON.stringify(values), back: state.screen };
  go({ name: 'form' });
}

async function closeForm() {
  const { values, original, back } = state.draft;
  if (JSON.stringify(values) !== original) {
    const leave = await ask('Leave without saving?', 'Your changes will be lost.',
      [{ label: 'Leave', value: true, cls: 'danger' }]);
    if (!leave) return;
  }
  state.draft = null;
  go(back);
}

function field(label, control, extra) {
  return h('div', { class: 'field' }, h('label', { for: control.id }, label), control, extra);
}

function textInput(key, attrs, onchange) {
  return h('input', {
    id: 'f-' + key,
    autocomplete: 'off',
    value: state.draft.values[key],
    oninput: (e) => { state.draft.values[key] = e.target.value; if (onchange) onchange(); },
    ...attrs,
  });
}

/** Dropdown with "add new": choosing it shows a text box. */
function choice(key, newKey, label, options, empty, newLabel) {
  const values = state.draft.values;
  const input = textInput(newKey, { type: 'text', placeholder: newLabel, 'aria-label': newLabel, autocapitalize: 'words' });
  input.hidden = values[key] !== NEW_OPTION;
  const select = h('select', {
    id: 'f-' + key,
    value: values[key],
    onchange: (e) => {
      values[key] = e.target.value;
      input.hidden = values[key] !== NEW_OPTION;
      if (!input.hidden) input.focus();
    },
  },
  h('option', { value: '' }, empty),
  unique([...options, values[key] === NEW_OPTION ? '' : values[key]]).map((o) => h('option', { value: o }, showName(o))),
  h('option', { value: NEW_OPTION }, newLabel));
  return field(label, select, input);
}

function moneyField(key, label, update) {
  const hint = h('div', { class: 'hint' });
  const input = textInput(key, { type: 'text', inputmode: 'numeric', placeholder: CURRENCY }, () => { show(); update(); });
  function show() {
    const n = parseMoney(state.draft.values[key]);
    if (n === null) return fill(hint);
    if (Number.isNaN(n)) return fill(hint, 'Numbers only, for example 180000');
    fill(hint, `${fullMoney(n)}`);
    if (n > 0 && n < 1000) {            // she writes "180K" on paper: offer the thousands
      append(hint, [button(`Use ${group(n * 1000)}`, () => {
        input.value = state.draft.values[key] = String(n * 1000);
        show();
        update();
      }, 'small')]);
    }
    return undefined;
  }
  show();
  return field(label, input, hint);
}

function stepper(key, label) {
  const values = state.draft.values;
  const out = h('output', { id: 'f-' + key }, String(values[key]));
  const change = (n) => { values[key] = Math.max(0, values[key] + n); out.textContent = values[key]; };
  return h('div', { class: 'stepper' },
    h('span', null, label),
    button('−', () => change(-1), 'round', { 'aria-label': 'Fewer ' + label.toLowerCase() }),
    out,
    button('+', () => change(1), 'round', { 'aria-label': 'More ' + label.toLowerCase() }));
}

function draftRange() {
  const { startDate, endDate } = state.draft.values;
  if (!isDate(startDate)) return null;
  return { startDate, ...nightsUntil(startDate, endDate) };
}

/** For a sleep-over: shows what the chosen dates mean, so the leaving day is not typed as end date. */
function stayHint() {
  const range = draftRange();
  const { service } = state.draft.values;
  if (!range || !isStay({ ...range, service })) return null;
  return h('p', { class: 'nights', id: 'stay-hint' }, stayLabel(range));
}

function overlapWarning() {
  const range = draftRange();
  if (!range || isCancelled(findBooking(state.draft.id) || {})) return null;          // cancelled dates are free again
  const clashes = state.bookings.filter((b) => b.id !== state.draft.id && !isCancelled(b) && overlaps(b, range)).sort(byDate);
  if (!clashes.length) return null;
  return h('div', { class: 'banner warn column' },
    h('b', null, 'Already booked on these dates:'),
    clashes.map((b) => h('span', null, `${rangeLabel(b)} · ${b.service} · ${b.clientName}`)),
    h('span', null, 'You can still save.'));
}

/** Returns {booking} or {errors: [[fieldKey, message]]}. */
function readDraft() {
  const v = state.draft.values;
  const errors = [];
  const service = cleanText(v.service === NEW_OPTION ? v.newService : v.service);
  const paidTo = cleanText(v.paidTo === NEW_OPTION ? v.newName : v.paidTo);
  const price = parseMoney(v.price);
  const first = parseMoney(v.advance);
  const rest = parseMoney(v.restPaid);
  const restTo = cleanText(v.restTo === NEW_OPTION ? v.newRestName : v.restTo);
  if (!isDate(v.startDate)) errors.push(['startDate', 'Choose the start date.']);
  else if (v.endDate && v.endDate < v.startDate) errors.push(['endDate', 'The check-out day is before the start date.']);
  else if (v.endDate === v.startDate && SLEEP_SERVICES.includes(service)) errors.push(['endDate', 'The check-out day must be after the start date.']);
  if (!service) errors.push([v.service === NEW_OPTION ? 'newService' : 'service', 'Choose the service.']);
  if (!cleanText(v.clientName)) errors.push(['clientName', "Write the client's name."]);
  if (Number.isNaN(price)) errors.push(['price', 'Write the price in numbers.']);
  if (Number.isNaN(first)) errors.push(['advance', 'Write the advance in numbers.']);
  if (Number.isNaN(rest)) errors.push(['restPaid', 'Write the rest in numbers.']);
  if (price !== null && (first || 0) + (rest || 0) > price) errors.push([rest ? 'restPaid' : 'advance', 'The money paid is more than the price.']);
  if (errors.length) return { errors };
  const old = findBooking(state.draft.id);
  const noSteps = !v.adults && !v.kids;
  const now = new Date().toISOString();
  return {
    booking: normalizeBooking({
      ...old,
      id: state.draft.id || newId(),
      startDate: v.startDate,
      ...nightsUntil(v.startDate, v.endDate),
      service: matchOption(serviceOptions(), service),
      clientName: v.clientName,
      phone: v.phone,
      price,
      advance: first === null && rest === null ? null : (first || 0) + (rest || 0),
      paidTo: matchOption(nameOptions(), paidTo),
      restPaid: rest || 0,
      restTo: rest ? matchOption(nameOptions(), restTo) : '',
      adults: noSteps ? null : v.adults,
      kids: noSteps ? null : v.kids,
      guestsText: v.guestsText,
      notes: v.notes,
      createdAt: old ? old.createdAt : now,
      updatedAt: now,
    }),
  };
}

/** "peace" typed as new name -> the existing "Peace". */
const matchOption = (options, text) => options.find((o) => [o, showName(o)].some((t) => t.toLowerCase() === text.toLowerCase())) || text;

async function rememberOptions(b) {
  if (b.service !== 'Other' && !SERVICES.includes(b.service)) {
    await setMeta('customServices', unique([...state.meta.customServices, b.service]));
  }
  const names = [b.paidTo, b.restTo].filter((name) => name && !PAID_TO.includes(name));
  if (names.length) await setMeta('customNames', unique([...state.meta.customNames, ...names]));
}

/** An error message goes away as soon as she changes that field (dates are checked together). */
function clearErrors(e) {
  const scope = e.target.type === 'date' ? '#f-startDate, #f-endDate' : '#' + (e.target.id || 'none');
  document.querySelectorAll(scope).forEach((el) => el.closest('.field')?.querySelector('.error')?.remove());
  if (e.target.id?.startsWith('f-new')) e.target.closest('.field').querySelector('.error')?.remove();
}

function showErrors(errors) {
  document.querySelectorAll('.error').forEach((el) => el.remove());
  for (const [key, message] of errors) {
    document.getElementById('f-' + key).closest('.field').append(h('div', { class: 'error' }, message));
  }
  const first = document.getElementById('f-' + errors[0][0]).closest('.field');
  first.scrollIntoView({ block: 'center' });
  toast(errors[0][1]);
}

let saving = false;
async function submitForm() {
  if (saving) return;                   // a double tap must not add two bookings
  const { booking, errors } = readDraft();
  if (errors) return showErrors(errors);
  saving = true;
  try {
    await saveBooking(booking);
    await rememberOptions(booking);
    const back = state.draft.back;
    state.draft = null;
    state.calDay = booking.startDate;
    state.calMonth = booking.startDate.slice(0, 7);
    go({ name: 'detail', id: booking.id, from: back.name === 'detail' ? back.from : back.name });
    toast('Saved');
  } catch (e) {
    console.error(e);
    await tell('Not saved', 'Could not save. Try again.');
  } finally {
    saving = false;
  }
  return undefined;
}

function formScreen() {
  const v = state.draft.values;
  const warning = h('div', { id: 'overlap' });
  const remaining = h('div', { class: 'remaining', id: 'remaining' });
  const checkDates = () => fill(warning, stayHint(), overlapWarning());
  const checkMoney = () => {
    const price = parseMoney(v.price);
    const advance = (parseMoney(v.advance) || 0) + (parseMoney(v.restPaid) || 0);
    if (!(price >= 0) || price === null || Number.isNaN(advance)) return fill(remaining);
    if (advance > price) return fill(remaining, 'The money paid is more than the price.');
    return fill(remaining, 'Remaining: ', h('b', null, fullMoney(price - advance)));
  };
  const end = textInput('endDate', { type: 'date', min: v.startDate || null }, () => { clear.hidden = !v.endDate; checkDates(); });
  const clear = button('Remove check-out day', () => { end.value = v.endDate = ''; clear.hidden = true; checkDates(); }, 'small');
  clear.hidden = !v.endDate;
  let from = v.startDate;
  const start = textInput('startDate', { type: 'date' }, () => {
    // another arrival day keeps the number of nights
    if (isDate(from) && isDate(v.startDate) && v.endDate > from) end.value = v.endDate = addDays(v.endDate, daysBetween(from, v.startDate));
    if (isDate(v.startDate)) from = v.startDate;
    end.min = v.startDate;
    checkDates();
  });
  checkDates();
  checkMoney();
  return [header(state.draft.id ? 'Edit booking' : 'New booking', closeForm),
  h('main', { class: 'form', oninput: clearErrors, onchange: (e) => { clearErrors(e); checkDates(); } },
    field('Start date', start),
    field('Check-out day (for a sleep-over)', end, clear),
    warning,
    choice('service', 'newService', 'Service', serviceOptions(), 'Choose…', 'Other (write it)'),
    field('Client name', textInput('clientName', { type: 'text', autocapitalize: 'words' })),
    field('Phone', textInput('phone', { type: 'tel', inputmode: 'tel' })),
    moneyField('price', 'Price', checkMoney),
    moneyField('advance', 'Advance paid', checkMoney),
    choice('paidTo', 'newName', 'Paid to', nameOptions(), '—', 'New name (write it)'),
    // the rest comes later, so a new booking does not ask for it
    state.draft.id ? [moneyField('restPaid', 'Rest paid', checkMoney),
      choice('restTo', 'newRestName', 'Who got the rest?', nameOptions(), '—', 'New name (write it)')] : null,
    remaining,
    h('div', { class: 'field' }, h('span', { class: 'label' }, 'Guests'),
      stepper('adults', 'Adults'),
      stepper('kids', 'Kids')),
    field('Or total guests', textInput('guestsText', { type: 'text' })),
    field('Notes', h('textarea', {
      id: 'f-notes', rows: '4', value: v.notes, oninput: (e) => { v.notes = e.target.value; },
    }))),
  h('div', { class: 'savebar' },
    button('Cancel', closeForm, 'quiet'),
    button('Save', submitForm, 'primary'))];
}

// ---------------------------------------------------------------- backup screen

function backupScreen() {
  const last = state.meta.lastBackup;
  const lastDay = last ? new Date(last) : null;
  const lastText = lastDay
    ? dayLabel(`${lastDay.getFullYear()}-${pad(lastDay.getMonth() + 1)}-${pad(lastDay.getDate())}`, true) : 'never';
  return [header('Backup'), h('main', { class: 'backup' },
    h('p', null, 'Your bookings are the same on all your signed-in devices. Still make a backup now and then and keep it '
      + 'safe, for example send it by WhatsApp.'),
    state.safeMode ? null : h('p', { class: 'sync-line' }, syncText()),
    cloudState.status === 'signin' ? button('Sign in', openSignIn, 'primary') : null,
    h('p', { class: 'muted' }, `${count(state.bookings.length, 'booking')} · Last backup: ${lastText}`),
    button('Export backup', exportBackup, 'primary'),
    button('Import backup', pickBackupFile, 'secondary'),
    button('Export to Excel (CSV)', exportCSV, 'secondary'),
    state.bookings.length ? button('Share PDF', sharePDF, 'secondary') : null,
    ext.backup?.(),
    h('p', { class: 'version' }, state.version ? 'Version ' + state.version : ''))];
}

// ---------------------------------------------------------------- start-up

/** Activates a version downloaded last time. false = it did not happen, so keep running as it is. */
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
    // do not redraw while she types
    document.querySelectorAll('.signin .version, .top-version').forEach((el) => { el.textContent = versionText(); });
  };
  worker.postMessage({ type: 'version' }, [channel.port2]);
}

/** The app stays open for days: refresh "today" and look for updates when she comes back. */
function onResume() {
  if (document.visibilityState !== 'visible') return;
  navigator.serviceWorker?.getRegistration().then((reg) => reg?.update()).catch(() => {});
  straightenSoon();
  syncNow();
  if (state.today === todayStr()) return;
  if (state.calDay === state.today) { state.calDay = todayStr(); state.calMonth = state.calDay.slice(0, 7); }      // a new day: the calendar follows
  state.today = todayStr();
  if (state.screen.name !== 'form' && !ext.formScreens?.includes(state.screen.name)) render();
}

async function start() {
  const store = await openStore();
  db = store.db;
  state.safeMode = store.safeMode;
  await loadData();
  await ext.init?.();
  if (await startServiceWorker()) return;
  render();
  navigator.storage?.persist?.().catch(() => {});
  document.addEventListener('visibilitychange', onResume);
  document.addEventListener('focusout', straightenSoon);
  window.visualViewport?.addEventListener('resize', straightenSoon);
  window.visualViewport?.addEventListener('scroll', straightenSoon);
  startSync();
}

start().catch((e) => {
  console.error(e);
  fill(document.getElementById('app'), h('p', { class: 'empty' },
    'The app could not start. Close it completely and open it again. Do not delete the app.'));
});
