/**
 * 企劃書規劃表雙向同步：找出檔名含「企劃書」的 Google 文件，讀取規劃表交給專案回報中心，
 * 並把回報中心的修改寫回同一張規劃表。規劃表以外的內容、行事曆與 Firebase 都不會更動。
 */
const CONFIG = Object.freeze({
  // 與回報中心 app.js 相同的 Firebase 網頁識別碼，用來核對登入者身分。
  firebaseApiKey: 'AIzaSyDsnZYISd2r9SjfgmvZVUehNRj9q8oCkvI',
  nameKeywords: ['企劃書', '企畫書'],
  excludedName: /副本|範本|模板|template/i,
  intervalMinutes: 10,
});
// 選填設定放在「專案設定 → 指令碼屬性」，避免文件識別碼與信箱進入公開的程式庫：
//   folderId      只讀這個資料夾第一層的企劃書
//   documentIds   檔名搜尋找不到、但一定要納入的文件 ID（逗號分隔）
//   allowedEmails 公司網域以外也能使用的登入信箱（逗號分隔）
function setting_(name) { return String(PropertiesService.getScriptProperties().getProperty(name) || '').split(/[\s,]+/).filter(Boolean); }
/** 手動指定的文件，加上從網站新增的文件；後者各存一個 added_ 屬性，同時新增也不會互相覆蓋。 */
function documentIds_() {
  const added = PropertiesService.getScriptProperties().getKeys().filter(key => key.startsWith('added_')).map(key => key.slice(6));
  return [...new Set(setting_('documentIds').concat(added))];
}
const COLUMNS = Object.freeze({
  process: ['流程', '分類', '階段'],
  name: ['名稱'],
  detail: ['細項', '內容'],
  date: ['完成日期', '預計完成日期'],
  approval: ['確認狀態'],
  status: ['狀態', '執行狀態'],
  note: ['備註'],
});
const TEMPLATE = ['流程', '名稱', '細項', '完成日期', '確認狀態', '狀態', '備註'];
const DOCUMENT_TYPE = 'application/vnd.google-apps.document';
const REQUIRED = ['name', 'detail', 'date', 'status'];
const SNAPSHOT_KEY = 'snapshot_v3';
const PUBLIC_MAIL = /@(gmail|googlemail|outlook|hotmail|yahoo|icloud)\./i;
const EDIT_ROLES = ['owner', 'organizer', 'fileOrganizer', 'writer'];

/** 第一次使用：授權、試讀，並建立定時更新。 */
function enableMasterSync() {
  const snapshot = refreshSnapshot_();
  const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'scheduledRefresh');
  if (!exists) ScriptApp.newTrigger('scheduledRefresh').timeBased().everyMinutes(CONFIG.intervalMinutes).create();
  logSnapshot_(snapshot);
}
function disableMasterSync() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'scheduledRefresh').forEach(t => ScriptApp.deleteTrigger(t));
}
function scheduledRefresh() { refreshSnapshot_(); }
function previewMasterTables() { logSnapshot_(buildSnapshot_()); }
function logSnapshot_(snapshot) {
  console.log(JSON.stringify({
    documents: snapshot.documents.map(d => d.name + '：' + d.rows.length + ' 列'),
    issues: snapshot.issues,
  }, null, 2));
}

/* ---------- 網站連線 ---------- */

function doPost(e) {
  try {
    const request = JSON.parse(e && e.postData && e.postData.contents || '{}');
    const email = verifyUser_(request.idToken);
    if (!isAllowed_(email)) return json_({ok: false, code: 'not_allowed', email: email});
    if (request.action === 'create' || request.action === 'add') {
      const added = request.action === 'create' ? createDocument_(request.name, email) : addDocument_(request.documentId, email);
      return json_(Object.assign({ok: true, added: added}, appendDocument_(added)));
    }
    if (['update', 'insert', 'delete'].includes(request.action)) return json_({ok: true, document: editPlan_(request, email)});
    const cached = getLarge_(SNAPSHOT_KEY);
    const age = cached ? Date.now() - Date.parse(cached.generatedAt) : Infinity;
    const snapshot = cached && !(request.refresh === true && age > 60000) ? cached : refreshSnapshot_();
    return json_(Object.assign({ok: true}, snapshot));
  } catch (error) {
    console.error(error);
    const result = {ok: false, code: typeof error.code === 'string' ? error.code : 'failed'};
    if (error.document) result.document = error.document;
    return json_(result);
  }
}
function json_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
function fail_(code) { const error = new Error(code); error.code = code; return error; }

