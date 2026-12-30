const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function loadDashboard() {
  const context = vm.createContext({console, Intl, URL});
  vm.runInContext(read('project-dashboard.js'), context);
  return context.GamePMDashboard.pure;
}
function loadSync(extra = {}) {
  const context = vm.createContext({console: {log() {}, error() {}}, ...extra});
  vm.runInContext(read('master-sync/Code.gs'), context);
  return context;
}
const text = value => ({content: [{paragraph: {elements: [{textRun: {content: value + '\n'}}]}}]});
const merged = (value, rowSpan) => ({...text(value), tableCellStyle: {rowSpan}});
const table = rows => ({table: {tableRows: rows.map(tableCells => ({tableCells}))}});
const tab = (title, content, extra = {}) => ({tabProperties: {tabId: 't.' + title, title}, documentTab: {body: {content}, ...extra}});

const dash = loadDashboard();

test('merged process and name cells are restored with and without API placeholders', () => {
  const head = ['流程', '名稱', '細項', '關聯部門', '完成\n日期', '確認\n狀態', '狀態', '備註'].map(text);
  const first = [merged('硬體', 3), merged('設備', 2), text('挑選'), text('遊戲組'), text('11/9'), text('已定案'), text('已完成'), text('備註一')];
  const omitted = [text('測試'), text('遊戲組'), text('11/9-11/23'), text('已定案'), text('進行中'), text('')];
  const placeholder = [text(''), text(''), text('測試'), text('遊戲組'), text('11/9-11/23'), text('已定案'), text('進行中'), text('')];
  const last = [text('槍殼'), text('組裝'), text('遊戲組'), text('5月'), text('待討論'), text('待處理'), text('')];
  const lastPadded = [text(''), ...last];
  for (const rows of [[head, first, omitted, last], [head, first, placeholder, lastPadded]]) {
    const result = plain(loadSync().parseDocument_({tabs: [tab('時程規劃', [table(rows)])]}));
    assert.deepEqual(result.rows.map(row => [row.process, row.name, row.detail, row.date, row.status]), [
      ['硬體', '設備', '挑選', '11/9', '已完成'], ['硬體', '設備', '測試', '11/9-11/23', '進行中'], ['硬體', '槍殼', '組裝', '5月', '待處理']]);
    assert.deepEqual(result.warnings, []);
  }
});

test('the planning tab is found among nested tabs, alternate headings and dropdown chips are read', () => {
  const dropdown = {content: [{paragraph: {elements: [{dropdown: {dropdownProperties: {dropdownDefinitionId: 'd', selectedOptionId: 'o'}}}]}}]};
  const definitions = {dropdownDefinitions: {d: {dropdownDefinitionProperties: {options: [{optionId: 'o', displayValue: '進行中'}]}}}};
  const plan = tab('時程規劃', [table([['分類', '名稱', '內容', '完成日期', '確認狀態', '狀態', '備註'].map(text),
    [text('軟體'), text('編輯器'), text('讀取關卡'), text('12/4'), text('已定案'), dropdown, text('')]])], definitions);
  const result = plain(loadSync().parseDocument_({tabs: [{...tab('說明', [table([[text('名稱'), text('數量')]])]), childTabs: [plan]}]}));
  assert.equal(result.tabId, 't.時程規劃');
  assert.equal(result.rows[0].detail, '讀取關卡');
  assert.equal(result.rows[0].status, '進行中');
  assert.match(loadSync().parseDocument_({tabs: [tab('說明', [])]}).reason, /找不到規劃表/);
});

