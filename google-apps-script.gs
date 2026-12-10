/**
 * BallourTrade — Google Apps Script Webhook
 *
 * انشر هذا الملف كـ Web app (Execute as: Me, Who has access: Anyone).
 * ضع رابط /exec في GOOGLE_SHEET_WEBHOOK_URL داخل .env على السيرفر.
 *
 * يستقبل:
 *   backup       → يعيد كتابة Users / Subscriptions / Payments بالكامل
 *   payment      → يضيف أو يحدّث صفًا في Payments
 *   leaderboard  → يضيف أو يحدّث صفًا في Leaderboard
 *   event        → يضيف صفًا في Events (تسجيل، تفعيل، تغيير اشتراك…)
 */

var SHEETS = {
  users: 'Users',
  subscriptions: 'Subscriptions',
  payments: 'Payments',
  leaderboard: 'Leaderboard',
  events: 'Events'
};

function doGet() {
  var sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.leaderboard);
  if (!sheet || sheet.getLastRow() < 2) return json_({ ok: true, rows: [] });
  var values = sheet.getDataRange().getValues();
  var headers = values.shift().map(String);
  var rows = values.map(function (row) {
    var item = {};
    headers.forEach(function (key, i) { item[key] = row[i]; });
    return item;
  });
  return json_({ ok: true, headers: headers, rows: rows });
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var type = String(body.type || (body.event ? 'event' : '')).toLowerCase();
    if (type === 'backup') backup_(body);
    else if (type === 'payment') upsert_(SHEETS.payments, 'txId', body);
    else if (type === 'leaderboard') upsert_(SHEETS.leaderboard, 'traderId', body);
    else append_(SHEETS.events, body, ['ts', 'type', 'event', 'userId', 'traderId', 'email', 'name', 'phone', 'plan', 'details']);
    return json_({ ok: true, type: type || 'event' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function backup_(body) {
  write_(SHEETS.users, ['traderId', 'userId', 'username', 'email', 'fullName', 'phone', 'role', 'plan', 'planExpires', 'active', 'status', 'createdAt'],
    (body.users || []).map(function (u) {
      return [u.traderId, u.id, u.username, u.email, u.fullName, u.phone, u.role, u.plan, u.planExpires, u.active, u.status, u.createdAt];
    }));
  var subs = body.subscriptions || body.payments || [];
  write_(SHEETS.subscriptions, ['id', 'traderId', 'userId', 'plan', 'amount', 'status', 'method', 'reference', 'createdAt'],
    subs.map(function (s) {
      return [s.id, s.traderId, s.userId, s.plan, s.amount, s.status, s.method, s.reference, s.createdAt];
    }));
  write_(SHEETS.payments, ['txId', 'traderId', 'userId', 'plan', 'amount', 'status', 'method', 'reference', 'createdAt'],
    subs.map(function (s) {
      return [s.txId || s.id, s.traderId, s.userId, s.plan, s.amount, s.status, s.method, s.reference, s.createdAt];
    }));
}

function upsert_(name, key, body) {
  var sheet = ensure_(name, Object.keys(body));
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  var keyIndex = headers.indexOf(key);
  var row = headers.map(function (h) { return body[h] !== undefined ? body[h] : ''; });
  if (keyIndex >= 0) {
    var last = sheet.getLastRow();
    if (last > 1) {
      var keys = sheet.getRange(2, keyIndex + 1, last - 1, 1).getValues();
      for (var i = 0; i < keys.length; i++) {
        if (String(keys[i][0]) === String(body[key])) {
          sheet.getRange(i + 2, 1, 1, row.length).setValues([row]);
          return;
        }
      }
    }
  }
  sheet.appendRow(row);
}

function append_(name, body, preferred) {
  var headers = preferred.filter(function (h) { return body[h] !== undefined; });
  Object.keys(body).forEach(function (h) { if (headers.indexOf(h) === -1) headers.push(h); });
  var sheet = ensure_(name, headers);
  var actual = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  sheet.appendRow(actual.map(function (h) { return body[h] !== undefined ? body[h] : ''; }));
}

function ensure_(name, headers) {
  var ss = SpreadsheetApp.getActive();
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sheet.getLastRow() === 0) write_(name, headers, []);
  return sheet;
}

function write_(name, headers, rows) {
  var ss = SpreadsheetApp.getActive();
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  sheet.clearContents();
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  if (rows.length) sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
  sheet.getRange(1, 1, 1, headers.length)
    .setFontWeight('bold')
    .setBackground('#0B0E11')
    .setFontColor('#F0B90B');
  sheet.setFrozenRows(1);
  if (sheet.getLastColumn() > 1) sheet.autoResizeColumns(1, sheet.getLastColumn());
}

function json_(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