/** 由 Google 驗證 Firebase 登入憑證；憑證必須屬於回報中心這個 Firebase 專案。 */
function verifyUser_(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 5000) throw fail_('sign_in_required');
  const cache = CacheService.getScriptCache();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken);
  const key = 'user_' + Utilities.base64EncodeWebSafe(digest);
  const known = cache.get(key);
  if (known) return known;
  const response = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + CONFIG.firebaseApiKey, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({idToken: idToken}), muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) throw fail_('sign_in_required');
  const user = (JSON.parse(response.getContentText()).users || [])[0];
  if (!user || !user.email || user.emailVerified !== true || user.disabled) throw fail_('sign_in_required');
  const email = String(user.email).toLowerCase();
  cache.put(key, email, 300);
  return email;
}
function ownerEmail_() { return String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); }
function isAllowed_(email) {
  const owner = ownerEmail_();
  if (owner && email === owner) return true;
  if (setting_('allowedEmails').some(item => item.toLowerCase() === email)) return true;
  return !!owner && !PUBLIC_MAIL.test(owner) && email.split('@')[1] === owner.split('@')[1];
}
/** 依文件本身的分享設定判斷；群組成員無法辨識，需直接分享給個人。 */
function hasPermission_(id, email, roles) {
  if (email === ownerEmail_()) return true;
  try {
    const list = Drive.Permissions.list(id, {fields: 'permissions(type,role,emailAddress,domain)', supportsAllDrives: true, pageSize: 100}).permissions || [];
    return list.some(item => (!roles || roles.includes(item.role)) && (item.type === 'anyone' ||
      (item.type === 'user' && String(item.emailAddress || '').toLowerCase() === email) ||
      (item.type === 'domain' && String(item.domain || '').toLowerCase() === email.split('@')[1])));
  } catch (error) { console.error(error); return false; }
}

/* ---------- 新增與加入企劃書 ---------- */

/** 建立「名稱_企劃書」並放入空白規劃表；檔案屬於部署者，另開編輯權給提出的人。 */
function createDocument_(name, email) {
  const title = String(name || '').replace(/[<>\r\n]/g, ' ').trim().slice(0, 80);
  if (!title || CONFIG.excludedName.test(title)) throw fail_('bad_name');
  const folderId = setting_('folderId')[0];
  const resource = {name: title + '_企劃書', mimeType: DOCUMENT_TYPE};
  if (folderId) resource.parents = [folderId];
  let file;
  try { file = Drive.Files.create(resource, null, {fields: 'id,name', supportsAllDrives: true}); }
  catch (error) { console.error(error); throw fail_('create_failed'); }
  rememberDocument_(file.id);
  const added = {id: file.id, name: file.name};
  try { writeTemplate_(file.id, [TEMPLATE], 6); }
  catch (error) { console.error(error); added.note = '文件已建立，但規劃表沒有放進去，請手動貼上規劃表'; }
  if (email !== ownerEmail_()) {
    try { Drive.Permissions.create({type: 'user', role: 'writer', emailAddress: email}, file.id, {sendNotificationEmail: false, supportsAllDrives: true}); }
    catch (error) { console.error(error); added.note = '文件已建立，但沒有成功分享給你，請向負責企劃書連線的人索取權限'; }
  }
  return added;
}
function writeTemplate_(id, texts, rowCount) {
  Docs.Documents.batchUpdate({requests: [{insertTable: {rows: rowCount, columns: TEMPLATE.length, location: {index: 1}}}]}, id);
  const table = Docs.Documents.get(id, {includeTabsContent: true}).tabs[0].documentTab.body.content.find(block => block.table).table;
  // 由後往前填，前面儲存格的位置才不會被推移。
  const requests = texts.flatMap((row, r) => row.map((text, c) => ({text: text, bold: r === 0, at: table.tableRows[r].tableCells[c].content[0].startIndex})))
    .filter(item => item.text).reverse().flatMap(item => [{insertText: {text: item.text, location: {index: item.at}}}].concat(item.bold ?
      [{updateTextStyle: {textStyle: {bold: true}, fields: 'bold', range: {startIndex: item.at, endIndex: item.at + item.text.length}}}] : []));
  Docs.Documents.batchUpdate({requests: requests}, id);
}
/** 加入檔名搜尋不到的文件；提出的人必須本來就能開啟這份文件。 */
function addDocument_(id, email) {
  if (!/^[\w-]{20,100}$/.test(String(id || ''))) throw fail_('not_document');
  let file;
  try { file = Drive.Files.get(id, {fields: 'id,name,mimeType,trashed,modifiedTime', supportsAllDrives: true}); }
  catch (error) { throw fail_('no_access'); }
  if (!hasPermission_(id, email)) throw fail_('ask_owner');
  if (file.trashed || file.mimeType !== DOCUMENT_TYPE) throw fail_('not_document');
  rememberDocument_(id);
  return {id: file.id, name: file.name, modifiedTime: file.modifiedTime};
}
function rememberDocument_(id) {
  // 不使用更新彙整的鎖，定時更新跑很久時也能立即新增。
  if (!documentIds_().includes(id)) PropertiesService.getScriptProperties().setProperty('added_' + id, '1');
}

/* ---------- 讀取 ---------- */

