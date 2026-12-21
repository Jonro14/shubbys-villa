'use strict';

/* Same bookings on every signed-in device. Firebase (Authentication + Firestore) is spoken to with plain fetch, no
 * library. The app always reads and writes its own database; this file copies changes both ways when there is internet.
 * Rules, data layout and set-up: docs/SYNC.md. Loaded before app.js and uses its helpers and state. */

// ---------------------------------------------------------------- the cloud

const CLOUD = {
  project: 'shubbys-villa',
  // The public web key: it only names the project. Reading or writing needs the villa login (security rules).
  key: 'AIzaSyDKXR2LsbYFV2BeVfFSgymCaRjjFJ5VRCk',
  signIn: 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword',
  token: 'https://securetoken.googleapis.com/v1/token',
  store: 'https://firestore.googleapis.com/v1/',
};
const DOCS = `projects/${CLOUD.project}/databases/(default)/documents`;
const SYNC_EVERY = 30000;               // while the app is on screen
const OVERLAP = 600000;                 // read the last 10 minutes again, so no late change is missed

let session = null;                     // { token, until }: kept in memory only

/** fetch + JSON. Errors carry .offline, or .status and .code from the server. */
async function request(url, options) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  let res;
  let body;
  try {
    res = await fetch(url, { ...options, signal: abort.signal, cache: 'no-store' });
    body = await res.json();
  } catch (e) {
    throw Object.assign(new Error('no connection'), { offline: true });
  } finally {
    clearTimeout(timer);
  }
  if (res.ok) return body;
  const error = (Array.isArray(body) ? body[0] : body)?.error || {};
  throw Object.assign(new Error(error.message || 'error ' + res.status), { status: res.status, code: error.status });
}

const keepSession = (token, seconds) => { session = { token, until: Date.now() + (Number(seconds) - 120) * 1000 }; };

