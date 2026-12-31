const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const plain = value => JSON.parse(JSON.stringify(value));
const OWNER = 'owner@company.example', STAFF = 'staff@company.example', ID = 'd'.repeat(30);
const DEFINITIONS = {'kix.st': {dropdownDefinitionProperties: {options: ['待處理', '進行中', '已完成'].map((displayValue, i) => ({optionId: 'dropdownItem.o' + i, displayValue}))}}};
const chip = label => ({dropdown: 'kix.st', option: 'dropdownItem.o' + ['待處理', '進行中', '已完成'].indexOf(label)});
const link = title => ({link: title});
const image = {image: true};

/** 依 fields 參數只留下要求的欄位，和 Docs API 一樣；漏列欄位時測試會失敗。 */
function maskFields(value, fields) {
  let at = 0;
  const parse = () => { const tree = {}; for (;;) { const name = fields.slice(at).match(/^\w+/)[0]; at += name.length; tree[name] = null; if (fields[at] === '(') { at++; tree[name] = parse(); at++; } if (fields[at] !== ',') return tree; at++; } };
  const pick = (item, tree) => !tree ? item : Array.isArray(item) ? item.map(entry => pick(entry, tree)) : Object.fromEntries(Object.keys(tree).filter(key => item[key] !== undefined).map(key => [key, pick(item[key], tree[key])]));
  const tree = parse();
  assert.equal(at, fields.length, 'fields 括號不對稱');
  return pick(value, tree);
}