/** 只讀剛加入的這一份並放進現有彙整；全部重讀可能超過一分鐘，會讓網站停在「處理中」。 */
function appendDocument_(added) {
  const file = {id: added.id, name: added.name, modifiedTime: added.modifiedTime || new Date().toISOString()}, documents = [], issues = [];
  collect_(file, documents, issues, () => readDocument_(file.id));
  const snapshot = getLarge_(SNAPSHOT_KEY);
  if (!snapshot) {
    // 文件已經建好，彙整暫時讀不到也不能回報成新增失敗。
    try { return refreshSnapshot_(); } catch (error) { console.error(error); return {}; }
  }
  snapshot.documents = snapshot.documents.filter(doc => doc.id !== file.id).concat(documents).sort(byName_);
  snapshot.issues = snapshot.issues.filter(issue => issue.id !== file.id).concat(issues);
  putLarge_(SNAPSHOT_KEY, snapshot);
  return snapshot;
}
function byName_(a, b) { return a.name.localeCompare(b.name, 'zh-Hant'); }
/** 讀得到規劃表就列入 documents，否則在 issues 留下原因。 */
function collect_(file, documents, issues, read) {
  try {
    const parsed = read();
    if (parsed.reason) issues.push({id: file.id, name: file.name, reason: parsed.reason});
    else documents.push(entry_(file, parsed));
  } catch (error) {
    console.error(file.name, error);
    issues.push({id: file.id, name: file.name, reason: '暫時無法讀取文件'});
  }
}
function refreshSnapshot_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    const cached = getLarge_(SNAPSHOT_KEY);
    if (cached) return cached;
    throw fail_('busy');
  }
  try {
    const snapshot = buildSnapshot_();
    putLarge_(SNAPSHOT_KEY, snapshot);
    return snapshot;
  } finally { lock.releaseLock(); }
}
function editedAt_(id) { return Number(CacheService.getScriptCache().get('edited_' + id)) || 0; }
/* 只要規劃表用得到的欄位；分頁最多三層。新增會用到的欄位時，這裡也要加。 */
const CELL_FIELDS = 'content(startIndex,endIndex,paragraph(elements(startIndex,endIndex,textRun(content,textStyle(link)),dropdown,dateElement,person,richLink))),tableCellStyle(rowSpan)';
const TAB_FIELDS = 'tabProperties(tabId,title),documentTab(dropdownDefinitions,body(content(startIndex,table(tableRows(tableCells(' + CELL_FIELDS + '))))))';
const DOCUMENT_FIELDS = 'revisionId,tabs(' + TAB_FIELDS + ',childTabs(' + TAB_FIELDS + ',childTabs(' + TAB_FIELDS + ')))';
/** 直接呼叫 Docs API 讀取文件。內建的 Docs 服務處理大型文件很慢，雷射槍企劃書一次要二十多秒，這樣讀不到一秒。 */
function fetchDocument_(id) {
  try {
    const response = UrlFetchApp.fetch('https://docs.googleapis.com/v1/documents/' + encodeURIComponent(id) + '?includeTabsContent=true&prettyPrint=false&fields=' + encodeURIComponent(DOCUMENT_FIELDS),
      {headers: {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()}, muteHttpExceptions: true});
    if (response.getResponseCode() === 200) return JSON.parse(response.getContentText());
    console.warn('Docs API ' + response.getResponseCode(), id);
  } catch (error) { console.warn(String(error), id); }
  // 讀不到時改用原本較慢的方式，權限等錯誤也由它回報。
  return Docs.Documents.get(id, {includeTabsContent: true});
}
function readDocument_(id) { return parseDocument_(fetchDocument_(id)); }
function entry_(file, parsed) {
  return {id: file.id, name: file.name, modifiedAt: file.modifiedTime, url: 'https://docs.google.com/document/d/' + file.id + '/edit?tab=' + parsed.tabId,
    columns: parsed.columns, rows: parsed.rows, warnings: parsed.warnings};
}
function buildSnapshot_() {
  const issues = [], documents = [], started = Date.now(), before = documentIds_(), files = listFiles_(issues);
  files.forEach(file => collect_(file, documents, issues, () => {
    const key = 'doc3_' + file.id + '_' + file.modifiedTime;
    // 雲端硬碟的修改時間會延遲，剛從網站改過的文件一律重讀。
    let parsed = editedAt_(file.id) ? null : getLarge_(key);
    if (!parsed) {
      parsed = readDocument_(file.id);
      if (!editedAt_(file.id)) putLarge_(key, parsed);
    }
    return parsed;
  }));
  // 彙整期間又被改過的文件再讀一次，避免用舊內容蓋掉剛存好的修改。
  documents.forEach((doc, index) => {
    if (editedAt_(doc.id) < started) return;
    try { const parsed = readDocument_(doc.id); if (!parsed.reason) documents[index] = entry_({id: doc.id, name: doc.name, modifiedTime: doc.modifiedAt}, parsed); }
    catch (error) { console.error(doc.name, error); }
  });
  // 彙整期間才從網站新增的文件不在清單裡，補讀後才不會從畫面上消失。
  documentIds_().filter(id => !before.includes(id) && !files.some(file => file.id === id)).forEach(id => {
    try { const file = Drive.Files.get(id, {fields: 'id,name,modifiedTime', supportsAllDrives: true}); collect_(file, documents, issues, () => readDocument_(id)); }
    catch (error) { console.error(id, error); }
  });
  documents.sort(byName_);
  return {generatedAt: new Date().toISOString(), documents: documents, issues: issues};
}