test('only verified company accounts and listed addresses can read the tables', () => {
  let user = {email: 'staff@company.example', emailVerified: true}, status = 200;
  const stored = {};
  const context = loadSync({
    CacheService: {getScriptCache: () => ({get: key => stored[key] || null, put() {}, putAll: parts => Object.assign(stored, parts), getAll: keys => Object.fromEntries(keys.filter(k => k in stored).map(k => [k, stored[k]]))})},
    Utilities: {computeDigest: (_, value) => value, base64EncodeWebSafe: value => value, DigestAlgorithm: {}},
    UrlFetchApp: {fetch: () => ({getResponseCode: () => status, getContentText: () => JSON.stringify({users: [user]})})},
    Session: {getEffectiveUser: () => ({getEmail: () => 'owner@company.example'})},
    PropertiesService: {getScriptProperties: () => ({getKeys: () => [], getProperty: name => name === 'allowedEmails' ? 'Friend@gmail.com, other@gmail.com' : null})},
    ContentService: {MimeType: {JSON: 'json'}, createTextOutput: value => ({setMimeType: () => JSON.parse(value)})},
  });
  context.putLarge_('snapshot_v3', {generatedAt: new Date().toISOString(), documents: [{name: '測試'.repeat(20000)}], issues: []});
  const call = idToken => context.doPost({postData: {contents: JSON.stringify({idToken})}});
  const token = 'x'.repeat(200);
  assert.equal(call(token).ok, true);
  assert.equal(call(token).documents[0].name.length, 40000);
  user = {email: 'friend@gmail.com', emailVerified: true};
  assert.equal(call(token).ok, true);
  user = {email: 'stranger@gmail.com', emailVerified: true};
  assert.deepEqual(plain(call(token)), {ok: false, code: 'not_allowed', email: 'stranger@gmail.com'});
  user = {email: 'staff@company.example', emailVerified: false};
  assert.equal(call(token).code, 'sign_in_required');
  status = 400;
  assert.equal(call(token).code, 'sign_in_required');
  assert.equal(call('').code, 'sign_in_required');
});

test('progress counts skip dropped rows and flag only explicit dates', () => {
  const row = (date, status) => ({name: '項目', detail: '', date, status});
  const result = dash.analyzeRows([row('12/4', '進行中'), row('12/4', '已完成'), row('12/4', '不處理'), row('5月', '待處理'), row('12/10前', '待處理'),
    row('12/20-1/5', '進行中'), row('12/29', '待處理'), row('1/5', '待處理'), row('2026/1/5', '待處理'), row('12/1', '擱置中')], '2026-12-29');
  assert.deepEqual([result.total, result.done, result.hold], [9, 1, 1]);
  assert.deepEqual(plain(result.overdue.map(item => item.date)), ['12/4', '2026/1/5']);
  assert.deepEqual(plain(result.soon.map(item => item.date)), ['12/20-1/5', '12/29']);
  assert.deepEqual(plain(result.yearUnclear.map(item => item.date)), ['1/5']);
});

test('documents link to manual choices first, then matching projects or branches', () => {
  const trunks = [
    {id: 'laser', name: '雷射槍', branches: [{id: 'stage', name: '雷射槍(第四階段_上架前)'}]},
    {id: 'light', name: '光域', branches: [{id: 'scan', name: '掃碼Pro'}]},
    {id: 'v1', name: 'V1格子', branches: [{id: 'party', name: '派對模式'}, {id: 'old', name: '腦力競賽', archived: true}]},
  ];
  const find = (name, links = [], id = 'd') => { const hit = dash.resolveDocument({id, name}, trunks, links); return hit && [hit.trunk && hit.trunk.id, hit.branch && hit.branch.id, !!hit.ignored]; };
  assert.deepEqual(find('雷射槍模式_企劃書'), ['laser', null, false]);
  assert.deepEqual(find('704_掃碼Pro_企劃書'), ['light', 'scan', false]);
  assert.deepEqual(find('派對模式_企劃書'), ['v1', 'party', false]);
  assert.equal(find('704_腦力競賽_企劃書'), null);
  assert.deepEqual(find('雷射槍模式_企劃書', [{docId: 'd', trunkId: 'v1', branchId: ''}]), ['v1', null, false]);
  assert.deepEqual(find('雷射槍模式_企劃書', [{docId: 'd', ignored: true}]), [undefined, undefined, true]);
  assert.deepEqual(find('雷射槍模式_企劃書', [{docId: 'd', trunkId: 'deleted'}]), ['laser', null, false]);
  assert.equal(dash.projectName('704_腦力競賽_企劃書'), '704_腦力競賽');
});