/** Returns what is stored on the device. The password itself is never stored. */
async function signInRequest(email, password) {
  const r = await request(`${CLOUD.signIn}?key=${CLOUD.key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  keepSession(r.idToken, r.expiresIn);
  return { email: r.email || email, refreshToken: r.refreshToken };
}

async function idToken() {
  if (session && Date.now() < session.until) return session.token;
  let r;
  try {
    r = await request(`${CLOUD.token}?key=${CLOUD.key}`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: state.meta.account.refreshToken }),
    });
  } catch (e) {
    if ([400, 401, 403].includes(e.status)) e.signIn = true;     // password changed or login removed
    throw e;
  }
  keepSession(r.id_token, r.expires_in);
  if (r.refresh_token && r.refresh_token !== state.meta.account.refreshToken) {
    await setMeta('account', { ...state.meta.account, refreshToken: r.refresh_token });
  }
  return session.token;
}

async function cloud(path, body) {
  const headers = { Authorization: 'Bearer ' + await idToken() };
  if (body) headers['Content-Type'] = 'application/json';
  try {
    return await request(CLOUD.store + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
  } catch (e) {
    if (e.status === 401) session = null;
    throw e;
  }
}

// ---------------------------------------------------------------- documents
// One document per booking: id, updatedAt, version + data (the whole record as text) or deleted, changedAt (server).

const docId = (id) => encodeURIComponent(id).replace(/\./g, '%2E');
const millis = (time) => Date.parse(time.replace(/(\.\d{3})\d+/, '$1'));

/** { id, at, rev, changed, booking | null if deleted, newer? } or null if the document cannot be understood. */
function parseDoc(doc) {
  const f = doc.fields || {};
  const id = f.id?.stringValue;
  const at = f.updatedAt?.stringValue;
  if (!id || !at) return null;
  const entry = { id, at, rev: doc.updateTime, changed: f.changedAt?.timestampValue || null, booking: null };
  if (f.deleted?.booleanValue) return entry;
  const version = Number(f.version?.integerValue) || 1;
  if (version > DATA_VERSION) return { ...entry, newer: true };      // written by a newer app: leave it alone
  try {
    const booking = normalizeBooking(migrate(JSON.parse(f.data.stringValue), version));
    return booking ? { ...entry, booking: { ...booking, id, updatedAt: at } } : null;
  } catch (e) {
    return null;
  }
}

/** Everything changed since `cursor` (all of it without one). */
async function readCloud(cursor) {
  const query = { from: [{ collectionId: 'bookings' }], orderBy: [{ field: { fieldPath: 'changedAt' } }] };
  if (cursor) {
    query.where = { fieldFilter: {
      field: { fieldPath: 'changedAt' },
      op: 'GREATER_THAN',
      value: { timestampValue: new Date(millis(cursor) - OVERLAP).toISOString() },
    } };
  }
  const rows = await cloud(`${DOCS}:runQuery`, { structuredQuery: query });
  return rows.map((row) => row.document && parseDoc(row.document)).filter(Boolean);
}

const newestChange = (cursor, entries) => entries.reduce(
  (max, e) => (e.changed && (!max || millis(e.changed) > millis(max)) ? e.changed : max), cursor);

// ---------------------------------------------------------------- merging
// state.meta.sync = { cursor, known: { id: { at, rev } } }: the version of each booking the cloud has, as far as we know.
// state.meta.deleted = { id: time }: bookings removed here or elsewhere.

/** Takes changes from the cloud. For the same booking: a change made here and not sent yet wins only if it is later. */
async function applyRemote(entries) {
  const { known } = state.meta.sync;
  const byId = new Map(state.bookings.map((b) => [b.id, b]));
  const deleted = { ...state.meta.deleted };
  const seen = {};
  const toSave = [];
  const toRemove = [];
  for (const e of entries) {
    if (e.newer || known[e.id]?.rev === e.rev) continue;
    const mine = byId.get(e.id)?.updatedAt || deleted[e.id];
    const unsentHere = mine && mine !== known[e.id]?.at;
    seen[e.id] = { at: e.at, rev: e.rev };
    if (unsentHere && isLater(mine, e.at)) continue;       // on a tie the cloud's version is taken, so all agree
    if (e.booking) {
      byId.set(e.id, e.booking);
      delete deleted[e.id];
      toSave.push(e.booking);
    } else {
      if (byId.delete(e.id)) toRemove.push(e.id);
      deleted[e.id] = e.at;
    }
  }
  if (!Object.keys(seen).length) return false;
  state.bookings = [...byId.values()];
  state.meta.deleted = deleted;
  // All writes are asked for at once, so a save she makes meanwhile cannot slip in between them.
  await Promise.all([db.save(toSave), ...toRemove.map((id) => db.remove(id)), db.setMeta('deleted', deleted)]);
  Object.assign(known, seen);
  return toSave.length + toRemove.length > 0;
}

/** Ids of the changes made here that the cloud does not have yet. */
function unsent() {
  if (!state.meta.sync) return [];
  const { known } = state.meta.sync;
  const { deleted } = state.meta;
  return [
    ...state.bookings.filter((b) => known[b.id]?.at !== b.updatedAt).map((b) => b.id),
    ...Object.keys(deleted).filter((id) => known[id]?.at !== deleted[id] && !findBooking(id)),
  ];
}

function writeFor(id) {
  const b = findBooking(id);
  const at = b ? b.updatedAt : state.meta.deleted[id];
  if (!at) return null;
  const fields = { id: { stringValue: id }, updatedAt: { stringValue: at } };
  if (b) {
    fields.version = { integerValue: String(DATA_VERSION) };
    fields.data = { stringValue: JSON.stringify(b) };
  } else {
    fields.deleted = { booleanValue: true };       // nothing of the booking stays in the cloud
  }
  const rev = state.meta.sync.known[id]?.rev;
  return { at, write: {
    update: { name: `${DOCS}/bookings/${docId(id)}`, fields },
    updateTransforms: [{ fieldPath: 'changedAt', setToServerValue: 'REQUEST_TIME' }],
    currentDocument: rev ? { updateTime: rev } : { exists: false },   // never overwrite a change we have not seen
  } };
}

/** Sends one booking. If another device changed it first, takes that change into account and tries again. */
async function send(id) {
  let took = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const job = writeFor(id);
    if (!job || state.meta.sync.known[id]?.at === job.at) return took;
    try {
      const r = await cloud(`${DOCS}:commit`, { writes: [job.write] });
      state.meta.sync.known[id] = { at: job.at, rev: r.writeResults[0].updateTime };
      return took;
    } catch (e) {
      if (!['FAILED_PRECONDITION', 'ALREADY_EXISTS', 'ABORTED', 'NOT_FOUND'].includes(e.code)) throw e;
      try {
        const entry = parseDoc(await cloud(`${DOCS}/bookings/${encodeURIComponent(docId(id))}`));
        if (!entry || entry.newer) throw e;
        took = await applyRemote([entry]) || took;
      } catch (again) {
        if (again.status !== 404) throw again;
        delete state.meta.sync.known[id];
      }
    }
  }
  return took;
}

// ---------------------------------------------------------------- the monthly costs to pay back (read only)
// Collection `extras`: one document per cost with only { id, month, amount, paidBack, note } in `data` (same layout as the
// bookings). Written by another page (docs/SYNC.md), only READ here. A page that keeps its own copy sets ext.ownsExtras.

let extrasFull = false;                 // the first run of a session reads the whole (small) list, later runs only the news

function parseExtraDoc(doc) {
  const f = doc.fields || {};
  const id = f.id?.stringValue;
  const at = f.updatedAt?.stringValue;
  if (!id || !at) return null;
  const entry = { id, at, changed: f.changedAt?.timestampValue || null, extra: null };
  if (f.deleted?.booleanValue) return entry;
  if ((Number(f.version?.integerValue) || 1) > 1) return null;      // written by a newer app: leave it alone
  try {
    const d = JSON.parse(f.data.stringValue);
    const amount = Math.round(Number(d.amount));
    if (!/^\d{4}-\d{2}$/.test(d.month) || !(amount > 0)) return null;
    const paidBack = Math.min(amount, Math.max(0, Math.round(Number(d.paidBack)) || 0));
    return { ...entry, extra: { id, at, month: d.month, amount, paidBack, note: cleanText(d.note) } };
  } catch (e) {
    return null;
  }
}

/** Never throws: a problem here must not disturb the bookings. */
async function syncExtras() {
  if (ext.ownsExtras || state.safeMode) return;
  try {
    const query = { from: [{ collectionId: 'extras' }], orderBy: [{ field: { fieldPath: 'changedAt' } }] };
    const cursor = extrasFull ? state.meta.extrasCursor : null;
    if (cursor) {
      query.where = { fieldFilter: { field: { fieldPath: 'changedAt' }, op: 'GREATER_THAN',
        value: { timestampValue: new Date(millis(cursor) - OVERLAP).toISOString() } } };
    }
    const rows = await cloud(`${DOCS}:runQuery`, { structuredQuery: query });
    const entries = rows.map((row) => row.document && parseExtraDoc(row.document)).filter(Boolean);
    extrasFull = true;
    const byId = new Map(state.meta.extras.map((x) => [x.id, x]));
    let changed = false;
    for (const e of entries) {
      const old = byId.get(e.id);
      if (old && !isLater(e.at, old.at)) continue;
      if (e.extra) byId.set(e.id, e.extra);
      else if (!byId.delete(e.id)) continue;
      changed = true;
    }
    const newest = newestChange(state.meta.extrasCursor, entries);
    if (newest !== state.meta.extrasCursor) await setMeta('extrasCursor', newest);
    if (!changed) return;
    await setMeta('extras', [...byId.values()]);
    refresh();
  } catch (e) {
    if (!e.offline) console.warn('Monthly list not read', e.message);
  }
}

// ---------------------------------------------------------------- free dates for the public page (decision 75)
// ONE document, `availability/busy`: only the busy dates, never a name or a number. Anyone may read it (the public page does),
// only the villa login may write it (docs/SYNC.md). Cancelled bookings are not in it, the leaving day of a sleep-over is free.

let sentBusy = null;                    // what this device last wrote (or found written), so it writes only when something changed
let busyRetryAt = 0;                    // after a refusal (rules not published yet) try again later, not every 30 s

/** Busy days from the start of this month, 18 months ahead, as "2026-12-10..2026-12-12,2026-12-20" (ranges, comma between). */
function busyDays() {
  const from = todayStr().slice(0, 7) + '-01';
  const last = addDays(from, 548);
  const days = new Set();
  for (const b of state.bookings) {
    if (isCancelled(b) || endOf(b) < from) continue;
    for (let day = b.startDate > from ? b.startDate : from; day <= endOf(b) && day <= last; day = addDays(day, 1)) days.add(day);
  }
  const ranges = [];
  for (const day of [...days].sort()) {
    const open = ranges[ranges.length - 1];
    if (open && addDays(open[1], 1) === day) open[1] = day;
    else ranges.push([day, day]);
  }
  return ranges.map(([a, z]) => (a === z ? a : `${a}..${z}`)).join(',');
}

/** Called after a complete sync (nothing waiting to be sent), so this device knows everything the cloud knows. Never throws. */
async function publishAvailability() {
  if (Date.now() < busyRetryAt) return;
  const days = busyDays();
  if (days === sentBusy) return;
  try {
    if (sentBusy === null) {            // first time since the app opened: is the cloud already right? then write nothing
      try {
        const found = await cloud(`${DOCS}/availability/busy`);
        if (found.fields?.days?.stringValue === days) { sentBusy = days; return; }
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
    await cloud(`${DOCS}:commit`, { writes: [{ update: { name: `${DOCS}/availability/busy`,
      fields: { days: { stringValue: days }, updatedAt: { stringValue: new Date().toISOString() } } } }] });
    sentBusy = days;
  } catch (e) {
    if (e.status === 403) busyRetryAt = Date.now() + 30 * 60000;     // the rules of `availability` are not published yet
  }
}

// ---------------------------------------------------------------- the sync run

const cloudState = { status: 'idle', checked: null };    // idle | ok | offline | error | signin | old
let syncing = null;
let syncWanted = false;
let syncTimer = 0;

async function syncOnce() {
  const entries = await readCloud(state.meta.sync.cursor);
  let changed = await applyRemote(entries);
  const newer = entries.some((e) => e.newer);
  if (!newer) state.meta.sync.cursor = newestChange(state.meta.sync.cursor, entries);
  try {
    for (const id of unsent()) changed = await send(id) || changed;
  } finally {
    await db.setMeta('sync', state.meta.sync);
    if (changed) refresh();
  }
  if (!newer && !unsent().length) await publishAvailability();
  return newer ? 'old' : 'ok';
}

const statusKey = () => `${cloudState.status} ${unsent().length}`;
let shownStatus = '';

function syncNow() {
  if (!state.meta.account || !state.meta.sync || state.safeMode || cloudState.status === 'signin') return Promise.resolve();
  if (syncing) {
    syncWanted = true;
    return syncing;
  }
  syncing = (async () => {
    try {
      do {
        syncWanted = false;
        let failure = null;
        try {
          cloudState.status = await syncOnce();
          cloudState.checked = new Date();
        } catch (e) {
          failure = e;
        }
        // The extra data goes its own way: a failed bookings run must not stop it (no use without sign-in or internet).
        if (!failure?.signIn && !failure?.offline) {
          await ext.afterSync?.();
          await syncExtras();
        }
        if (failure) throw failure;
      } while (syncWanted);
    } catch (e) {
      cloudState.status = e.signIn ? 'signin' : e.offline ? 'offline' : 'error';
      if (!e.offline) console.warn('Not synced', e.message);
    } finally {
      syncing = null;
    }
    const key = statusKey();
    if (key !== shownStatus) refresh();
    else if (state.screen.name === 'backup') refresh();
    shownStatus = key;
  })();
  return syncing;
}

/** After she changes something. */
function syncSoon() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, 300);
}

function startSync() {
  window.addEventListener('online', syncNow);
  setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, SYNC_EVERY);
  syncNow();
}

// ---------------------------------------------------------------- first sign-in of a device

/** Joins this device to the shared list. false = she pressed Cancel and nothing was changed. */
async function joinSharedList() {
  const entries = await readCloud(null);
  if (entries.some((e) => e.newer)) throw Object.assign(new Error('newer data'), { old: true });
  const shared = new Map(entries.map((e) => [e.id, e]));
  const live = entries.filter((e) => e.booking);
  const local = state.bookings;
  const empty = !live.length && !local.some((b) => shared.has(b.id));
  // What this device has and the shared list does not: new bookings, or later changes.
  let keep = local.filter((b) => !shared.has(b.id) || isLater(b.updatedAt, shared.get(b.id).at));

  if (empty && local.length) {
    const yes = await ask('Share these bookings?', `The shared list is still empty. The ${count(local.length, 'booking')} `
      + 'on this device will be on all your devices.', [{ label: 'Yes, share them', value: true, cls: 'primary' }]);
    if (!yes) return false;
  } else if (keep.length) {
    const choice = await ask('Use the shared list', `It has ${count(live.length, 'booking')}. This device has `
      + `${count(keep.length, 'booking')} with changes that are not in it.`, [
      { label: 'Add them to the shared list', value: 'add', cls: 'primary' },
      { label: 'Delete them from this device', value: 'drop', cls: 'danger-outline' },
    ]);
    if (!choice) return false;
    if (choice === 'drop') keep = [];
  } else if (local.some((b) => shared.get(b.id).at !== b.updatedAt)) {
    const yes = await ask('Use the shared list?', 'The bookings on this device will be replaced by the shared list '
      + `(${count(live.length, 'booking')}).`, [{ label: 'Use the shared list', value: true, cls: 'primary' }]);
    if (!yes) return false;
  }

  const byId = new Map(live.map((e) => [e.id, e.booking]));
  const deleted = Object.fromEntries(entries.filter((e) => !e.booking).map((e) => [e.id, e.at]));
  for (const b of keep) {
    byId.set(b.id, b);
    delete deleted[b.id];
  }
  const sync = {
    cursor: newestChange(null, entries),
    known: Object.fromEntries(entries.map((e) => [e.id, { at: e.at, rev: e.rev }])),
  };
  const list = [...byId.values()];
  await db.replaceAll(list);
  state.bookings = list;
  await setMeta('deleted', deleted);
  await setMeta('sync', sync);
  return true;
}

// ---------------------------------------------------------------- screens

const signinForm = { email: '', password: '', busy: false };

function signInProblem(e) {
  if (e.offline) return 'No internet. Connect and try again.';
  if (e.old) return 'Close the app and open it twice to update it, then try again.';
  if (/TOO_MANY_ATTEMPTS/.test(e.message)) return 'Too many tries. Wait a few minutes.';
  if (/INVALID|EMAIL_NOT_FOUND|MISSING|USER_DISABLED/.test(e.message) && e.status === 400) {
    return 'The email or the password is not right.';
  }
  return 'Could not sign in. Try again later.';
}

async function signIn(submit, message) {
  if (signinForm.busy) return;
  const email = signinForm.email.trim();
  if (!email || !signinForm.password) {
    message.textContent = 'Write the email and the password.';
    return;
  }
  signinForm.busy = true;
  submit.textContent = 'Signing in…';
  message.textContent = '';
  try {
    const account = await signInRequest(email, signinForm.password);
    if (!state.meta.sync && !await joinSharedList()) {
      session = null;
      return;
    }
    await setMeta('account', account);
    signinForm.password = '';
    cloudState.status = 'idle';
    go({ name: 'calendar' });
    syncNow();
  } catch (e) {
    if (!e.offline) console.warn('Sign-in failed', e.message);
    message.textContent = signInProblem(e);
  } finally {
    signinForm.busy = false;
    submit.textContent = 'Sign in';
  }
}

function signinScreen() {
  const again = Boolean(state.meta.account);
  if (!signinForm.email && again) signinForm.email = state.meta.account.email;
  const input = (key, attrs) => h('input', {
    id: 'f-' + key, name: key, autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    value: signinForm[key], oninput: (e) => { signinForm[key] = e.target.value; }, ...attrs,
  });
  const email = input('email', { type: 'email', inputmode: 'email', autocomplete: 'username' });
  const password = input('password', { type: 'password', autocomplete: 'current-password' });
  const show = button('Show password', () => {
    const hidden = password.type === 'password';
    password.type = hidden ? 'text' : 'password';
    show.textContent = hidden ? 'Hide password' : 'Show password';
  }, 'small');
  const message = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'btn primary' }, 'Sign in');
  const form = h('form', { novalidate: true, onsubmit: (e) => { e.preventDefault(); signIn(submit, message); } },
    field('Email', email), field('Password', password, show), message, submit);
  return [header(again ? 'Sign in' : "Shubby's Villa", again ? () => go({ name: 'calendar' }) : null),
    h('main', { class: 'signin' },
      h('p', null, again ? 'Sign in again to keep your devices the same.' : 'Sign in once on this device to see the bookings.'),
      form,
      h('p', { class: 'muted' }, 'This one time needs the internet. Bookings already on this device are safe.'),
      h('p', { class: 'version' }, state.version ? 'Version ' + state.version : ''))];
}

const openSignIn = () => go({ name: 'signin' });

/** Above the list, only when something needs her attention. */
function syncBanner() {
  if (state.safeMode) return null;
  if (cloudState.status === 'signin') {
    return h('div', { class: 'banner warn' }, h('span', null, 'Changes are not shared.'),
      button('Sign in', openSignIn, 'small'));
  }
  if (cloudState.status === 'old') {
    return h('div', { class: 'banner warn' }, 'Close the app and open it twice to update it.');
  }
  const waiting = unsent().length;
  if (!waiting || !['offline', 'error'].includes(cloudState.status)) return null;
  return h('div', { class: 'banner' }, `${count(waiting, 'change')} not shared yet. `
    + (cloudState.status === 'offline' ? 'Waiting for internet.' : 'Trying again soon.'));
}

/** One line for the Backup screen. */
function syncText() {
  const waiting = unsent().length;
  if (cloudState.status === 'signin') return 'Changes are not shared. Sign in again.';
  if (cloudState.status === 'old') return 'Close the app and open it twice to update it.';
  if (waiting) return `${count(waiting, 'change')} waiting to be shared.`;
  if (cloudState.status === 'offline') return 'No internet now. News from other devices comes later.';
  if (cloudState.status === 'error') return 'Sharing does not work right now. Trying again soon.';
  if (!cloudState.checked) return 'Checking…';
  return `Up to date. Checked at ${pad(cloudState.checked.getHours())}:${pad(cloudState.checked.getMinutes())}.`;
}