function listFiles_(issues) {
  const files = {};
  const fields = 'id,name,modifiedTime,trashed,mimeType';
  const add = file => {
    if (file.trashed || file.mimeType !== DOCUMENT_TYPE) return;
    files[file.id] = file;
  };
  // Drive 的檔名搜尋只比對字首，因此同時查內文，再以完整檔名確認。
  const folderId = setting_('folderId')[0];
  const terms = CONFIG.nameKeywords.map(word => "name contains '" + word + "' or fullText contains '" + word + "'").join(' or ');
  const query = "mimeType = '" + DOCUMENT_TYPE + "' and trashed = false and (" + terms + ')' +
    (folderId ? " and '" + folderId + "' in parents" : '');
  let pageToken;
  do {
    const options = {q: query, corpora: 'allDrives', includeItemsFromAllDrives: true, supportsAllDrives: true, pageSize: 200,
      fields: 'nextPageToken,incompleteSearch,files(' + fields + ')'};
    if (pageToken) options.pageToken = pageToken;
    const page = Drive.Files.list(options);
    if (page.incompleteSearch) issues.push({id: '', name: '雲端硬碟搜尋', reason: '部分共用雲端硬碟未搜尋完成'});
    (page.files || []).filter(file => CONFIG.nameKeywords.some(word => file.name.includes(word)) && !CONFIG.excludedName.test(file.name)).forEach(add);
    pageToken = page.nextPageToken;
  } while (pageToken);
  documentIds_().filter(id => !files[id]).forEach(id => {
    try { add(Drive.Files.get(id, {fields: fields, supportsAllDrives: true})); }
    catch (error) { issues.push({id: id, name: '指定的企劃書 ' + id.slice(0, 8) + '…', reason: '沒有讀取權限或文件已移除'}); }
  });
  return Object.keys(files).map(id => files[id]);
}