test('held projects come from manual choice, branches, notes or the planning table', () => {
  const summary = statuses => dash.analyzeRows(statuses.map(status => ({name: 'a', date: '', status})), '2026-12-29');
  assert.ok(dash.holdReason({branches: [{status: '擱置中'}, {status: '已完成'}]}, []));
  assert.ok(dash.holdReason({statusNote: '擱置中。待辦：\n1.整理電線', branches: [{status: '製作中'}]}, []));
  assert.equal(dash.holdReason({statusNote: '這週先處理擱置的電線', branches: [{status: '製作中'}]}, []), '');
  assert.equal(dash.holdReason({statusNote: '暫緩', holdState: 'active'}, []), '');
  assert.ok(dash.holdReason({holdState: 'hold', branches: []}, []));
  assert.ok(dash.holdReason({branches: []}, [summary(['擱置中', '已完成'])]));
  assert.equal(dash.holdReason({branches: []}, [summary(['擱置中', '進行中'])]), '');
});

test('last activity uses the newest past record across documents, edits and reports', () => {
  const trunk = {id: 't', branches: [{id: 'b', start: '2026-01-01'}, {id: 'old', start: '2026-10-01', archived: true}]};
  const base = {today: '2026-12-29', docs: [], reports: []};
  assert.deepEqual(plain(dash.lastActivity(trunk, base)), {date: '2026-01-01', source: '枝幹開始日'});
  assert.deepEqual(plain(dash.lastActivity(trunk, {...base, reports: [{branch: 'b', date: '2026-11-20'}, {branch: 'x', date: '2026-12-20'}, {branch: 'b', date: '2027-02-01'}]})),
    {date: '2026-11-20', source: '每日回報'});
  assert.equal(dash.lastActivity(trunk, {...base, docs: [{modifiedAt: '2026-12-01T17:00:00Z'}]}).date, '2026-12-02');
});

function loadApp() {
  const context = vm.createContext({console, Intl, URL});
  ['project-dashboard.js', 'project-planning.js', 'work-reports.js', 'app.js'].forEach(file => vm.runInContext(read(file), context));
  return context;
}

test('editing one field keeps unknown data and leaves other fields out of the write', () => {
  const app = loadApp().GamePMApp.pure;
  const raw = {name: '光域', statusNote: '舊', plannerItems: [{id: 'p'}], problemItems: [{text: '問題'}], branches: [{id: 'b', name: '掃碼', status: 'wip', resources: [{url: 'x'}], custom: 1}]};
  const before = app.normalizeTrunk('t', raw), after = app.normalizeTrunk('t', raw);
  after.statusNote = '新';
  assert.deepEqual(plain(app.changedFields(before, after)), {statusNote: '新'});
  after.statusNote = '舊';
  after.branches[0].status = '已完成';
  const patch = plain(app.changedFields(before, after));
  assert.deepEqual(Object.keys(patch), ['branches']);
  assert.equal(patch.branches[0].custom, 1);
  assert.deepEqual(patch.branches[0].resources, [{url: 'x'}]);
  assert.deepEqual(plain(before.plannerItems), [{id: 'p'}]);
  assert.equal(app.stable({a: 1, b: 2}), app.stable({b: 2, a: 1}));
});

test('gantt timeline covers every dated item, limits mistyped years and keeps bars in day units', () => {
  const {ganttRange, ganttItem} = loadApp().GamePMPlanner.pure, today = '2026-12-29', span = items => { const range = ganttRange(today, items); return [range.start, range.end]; };
  assert.deepEqual(span([]), ['2026-06-01', '2027-12-31']);
  assert.deepEqual(span([{start: '', due: ''}, {start: '2026-03-20', due: '2026-04-01'}, {start: '2027-12-30', due: '2028-01-05'}]), ['2026-03-01', '2028-03-31']);
  assert.deepEqual(span([{start: '2062-01-01', due: '2062-01-03'}, {start: '2016-01-01', due: '2016-01-03'}]), ['2026-06-01', '2027-12-31']);
  assert.deepEqual(span([{start: '2016-01-01', due: '2027-01-03'}]), ['2023-12-01', '2027-12-31']);
  const range = {start: '2026-11-01', end: '2027-01-31', days: 92};
  assert.equal(ganttItem({start: '2026-10-01', due: '2026-10-31'}, range), null);
  assert.equal(ganttItem({start: '2027-02-01', due: '2027-02-02'}, range), null);
  assert.equal(ganttItem({start: '', due: ''}, range), null);
  assert.deepEqual(plain(ganttItem({start: '2026-10-20', due: '2026-11-01'}, range)), {from: 0, days: 1});
  assert.deepEqual(plain(ganttItem({start: '2026-12-02', due: '2027-01-05'}, range)), {from: 31, days: 35});
});

