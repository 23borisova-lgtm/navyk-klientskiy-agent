/**
 * Заявки клиентского агента → Google-таблица.
 *
 * Куда вставлять: таблица → Расширения → Apps Script → заменить всё содержимое этим файлом →
 * вписать SECRET ниже → Сохранить → Развернуть → Новое развёртывание → Веб-приложение,
 * «Выполнять от имени: я», «У кого есть доступ: все». Адрес …/exec — в CRM_WEBHOOK_URL.
 * Подробно — references/crm.md, раздел «Google-таблица за 10 минут».
 *
 * Агент шлёт POST с JSON: name, phone, what, channel, source, note, created_at, secret.
 * Apps Script не видит заголовков запроса, поэтому секрет приходит полем в теле.
 */

// Та же строка, что CRM_WEBHOOK_SECRET в /root/.claude/channels/<slug>-crm/.env на сервере.
// Длинная и случайная: адрес веб-приложения открыт всем, секрет — единственный замок.
const SECRET = 'ВСТАВЬТЕ-СЮДА-СЕКРЕТ';

const SHEET_NAME = 'Заявки';
const HEADER = ['Дата', 'Имя', 'Телефон', 'Что хочет', 'Канал', 'Откуда', 'Статус'];

function doPost(e) {
  let data;
  try {
    data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return reply_({ ok: false, error: 'не JSON' });
  }
  if (!SECRET || SECRET === 'ВСТАВЬТЕ-СЮДА-СЕКРЕТ') {
    return reply_({ ok: false, error: 'в скрипте не задан SECRET' });
  }
  if (String(data.secret || '') !== SECRET) {
    return reply_({ ok: false, error: 'неверный секрет' });
  }

  // Две заявки в одну секунду не должны затереть друг друга.
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = sheet_();
    sheet.appendRow([
      data.created_at ? new Date(data.created_at) : new Date(),
      clean_(data.name),
      // Апостроф: иначе таблица превратит 79001234567 в число 7,9E+10 и съест плюс.
      data.phone ? "'+" + String(data.phone).replace(/\D/g, '') : '',
      clean_(data.what),
      clean_(data.channel),
      clean_(data.source),
      'новая',
    ]);
    return reply_({ ok: true, row: sheet.getLastRow() });
  } finally {
    lock.releaseLock();
  }
}

// Открыть адрес …/exec в браузере — проверка, что развёртывание живое. Заявок не создаёт.
function doGet() {
  return reply_({ ok: true, hint: 'веб-приложение работает; заявки принимаются только POST' });
}

function sheet_() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = book.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = book.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADER);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADER.length).setFontWeight('bold');
  }
  return sheet;
}

// Текст клиента не должен стать формулой: строка, начинающаяся с = + - @, в таблице исполнится.
function clean_(v) {
  const s = String(v == null ? '' : v).slice(0, 1000);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