/** 從 Docs API 的文件內容找出規劃表；不認得的欄位以 col＋欄號保留，同樣可以修改。 */
function findTable_(raw) {
  const candidates = [];
  const visit = tabs => (tabs || []).forEach(tab => {
    const content = tab.documentTab && tab.documentTab.body && tab.documentTab.body.content || [];
    content.filter(block => block.table).forEach(block => {
      const first = (block.table.tableRows || [])[0];
      if (!first) return;
      const definitions = tab.documentTab.dropdownDefinitions || {}, used = {};
      const fields = first.tableCells.map((cell, c) => {
        const title = cellText_(cell.content, definitions).replace(/\s+/g, '');
        const known = Object.keys(COLUMNS).find(key => !used[key] && COLUMNS[key].includes(title));
        if (known) used[known] = true;
        return {key: known || 'col' + c, title: title};
      });
      if (REQUIRED.every(key => used[key])) {
        candidates.push({table: block.table, startIndex: block.startIndex, fields: fields, definitions: definitions,
          tabId: tab.tabProperties.tabId, planned: /規劃|時程/.test(tab.tabProperties.title || '')});
      }
    });
    visit(tab.childTabs);
  });
  visit(raw.tabs);
  if (!candidates.length) return {reason: '找不到規劃表（需有名稱、細項或內容、完成日期、狀態欄）'};
  return Object.assign({count: candidates.length}, candidates.find(item => item.planned) || candidates[0]);
}
function parseDocument_(raw) {
  const source = findTable_(raw);
  if (source.reason) return {reason: source.reason};
  const table = readTable_(source);
  if (source.count > 1) table.warnings.push('文件內有 ' + source.count + ' 張規劃表，目前採用第一張時程規劃表');
  return {
    tabId: source.tabId, warnings: table.warnings,
    columns: source.fields.map((field, c) => {
      const options = [...new Set(definitionIds_(table, c).flatMap(id => options_(source, id).map(option => option.displayValue)))];
      return options.length ? Object.assign({options: options}, field) : field;
    }),
    rows: table.rows.map(row => {
      const links = {};
      source.fields.forEach((field, c) => { const list = cellLinks_(row.spans[c].cell, source.definitions); if (list.length) links[field.key] = list; });
      return Object.assign({index: row.index}, row.values, Object.keys(row.shared).length ? {shared: row.shared} : {}, Object.keys(links).length ? {links: links} : {});
    }),
  };
}
/** 還原合併儲存格。每列記下各欄的來源儲存格，寫回時才知道要改哪一格。 */
function readTable_(source) {
  const rows = [], blanks = [], warnings = [], spans = [], width = source.fields.length;
  source.table.tableRows.forEach((tableRow, r) => {
    if (r === 0) return;
    const cells = tableRow.tableCells || [];
    const merged = source.fields.map((_, c) => !!(spans[c] && spans[c].until >= r));
    let aligned;
    // Docs API 可能保留合併格的空白佔位，也可能省略。
    if (cells.length === width) aligned = cells;
    else if (cells.length === merged.filter(value => !value).length) { let i = 0; aligned = merged.map(value => value ? null : cells[i++]); }
    else { warnings.push('第 ' + (r + 1) + ' 列的合併儲存格無法判讀，已略過'); return; }
    const values = {}, shared = {};
    source.fields.forEach((field, c) => {
      if (!merged[c]) {
        const span = (aligned[c].tableCellStyle || {}).rowSpan || 1;
        spans[c] = {from: r, until: r + span - 1, cell: aligned[c], value: cellText_(aligned[c].content, source.definitions).trim()};
      }
      values[field.key] = spans[c].value;
      if (spans[c].until > spans[c].from) shared[field.key] = spans[c].until - spans[c].from + 1;
    });
    const row = {index: r, values: values, shared: shared, spans: spans.slice()};
    if (row.spans.every(span => span.from !== r || isEmpty_(span.cell))) { blanks.push(row); return; }
    if (!values.detail && !values.date && !values.status && merged[column_(source, 'name')]) return;
    if (!values.name && !values.detail) return;
    rows.push(row);
  });
  return {rows: rows, blanks: blanks, warnings: warnings};
}
function column_(source, key) { return source.fields.findIndex(field => field.key === key); }
/** 回傳文字的長度必須與文件一致，寫回時才能對到正確位置。 */
function partText_(part, definitions) {
  if (part.textRun) return (part.textRun.content || '').replace(/\v/g, '\n');
  if (part.dropdown) {
    const chosen = part.dropdown.dropdownProperties || part.dropdown;
    if (typeof chosen.displayValue === 'string') return chosen.displayValue;
    const options = ((definitions[chosen.dropdownDefinitionId] || {}).dropdownDefinitionProperties || {}).options || [];
    const option = options.find(item => item.optionId === chosen.selectedOptionId);
    return option ? option.displayValue : '';
  }
  if (part.dateElement) return (part.dateElement.dateElementProperties || {}).displayText || '';
  if (part.person) return (part.person.personProperties || {}).name || '';
  if (part.richLink) return (part.richLink.richLinkProperties || {}).title || '';
  return '';
}
function parts_(cell) { return (cell.content || []).flatMap(block => (block.paragraph || {}).elements || []); }
function cellText_(content, definitions) { return parts_({content: content}).map(part => partText_(part, definitions)).join(''); }
/** 儲存格裡的連結與檔案方塊；位置對應去掉前後空白後的文字。 */
function cellLinks_(cell, definitions) {
  const links = [];
  let text = '';
  parts_(cell).forEach(part => {
    const shown = partText_(part, definitions), last = links[links.length - 1];
    const url = part.textRun ? ((part.textRun.textStyle || {}).link || {}).url : part.richLink ? (part.richLink.richLinkProperties || {}).uri : '';
    if (url && last && last.url === url && last.end === text.length) last.end += shown.length;
    else if (url && shown.trim()) links.push({start: text.length, end: text.length + shown.length, url: url});
    text += shown;
  });
  const lead = text.length - text.trimStart().length, size = text.trim().length;
  return links.map(link => ({start: Math.max(0, link.start - lead), end: Math.min(size, link.end - lead), url: link.url})).filter(link => link.end > link.start);
}
function urls_(text) {
  return [...text.matchAll(/https?:\/\/[^\s<>"'，。；、（）「」【】]+/gi)].map(match => {
    const url = match[0].replace(/[).,;:!?\]]+$/, '');
    return {url: url, start: match.index, end: match.index + url.length};
  });
}
function isEmpty_(cell) { return (cell.content || []).every(block => block.paragraph) && parts_(cell).every(part => part.textRun && !part.textRun.content.trim()); }
function definitionIds_(table, c) {
  const ids = table.rows.flatMap(row => parts_(row.spans[c].cell).filter(part => part.dropdown).map(part => (part.dropdown.dropdownProperties || part.dropdown).dropdownDefinitionId));
  return [...new Set(ids)].filter(Boolean);
}
function options_(source, id) { return ((source.definitions[id] || {}).dropdownDefinitionProperties || {}).options || []; }

/* ---------- 寫回規劃表 ---------- */