test('gantt date text stays readable wherever the bar is scrolled', () => {
  const {ganttSide} = loadApp().GamePMPlanner.pure;
  assert.equal(ganttSide(100, 200, 0, 1000, 80), '');
  assert.equal(ganttSide(100, 200, 200, 1200, 80), 'left');
  assert.equal(ganttSide(1000, 1100, 0, 1000, 80), 'right');
  assert.equal(ganttSide(900, 950, 0, 1000, 80), 'before');
  assert.equal(ganttSide(0, 3000, 1000, 2000, 80), 'over');
  assert.equal(ganttSide(50, 120, 0, 160, 80), '');
});

test('reports sent under a sign-in id belong to the member who now owns that Google account', () => {
  const {claimReports} = loadApp().GamePMApp.pure, members = [{id: '米4', googleUid: 'abc'}, {id: 'g_new', googleUid: 'new'}, {id: 'M'}];
  assert.deepEqual(plain(claimReports(['g_abc', 'g_new', 'M', 'g_other', '鮪5'].map(member => ({member})), members)).map(report => report.member), ['米4', 'g_new', 'M', 'g_other', '鮪5']);
});

test('weeks start on Wednesday', () => {
  const {weekStart} = loadApp().GamePMWork.pure;
  assert.equal(weekStart('2026-12-29', 0), '2026-12-23');
  assert.equal(weekStart('2026-12-30', 0), '2026-12-30');
  assert.equal(weekStart('2026-12-30', -1), '2026-12-23');
});

test('dates picked from the calendar are written the way the planning tables expect', () => {
  const write = (start, end) => { const text = dash.formatDates(start, end), read = dash.parseDates(text, 2026); assert.deepEqual([read.start, read.end], [start, end]); return text; };
  assert.equal(write('2026-12-20', '2026-12-20'), '12/20');
  assert.equal(write('2026-12-20', '2026-12-25'), '12/20-12/25');
  assert.equal(write('2027-01-05', '2027-01-05'), '2027/1/5');
  assert.equal(write('2026-12-20', '2027-01-05'), '2026/12/20-2027/1/5');
});

test('document links and pasted addresses are both clickable, other schemes are not', () => {
  assert.deepEqual(plain(dash.linkParts('請看規格書，或 https://a.example/x). 完', [{start: 2, end: 5, url: 'https://docs.example/1'}])),
    [{text: '請看'}, {text: '規格書', url: 'https://docs.example/1'}, {text: '，或 '}, {text: 'https://a.example/x', url: 'https://a.example/x'}, {text: '). 完'}]);
  assert.deepEqual(plain(dash.linkParts('點我', [{start: 0, end: 2, url: 'javascript:alert(1)'}])), [{text: '點我'}]);
  assert.deepEqual(plain(dash.linkParts('短', [{start: 0, end: 9, url: 'https://a.example'}])), [{text: '短'}]);
});