/** 以「一個字元佔一格」模擬 Google 文件的位置規則，寫錯位置或刪到儲存格結尾都會丟出錯誤。 */
function fakeGoogle(rows, options = {}) {
  const START = 2, stored = {}, properties = {}, log = [], reads = [];
  let revision = 1, serial = 0, permissions = [], trashed = false, title = '測試_企劃書', beforeWrite = null;
  const doc = {definitions: plain(DEFINITIONS), rows: null};
  const atoms = value => (Array.isArray(value) ? value : [value]).flatMap(part => typeof part === 'string' ? part.split('').map(ch => ({ch})) : part.url ? part.text.split('').map(ch => ({ch, url: part.url})) : [{...part, id: 'kix.c' + (++serial)}]).concat({ch: '\n'});
  const cell = value => value && value.span ? {atoms: atoms(value.value), span: value.span} : {atoms: atoms(value == null ? '' : value), span: 1};
  if (rows) doc.rows = rows.map(row => row.map(cell));
  const layout = () => { let at = START + 1; return doc.rows.map(row => { at++; return row.map(item => { at++; const from = at; at += item.atoms.length; return {item, from, to: at}; }); }); };
  const locate = index => { const hit = layout().flat().find(item => index >= item.from && index < item.to); if (!hit) throw new Error('Invalid location ' + index); return {cell: hit.item, offset: index - hit.from}; };
  const paragraphs = ({item, from}) => {
    const blocks = [];
    let elements = [];
    item.atoms.forEach((atom, i) => {
      const range = {startIndex: from + i, endIndex: from + i + 1}, last = elements.at(-1);
      if (atom.ch) {
        if (last && last.textRun && last.url === atom.url) { last.textRun.content += atom.ch; last.endIndex++; }
        else elements.push({...range, url: atom.url, textRun: {content: atom.ch, textStyle: atom.url ? {link: {url: atom.url}} : {}}});
        if (atom.ch === '\n') { blocks.push({startIndex: elements[0].startIndex, paragraph: {elements}}); elements = []; }
      } else if (atom.dropdown) elements.push({...range, dropdown: {dropdownId: atom.id, dropdownProperties: {dropdownDefinitionId: atom.dropdown, selectedOptionId: atom.option}}});
      else if (atom.link) elements.push({...range, richLink: {richLinkProperties: {title: atom.link, uri: 'https://docs.google.com/' + atom.link}}});
      else if (atom.date) elements.push({...range, dateElement: {dateElementProperties: {displayText: atom.date}}});
      else elements.push({...range, inlineObjectElement: {}});
    });
    return blocks;
  };
  const get = () => ({revisionId: 'r' + revision, tabs: [{tabProperties: {tabId: 't.0', title: '時程規劃'}, documentTab: {dropdownDefinitions: plain(doc.definitions), body: {content: doc.rows ? [{startIndex: START,
    table: {tableRows: layout().map(row => ({tableCells: row.map(item => ({content: paragraphs(item), tableCellStyle: {rowSpan: item.item.span}}))}))}}] : []}}}]});
  const apply = {
    insertTable: ({rows: count, columns}) => { doc.rows = Array.from({length: count}, () => Array.from({length: columns}, () => cell(''))); },
    insertText: ({text, location}) => { const {cell: target, offset} = locate(location.index); target.atoms.splice(offset, 0, ...text.split('').map(ch => ({ch, url: offset ? target.atoms[offset - 1].url : undefined}))); },
    deleteContentRange: ({range}) => { const {cell: target, offset} = locate(range.startIndex), count = range.endIndex - range.startIndex; if (count < 1 || offset + count >= target.atoms.length) throw new Error('Invalid delete range'); target.atoms.splice(offset, count); },
    updateTextStyle: ({fields, range, textStyle}) => { const {cell: target, offset} = locate(range.startIndex); if (offset + range.endIndex - range.startIndex >= target.atoms.length) throw new Error('Invalid style range'); if (/link/.test(fields)) for (let i = 0; i < range.endIndex - range.startIndex; i++) target.atoms[offset + i].url = textStyle.link ? textStyle.link.url : undefined; },
    insertDropdown: request => { const {cell: target, offset} = locate(request.location.index); target.atoms.splice(offset, 0, {dropdown: request.dropdownDefinitionId, option: request.selectedOptionId, id: 'kix.n' + (++serial)}); },
    updateDropdownProperties: request => { const atom = doc.rows.flat().flatMap(item => item.atoms).find(item => item.id === request.dropdownId); if (!atom) throw new Error('Dropdown not found'); atom.option = request.dropdownProperties.selectedOptionId; },
    createDropdownDefinition: ({dropdownDefinition}) => { doc.definitions[dropdownDefinition.dropdownDefinitionId] = dropdownDefinition; },
    mergeTableCells: ({tableRange}) => { doc.rows[tableRange.tableCellLocation.rowIndex][tableRange.tableCellLocation.columnIndex].span = tableRange.rowSpan; },
    insertTableRow: ({tableCellLocation: {rowIndex, tableStartLocation}}) => { assert.equal(tableStartLocation.index, START); doc.rows.slice(0, rowIndex + 1).forEach((row, r) => row.forEach(item => { if (r + item.span - 1 > rowIndex) item.span++; })); doc.rows.splice(rowIndex + 1, 0, doc.rows[0].map(() => cell(''))); },
    deleteTableRow: ({tableCellLocation: {rowIndex}}) => { doc.rows.slice(0, rowIndex).forEach((row, r) => row.forEach(item => { if (r + item.span - 1 >= rowIndex) item.span--; })); doc.rows.splice(rowIndex, 1); },
  };
  const context = vm.createContext({console: {log() {}, warn() {}, error() {}},
    CacheService: {getScriptCache: () => ({get: key => stored[key] || null, put: (key, value) => { stored[key] = value; }, putAll: parts => Object.assign(stored, parts), getAll: keys => Object.fromEntries(keys.filter(k => k in stored).map(k => [k, stored[k]]))})},
    Utilities: {computeDigest: (_, value) => value, base64EncodeWebSafe: value => value, DigestAlgorithm: {}, sleep() {}},
    ScriptApp: {getOAuthToken: () => 'token'},
    UrlFetchApp: {fetch: (url, request) => {
      if (!url.startsWith('https://docs.googleapis.com/v1/documents/' + ID + '?')) return {getResponseCode: () => 200, getContentText: () => JSON.stringify({users: [{email: options.email || OWNER, emailVerified: true}]})};
      const query = new URL(url).searchParams;
      assert.equal(query.get('includeTabsContent'), 'true');
      assert.equal(request.headers.Authorization, 'Bearer token');
      reads.push('fetch');
      return {getResponseCode: () => options.fetchCode || 200, getContentText: () => JSON.stringify(maskFields(get(), query.get('fields')))};
    }},
    Session: {getEffectiveUser: () => ({getEmail: () => OWNER})},
    PropertiesService: {getScriptProperties: () => ({getProperty: name => properties[name] || null, getKeys: () => Object.keys(properties), setProperty: (name, value) => { properties[name] = value; }})},
    LockService: {getScriptLock: () => ({tryLock: () => true, waitLock() {}, releaseLock() {}})},
    ContentService: {MimeType: {}, createTextOutput: value => ({setMimeType: () => JSON.parse(value)})},
    Drive: {Files: {list: () => ({files: options.unlisted ? [] : [{id: ID, name: title, modifiedTime: '2026-12-29T00:00:00Z', mimeType: 'application/vnd.google-apps.document'}]}),
      get: id => { if (id !== ID) throw new Error('missing'); return {id: ID, name: title, mimeType: 'application/vnd.google-apps.document', modifiedTime: '2026-12-29T00:00:00Z'}; },
      create: resource => { log.push('create ' + resource.name); title = resource.name; return {id: ID, name: title}; }, update: resource => { trashed = resource.trashed; }},
      Permissions: {list: () => ({permissions}), create: resource => { log.push('share ' + resource.emailAddress + ' ' + resource.role); }}},
    Docs: {Documents: {get: () => { reads.push('service'); return get(); }, batchUpdate: ({requests, writeControl}) => {
      if (beforeWrite) { const run = beforeWrite; beforeWrite = null; run(); }
      if (writeControl && writeControl.requiredRevisionId !== 'r' + revision) throw new Error('The required revision ID does not match the latest revision.');
      const backup = structuredClone(doc.rows);
      try { plain(requests).forEach(request => { const [name] = Object.keys(request); apply[name](request[name]); }); } catch (error) { doc.rows = backup; throw error; }
      log.push(requests.map(request => Object.keys(request)[0]).join());
      revision++;
    }}},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'master-sync/Code.gs'), 'utf8'), context);
  const call = payload => plain(context.doPost({postData: {contents: JSON.stringify({idToken: 'x'.repeat(200), documentId: ID, ...payload})}}));
  const show = item => item.atoms.map(atom => atom.ch || (atom.dropdown ? '{' + doc.definitions[atom.dropdown].dropdownDefinitionProperties.options.find(o => o.optionId === atom.option).displayValue + '}' : atom.link ? '[' + atom.link + ']' : atom.date ? '<' + atom.date + '>' : '#')).join('').slice(0, -1);
  return {context, call, log, reads, properties, doc, text: () => doc.rows.map(row => row.map(show)), cell: (r, c) => doc.rows[r][c].atoms, rows: () => call({}).documents[0].rows,
    share: list => { permissions = list; }, meanwhile: run => { beforeWrite = () => { run(doc.rows); revision++; }; }, isTrashed: () => trashed, set: (r, c, value) => { doc.rows[r][c] = cell(value); }};
}
const HEAD = ['流程', '名稱', '細項', '關聯部門', '完成\n日期', '確認\n狀態', '狀態', '備註'];
const sample = () => [HEAD,
  [{span: 2, value: '軟體'}, '編輯器', '讀取關卡', '遊戲組', '12/1', '已定案', chip('進行中'), ['請看', link('規格書'), '第三章']],
  [null, '輸出', '圖片', '遊戲組', '12/2', '待討論', chip('待處理'), ['前段', image, '後段']],
  ['測試', '試玩', '內部試玩', '營運', '未定', '待討論', chip('待處理'), [{text: '清單', url: 'https://x'}]]];