function editPlan_(request, email) {
  const id = String(request.documentId || '');
  if (!/^[\w-]{20,100}$/.test(id)) throw fail_('not_document');
  if (!hasPermission_(id, email, EDIT_ROLES)) throw fail_('not_editor');
  try { ({update: updateRow_, insert: insertRow_, delete: deleteRow_})[request.action](id, request); }
  catch (error) {
    if (error.code === 'conflict') { try { error.document = publish_(id); } catch (problem) { console.error(problem); } }
    throw error;
  }
  // 文件的版本記錄會顯示部署者，這裡另外留下實際操作的人。
  console.log(JSON.stringify({action: request.action, by: email, document: id}));
  try { return publish_(id); } catch (error) { console.error(error); throw fail_('reread'); }
}
/** 重讀文件並更新快取，讓所有人看到的都是文件的實際內容。 */
function publish_(id) {
  CacheService.getScriptCache().put('edited_' + id, String(Date.now()), 900);
  const parsed = readDocument_(id);
  if (parsed.reason) throw fail_('no_table');
  const snapshot = getLarge_(SNAPSHOT_KEY), known = snapshot && snapshot.documents.find(doc => doc.id === id);
  const file = known || Drive.Files.get(id, {fields: 'id,name', supportsAllDrives: true});
  const entry = entry_({id: id, name: file.name, modifiedTime: new Date().toISOString()}, parsed);
  if (known) { snapshot.documents = snapshot.documents.map(doc => doc.id === id ? entry : doc); putLarge_(SNAPSHOT_KEY, snapshot); }
  return entry;
}
/** 每次都以最新內容計算位置，並要求文件版本相符；有人同時編輯時重讀再試。 */
function write_(id, plan) {
  for (let attempt = 1; ; attempt++) {
    const raw = fetchDocument_(id), source = findTable_(raw);
    if (source.reason) throw fail_('no_table');
    const requests = plan(source, readTable_(source));
    if (!requests.length) return;
    try {
      Docs.Documents.batchUpdate({requests: requests, writeControl: {requiredRevisionId: raw.revisionId}}, id);
      return;
    } catch (error) {
      console.error(error);
      if (/revision/i.test(String(error)) && attempt < 4) { Utilities.sleep(400 * attempt); continue; }
      throw fail_(/permission|403/i.test(String(error)) ? 'no_edit' : 'write_failed');
    }
  }
}
function updateRow_(id, request) {
  write_(id, (source, table) => {
    const changes = cleanValues_(source, request.changes), keys = Object.keys(changes), row = matchRow_(source, table, request.row, keys);
    const next = Object.assign({}, row.values, changes);
    if (!next.name && !next.detail) throw fail_('empty_row');
    return ordered_(keys.filter(key => changes[key] !== row.values[key]).map(key => { const c = column_(source, key); return fieldRequests_(source, table, c, row.spans[c].cell, changes[key]); }));
  });
}
/** 新事項放在同一流程的最後；同名稱的事項排在一起。 */
function insertRow_(id, request) {
  let at = 0;
  const wanted = source => {
    const values = cleanValues_(source, request.values);
    if (!values.name && !values.detail) throw fail_('empty_row');
    return values;
  };
  // 空白列如果落在合併儲存格內，沿用的內容必須與新事項相同才能使用。
  const fits = (source, table, values) => table.blanks.find(row => row.index === at && row.spans.every((span, c) => span.from === at || tidy_(span.value) === tidy_(values[source.fields[c].key])));
  write_(id, (source, table) => {
    const values = wanted(source), last = list => list[list.length - 1];
    const group = table.rows.filter(row => tidy_(row.values.process) === tidy_(values.process)), twins = group.filter(row => tidy_(row.values.name) === tidy_(values.name));
    const place = last(twins) || last(group) || last(table.rows);
    at = 1 + (!place ? 0 : twins.length ? place.index : group.length ? place.spans[column_(source, 'name')].until : Math.max(...place.spans.map(span => span.until)));
    if (fits(source, table, values)) return [];
    return [{insertTableRow: {tableCellLocation: cellLocation_(source, at - 1), insertBelow: true}}];
  });
  write_(id, (source, table) => {
    const values = wanted(source), row = fits(source, table, values);
    if (!row) throw fail_('merged_insert');
    return ordered_(source.fields.map((field, c) => ({field: field, c: c})).filter(({field, c}) => values[field.key] && row.spans[c].from === at)
      .map(({field, c}) => fieldRequests_(source, table, c, row.spans[c].cell, values[field.key])));
  });
}
function deleteRow_(id, request) {
  write_(id, (source, table) => {
    const row = matchRow_(source, table, request.row, []);
    if (row.spans.some(span => span.from === row.index && span.until > span.from)) throw fail_('merged_row');
    return [{deleteTableRow: {tableCellLocation: cellLocation_(source, row.index)}}];
  });
}
function cellLocation_(source, row) {
  return {tableStartLocation: {index: source.startIndex, tabId: source.tabId}, rowIndex: row, columnIndex: column_(source, 'detail')};
}
function tidy_(value) { return String(value == null ? '' : value).replace(/\s+/g, ' ').trim(); }
function cleanValues_(source, values) {
  const result = {};
  source.fields.forEach(field => {
    if (!values || typeof values[field.key] !== 'string') return;
    // 控制字元與私人使用區字元會被 Google 文件移除，先清掉才不會影響位置計算。
    const value = values[field.key].replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\ue000-\uf8ff]/g, '').trim();
    if (value.length > 20000) throw fail_('too_long');
    result[field.key] = value;
  });
  return result;
}
/** 列號會因別人加列而改變，因此以整列內容確認；內容對不上就不寫入。 */
function matchRow_(source, table, wanted, changed) {
  const same = (row, keys) => keys.every(key => tidy_(row.values[key]) === tidy_((wanted || {})[key]));
  const all = source.fields.map(field => field.key), here = table.rows.find(row => row.index === Number((wanted || {}).index));
  if (here && same(here, all)) return here;
  const exact = table.rows.filter(row => same(row, all));
  if (exact.length === 1) return exact[0];
  if (here && changed.length && same(here, ['name', 'detail'].concat(changed))) return here;
  throw fail_('conflict');
}
/** 由後往前執行，前面儲存格的位置才不會被推移。 */
function ordered_(items) { return items.sort((a, b) => b.at - a.at).flatMap(item => item.requests); }
function fieldRequests_(source, table, c, cell, value) {
  const at = cell.content[0].startIndex, chips = parts_(cell).filter(part => part.dropdown), text = cellText_(cell.content, source.definitions).trim();
  const choose = id => options_(source, id).find(option => tidy_(option.displayValue) === tidy_(value));
  if (chips.length === 1 && text === partText_(chips[0], source.definitions).trim()) {
    const option = choose((chips[0].dropdown.dropdownProperties || chips[0].dropdown).dropdownDefinitionId);
    if (!option) throw fail_('no_option');
    return {at: at, requests: [{updateDropdownProperties: {dropdownId: chips[0].dropdown.dropdownId, tabId: source.tabId, dropdownProperties: {selectedOptionId: option.optionId}, fields: 'selectedOptionId'}}]};
  }
  if (isEmpty_(cell) && value) {
    const definition = definitionIds_(table, c).find(choose);
    if (definition) return {at: at, requests: [{insertDropdown: {location: {index: at, tabId: source.tabId}, dropdownDefinitionId: definition, selectedOptionId: choose(definition).optionId}}]};
  }
  return {at: at, requests: textRequests_(source, cell, value)};
}
/** 只改動前後不同的那一段，保留其餘文字的格式、連結，以及行事曆同步用的列識別碼。 */
function textRequests_(source, cell, value) {
  const map = [], hidden = [];
  let text = '';
  (cell.content || []).forEach(block => {
    if (!block.paragraph) { hidden.push({start: block.startIndex, end: block.endIndex}); return; }
    (block.paragraph.elements || []).forEach(part => {
      const shown = partText_(part, source.definitions), run = part.textRun;
      if (!run && !shown) hidden.push({start: part.startIndex, end: part.endIndex});
      // 連結、人員、日期等方塊顯示多個字，在文件中只佔一格。
      for (let i = 0; i < shown.length; i++) map.push(run ? {start: part.startIndex + i, end: part.startIndex + i + 1, link: !!(run.textStyle || {}).link}
        : {start: part.startIndex, end: part.endIndex, chip: part.dateElement ? 'date' : 'fixed'});
      text += shown;
    });
  });
  const current = text.slice(0, -1); // 最後一個換行屬於儲存格，不能刪除。
  const core = current.trim(), lead = core ? current.indexOf(core) : 0;
  const next = current.slice(0, lead) + value + current.slice(lead + core.length);
  let a = 0, z = 0;
  while (a < current.length && a < next.length && current[a] === next[a]) a++;
  while (z < current.length - a && z < next.length - a && current[current.length - 1 - z] === next[next.length - 1 - z]) z++;
  // 表情符號由兩個字碼組成，不能只改一半。
  const half = (string, at) => /[\ud800-\udbff]/.test(string[at - 1] || '') && /[\udc00-\udfff]/.test(string[at] || '');
  if (half(current, a) || half(next, a)) a--;
  if (half(current, current.length - z) || half(next, next.length - z)) z--;
  const inside = at => at > 0 && at < current.length && !!map[at].chip && map[at - 1].start === map[at].start;
  while (inside(a)) { if (map[a].chip === 'fixed') throw fail_('chip'); a--; }
  while (inside(current.length - z)) { if (map[current.length - z].chip === 'fixed') throw fail_('chip'); z--; }
  const to = current.length - z, added = next.slice(a, next.length - z);
  if (a === to && !added) return [];
  const from = map[a].start, end = to > a ? map[to - 1].end : from, requests = [];
  if (hidden.some(part => part.start >= from && part.end <= end)) throw fail_('hidden');
  if (added) {
    // 先在舊文字後面加入新文字再刪舊的，儲存格不會有完全清空的瞬間。
    requests.push({insertText: {text: added, location: {index: end, tabId: source.tabId}}});
    if (to > 0 && map[to - 1].link && !map[to].link) requests.push({updateTextStyle: {textStyle: {}, fields: 'link,underline,foregroundColor', range: {startIndex: end, endIndex: end + added.length, tabId: source.tabId}}});
  }
  if (to > a) requests.push({deleteContentRange: {range: {startIndex: from, endIndex: end, tabId: source.tabId}}});
  // 新貼上或改過的網址設成可以點的連結；位置以刪除舊文字之後計算。
  const known = urls_(current).map(item => item.url), stop = a + added.length;
  const old = i => i < a ? map[i] : map[i - next.length + current.length];
  const place = i => i < a ? map[i].start : i < stop ? from + i - a : old(i).start - (end - from) + added.length;
  urls_(next).filter(item => !known.includes(item.url) || (item.start >= a && item.end <= stop)).forEach(item => {
    for (let i = item.start; i < item.end; i++) if ((i < a || i >= stop) && old(i).chip) return;
    requests.push({updateTextStyle: {textStyle: {link: {url: item.url}}, fields: 'link', range: {startIndex: place(item.start), endIndex: place(item.end - 1) + 1, tabId: source.tabId}}});
  });
  return requests;
}

