/**
 * Mis Horas — Cloudflare server (Pages Function at /api, database: D1 bound as DB).
 *
 * Same request format and the same answers as the Google Apps Script version, so the page only
 * changes the address it talks to:   POST /api  {"fn": "<name>", "args": [...]}
 *                                    ->         {"ok": true, "result": ...} | {"ok": false, "error": "BAD_PIN"}
 * Every function below is a line-for-line port of the one with the same name in Code.gs / Api.gs.
 * Field tickets and "Save to Google Drive" stay on Google (the page calls Google for those).
 */

const CLASSES = ['Farm', 'Land Services', 'Horse'];
const Q_TYPES = ['select', 'multi', 'text', 'number', 'long', 'yesno'];
const MAX_DAY_HOURS = 12;
const DEFAULT_TZ = 'America/Chicago';

const FUNCTIONS = {
  login, changeMyPin, submitEntry, getMyPeriod, changeMyEntryDate, apiSubmitQueued, apiOwnerSnapshot, apiPing,
  adminGetEmployees, adminWeek, adminEntries, adminBreakdown, adminExportCsv, adminDeleteEntry, adminSaveEntry,
  adminGetQuestions, adminBilling, adminMonthEnd, adminOtherAnswers, adminDismissOther, adminPromoteOther,
  adminMoveQuestion, adminDeleteQuestion, adminSaveQuestion, adminSaveEmployee,
  apiImport, apiSyncPull
};