test('every column is exposed for editing, including unknown ones and dropdown choices', () => {
  const google = fakeGoogle(sample()), [document] = google.call({}).documents;
  assert.deepEqual(document.columns.map(column => column.key), ['process', 'name', 'detail', 'col3', 'date', 'approval', 'status', 'note']);
  assert.deepEqual(document.columns.find(column => column.key === 'status').options, ['待處理', '進行中', '已完成']);
  assert.deepEqual(document.rows[1], {index: 2, process: '軟體', name: '輸出', detail: '圖片', col3: '遊戲組', date: '12/2', approval: '待討論', status: '待處理', note: '前段後段', shared: {process: 2}});
});

test('several fields are written in one update and only the changed text is touched', () => {
  const google = fakeGoogle(sample()), row = google.rows()[0], untouched = google.cell(1, 7).slice(0, 3);
  const result = google.call({action: 'update', row, changes: {name: '關卡編輯器', detail: '讀取關卡\n並試玩', col3: '營運', date: '12/20-12/25', status: '已完成', note: '請看規格書第四章'}});
  assert.equal(result.ok, true);
  assert.deepEqual(google.text()[1], ['軟體', '關卡編輯器', '讀取關卡\n並試玩', '營運', '12/20-12/25', '已定案', '{已完成}', '請看[規格書]第四章']);
  assert.deepEqual(google.text().slice(2), fakeGoogle(sample()).text().slice(2));
  google.cell(1, 7).slice(0, 3).forEach((atom, i) => assert.equal(atom, untouched[i]));
  assert.equal(google.log.length, 1);
  assert.equal(result.document.rows[0].status, '已完成');
  assert.equal(google.rows()[0].date, '12/20-12/25');
});