/** 用一份暫時文件實測寫回功能，結束後移到垃圾桶；不會動到任何企劃書。 */
function verifyEditing() {
  const results = [], id = Drive.Files.create({name: '回報中心寫回測試（可刪除）', mimeType: DOCUMENT_TYPE}, null, {fields: 'id,name'}).id;
  const rows = () => readDocument_(id).rows;
  const step = (name, run) => {
    let got;
    try { got = run(); } catch (error) { got = String(error && error.message || error); }
    results.push(got === true ? {step: name, ok: true} : {step: name, ok: false, got: got});
  };
  const check = (condition, list) => condition ? true : list;
  try {
    step('建立測試規劃表', () => {
      writeTemplate_(id, [TEMPLATE, ['軟體', '編輯器', '讀取關卡', '12/1', '已定案', '', '備註'], ['', '輸出', '圖片輸出', '12/2', '', '', ''], ['測試', '試玩', '內部試玩', '12/3', '', '', '']], 4);
      const source = findTable_(fetchDocument_(id));
      Docs.Documents.batchUpdate({requests: [{mergeTableCells: {tableRange: {tableCellLocation: {tableStartLocation: {index: source.startIndex, tabId: source.tabId}, rowIndex: 1, columnIndex: 0}, rowSpan: 2, columnSpan: 1}}}]}, id);
      const list = rows();
      return check(list.length === 3 && list[1].process === '軟體', list);
    });
    step('建立下拉選單', () => {
      const option = (key, label) => ({optionId: 'dropdownItem.' + key, displayValue: label}), source = findTable_(fetchDocument_(id));
      const cell = readTable_(source).rows[0].spans[column_(source, 'status')].cell;
      Docs.Documents.batchUpdate({requests: [
        {createDropdownDefinition: {tabId: source.tabId, dropdownDefinition: {dropdownDefinitionId: 'kix.status01', dropdownDefinitionProperties: {title: '狀態', options: [option('todo', '待處理'), option('doing', '進行中'), option('done', '已完成')]}}}},
        {insertDropdown: {location: {index: cell.content[0].startIndex, tabId: source.tabId}, dropdownDefinitionId: 'kix.status01', selectedOptionId: 'dropdownItem.doing'}}]}, id);
      const list = rows();
      return check(list[0].status === '進行中', list);
    });
    step('修改文字、日期與備註', () => {
      updateRow_(id, {row: rows()[0], changes: {detail: '讀取關卡並試玩', date: '12/20-12/25', note: '第一行\n第二行'}});
      const list = rows();
      return check(list[0].detail === '讀取關卡並試玩' && list[0].date === '12/20-12/25' && list[0].note === '第一行\n第二行', list);
    });
    step('貼上連結', () => {
      updateRow_(id, {row: rows()[1], changes: {note: '參考 https://example.com/guide 說明'}});
      const list = rows(), link = ((list[1].links || {}).note || [])[0];
      return check(!!link && link.url === 'https://example.com/guide' && list[1].note.slice(link.start, link.end) === link.url, list);
    });
    step('修改下拉選單', () => { updateRow_(id, {row: rows()[0], changes: {status: '已完成'}}); const list = rows(); return check(list[0].status === '已完成', list); });
    step('在流程中新增事項', () => {
      insertRow_(id, {values: {process: '軟體', name: '新事項', detail: '新增測試', status: '待處理'}});
      const list = rows();
      return check(list.length === 4 && list[2].process === '軟體' && list[2].name === '新事項' && list[2].status === '待處理' && list[3].process === '測試', list);
    });
    step('刪除事項', () => { deleteRow_(id, {row: rows().find(row => row.name === '新事項')}); const list = rows(); return check(list.length === 3 && list[1].name === '輸出' && list[2].process === '測試', list); });
    step('修改合併的流程', () => { updateRow_(id, {row: rows()[1], changes: {process: '軟體開發'}}); const list = rows(); return check(list[0].process === '軟體開發' && list[1].process === '軟體開發', list); });
  } finally { Drive.Files.update({trashed: true}, id); }
  console.log(JSON.stringify(results, null, 2));
  return results;
}

// CacheService 單筆上限 100 KB，中文一字三位元組，因此每三萬字切一段。
function putLarge_(key, value) {
  const text = JSON.stringify(value), parts = {}, size = 30000;
  const count = Math.ceil(text.length / size);
  for (let i = 0; i < count; i++) parts[key + '#' + i] = text.slice(i * size, (i + 1) * size);
  parts[key] = String(count);
  CacheService.getScriptCache().putAll(parts, 21600);
}
function getLarge_(key) {
  const cache = CacheService.getScriptCache(), count = Number(cache.get(key));
  if (!count) return null;
  const keys = Array.from({length: count}, (_, i) => key + '#' + i), parts = cache.getAll(keys);
  if (keys.some(item => typeof parts[item] !== 'string')) return null;
  try { return JSON.parse(keys.map(item => parts[item]).join('')); } catch (_) { return null; }
}
