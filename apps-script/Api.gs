/**
 * Api.gs — JSON API for the fast Mis Horas page hosted on GitHub Pages.
 *
 * Added December 2026. This file only ADDS things: it does not change any existing
 * function, sheet, tab, column or PIN. The old app link (doGet) keeps working.
 *
 * The page sends:  POST  {"fn": "<function name>", "args": [ ... ]}   (Content-Type: text/plain)
 * and gets back:         {"ok": true, "result": ...}  or  {"ok": false, "error": "BAD_PIN"}
 *
 * Every function listed below already checks the PIN itself (auth_ / owner_), exactly as
 * it does for the old app, so this API grants nothing the old app did not.
 */
const API_FUNCTIONS = [
  // employee screens
  'login', 'changeMyPin', 'submitEntry', 'getMyPeriod', 'changeMyEntryDate',
  // owner screens
  'adminGetEmployees', 'adminWeek', 'adminEntries', 'adminBreakdown', 'adminSaveTextToDrive',
  'adminExportCsv', 'adminSaveCsvToDrive', 'adminDeleteEntry', 'adminSaveEntry', 'adminGetQuestions',
  'adminBilling', 'adminFieldTicket', 'adminMonthEnd', 'adminOtherAnswers', 'adminDismissOther',
  'adminPromoteOther', 'adminMoveQuestion', 'adminDeleteQuestion', 'adminSaveQuestion', 'adminSaveEmployee'
];

function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const fn = String(req.fn || '');
    const args = Array.isArray(req.args) ? req.args : [];
    let result;
    if (fn === 'apiSubmitQueued') result = apiSubmitQueued_(args[0], args[1], args[2]);
    else if (fn === 'apiPing') result = { time: new Date().toISOString() };
    else if (fn === 'apiOwnerSnapshot') result = apiOwnerSnapshot_(args[0]);
    else if (API_FUNCTIONS.indexOf(fn) >= 0 && typeof apiRoot_()[fn] === 'function') result = apiRoot_()[fn].apply(null, args);
    else throw new Error('UNKNOWN_ACTION');
    out = { ok: true, result: result === undefined ? null : result };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * Everything the owner screens read, in one trip (owner PIN only). The page keeps it in memory
 * and works out Week & payroll, Entries & reports, Billing, Month-end and "Other" answers on the
 * device, so tabs open instantly. Saves still go through the normal functions.
 */
function apiOwnerSnapshot_(pin) {
  owner_(pin);
  ensureIds_();
  return {
    today: todayYmd_(),
    classes: CLASSES,
    employees: getEmployees_().map(e => ({ row: e.row, name: e.name, pin: e.code, active: e.active, role: e.role, rate: e.rate })),
    questions: getQuestions_(true),
    dismissed: dismissedKeys_(),
    entries: readEntries_().map(x => ({ row: x.row, id: x.id, name: x.name, date: x.date, hours: x.hours,
      minutes: x.minutes, total: x.total, answers: x.answers, cls: x.cls }))
  };
}

/** The script's global scope, where the app's functions live. */
function apiRoot_() {
  return typeof globalThis !== 'undefined' ? globalThis : (function () { return this; })();
}

/**
 * Saves one entry that the phone queued (possibly while offline).
 * Same checks as submitEntry (PIN, required answers, 12-hour day limit), but:
 *  - the phone already asked the "you already sent hours for this day" question, and
 *  - the phone's token is stored as the Entry ID, so a retry never creates a second row.
 */
function apiSubmitQueued_(pin, e, token) {
  const emp = auth_(pin);
  e = e || {};
  token = String(token || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  const rec = cleanEntry_(e, questionsFor_(emp), true);
  rec.name = emp.name;
  return withLock_(() => {
    const all = readEntries_();
    if (token) {
      const prev = all.find(x => x.id === token);
      if (prev) return { saved: false, already: true, start: periodStart_(prev.date) };
    }
    const start = periodStart_(rec.date), end = addDays_(start, 6);
    const mine = all.filter(x => sameName_(x.name, emp.name) && x.date >= start && x.date <= end);
    checkDayLimit_(mine.filter(x => x.date === rec.date), rec);
    writeEntry_(rec, 0, emp.name);
    if (token) {
      const sh = SpreadsheetApp.getActive().getSheetByName(SHEET_ENTRIES);
      const col = entryHeaders_().indexOf('Entry ID') + 1;
      if (col > 0) sh.getRange(sh.getLastRow(), col).setValue(token);
    }
    const total = mine.reduce((s, x) => s + x.total, 0) + rec.hours + rec.minutes / 60;
    return { saved: true, start: start, total: round2_(total) };
  });
}