function arranged(move, change) {
  const {moveNode, normalizeTrunk} = loadApp().GamePMApp.pure;
  const branch = (id, name, extra) => ({id, name, status: '製作中', owners: ['M'], todos: [{text: '代辦'}], ...extra});
  const model = {order: ['a', 'b', 'c', 'doc_x'], links: [{docId: 'd2', trunkId: 'a', branchId: 'a2'}, {docId: 'no', ignored: true}], trunks: {
    a: normalizeTrunk('a', {name: '光域', statusNote: '說明', branches: [branch('old', '舊', {archived: true}), branch('a1', '研發'), branch('a2', '掃碼Pro')]}),
    b: normalizeTrunk('b', {name: 'V1格子', owners: ['J'], branches: [branch('b1', '派對模式')]}),
    c: normalizeTrunk('c', {name: '美術組', owners: ['K'], statusNote: '備註'}),
    doc_x: normalizeTrunk('doc_x', {name: '704_腦力競賽', autoAddedAt: 5})}};
  if (change) change(model);
  const next = plain(moveNode(plain(model), {docs: [], newId: 't_new', branch: branch('b_new', '新枝幹', {todos: []}), branchId: '', ...move}));
  return {next, model: plain(model), names: id => next.trunks[id] && next.trunks[id].branches.map(item => item.id), link: id => next.links.find(item => item.docId === id)};
}

test('a renamed document renames its project or branch unless that has its own name', () => {
  const {renameWith, normalizeTrunk} = loadApp().GamePMApp.pure;
  const names = (trunk, branchId, before, after) => { const next = renameWith(normalizeTrunk('t', trunk), branchId, before, after); return next && [next.name, ...plain(next.branches).map(item => item.name)]; };
  const laser = {name: '雷射槍', branches: [{id: 'old', name: '雷射槍', archived: true}, {id: 'b', name: '雷射槍'}]}, light = {name: '光域', branches: [{id: 'scan', name: '掃碼Pro'}, {id: 'other', name: '其他'}]};
  assert.deepEqual(names(laser, '', '雷射槍模式', '雷射槍二代'), ['雷射槍二代', '雷射槍', '雷射槍二代']);
  assert.deepEqual(names(laser, 'b', '雷射槍模式', '雷射槍二代'), ['雷射槍二代', '雷射槍', '雷射槍二代']);
  assert.deepEqual(names(light, 'scan', '704_掃碼Pro', '掃碼倖存者'), ['光域', '掃碼倖存者', '其他']);
  assert.equal(names(light, '', '704_掃碼Pro', '掃碼倖存者'), null);
  assert.equal(names(light, 'missing', '704_掃碼Pro', '掃碼倖存者'), null);
  assert.equal(names(laser, '', '雷射槍模式', '704_雷射槍'), null);
  assert.deepEqual(names({name: '掃碼pro'}, '', '掃碼pro', '掃碼Pro'), ['掃碼Pro']);
});

test('projects and branches can be reordered without touching anything else', () => {
  let view = arranged({trunkId: 'c', to: {level: 'project', before: 'a'}});
  assert.deepEqual(view.next.order, ['c', 'a', 'b', 'doc_x']);
  assert.deepEqual([view.next.trunks, view.next.links], [view.model.trunks, view.model.links]);
  assert.deepEqual(arranged({trunkId: 'a', to: {level: 'project', before: ''}}).next.order, ['b', 'c', 'doc_x', 'a']);
  view = arranged({trunkId: 'a', branchId: 'a2', to: {level: 'branch', trunkId: 'a', before: 'a1'}});
  assert.deepEqual(view.names('a'), ['old', 'a2', 'a1']);
  assert.deepEqual([view.next.order, view.next.links], [view.model.order, view.model.links]);
});

test('a branch keeps its content and document when it changes project or becomes one', () => {
  let view = arranged({trunkId: 'a', branchId: 'a2', to: {level: 'branch', trunkId: 'b', before: 'b1'}});
  assert.deepEqual([view.names('a'), view.names('b')], [['old', 'a1'], ['a2', 'b1']]);
  assert.deepEqual(view.next.trunks.b.branches[0], view.model.trunks.a.branches[2]);
  assert.deepEqual(view.link('d2'), {docId: 'd2', trunkId: 'b', branchId: 'a2'});
  view = arranged({trunkId: 'b', branchId: 'b1', to: {level: 'project', before: 'b'}, docs: [{docId: 'd3', branchId: 'b1'}, {docId: 'd4', branchId: ''}]});
  assert.deepEqual(view.next.order, ['a', 't_new', 'b', 'c', 'doc_x']);
  assert.deepEqual([view.next.trunks.t_new.name, view.next.trunks.t_new.owners, view.names('t_new'), view.names('b')], ['派對模式', ['M'], ['b1'], []]);
  assert.deepEqual([view.link('d3'), view.link('d4')], [{docId: 'd3', trunkId: 't_new', branchId: 'b1'}, undefined]);
});