test('saving reads the document twice through the fast path and falls back when it is unavailable', () => {
  for (const [fetchCode, expected] of [[200, ['fetch', 'fetch']], [503, ['fetch', 'service', 'fetch', 'service']]]) {
    const google = fakeGoogle(sample(), {fetchCode}), row = google.rows()[0];
    google.reads.length = 0;
    const result = google.call({action: 'update', row, changes: {detail: '讀取新關卡'}});
    assert.deepEqual([result.ok, result.document.rows[0].detail], [true, '讀取新關卡']);
    assert.deepEqual(google.reads, expected);
  }
});

test('merged process cells update once and clearing a field leaves an empty cell', () => {
  const google = fakeGoogle(sample());
  assert.deepEqual(google.call({action: 'update', row: google.rows()[1], changes: {process: '軟體開發', date: ''}}).document.rows.map(row => [row.process, row.date]), [['軟體開發', '12/1'], ['軟體開發', ''], ['測試', '未定']]);
  assert.equal(google.text()[2][0], '');
});

test('emoji, links, chips and images are never damaged by a text edit', () => {
  const google = fakeGoogle(sample()), code = changes => index => google.call({action: 'update', row: google.rows()[index], changes}).code;
  assert.equal(code({note: '請看規格第三章'})(0), 'chip');
  assert.equal(code({note: '全部改掉'})(1), 'hidden');
  assert.equal(code({status: '不存在'})(0), 'no_option');
  assert.equal(code({name: '', detail: ''})(0), 'empty_row');
  assert.deepEqual(google.text(), fakeGoogle(sample()).text());
  assert.equal(google.call({action: 'update', row: google.rows()[1], changes: {note: '前段後段補充'}}).ok, true);
  assert.equal(google.text()[2][7], '前段#後段補充');
  assert.equal(google.call({action: 'update', row: google.rows()[2], changes: {note: '清單補充'}}).ok, true);
  assert.deepEqual(google.cell(3, 7).slice(0, 4).map(atom => !!atom.url), [true, true, false, false]);
  google.set(3, 2, '進度😀');
  google.set(3, 4, {date: 'Dec 25, 2026'});
  google.context.refreshSnapshot_();
  assert.equal(google.call({action: 'update', row: google.rows()[2], changes: {detail: '進度😁', date: '12/26'}}).ok, true);
  assert.deepEqual([google.text()[3][2], google.text()[3][4]], ['進度😁', '12/26']);
});

test('links and file chips are read with their addresses', () => {
  const google = fakeGoogle(sample()), rows = google.rows();
  assert.deepEqual(rows[0].links, {note: [{start: 2, end: 5, url: 'https://docs.google.com/規格書'}]});
  assert.equal(rows[1].links, undefined);
  assert.deepEqual(rows[2].links, {note: [{start: 0, end: 2, url: 'https://x'}]});
});

test('a pasted address becomes a link and neighbouring text does not', () => {
  const google = fakeGoogle(sample()), linked = c => { const parts = {}; google.cell(3, c).forEach(atom => { if (atom.url) parts[atom.url] = (parts[atom.url] || '') + atom.ch; }); return parts; };
  const save = changes => assert.equal(google.call({action: 'update', row: google.rows()[2], changes}).ok, true);
  save({note: '清單 見https://a.example/1，以及 https://b.example/x).'});
  assert.deepEqual(linked(7), {'https://x': '清單', 'https://a.example/1': 'https://a.example/1', 'https://b.example/x': 'https://b.example/x'});
  save({note: '清單 見https://a.example/123，以及 https://b.example/x). 完'});
  assert.deepEqual(linked(7), {'https://x': '清單', 'https://a.example/123': 'https://a.example/123', 'https://b.example/x': 'https://b.example/x'});
  save({note: '清單 見https://a.example/12，完'});
  assert.deepEqual(linked(7), {'https://x': '清單', 'https://a.example/12': 'https://a.example/12'});
  save({detail: '😀\nhttps://c.example/😀 測試'});
  assert.equal(google.text()[3][2], '😀\nhttps://c.example/😀 測試');
  assert.deepEqual(google.rows()[2].links.detail, [{start: 3, end: 23, url: 'https://c.example/😀'}]);
  google.call({action: 'insert', values: {process: '測試', name: '新連結', note: 'https://d.example'}});
  assert.deepEqual(google.rows().at(-1).links, {note: [{start: 0, end: 17, url: 'https://d.example'}]});
});