export async function onRequestPost(context) {
  let out;
  try {
    const req = await context.request.json();
    const fn = String(req.fn || '');
    const args = Array.isArray(req.args) ? req.args : [];
    if (!Object.prototype.hasOwnProperty.call(FUNCTIONS, fn)) throw new Error('UNKNOWN_ACTION');
    const db = new Store(context.env.DB);
    await db.init();
    const result = await FUNCTIONS[fn](db, ...args);
    out = { ok: true, result: result === undefined ? null : result };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return new Response(JSON.stringify(out), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

export async function onRequestGet() {
  return new Response('Mis Horas API', { headers: { 'Content-Type': 'text/plain' } });
}

/* ======================= DATABASE ======================= */

class Store {
  constructor(d1) { this.d1 = d1; this.memo = {}; }

  async init() {
    await this.d1.batch([
      this.d1.prepare(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`),
      this.d1.prepare(`CREATE TABLE IF NOT EXISTS employees (row INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT,
        active INTEGER, role TEXT, rate REAL)`),
      this.d1.prepare(`CREATE TABLE IF NOT EXISTS entries (row INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, name TEXT,
        date TEXT, hours REAL, minutes REAL, total REAL, answers TEXT, cls TEXT, submitted_at TEXT, entered_by TEXT,
        last_changed TEXT, updated_at INTEGER)`),
      this.d1.prepare(`CREATE INDEX IF NOT EXISTS entries_date ON entries(date)`),
      this.d1.prepare(`CREATE INDEX IF NOT EXISTS entries_updated ON entries(updated_at)`),
      this.d1.prepare(`CREATE TABLE IF NOT EXISTS deleted (id TEXT PRIMARY KEY, at INTEGER)`),
      this.d1.prepare(`CREATE TABLE IF NOT EXISTS dismissed (key TEXT PRIMARY KEY, qid TEXT, text TEXT, at TEXT)`),
      this.d1.prepare(`CREATE TABLE IF NOT EXISTS fails (at INTEGER)`)
    ]);
  }

  async setting(key, fallback) {
    if (key in this.memo) return this.memo[key];
    const r = await this.d1.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
    return (this.memo[key] = r ? JSON.parse(r.value) : fallback);
  }
  async setSetting(key, value) {
    this.memo[key] = value;
    await this.d1.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(key, JSON.stringify(value)).run();
  }

  async tz() { return this.setting('tz', DEFAULT_TZ); }
  async today() { return ymdInTz(new Date(), await this.tz()); }

  async employees() {
    if (!this.memo.emps) {
      const { results } = await this.d1.prepare('SELECT row, name, code, active, role, rate FROM employees ORDER BY row').all();
      this.memo.emps = results.map(r => ({ row: r.row, name: str(r.name), code: str(r.code), active: !!r.active,
        role: r.role === 'Owner' ? 'Owner' : 'Employee', rate: Number(r.rate) || 0 })).filter(e => e.name);
    }
    return this.memo.emps.map(e => Object.assign({}, e));
  }

  async questions(includeInactive) {
    const list = (await this.setting('questions', [])).map(q => Object.assign({}, q, { who: (q.who || []).slice() }));
    return includeInactive ? list : list.filter(q => q.active);
  }
  async writeQuestions(list) {
    await this.setSetting('questions', list.map((q, i) => normalizeQuestion(q, i + 1)));
  }

  /** Same shape as readEntries_() in Code.gs. */
  async entries() {
    if (!this.memo.entries) {
      const qs = await this.questions(true);
      const { results } = await this.d1.prepare('SELECT row, id, name, date, hours, minutes, total, answers, cls FROM entries ORDER BY row').all();
      this.memo.entries = results.filter(r => str(r.name) && r.date).map(r => {
        const stored = r.answers ? JSON.parse(r.answers) : {};
        const answers = {};
        qs.forEach(q => { answers[q.id] = str(stored[q.id]); });
        const h = Number(r.hours) || 0, m = Number(r.minutes) || 0;
        const total = r.total === null || r.total === undefined ? h + m / 60 : (Number(r.total) || 0);
        return { row: r.row, id: str(r.id), name: str(r.name), date: r.date, hours: h, minutes: m,
          total: round2(total), answers: answers, cls: str(r.cls) };
      });
    }
    return this.memo.entries;
  }
  forget() { delete this.memo.entries; delete this.memo.emps; }

  async dismissedKeys() {
    const { results } = await this.d1.prepare('SELECT key FROM dismissed').all();
    const out = {};
    results.forEach(r => { out[r.key] = true; });
    return out;
  }
}

/* ======================= HELPERS (same as Code.gs) ======================= */

function str(v) { return v === null || v === undefined ? '' : String(v).trim(); }
function sameName(a, b) { return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); }
function round2(n) { return Math.round(n * 100) / 100; }
function pad(n) { return ('0' + String(n).trim()).slice(-2); }
function validYmd(s) { s = String(s || ''); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; }
function ymdToUtc(s) { const p = s.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])); }
function utcToYmd(d) { return d.toISOString().slice(0, 10); }
function addDays(s, n) { const d = ymdToUtc(s); d.setUTCDate(d.getUTCDate() + n); return utcToYmd(d); }
function ymdToMdy(s) { const p = s.split('-').map(Number); return p[1] + '/' + p[2] + '/' + p[0]; }
function periodStart(s) { const d = ymdToUtc(s); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - 5 + 7) % 7)); return utcToYmd(d); }
function splitMulti(v) { return String(v || '').split(/\s*,\s*/).map(s => s.trim()).filter(Boolean); }
function isOther(o) { return /^(other|otro)$/i.test(String(o).trim()); }
function otherText(v) { const m = /^(other|otro):\s*(.+)$/i.exec(String(v || '').trim()); return m ? m[2].trim() : ''; }
function pickEntry(x) { return { id: x.id, total: x.total, answers: x.answers }; }
function uuid() { return crypto.randomUUID(); }
function ymdInTz(d, tz) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const g = t => p.find(x => x.type === t).value;
  return g('year') + '-' + g('month') + '-' + g('day');
}
function stampInTz(d, tz) {   // "12/14/2026 10:05 AM", like Utilities.formatDate(..., 'M/d/yyyy h:mm a')
  const s = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
  return s.replace(',', '').replace(/ /g, ' ');
}
function normalizeQuestion(q, order) {
  return { id: String(q.id), label: str(q.label), labelEn: str(q.labelEn), type: Q_TYPES.indexOf(q.type) >= 0 ? q.type : 'text',
    options: (q.options || []).map(s => String(s).trim()).filter(Boolean), required: !!q.required, active: q.active !== false,
    order: order, column: str(q.column), who: (q.who || []).map(s => String(s).trim()).filter(Boolean),
    showIf: q.showIf && q.showIf.q ? { q: String(q.showIf.q), value: String(q.showIf.value) } : null,
    classes: q.classes || {}, otherOpt: !!q.otherOpt, otherBox: q.otherBox !== false, when: q.when === 'month' ? 'month' : '' };
}
function condMet(q, answers) {
  if (!q.showIf) return true;
  const v = String(answers[q.showIf.q] || '');
  return v === q.showIf.value || splitMulti(v).indexOf(q.showIf.value) >= 0;
}
function classFor(qs, answers) {
  for (let i = 0; i < qs.length; i++) {
    const tags = qs[i].classes || {};
    if (!Object.keys(tags).length) continue;
    const parts = splitMulti(answers[qs[i].id]);
    for (let j = 0; j < parts.length; j++) if (tags[parts[j]]) return tags[parts[j]];
  }
  return '';
}
function checkDayLimit(sameDay, rec) {
  const used = sameDay.reduce((s, x) => s + x.total, 0);
  if (used + rec.hours + rec.minutes / 60 > MAX_DAY_HOURS + 0.001) throw new Error('OVER_DAY:' + round2(used));
}
async function cleanEntry(db, e, questions, strict) {
  const date = validYmd(e.date);
  if (!date) throw new Error('BAD_DATE');
  if (date > addDays(await db.today(), 1)) throw new Error('FUTURE');
  const h = Number(e.hours), m = Number(e.minutes);
  if (!(h >= 0 && h <= MAX_DAY_HOURS && Math.floor(h) === h) || [0, 15, 30, 45].indexOf(m) < 0 || h * 60 + m <= 0) throw new Error('BAD_TIME');
  if (h * 60 + m > MAX_DAY_HOURS * 60) throw new Error('OVER_DAY:0');
  const answers = {};
  const given = e.answers || {};
  questions.forEach(q => {
    if (!Object.prototype.hasOwnProperty.call(given, q.id)) {
      if (strict && q.required && q.when !== 'month' && condMet(q, given)) throw new Error('MISSING_' + q.id);
      return;
    }
    let v = String(given[q.id] == null ? '' : given[q.id]).trim().slice(0, 1000);
    if (q.type === 'number' && v && !/^\d+(\.\d+)?$/.test(v)) v = '';   // numbers only
    if (!condMet(q, given)) v = '';
    else if (strict && q.required && q.when !== 'month' && !v) throw new Error('MISSING_' + q.id);
    answers[q.id] = v;
  });
  return { date: date, hours: h, minutes: m, answers: answers };
}

/** writeEntry_: row = 0 adds a new entry; otherwise updates that one (answers not given are kept). */
async function writeEntry(db, rec, row, by, newId) {
  const qs = await db.questions(true);
  const tz = await db.tz();
  const now = Date.now();
  if (row) {
    const cur = await db.d1.prepare('SELECT answers FROM entries WHERE row = ?').bind(row).first();
    const answers = Object.assign(cur && cur.answers ? JSON.parse(cur.answers) : {}, rec.answers);
    await db.d1.prepare(`UPDATE entries SET name = ?, date = ?, hours = ?, minutes = ?, total = ?, answers = ?, cls = ?,
      last_changed = ?, updated_at = ? WHERE row = ?`)
      .bind(rec.name, rec.date, rec.hours, rec.minutes, round2(rec.hours + rec.minutes / 60), JSON.stringify(answers),
        classFor(qs, rec.answers), by + ', ' + stampInTz(new Date(now), tz), now, row).run();
  } else {
    await db.d1.prepare(`INSERT INTO entries (id, name, date, hours, minutes, total, answers, cls, submitted_at, entered_by,
      last_changed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`)
      .bind(newId || uuid(), rec.name, rec.date, rec.hours, rec.minutes, round2(rec.hours + rec.minutes / 60),
        JSON.stringify(rec.answers), classFor(qs, rec.answers), new Date(now).toISOString(), by, now).run();
  }
  db.forget();
}
async function findRowById(db, id) {
  id = String(id || '').trim();
  if (!id) return 0;
  const r = await db.d1.prepare('SELECT row FROM entries WHERE id = ?').bind(id).first();
  return r ? r.row : 0;
}
async function recodeClasses(db) {
  const qs = await db.questions(true);
  const list = await db.entries();
  const stmts = list.map(x => [x.row, classFor(qs, x.answers), x.cls]).filter(p => p[1] !== p[2])
    .map(p => db.d1.prepare('UPDATE entries SET cls = ?, updated_at = ? WHERE row = ?').bind(p[1], Date.now(), p[0]));
  for (let i = 0; i < stmts.length; i += 100) await db.d1.batch(stmts.slice(i, i + 100));
  db.forget();
}

/* ---- PINs: after 20 wrong tries in 10 minutes, logins pause for 10 minutes ---- */
async function failedTry(db) {
  await db.d1.batch([
    db.d1.prepare('DELETE FROM fails WHERE at < ?').bind(Date.now() - 600000),
    db.d1.prepare('INSERT INTO fails (at) VALUES (?)').bind(Date.now())
  ]);
}
async function auth(db, pin) {
  const f = await db.d1.prepare('SELECT COUNT(*) AS n FROM fails WHERE at >= ?').bind(Date.now() - 600000).first();
  if (f && f.n >= 20) throw new Error('LOCKED');
  pin = String(pin || '').trim();
  const matches = pin.length >= 4 ? (await db.employees()).filter(e => e.active && e.code === pin) : [];
  if (matches.length > 1) throw new Error('DUP_PIN');
  const emp = matches[0] || null;
  if (!emp) { await failedTry(db); throw new Error('BAD_PIN'); }
  return emp;
}
async function owner(db, pin) {
  const emp = await auth(db, pin);
  if (emp.role !== 'Owner') throw new Error('NOT_OWNER');
  return emp;
}
async function questionsFor(db, emp) {
  return (await db.questions(false)).filter(q => !q.who.length || q.who.some(n => sameName(n, emp.name)));
}
/** Months (yyyy-mm) in which this person already answered each "first entry of the month" question. */
async function doneMonths(db, emp, qs) {
  const out = {};
  const month = qs.filter(q => q.when === 'month');
  if (!month.length) return out;
  month.forEach(q => { out[q.id] = []; });
  (await db.entries()).forEach(x => {
    if (!sameName(x.name, emp.name)) return;
    month.forEach(q => { const m = x.date.slice(0, 7); if (x.answers[q.id] && out[q.id].indexOf(m) < 0) out[q.id].push(m); });
  });
  return out;
}
/** A required month question with no answer, when this person hasn't answered it yet that month. */
async function checkMonthQuestions(db, emp, qs, rec) {
  const need = qs.filter(q => q.when === 'month' && q.required && condMet(q, rec.answers) && !rec.answers[q.id]);
  if (!need.length) return;
  const done = await doneMonths(db, emp, need);
  need.forEach(q => { if (done[q.id].indexOf(rec.date.slice(0, 7)) < 0) throw new Error('MISSING_' + q.id); });
}
function newPin(used, len) {
  const lo = Math.pow(10, len - 1), span = 9 * lo;
  let p;
  do { p = String(lo + Math.floor(Math.random() * span)); } while (used[p]);
  used[p] = true;
  return p;
}

/* ======================= EVERYONE ======================= */

async function apiPing() { return { time: new Date().toISOString() }; }

async function login(db, pin) {
  const emp = await auth(db, pin);
  if (emp.role === 'Owner') return { name: emp.name, role: emp.role, questions: await db.questions(true) };
  const qs = await questionsFor(db, emp);
  const done = await doneMonths(db, emp, qs);
  qs.forEach(q => { if (q.when === 'month') q.doneMonths = done[q.id]; });
  return { name: emp.name, role: emp.role, questions: qs };
}

async function submitEntry(db, pin, e) {
  const emp = await auth(db, pin);
  e = e || {};
  const qs = await questionsFor(db, emp);
  const rec = await cleanEntry(db, e, qs, true);
  rec.name = emp.name;
  await checkMonthQuestions(db, emp, qs, rec);
  const start = periodStart(rec.date), end = addDays(start, 6);
  const mine = (await db.entries()).filter(x => sameName(x.name, emp.name) && x.date >= start && x.date <= end);
  checkDayLimit(mine.filter(x => x.date === rec.date), rec);
  if (!e.confirmDup) {
    const existing = mine.filter(x => x.date === rec.date);
    if (existing.length) return { dup: true, existing: existing.map(pickEntry) };
  }
  await writeEntry(db, rec, 0, emp.name);
  const total = mine.reduce((s, x) => s + x.total, 0) + rec.hours + rec.minutes / 60;
  return { dup: false, start: start, total: round2(total) };
}

/** The phone's queued save: the token becomes the Entry ID, so a retry never adds a second entry. */
async function apiSubmitQueued(db, pin, e, token) {
  const emp = await auth(db, pin);
  e = e || {};
  token = String(token || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  const qs = await questionsFor(db, emp);
  const rec = await cleanEntry(db, e, qs, true);
  rec.name = emp.name;
  const all = await db.entries();
  if (token) {
    const prev = all.find(x => x.id === token);
    if (prev) return { saved: false, already: true, start: periodStart(prev.date) };
  }
  await checkMonthQuestions(db, emp, qs, rec);
  const start = periodStart(rec.date), end = addDays(start, 6);
  const mine = all.filter(x => sameName(x.name, emp.name) && x.date >= start && x.date <= end);
  checkDayLimit(mine.filter(x => x.date === rec.date), rec);
  try {
    await writeEntry(db, rec, 0, emp.name, token || uuid());
  } catch (err) {
    if (/UNIQUE/i.test(String(err.message))) return { saved: false, already: true, start: start };   // two retries raced
    throw err;
  }
  const total = mine.reduce((s, x) => s + x.total, 0) + rec.hours + rec.minutes / 60;
  return { saved: true, start: start, total: round2(total) };
}

async function changeMyEntryDate(db, pin, id, newDate) {
  const emp = await auth(db, pin);
  newDate = validYmd(newDate);
  const today = await db.today();
  if (!newDate) throw new Error('BAD_DATE');
  if (newDate > today) throw new Error('FUTURE');
  const row = await findRowById(db, id);
  const list = await db.entries();
  const x = row ? list.find(e => e.row === row) : null;
  if (!x || !sameName(x.name, emp.name)) throw new Error('NOT_FOUND');
  if (addDays(periodStart(x.date), 14) <= today || addDays(periodStart(newDate), 14) <= today) throw new Error('PAID');
  if (x.date === newDate) return { start: periodStart(newDate) };
  checkDayLimit(list.filter(e => sameName(e.name, emp.name) && e.date === newDate && e.row !== row), { hours: x.total, minutes: 0 });
  const now = Date.now();
  await db.d1.prepare('UPDATE entries SET date = ?, last_changed = ?, updated_at = ? WHERE row = ?')
    .bind(newDate, emp.name + ' moved from ' + ymdToMdy(x.date) + ', ' + stampInTz(new Date(now), await db.tz()), now, row).run();
  db.forget();
  return { start: periodStart(newDate) };
}

async function changeMyPin(db, pin, newPinValue) {
  const me = await auth(db, pin);
  const np = String(newPinValue || '').trim();
  const minLen = me.role === 'Owner' ? 6 : 4;
  if (!/^\d{4,6}$/.test(np) || np.length < minLen) throw new Error('PIN_FORMAT');
  if (/^(\d)\1+$/.test(np) || '01234567890'.indexOf(np) >= 0 || '09876543210'.indexOf(np) >= 0) throw new Error('PIN_WEAK');
  const all = await db.employees();
  if (all.some(e => e.row !== me.row && e.code === np)) { await failedTry(db); throw new Error('PIN_TAKEN'); }
  await db.d1.prepare('UPDATE employees SET code = ? WHERE row = ?').bind(np, me.row).run();
  db.forget();
  return true;
}

async function getMyPeriod(db, pin, startYmd) {
  const emp = await auth(db, pin);
  const today = await db.today();
  const start = periodStart(validYmd(startYmd) || today);
  const days = [];
  const idx = {};
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    idx[d] = i;
    days.push({ date: d, total: 0, entries: [] });
  }
  (await db.entries()).forEach(x => {
    if (!sameName(x.name, emp.name)) return;
    const i = idx[x.date];
    if (i === undefined) return;
    days[i].entries.push(pickEntry(x));
    days[i].total += x.total;
  });
  let total = 0;
  days.forEach(d => { d.total = round2(d.total); total += d.total; });
  return { name: emp.name, start: start, end: addDays(start, 6), payDate: addDays(start, 14), days: days, total: round2(total),
    editable: today < addDays(start, 14) };
}

/* ======================= OWNER: READS ======================= */

function empOut(e) { return { row: e.row, name: e.name, pin: e.code, active: e.active, role: e.role, rate: e.rate }; }

async function adminGetEmployees(db, pin) { await owner(db, pin); return (await db.employees()).map(empOut); }
async function adminGetQuestions(db, pin) { await owner(db, pin); return db.questions(true); }

async function apiOwnerSnapshot(db, pin) {
  await owner(db, pin);
  return {
    today: await db.today(),
    classes: CLASSES,
    employees: (await db.employees()).map(empOut),
    questions: await db.questions(true),
    dismissed: await db.dismissedKeys(),
    entries: (await db.entries()).map(x => ({ row: x.row, id: x.id, name: x.name, date: x.date, hours: x.hours,
      minutes: x.minutes, total: x.total, answers: x.answers, cls: x.cls }))
  };
}

async function adminWeek(db, pin, startYmd) {
  await owner(db, pin);
  const start = periodStart(validYmd(startYmd) || await db.today());
  const end = addDays(start, 6);
  const emps = (await db.employees()).filter(e => e.role !== 'Owner');
  const sums = {};
  const seen = {};
  (await db.entries()).forEach(x => {
    if (x.date < start || x.date > end) return;
    const k = x.name.toLowerCase();
    seen[k] = x.name;
    sums[k + '|' + x.date] = (sums[k + '|' + x.date] || 0) + x.total;
  });
  const people = emps.map(e => ({ name: e.name, rate: e.rate, active: e.active }));
  Object.keys(seen).forEach(k => {
    if (!people.some(p => p.name.toLowerCase() === k)) people.push({ name: seen[k], rate: 0, active: false, unknown: true });
  });
  let totalHours = 0, totalPay = 0;
  const rows = [];
  people.forEach(p => {
    const k = p.name.toLowerCase();
    const days = [];
    let tot = 0;
    for (let i = 0; i < 7; i++) {
      const v = round2(sums[k + '|' + addDays(start, i)] || 0);
      days.push(v);
      tot += v;
    }
    tot = round2(tot);
    if (!p.active && !tot) return;
    const pay = round2(tot * (p.rate || 0));
    totalHours += tot;
    totalPay += pay;
    rows.push({ name: p.name, days: days, total: tot, rate: p.rate || 0, pay: pay, active: p.active, unknown: !!p.unknown });
  });
  return { start: start, end: end, payDate: addDays(start, 14), today: await db.today(), rows: rows,
    totalHours: round2(totalHours), totalPay: round2(totalPay) };
}

async function adminBreakdown(db, pin, from, to, by, f) {
  await owner(db, pin);
  from = validYmd(from) || '1900-01-01';
  to = validYmd(to) || '2999-12-31';
  const name = String((f && f.name) || '').trim().toLowerCase();
  const q = String((f && f.q) || '').trim().toLowerCase();
  const groups = {};
  let total = 0, count = 0;
  (await db.entries()).forEach(x => {
    if (x.date < from || x.date > to) return;
    if (name && x.name.toLowerCase() !== name) return;
    if (q && (x.name + ' ' + x.cls + ' ' + Object.keys(x.answers).map(k => x.answers[k]).join(' ')).toLowerCase().indexOf(q) < 0) return;
    const keys = by === 'employee' ? [x.name] : by === 'class' ? (x.cls ? [x.cls] : []) : splitMulti(x.answers[by]);
    if (!keys.length) keys.push('(blank)');
    keys.forEach(key => {
      const g = groups[key] || (groups[key] = { value: key, hours: 0, count: 0 });
      g.hours += x.total;
      g.count++;
    });
    total += x.total;
    count++;
  });
  const list = Object.keys(groups).map(k => groups[k]);
  list.forEach(g => { g.hours = round2(g.hours); });
  list.sort((a, b) => b.hours - a.hours);
  return { groups: list, total: round2(total), count: count };
}

async function adminEntries(db, pin, f) {
  await owner(db, pin);
  f = f || {};
  const from = validYmd(f.from) || '1900-01-01';
  const to = validYmd(f.to) || '2999-12-31';
  const name = String(f.name || '').trim().toLowerCase();
  const q = String(f.q || '').trim().toLowerCase();
  const list = (await db.entries()).filter(x => {
    if (x.date < from || x.date > to) return false;
    if (name && x.name.toLowerCase() !== name) return false;
    if (q) {
      const hay = (x.name + ' ' + x.cls + ' ' + Object.keys(x.answers).map(k => x.answers[k]).join(' ')).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });
  list.sort((a, b) => (a.date === b.date ? b.row - a.row : (a.date < b.date ? 1 : -1)));
  const limit = 400;
  return {
    entries: list.slice(0, limit).map(x => ({ id: x.id, name: x.name, date: x.date, hours: x.hours,
      minutes: x.minutes, total: x.total, answers: x.answers, cls: x.cls })),
    more: list.length > limit,
    count: list.length,
    totalHours: round2(list.reduce((s, x) => s + x.total, 0))
  };
}

async function adminBilling(db, pin, from, to, cls) {
  await owner(db, pin);
  from = validYmd(from) || '1900-01-01';
  to = validYmd(to) || '2999-12-31';
  cls = String(cls || '');
  return (await db.entries())
    .filter(x => x.date >= from && x.date <= to && (!cls || (cls === '(none)' ? !x.cls : x.cls === cls)))
    .map(x => ({ date: x.date, name: x.name, total: x.total, answers: x.answers, cls: x.cls }));
}

async function adminMonthEnd(db, pin, year) {
  await owner(db, pin);
  year = Math.floor(Number(year)) || Number((await db.today()).slice(0, 4));
  const months = [(year - 1) + '-12'];
  for (let m = 1; m <= 12; m++) months.push(year + '-' + pad(m));
  const col = {};
  months.forEach((m, i) => { col[m] = i; });
  const people = [], byName = {};
  const add = (name, rate, active) => {
    const p = { name: name, rate: rate || 0, active: active, hours: {} };
    people.push(p);
    byName[name.toLowerCase()] = p;
    return p;
  };
  (await db.employees()).filter(e => e.role !== 'Owner').forEach(e => add(e.name, e.rate, e.active));
  (await db.entries()).forEach(x => {
    const i = col[x.date.slice(0, 7)];
    if (i === undefined) return;
    const p = byName[x.name.toLowerCase()] || add(x.name, 0, false);
    const c = CLASSES.indexOf(x.cls) >= 0 ? x.cls : '';
    const arr = p.hours[c] || (p.hours[c] = months.map(() => 0));
    arr[i] += x.total;
  });
  people.forEach(p => Object.keys(p.hours).forEach(c => { p.hours[c] = p.hours[c].map(round2); }));
  return { year: year, months: months, today: await db.today(), classes: CLASSES,
    people: people.filter(p => p.active || Object.keys(p.hours).length) };
}

async function adminOtherAnswers(db, pin) {
  await owner(db, pin);
  const qs = (await db.questions(true)).filter(q => (q.type === 'select' || q.type === 'multi') && q.options.some(isOther));
  const groups = {};
  (await db.entries()).forEach(x => {
    qs.forEach(q => {
      splitMulti(x.answers[q.id]).forEach(part => {
        const t = otherText(part);
        if (!t) return;
        const k = q.id + '|' + t.toLowerCase();
        const g = groups[k] || (groups[k] = { qid: q.id, text: t, count: 0, hours: 0, names: [] });
        g.count++;
        g.hours += x.total;
        if (g.names.indexOf(x.name) < 0) g.names.push(x.name);
      });
    });
  });
  const list = Object.keys(groups).map(k => groups[k]);
  const dismissed = await db.dismissedKeys();
  list.forEach(g => { g.hours = round2(g.hours); g.dismissed = !!dismissed[g.qid + '|' + g.text.toLowerCase()]; });
  list.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
  return list;
}

/** CSV in the old timesheet layout (same columns as the Google version). */
async function adminExportCsv(db, pin, f) {
  await owner(db, pin);
  f = f || {};
  const qs = await db.questions(true);
  const from = validYmd(f.from) || '1900-01-01';
  const to = validYmd(f.to) || '2999-12-31';
  const name = String(f.name || '').trim().toLowerCase();
  const q = String(f.q || '').trim().toLowerCase();
  const keep = (await db.entries()).filter(x => {
    if (x.date < from || x.date > to) return false;
    if (name && x.name.toLowerCase() !== name) return false;
    if (q) {
      const hay = (x.name + ' ' + Object.keys(x.answers).map(k => x.answers[k]).join(' ')).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });
  keep.sort((a, b) => {
    const n = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    if (n) return n;
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.row - b.row;
  });
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const cell = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const cols = ['Name', 'Month', 'Date'].concat(qs.map(x => x.column).filter(Boolean)).concat(['Hours', 'Minutes', 'Total', 'Class']);
  const lines = [cols.map(cell).join(',')];
  keep.forEach(x => {
    const byCol = {};
    qs.forEach(qq => { byCol[qq.column] = x.answers[qq.id]; });
    const vals = { Name: x.name, Month: MONTHS[Number(x.date.slice(5, 7)) - 1], Date: ymdToMdy(x.date), Hours: x.hours,
      Minutes: x.minutes, Total: x.total.toFixed(2), Class: x.cls };
    lines.push(cols.map(c => cell(c in vals ? vals[c] : byCol[c])).join(','));
  });
  const filename = 'timesheets' + (name ? '_' + name.replace(/[^a-z0-9]+/gi, '-') : '_all-employees') +
    (f.from ? '_' + from : '') + (f.to ? '_to_' + to : '') + '.csv';
  return { csv: '﻿' + lines.join('\r\n'), filename: filename, count: keep.length };
}

/* ======================= OWNER: SAVES ======================= */

async function adminSaveEntry(db, pin, rec) {
  const me = await owner(db, pin);
  rec = rec || {};
  const clean = await cleanEntry(db, rec, await db.questions(true), false);
  const emp = (await db.employees()).find(e => sameName(e.name, rec.name));
  if (!emp) throw new Error('Pick an employee.');
  clean.name = emp.name;
  checkDayLimit((await db.entries()).filter(x => sameName(x.name, emp.name) && x.date === clean.date && (!rec.id || x.id !== rec.id)), clean);
  if (rec.id) {
    const row = await findRowById(db, rec.id);
    if (!row) throw new Error('That entry no longer exists.');
    await writeEntry(db, clean, row, me.name);
  } else {
    await writeEntry(db, clean, 0, me.name + ' (owner)');
  }
  return true;
}

async function adminDeleteEntry(db, pin, id) {
  await owner(db, pin);
  const row = await findRowById(db, id);
  if (!row) throw new Error('That entry no longer exists.');
  await db.d1.batch([
    db.d1.prepare('DELETE FROM entries WHERE row = ?').bind(row),
    db.d1.prepare('INSERT OR REPLACE INTO deleted (id, at) VALUES (?, ?)').bind(String(id), Date.now())
  ]);
  db.forget();
  return true;
}

async function adminSaveQuestion(db, pin, q) {
  await owner(db, pin);
  q = q || {};
  const label = String(q.label || '').trim().slice(0, 200);
  const labelEn = String(q.labelEn || '').trim().slice(0, 200);
  if (!label && !labelEn) throw new Error('Type the question.');
  const type = Q_TYPES.indexOf(q.type) >= 0 ? q.type : 'text';
  const options = (Array.isArray(q.options) ? q.options : []).map(o => String(o).trim()).filter(Boolean).slice(0, 200);
  if ((type === 'select' || type === 'multi') && !options.length) throw new Error('Add at least one choice.');
  const all = await db.questions(true);
  let showIf = null;
  if (q.showIf && q.showIf.q && String(q.showIf.value || '').trim()) {
    if (q.showIf.q === q.id) throw new Error('A question can\'t depend on itself.');
    if (!all.some(x => x.id === q.showIf.q)) throw new Error('The question it depends on no longer exists.');
    showIf = { q: String(q.showIf.q), value: String(q.showIf.value).trim() };
  }
  const classes = {};
  if (q.classes && (type === 'select' || type === 'multi')) {
    Object.keys(q.classes).forEach(k => { if (options.indexOf(k) >= 0 && CLASSES.indexOf(q.classes[k]) >= 0) classes[k] = q.classes[k]; });
  }
  const names = (await db.employees()).map(x => x.name);
  const who = (Array.isArray(q.who) ? q.who : []).map(n => names.find(x => sameName(x, n))).filter(Boolean);
  if (Array.isArray(q.who) && q.who.length && !who.length) throw new Error('Pick at least one person, or choose Everyone.');
  let target = q.id ? all.find(x => x.id === q.id) : null;
  if (q.id && !target) throw new Error('That question no longer exists.');
  if (!target) {
    const base = (labelEn || label).replace(/[\r\n]+/g, ' ').slice(0, 60);
    const used = await db.setting('columns', []);
    let column = base, n = 2;
    while (used.indexOf(column) >= 0 || all.some(x => x.column === column)) column = base + ' ' + (n++);
    target = { id: 'q' + Date.now().toString(36), column: column };
    all.push(target);
  }
  Object.assign(target, { label: label, labelEn: labelEn, type: type,
    options: (type === 'select' || type === 'multi') ? options : [],
    required: !!q.required, active: q.active !== false, who: who, showIf: showIf, classes: classes,
    otherOpt: !!q.otherOpt || q.otherBox === false, otherBox: q.otherBox !== false, when: q.when === 'month' ? 'month' : '' });
  await db.writeQuestions(all);
  await recodeClasses(db);
  return db.questions(true);
}

async function adminDeleteQuestion(db, pin, id) {
  await owner(db, pin);
  const all = await db.questions(true);
  if (!all.some(x => x.id === id)) throw new Error('That question no longer exists.');
  const rest = all.filter(x => x.id !== id);
  rest.forEach(x => { if (x.showIf && x.showIf.q === id) x.showIf = null; });
  await db.writeQuestions(rest);
  return db.questions(true);
}

async function adminMoveQuestion(db, pin, id, dir) {
  await owner(db, pin);
  const all = await db.questions(true);
  const i = all.findIndex(x => x.id === id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i >= 0 && j >= 0 && j < all.length) {
    const t = all[i]; all[i] = all[j]; all[j] = t;
    await db.writeQuestions(all);
  }
  return db.questions(true);
}

async function adminDismissOther(db, pin, qid, text, undo) {
  await owner(db, pin);
  qid = String(qid || '').trim();
  text = String(text || '').trim();
  if (!qid || !text) throw new Error('Nothing to dismiss.');
  const key = qid + '|' + text.toLowerCase();
  if (undo) await db.d1.prepare('DELETE FROM dismissed WHERE key = ?').bind(key).run();
  else await db.d1.prepare('INSERT OR IGNORE INTO dismissed (key, qid, text, at) VALUES (?, ?, ?, ?)').bind(key, qid, text, new Date().toISOString()).run();
  return adminOtherAnswers(db, pin);
}

async function adminPromoteOther(db, pin, qid, text, newName, cls) {
  await owner(db, pin);
  text = String(text || '').trim();
  newName = String(newName || '').trim().replace(/,/g, ';').slice(0, 100);
  if (!text || !newName) throw new Error('Type the name for the new choice.');
  if (isOther(newName)) throw new Error('Pick a different name.');
  const all = await db.questions(true);
  const q = all.find(x => x.id === qid);
  if (!q || (q.type !== 'select' && q.type !== 'multi')) throw new Error('That question no longer exists.');
  const existing = q.options.find(o => o.toLowerCase() === newName.toLowerCase());
  if (existing) newName = existing;
  else {
    const at = q.options.findIndex(isOther);
    if (at >= 0) q.options.splice(at, 0, newName); else q.options.push(newName);
  }
  q.classes = q.classes || {};
  if (CLASSES.indexOf(cls) >= 0) q.classes[newName] = cls;
  await db.writeQuestions(all);

  // Past entries: "Other: Dorsey" -> "Dorsey"
  let updated = 0;
  const stmts = [];
  const { results } = await db.d1.prepare('SELECT row, answers FROM entries').all();
  results.forEach(r => {
    const answers = r.answers ? JSON.parse(r.answers) : {};
    const parts = splitMulti(answers[qid]);
    let hit = false;
    const fixed = parts.map(p => (otherText(p).toLowerCase() === text.toLowerCase() ? (hit = true, newName) : p));
    if (!hit) return;
    const seen = {};
    answers[qid] = fixed.filter(p => (seen[p.toLowerCase()] ? false : (seen[p.toLowerCase()] = true))).join(', ');
    updated++;
    stmts.push(db.d1.prepare('UPDATE entries SET answers = ?, updated_at = ? WHERE row = ?').bind(JSON.stringify(answers), Date.now(), r.row));
  });
  for (let i = 0; i < stmts.length; i += 100) await db.d1.batch(stmts.slice(i, i + 100));
  db.forget();
  await recodeClasses(db);
  return { updated: updated, name: newName, questions: await db.questions(true) };
}

async function adminSaveEmployee(db, pin, emp) {
  const me = await owner(db, pin);
  emp = emp || {};
  const name = String(emp.name || '').trim().slice(0, 80);
  if (!name) throw new Error('Type a name.');
  const role = emp.role === 'Owner' ? 'Owner' : 'Employee';
  let np = String(emp.pin || '').trim();
  const rate = Math.max(0, Number(emp.rate) || 0);
  const active = emp.active !== false;
  const all = await db.employees();
  const row = Number(emp.row) || 0;
  const current = row ? all.find(e => e.row === row) : null;
  if (row && !current) throw new Error('That person is no longer on the list.');
  if (all.some(e => e.row !== row && sameName(e.name, name))) throw new Error('Someone already has that name.');
  const used = {};
  all.forEach(e => { if (e.row !== row) used[e.code] = true; });
  if (!np) np = newPin(Object.assign({}, used), role === 'Owner' ? 6 : 4);
  if (!/^\d{4,6}$/.test(np)) throw new Error('PIN must be 4 to 6 digits.');
  if (role === 'Owner' && np.length < 6) throw new Error('Owner PINs must be 6 digits.');
  if (used[np]) throw new Error('Someone else already has that PIN.');
  const ownersLeft = all.filter(e => e.role === 'Owner' && e.active && e.row !== row).length;
  if (!ownersLeft && (role !== 'Owner' || !active)) throw new Error('You need at least one active owner.');

  if (current) {
    await db.d1.prepare('UPDATE employees SET name = ?, code = ?, active = ?, role = ?, rate = ? WHERE row = ?')
      .bind(name, np, active ? 1 : 0, role, rate, row).run();
    if (!sameName(current.name, name)) {
      // Renaming also renames their past entries and the "who sees it" lists
      const { results } = await db.d1.prepare('SELECT row, name FROM entries').all();
      const stmts = results.filter(r => sameName(r.name, current.name))
        .map(r => db.d1.prepare('UPDATE entries SET name = ?, updated_at = ? WHERE row = ?').bind(name, Date.now(), r.row));
      for (let i = 0; i < stmts.length; i += 100) await db.d1.batch(stmts.slice(i, i + 100));
      const qs = await db.questions(true);
      let touched = false;
      qs.forEach(q => { q.who = q.who.map(n => { if (sameName(n, current.name)) { touched = true; return name; } return n; }); });
      if (touched) await db.writeQuestions(qs);
    }
  } else {
    const max = await db.d1.prepare('SELECT MAX(row) AS m FROM employees').first();
    await db.d1.prepare('INSERT INTO employees (row, name, code, active, role, rate) VALUES (?, ?, ?, ?, ?, ?)')
      .bind((max && max.m ? max.m : 1) + 1, name, np, active ? 1 : 0, role, rate).run();
  }
  db.forget();
  const list = await db.employees();
  const self = list.find(e => e.row === me.row);
  return { employees: list.map(empOut), yourPin: self ? self.code : '' };
}

/* ======================= MOVING DATA IN AND OUT ======================= */

/**
 * Loads everything from the Google Sheet (sent by Apps Script). Replaces what is here.
 * Allowed only when the database is still empty, or with an active owner PIN from this database.
 */
async function apiImport(db, pin, data) {
  const count = await db.d1.prepare('SELECT COUNT(*) AS n FROM employees').first();
  if (count && count.n > 0) await owner(db, pin);
  data = data || {};
  if (!Array.isArray(data.employees) || !data.employees.some(e => e.role === 'Owner' && e.active)) throw new Error('IMPORT_NEEDS_OWNER');
  const stmts = [
    db.d1.prepare('DELETE FROM entries'), db.d1.prepare('DELETE FROM employees'), db.d1.prepare('DELETE FROM dismissed'),
    db.d1.prepare('DELETE FROM deleted'), db.d1.prepare('DELETE FROM fails')
  ];
  data.employees.forEach(e => stmts.push(db.d1.prepare('INSERT INTO employees (row, name, code, active, role, rate) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(Number(e.row), str(e.name), str(e.code), e.active ? 1 : 0, e.role === 'Owner' ? 'Owner' : 'Employee', Number(e.rate) || 0)));
  const now = Date.now();
  (data.entries || []).forEach(x => stmts.push(db.d1.prepare(`INSERT INTO entries (row, id, name, date, hours, minutes, total, answers, cls,
    submitted_at, entered_by, last_changed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(Number(x.row), str(x.id) || uuid(), str(x.name), x.date, Number(x.hours) || 0, Number(x.minutes) || 0, Number(x.total) || 0,
      JSON.stringify(x.answers || {}), str(x.cls), str(x.submittedAt), str(x.enteredBy), str(x.lastChanged), now)));
  Object.keys(data.dismissed || {}).forEach(k => stmts.push(db.d1.prepare('INSERT OR IGNORE INTO dismissed (key, qid, text, at) VALUES (?, ?, ?, ?)')
    .bind(k, k.split('|')[0], k.split('|').slice(1).join('|'), '')));
  for (let i = 0; i < stmts.length; i += 100) await db.d1.batch(stmts.slice(i, i + 100));
  await db.setSetting('questions', (data.questions || []).map((q, i) => normalizeQuestion(q, i + 1)));
  await db.setSetting('columns', data.columns || []);
  await db.setSetting('tz', data.tz || DEFAULT_TZ);
  await db.setSetting('importedAt', new Date().toISOString());
  db.forget();
  const e = await db.d1.prepare('SELECT COUNT(*) AS n, ROUND(SUM(total), 2) AS h FROM entries').first();
  return { entries: e.n, hours: e.h, employees: data.employees.length, questions: (data.questions || []).length };
}

/** Everything that changed since `since` (ms), for the Google Sheet copy kept by Apps Script. */
async function apiSyncPull(db, pin, since) {
  await owner(db, pin);
  since = Number(since) || 0;
  const now = Date.now();
  const { results } = await db.d1.prepare(`SELECT row, id, name, date, hours, minutes, total, answers, cls, submitted_at, entered_by,
    last_changed FROM entries WHERE updated_at > ? ORDER BY row`).bind(since).all();
  const del = await db.d1.prepare('SELECT id FROM deleted WHERE at > ?').bind(since).all();
  return {
    now: now, tz: await db.tz(),
    entries: results.map(r => ({ id: r.id, name: r.name, date: r.date, hours: r.hours, minutes: r.minutes, total: r.total,
      answers: r.answers ? JSON.parse(r.answers) : {}, cls: r.cls, submittedAt: r.submitted_at, enteredBy: r.entered_by,
      lastChanged: r.last_changed })),
    deleted: del.results.map(r => r.id),
    employees: (await db.employees()).map(empOut),
    questions: await db.questions(true),
    dismissed: await db.dismissedKeys()
  };
}