test('a project placed inside another one hands over its branches and documents', () => {
  let view = arranged({trunkId: 'doc_x', to: {level: 'branch', trunkId: 'b', before: ''}, docs: [{docId: 'x', branchId: ''}]});
  assert.equal(view.next.trunks.doc_x, null);
  assert.deepEqual([view.names('b'), view.next.order], [['b1', 'b_new'], ['a', 'b', 'c']]);
  assert.deepEqual(view.link('x'), {docId: 'x', trunkId: 'b', branchId: 'b_new'});
  view = arranged({trunkId: 'c', to: {level: 'branch', trunkId: 'b', before: ''}});
  assert.deepEqual([view.next.trunks.c.archived, view.next.trunks.c.statusNote, view.names('b')], [true, '備註', ['b1', 'b_new']]);
  view = arranged({trunkId: 'a', to: {level: 'branch', trunkId: 'b', before: ''}, docs: [{docId: 'top', branchId: ''}, {docId: 'd2', branchId: 'a2'}]});
  assert.deepEqual([view.names('a'), view.names('b'), view.next.trunks.a.archived], [['old'], ['b1', 'b_new', 'a1', 'a2'], true]);
  assert.deepEqual([view.link('top'), view.link('d2'), view.link('no')], [{docId: 'top', trunkId: 'b', branchId: 'b_new'}, {docId: 'd2', trunkId: 'b', branchId: 'a2'}, {docId: 'no', ignored: true}]);
  view = arranged({trunkId: 'b', to: {level: 'branch', trunkId: 'a', before: ''}, docs: [{docId: 'top', branchId: ''}]});
  assert.deepEqual([view.names('a'), view.link('top').branchId], [['old', 'a1', 'a2', 'b1'], 'b1']);
  assert.throws(() => arranged({trunkId: 'a', branchId: 'gone', to: {level: 'project', before: ''}}), /已被移除/);
  assert.throws(() => arranged({trunkId: 'a', to: {level: 'branch', trunkId: 'gone', before: ''}}), /已被移除/);
});

test('the drop position follows the pointer and ignores places that change nothing', () => {
  const {dropTarget} = loadApp().GamePMPlanner.pure;
  const groups = [{id: 'a', top: 0, head: 40, bottom: 120, branches: [{id: 'a1', top: 40, bottom: 80}, {id: 'a2', top: 80, bottom: 120}]}, {id: 'b', top: 130, head: 170, bottom: 170, branches: []}, {id: 'c', top: 180, head: 220, bottom: 220, branches: []}];
  const project = (id, y) => { const drop = dropTarget({trunkId: id, branchId: ''}, groups, y); return drop && plain(drop.to); }, branch = y => { const drop = dropTarget({trunkId: 'a', branchId: 'a1'}, groups, y); return drop && plain(drop.to); };
  assert.deepEqual(project('c', 5), {level: 'project', before: 'a'});
  assert.deepEqual(project('c', 60), {level: 'branch', trunkId: 'a', before: ''});
  assert.deepEqual(project('c', 115), {level: 'project', before: 'b'});
  assert.deepEqual([project('c', 168), project('c', 200), project('c', 400), project('a', 60), project('a', 132)], [null, null, null, null, null]);
  assert.deepEqual(project('a', 400), {level: 'project', before: ''});
  assert.deepEqual([branch(20), branch(50), branch(90)], [null, null, null]);
  assert.deepEqual(branch(115), {level: 'branch', trunkId: 'a', before: ''});
  assert.deepEqual(branch(125), {level: 'project', before: 'b'});
  assert.deepEqual(branch(160), {level: 'branch', trunkId: 'b', before: ''});
  assert.deepEqual([branch(3), branch(300)], [{level: 'project', before: 'a'}, {level: 'project', before: ''}]);
});