test('rows are matched by content, so moved rows save correctly and changed rows are refused', () => {
  const google = fakeGoogle(sample()), row = google.rows()[2];
  google.doc.rows.splice(1, 0, structuredClone(google.doc.rows[3]).map((cell, c) => c === 1 ? {atoms: '插隊\n'.split('').map(ch => ({ch})), span: 1} : cell));
  assert.equal(google.call({action: 'update', row, changes: {date: '12/30'}}).ok, true);
  assert.deepEqual([google.text()[1][4], google.text()[4][4]], ['未定', '12/30']);
  google.set(4, 4, '12/31');
  const refused = google.call({action: 'update', row, changes: {date: '1/5'}});
  assert.equal(refused.code, 'conflict');
  assert.equal(refused.document.rows.at(-1).date, '12/31');
  assert.equal(google.text()[4][4], '12/31');
});

test('an edit made in the document at the same moment is kept', () => {
  const google = fakeGoogle(sample()), row = google.rows()[0];
  google.meanwhile(rows => { rows[1][2].atoms.unshift({ch: '新'}); rows[2][7].atoms.unshift({ch: '補'}); });
  assert.equal(google.call({action: 'update', row, changes: {date: '12/28'}}).code, 'conflict');
  const next = google.rows()[0];
  google.meanwhile(rows => rows[2][7].atoms.unshift({ch: '再'}));
  assert.equal(google.call({action: 'update', row: next, changes: {date: '12/28'}}).ok, true);
  assert.deepEqual([google.text()[1][2], google.text()[1][4], google.text()[2][7]], ['新讀取關卡', '12/28', '再補前段#後段']);
});

test('new items join their process and reuse blank rows', () => {
  const google = fakeGoogle(sample().concat([Array(8).fill('')]));
  let rows = google.call({action: 'insert', values: {process: '軟體', name: '音效', detail: '配樂', status: '進行中', date: '2027/1/5'}}).document.rows;
  assert.deepEqual(rows.map(row => [row.process, row.name]), [['軟體', '編輯器'], ['軟體', '輸出'], ['軟體', '音效'], ['測試', '試玩']]);
  assert.deepEqual(google.text()[3], ['軟體', '音效', '配樂', '', '2027/1/5', '', '{進行中}', '']);
  rows = google.call({action: 'insert', values: {process: '軟體', name: '編輯器', detail: '存檔'}}).document.rows;
  assert.deepEqual(rows.map(row => row.detail), ['讀取關卡', '存檔', '圖片', '配樂', '內部試玩']);
  assert.equal(rows[1].shared.process, 3);
  const before = google.text().length;
  rows = google.call({action: 'insert', values: {process: '上架', name: '販售'}}).document.rows;
  assert.equal(rows.at(-1).name, '販售');
  assert.equal(google.text().length, before);
  assert.equal(google.call({action: 'insert', values: {process: '上架'}}).code, 'empty_row');
});

test('deleting keeps the other rows and refuses a row that owns merged cells', () => {
  const google = fakeGoogle(sample());
  assert.equal(google.call({action: 'delete', row: google.rows()[0]}).code, 'merged_row');
  assert.deepEqual(google.call({action: 'delete', row: google.rows()[1]}).document.rows.map(row => [row.process, row.name]), [['軟體', '編輯器'], ['測試', '試玩']]);
});

test('colleagues need edit permission on the document itself', () => {
  const google = fakeGoogle(sample(), {email: STAFF}), edit = () => google.call({action: 'update', row: google.rows()[0], changes: {date: '12/9'}});
  assert.equal(edit().code, 'not_editor');
  google.share([{type: 'user', role: 'reader', emailAddress: STAFF}, {type: 'group', role: 'writer', emailAddress: 'team@company.example'}]);
  assert.equal(edit().code, 'not_editor');
  google.share([{type: 'user', role: 'writer', emailAddress: 'Staff@company.example'}]);
  assert.equal(edit().ok, true);
});

test('a refresh after saving does not bring back the cached older content', () => {
  const google = fakeGoogle(sample());
  google.call({action: 'update', row: google.rows()[0], changes: {date: '12/9'}});
  google.context.refreshSnapshot_();
  assert.equal(google.rows()[0].date, '12/9');
});

test('a new document gets a readable empty planning table and is shared with the requester', () => {
  const google = fakeGoogle(null, {email: STAFF, unlisted: true}), result = google.call({action: 'create', name: '新遊戲'});
  assert.equal(result.ok, true);
  assert.deepEqual(result.added, {id: ID, name: '新遊戲_企劃書'});
  assert.deepEqual([result.issues, result.documents.map(doc => [doc.id, doc.rows])], [[], [[ID, []]]]);
  assert.equal(google.log[0], 'create 新遊戲_企劃書');
  assert.equal(google.log.at(-1), 'share ' + STAFF + ' writer');
  assert.deepEqual(plain(google.context.documentIds_()), [ID]);
  assert.equal(google.call({action: 'create', name: '企劃範本'}).code, 'bad_name');
});

test('creating a document reads only that document and keeps the existing snapshot', () => {
  const google = fakeGoogle(null, {unlisted: true});
  const other = {id: 'o'.repeat(30), name: '舊專案_企劃書', modifiedAt: '2026-12-01T00:00:00Z', url: '', columns: [], rows: [], warnings: []};
  google.context.putLarge_('snapshot_v3', {generatedAt: '2026-12-30T02:42:26.000Z', documents: [other], issues: []});
  google.context.Drive.Files.list = () => { throw new Error('full refresh'); };
  const result = google.call({action: 'create', name: '新遊戲'});
  assert.equal(result.ok, true);
  assert.deepEqual(result.documents.map(doc => doc.id).sort(), [ID, other.id].sort());
  assert.equal(result.generatedAt, '2026-12-30T02:42:26.000Z');
  assert.deepEqual(google.context.getLarge_('snapshot_v3').documents.length, 2);
});

test('a long scheduled refresh does not block or fail a new document', () => {
  const google = fakeGoogle(null, {unlisted: true});
  google.context.LockService.getScriptLock = () => ({tryLock: () => false, waitLock() { throw new Error('lock timeout'); }, releaseLock() {}});
  const result = google.call({action: 'create', name: '新遊戲'});
  assert.deepEqual([result.ok, result.added.id, result.documents], [true, ID, undefined]);
});

test('a document created while a full refresh is running is not dropped', () => {
  const google = fakeGoogle(null, {unlisted: true}), original = google.context.listFiles_;
  google.context.putLarge_('snapshot_v3', {generatedAt: '2026-12-30T02:42:26.000Z', documents: [], issues: []});
  // 清單讀完之後、彙整結束之前新增。
  google.context.listFiles_ = issues => { const found = original(issues); google.call({action: 'create', name: '新遊戲'}); return found; };
  assert.deepEqual(plain(google.context.refreshSnapshot_()).documents.map(doc => doc.name), ['新遊戲_企劃書']);
});

test('colleagues can only add documents they are already able to open', () => {
  const google = fakeGoogle(sample(), {email: STAFF, unlisted: true});
  assert.equal(google.call({action: 'add'}).code, 'ask_owner');
  google.share([{type: 'user', role: 'reader', emailAddress: STAFF}]);
  assert.equal(google.call({action: 'add'}).added.id, ID);
  assert.equal(google.call({action: 'add', documentId: 'z'.repeat(30)}).code, 'no_access');
  assert.equal(google.call({action: 'add', documentId: 'bad'}).code, 'not_document');
});

test('the self check covers every kind of edit and removes its temporary document', () => {
  const google = fakeGoogle(null, {unlisted: true}), results = plain(google.context.verifyEditing());
  assert.deepEqual(results.filter(item => !item.ok), []);
  assert.equal(results.length, 8);
  assert.equal(google.isTrashed(), true);
});
