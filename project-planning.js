(function (global) {
  'use strict';

  /* 時程規劃、甘特圖與企劃書頁。規劃內容存在企劃書裡，這裡的修改會直接寫回同一張規劃表。 */
  const dashboard = global.GamePMDashboard, {esc, dueText, rowState, rowTitle, linkParts, projectName, documentId, defaultYear, formatDates, parseDates, daysBetween, addDays, shortDate, taipeiDate} = dashboard.pure, plans = dashboard.plans;
  const $ = id => global.document.getElementById(id);
  const saved = (key, fallback) => { try { const value = global.localStorage.getItem(key); return value === null ? fallback : value; } catch (_) { return fallback; } };
  const save = (key, value) => { try { global.localStorage.setItem(key, value); } catch (_) {} };
  const state = {docId: saved('planDoc', ''), segment: 'open', query: '', sideClosed: saved('planSide', '') === 'closed', ops: [], editor: null, deferred: false};
  // 流程的代表色；紅色保留給逾期。
  const HUES = ['#2f6fc4', '#d9730d', '#2e8b57', '#8250c4', '#0b8793', '#c2417c', '#a07b00', '#8d5a3a'];
  function hueOf(summary, process) { return HUES[[...new Set(summary.items.map(item => item.process))].indexOf(process) % HUES.length]; }
  let app = null;

  const SEGMENTS = {
    open: ['未完成', item => !['done', 'skip'].includes(item.state)],
    overdue: ['逾期', item => item.flag === 'overdue'],
    soon: ['7 天內到期', item => item.flag === 'soon'],
    done: ['已完成', item => item.state === 'done'],
    all: ['全部', () => true]
  };
  function targetName(target) { return !target ? '' : target.ignored ? '不列入' : target.trunk.name + (target.branch ? ' › ' + target.branch.name : ''); }
  function selected() { const list = plans.visible(); return list.find(entry => entry.doc.id === state.docId) || list[0] || null; }
  function pick(id) { state.docId = id; state.segment = 'open'; state.query = ''; $('planSearch').value = ''; save('planDoc', id); }
  function emptyHtml() {
    return '<div class="empty-box"><p>' + esc(plans.emptyText()) + '</p>' + (plans.connected() ? '<button type="button" class="btn" data-go="documents">前往企劃書</button>' : '') + '</div>';
  }

  /* ---------- 修改規劃表 ---------- */

  const LABELS = {process: '流程', name: '名稱', detail: '細項', date: '完成日期', approval: '確認狀態', status: '狀態', note: '備註'};
  // 企劃書裡保留、網站不列出的欄位；寫回時仍用整列內容確認是哪一列。
  const HIDDEN_COLUMNS = ['關聯部門'], isHidden = column => HIDDEN_COLUMNS.includes(column.title);
  const rowKey = (doc, item) => doc.id + '|' + item.index;
  const tidy = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const clean = value => String(value || '').replace(/\r\n?/g, '\n').trim();
  function docOf(id) { const entry = plans.placed().find(item => item.doc.id === id); return entry && entry.doc; }
  function findRow(key) {
    const [docId, index] = key.split('|'), entry = plans.placed().find(item => item.doc.id === docId), item = entry && entry.summary.items.find(row => String(row.index) === index);
    return item && plans.editable(entry.doc) ? {doc: entry.doc, summary: entry.summary, item: item} : null;
  }
  const columnOf = (doc, key) => plans.editable(doc) ? doc.columns.find(column => column.key === key) : null;
  const labelOf = (column, index) => column.title || LABELS[column.key] || '第 ' + (index + 1) + ' 欄';
  /** 依用途把欄位分成三區；程式不認得的欄位放在工作內容。 */
  function columnGroups(doc) {
    const known = ['name', 'detail', 'date', 'status', 'approval', 'note'];
    const all = (plans.editable(doc) ? doc.columns : known.map(key => ({key: key}))).map((column, index) => ({key: column.key, options: column.options, label: labelOf(column, index), title: column.title}));
    const take = keys => keys.map(key => all.find(column => column.key === key)).filter(Boolean);
    const extra = all.filter(column => /^col\d/.test(column.key) && !isHidden(column) && (column.title || doc.rows.some(row => row[column.key])));
    return [['工作內容', take(['name', 'detail']).concat(extra)], ['進度', take(['date', 'status', 'approval'])], ['補充', take(['note'])]]
      .filter(group => group[1].length).map((group, index) => ({title: group[0], columns: group[1].map((column, i) => Object.assign({first: index > 0 && i === 0}, column))}));
  }

  /* 修改會排隊寫回：畫面先顯示新內容，前一筆存好才送下一筆。 */
  let queue = Promise.resolve(), serial = 0;
  function enqueue(task) { const run = queue.then(task); queue = run.catch(() => {}); return run; }
  /** 企劃書更新後重新找到同一列；key 是正在改的欄位，不列入比對。找不到就不猜。 */
  function locate(doc, row, key) {
    const same = doc.rows.filter(item => doc.columns.every(column => column.key === key || tidy(item[column.key]) === tidy(row[column.key])));
    return same.find(item => item.index === row.index) || (same.length === 1 ? same[0] : null);
  }
  function opFor(doc, item, key) { return state.ops.findLast(op => op.docId === doc.id && op.key === key && op.target === item.index); }
  function placeOps(doc) { state.ops.filter(op => op.docId === doc.id).forEach(op => { const row = plans.editable(doc) && locate(doc, op.row, op.key); op.target = row ? row.index : -1; }); }
  async function runOp(op) {
    const doc = docOf(op.docId), found = doc && plans.editable(doc) && locate(doc, op.row, op.key);
    if (found && clean(found[op.key]) === op.value) return; // 合併儲存格已經跟著前一筆一起改好。
    await plans.edit({action: 'update', documentId: op.docId, row: found && tidy(found[op.key]) === tidy(op.before) ? found : op.row, changes: {[op.key]: op.value}});
    // 還在排隊或正在輸入的修改，改以存好後的內容確認是哪一列。
    const next = docOf(op.docId);
    if (!doc || !next) return;
    state.ops.concat(state.editor || []).filter(other => other !== op && other.docId === op.docId).forEach(other => {
      const old = locate(doc, other.row, other.key), row = old && next.rows.find(item => item.index === old.index);
      if (row && doc.columns.every(({key}) => key === op.key || key === other.key || tidy(row[key]) === tidy(old[key]))) other.row = Object.assign({}, row, {[other.key]: other.row[other.key]});
    });
  }
  function commit(edits, undoing) {
    const ops = edits.map(edit => Object.assign({id: String(++serial), target: edit.row.index, error: ''}, edit));
    state.ops = state.ops.filter(op => !(op.error && ops.some(next => next.docId === op.docId && next.key === op.key && next.target === op.target))).concat(ops);
    enqueue(async () => {
      for (const op of ops) {
        try { await runOp(op); state.ops = state.ops.filter(item => item !== op); }
        catch (error) { op.error = error.display || error.message; }
        app.render();
      }
      const failed = ops.find(op => op.error);
      if (failed) app.toast('沒有儲存：' + failed.error);
      else if (undoing) app.toast('已復原');
      else app.toast('已寫回企劃書', {label: '復原', run: () => { commit(ops.map(op => ({docId: op.docId, key: op.key, row: Object.assign({}, op.row, {[op.key]: op.value}), value: op.before, before: op.value})), true); app.render(); }});
    });
  }
  function discard(id) { state.ops = state.ops.filter(op => op.id !== id); $('planTable').dataset.html = ''; app.render(); }

  const shortUrl = text => /^https?:\/\//i.test(text) && text.length > 40 ? text.replace(/^https?:\/\/(www\.)?/i, '').slice(0, 34) + '…' : text;
  function linksHtml(text, links) {
    return linkParts(text, links).map(part => part.url ? '<a href="' + esc(part.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(part.url) + '">' + esc(shortUrl(part.text)) + '</a>' : esc(part.text)).join('');
  }
  function cellHtml(doc, item, column) {
    const key = column.key, op = opFor(doc, item, key), value = op ? op.value : item[key] || '';
    let html;
    if (key === 'process') html = esc(tidy(value) || '未分類');
    else if (key === 'status' || column.options) {
      const look = key === 'status' ? 'class="chip" data-state="' + rowState(value) + '"' : 'class="chip chip-plain"';
      html = column.options ? '<button type="button" ' + look + ' data-choice="' + key + '" data-row="' + esc(rowKey(doc, item)) + '" aria-label="' + esc(rowTitle(item) + ' ' + column.label + '：' + (value || '未填')) + '">' + esc(value || '未填') + '</button>' : '<span ' + look + '>' + esc(value || '未填') + '</span>';
    } else html = value ? linksHtml(value, op ? [] : (item.links || {})[key]) : '<span class="blank">—</span>';
    // 整格都是連結時點兩下會開啟連結，另外放一個編輯按鈕。
    if (!op && plans.editable(doc) && html.includes('<a ')) html += '<button type="button" class="link cell-open" data-retry aria-label="編輯 ' + esc(rowTitle(item) + ' ' + column.label) + '">編輯</button>';
    if (key === 'date' && !op && item.flag) html += '<small>' + dueText(item) + '</small>';
    if (op && op.error) html += '<small class="cell-error">沒有儲存：' + esc(op.error) + '</small>' + (tidy(item[key]) !== tidy(op.before) ? '<small>企劃書目前是「' + esc(item[key] || '空白') + '」</small>' : '') +
      '<span class="cell-actions"><button type="button" class="btn btn-small" data-retry>再改一次</button><button type="button" class="btn btn-small" data-discard="' + op.id + '">放棄</button></span>';
    else if (op) html += '<small class="cell-saving">儲存中…</small>';
    return '<div class="cell">' + html + '</div>';
  }
  function chooseValue(button) {
    const found = findRow(button.dataset.row), key = button.dataset.choice;
    if (!found) return;
    const {doc, item} = found, op = opFor(doc, item, key), before = op && !op.error ? op.value : item[key] || '';
    app.menu(button, () => columnOf(doc, key).options.map(option => ({label: option, checked: option === before, run: () => {
      if (option === before) return;
      commit([{docId: doc.id, row: Object.assign({}, item.source, {[key]: before}), key: key, value: option, before: before}]);
      app.render();
    }})));
  }

  /** 在表格裡直接修改一格；點旁邊就儲存。 */
  function openCell(cell) {
    const found = findRow(cell.dataset.row), key = cell.dataset.cell;
    if (!found) return;
    const {doc, summary, item} = found, column = columnOf(doc, key);
    if (column.options) { chooseValue(cell.querySelector('[data-choice]')); return; }
    if (state.editor) closeCell(true);
    const op = opFor(doc, item, key), before = op && !op.error ? op.value : item[key] || '', value = op ? op.value : before;
    if (op && op.error) state.ops = state.ops.filter(entry => entry !== op);
    const long = key === 'detail' || key === 'note' || value.includes('\n'), shared = key !== 'process' && item.shared && item.shared[key], name = 'name="f_' + key + '" aria-label="' + esc(rowTitle(item) + ' ' + labelOf(column, doc.columns.indexOf(column))) + '"';
    const known = long || key === 'name' || key === 'date' ? [] : [...new Set(summary.items.map(row => row[key]))].filter(text => text && !text.includes('\n'));
    cell.innerHTML = '<div class="cell-editor">' + (long ? '<textarea ' + name + ' rows="1">' + esc(value) + '</textarea>' : '<input ' + name + ' value="' + esc(value) + '"' + (known.length ? ' list="cellList"' : '') + '>') +
      (known.length ? '<datalist id="cellList">' + known.map(text => '<option value="' + esc(text) + '">').join('') + '</datalist>' : '') +
      (key === 'date' ? '<label>開始<input type="date" data-pick="start"></label><label>結束<input type="date" data-pick="end"></label>' : '') +
      '<small>' + (shared ? '這格由 ' + shared + ' 列共用，會一起變更。' : '') + '點旁邊或按 ' + (long ? 'Ctrl+Enter' : 'Enter') + ' 儲存，Esc 取消</small></div>';
    const input = cell.querySelector('[name]'), fit = () => { if (long) { input.style.height = 'auto'; input.style.height = input.scrollHeight + 2 + 'px'; } };
    state.editor = {docId: doc.id, doc: doc, item: item, column: Object.assign({}, column, {label: labelOf(column, doc.columns.indexOf(column))}), row: Object.assign({}, item.source, {[key]: before}), key: key, before: before, cell: cell, input: input, long: long,
      run: key === 'process' ? processRun(summary, item) : null};
    if (key === 'date') bindDates(cell);
    input.addEventListener('input', fit);
    fit();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  /** 流程標題底下連續的事項；沒有合併儲存格時要逐列修改。 */
  function processRun(summary, item) {
    const items = summary.items, same = row => row && tidy(row.process) === tidy(item.process);
    let from = items.indexOf(item), to = from;
    while (same(items[from - 1])) from--;
    while (same(items[to + 1])) to++;
    return items.slice(from, to + 1);
  }
  function closeCell(keep, refocus) {
    const editor = state.editor;
    if (!editor) return;
    state.editor = null;
    const {docId, doc, item, key, before, cell, run} = editor, value = clean(editor.input.value);
    if (keep && value !== clean(before)) {
      if (!value && ((key === 'name' && !item.detail) || (key === 'detail' && !item.name))) app.toast('沒有儲存：名稱和細項至少要填一個');
      else commit(run ? run.map(row => ({docId: docId, row: row === item ? editor.row : row.source, key: key, value: value, before: row === item ? before : row.process || ''})) : [{docId: docId, row: editor.row, key: key, value: value, before: before}]);
    }
    // 只重畫這一格，讓緊接著點兩下的另一格不會被換掉。
    $('planTable').dataset.html = '';
    if (cell.isConnected) { cell.innerHTML = cellHtml(doc, item, editor.column); if (refocus) cell.focus({preventScroll: true}); }
    if (state.deferred) global.setTimeout(() => { if (!state.editor) app.render(); }, 500);
  }
  function bindDates(root) {
    const text = root.querySelector('[name=f_date]'), start = root.querySelector('[data-pick=start]'), end = root.querySelector('[data-pick=end]');
    if (!start) return;
    const read = () => { const dates = parseDates(text.value, defaultYear); start.value = dates ? dates.start : ''; end.value = dates ? dates.end : ''; };
    const write = changed => {
      if (!start.value && !end.value) return;
      if (!start.value || (changed === end && end.value && end.value < start.value)) start.value = end.value;
      if (!end.value || end.value < start.value) end.value = start.value;
      text.value = formatDates(start.value, end.value);
    };
    text.addEventListener('input', read);
    start.addEventListener('change', () => write(start));
    end.addEventListener('change', () => write(end));
    read();
  }

  /* 新增與刪除事項 */
  function fieldHtml(summary, column, index, value) {
    const key = column.key, name = 'name="f_' + key + '"', label = esc(labelOf(column, index));
    if (column.options) return '<label>' + label + '<select ' + name + '>' + (value ? [] : ['']).concat(column.options).map(option => '<option value="' + esc(option) + '"' + (option === value ? ' selected' : '') + '>' + esc(option || '未填') + '</option>').join('') + '</select></label>';
    if (key === 'detail' || key === 'note') return '<label class="wide">' + label + '<textarea ' + name + ' rows="' + (key === 'note' ? 4 : 2) + '"></textarea></label>';
    if (key === 'date') return '<div class="wide date-field"><label>' + label + '<input ' + name + ' placeholder="12/20 或 12/20-12/25"></label><label>開始<input type="date" data-pick="start"></label><label>結束<input type="date" data-pick="end"></label><small>沒寫年份會當成 ' + defaultYear + ' 年，其他年份請用日曆選。還不確定可以寫「1月」或「未定」。</small></div>';
    const known = key === 'name' ? [] : [...new Set(summary.items.map(item => item[key]))].filter(Boolean);
    return '<label>' + label + '<input ' + name + ' value="' + esc(value) + '"' + (known.length ? ' list="list_' + key + '"' : '') + '>' + (known.length ? '<datalist id="list_' + key + '">' + known.map(text => '<option value="' + esc(text) + '">').join('') + '</datalist>' : '') + '</label>';
  }
  function addItem(doc, summary, process) {
    const items = summary.items, statuses = (columnOf(doc, 'status') || {}).options || [];
    const start = {process: process === undefined ? (items.length ? items[items.length - 1].process : '') : process, status: statuses.includes('待處理') ? '待處理' : ''};
    app.dialog({wide: true, title: '新增事項', submit: '新增',
      body: '<p class="hint">會直接寫進「' + esc(doc.name) + '」的規劃表，約需幾秒。</p><div class="edit-grid">' + doc.columns.map((column, index) => isHidden(column) ? '' : fieldHtml(summary, column, index, start[column.key] || '')).join('') + '</div>',
      ready: form => { bindDates(form); form.elements.f_name.focus(); },
      run: async form => {
        const values = Object.fromEntries(doc.columns.filter(column => !isHidden(column)).map(({key}) => [key, clean(form.elements['f_' + key].value)]));
        if (!values.name && !values.detail) throw new Error('名稱和細項至少要填一個');
        await enqueue(() => plans.edit({action: 'insert', documentId: doc.id, values: values}));
        state.segment = 'open';
        app.render();
        app.toast('已新增到企劃書');
      }});
  }
  function rowMenu(button) {
    const found = findRow(button.dataset.rowmenu);
    if (!found) return;
    const {doc, summary, item} = found;
    app.menu(button, () => [{label: '在這個流程新增事項', run: () => addItem(doc, summary, item.process)}, {label: '刪除事項', danger: true, run: async () => {
      if (state.ops.some(op => op.docId === doc.id && !op.error)) { app.toast('還有修改在儲存，請過幾秒再刪除'); return; }
      if (!global.confirm('確定從企劃書刪除「' + rowTitle(item) + '」？\n\n可以從 Google 文件的版本記錄還原。行事曆上已同步的活動會保留。')) return;
      app.toast('刪除中…');
      try { await enqueue(() => plans.edit({action: 'delete', documentId: doc.id, row: item.source})); app.toast('已從企劃書刪除'); }
      catch (error) { app.toast('沒有刪除：' + (error.display || error.message)); }
    }}]);
  }
  function jump(key) {
    const found = findRow(key);
    if (!found) return;
    pick(found.doc.id);
    if (!SEGMENTS.open[1](found.item)) state.segment = 'all';
    app.show('schedule');
    const row = $('planTable').querySelector('[data-item="' + global.CSS.escape(key) + '"]');
    if (row) { row.classList.add('is-target'); row.scrollIntoView({block: 'center'}); row.querySelector('[data-cell]').focus({preventScroll: true}); }
  }

  /* ---------- 時程規劃 ---------- */

  function renderSchedule() {
    const list = plans.visible(), current = selected();
    $('planSplit').classList.toggle('is-closed', state.sideClosed);
    $('planSideToggle').textContent = state.sideClosed ? '›' : '‹';
    $('planSideToggle').setAttribute('aria-label', state.sideClosed ? '展開企劃書清單' : '收合企劃書清單');
    $('planSideToggle').setAttribute('aria-expanded', String(!state.sideClosed));
    $('planSplit').classList.toggle('is-empty', !current);
    app.setHtml($('planList'), list.map(({doc, target, summary}) => '<button type="button" data-doc="' + esc(doc.id) + '"' + (current && doc === current.doc ? ' aria-current="true"' : '') + '><b>' + esc(projectName(doc.name)) + '</b><small>' +
      (targetName(target) ? esc(targetName(target)) + ' · ' : '') + summary.done + '/' + summary.total + (summary.overdue.length ? ' <em>逾期 ' + summary.overdue.length + '</em>' : '') + '</small></button>').join(''));
    const open = $('planOpen');
    open.hidden = $('planAdd').hidden = $('planSearch').hidden = $('planFilters').hidden = !current;
    $('planHint').hidden = !current || !plans.editable(current.doc);
    if (!current) { state.editor = null; $('planTitle').textContent = '時程規劃'; app.setHtml($('planWarnings'), ''); app.setHtml($('planTable'), emptyHtml()); return; }
    const {doc, summary} = current, can = plans.editable(doc);
    $('planTitle').textContent = projectName(doc.name);
    open.href = plans.safeUrl(doc);
    $('planAdd').disabled = !can;
    placeOps(doc);
    app.setHtml($('planWarnings'), (can ? [] : ['目前只能查看。企劃書連線程式更新到最新版後，就能在這裡直接修改。']).concat(doc.warnings || []).map(text => '<p class="notice">' + esc(text) + '</p>').join('') +
      state.ops.filter(op => op.docId === doc.id && op.error && op.target < 0).map(op => '<p class="notice">「' + esc(rowTitle(op.row)) + '」沒有儲存：' + esc(op.error) + '。你輸入的是：' + esc(op.value) + ' <button type="button" class="btn btn-small" data-discard="' + op.id + '">知道了</button></p>').join(''));
    app.setHtml($('planFilters'), Object.keys(SEGMENTS).map(key => '<button type="button" data-segment="' + key + '" aria-pressed="' + (key === state.segment) + '">' + SEGMENTS[key][0] + ' <span>' + summary.items.filter(SEGMENTS[key][1]).length + '</span></button>').join(''));
    // 正在輸入時延後重畫表格，避免打斷中文輸入。
    if (state.editor && state.editor.cell.isConnected) { state.deferred = true; return; }
    state.editor = null;
    state.deferred = false;
    const query = state.query.trim().toLowerCase(), groups = columnGroups(doc), columns = groups.flatMap(group => group.columns), extra = columns.filter(column => /^col\d/.test(column.key)).length;
    const items = summary.items.filter(SEGMENTS[state.segment][1]).filter(item => !query || [item.process].concat(columns.map(column => item[column.key])).join(' ').toLowerCase().includes(query));
    let previous = null;
    const rows = items.map(item => {
      const heading = item.process === previous ? '' : '<tr class="group" style="--h:' + hueOf(summary, item.process) + '"><th colspan="' + (columns.length + 1) + '" scope="colgroup"><div class="group-line"><div class="group-name"' + (can ? ' data-cell="process" data-row="' + esc(rowKey(doc, item)) + '" tabindex="0"' : '') + '>' +
        cellHtml(doc, item, {key: 'process'}) + '</div>' + (can ? '<button type="button" class="link group-add" data-addto="' + esc(rowKey(doc, item)) + '">＋ 新增</button>' : '') + '</div></th></tr>';
      previous = item.process;
      return heading + '<tr style="--h:' + hueOf(summary, item.process) + '" data-state="' + item.state + '" data-item="' + esc(rowKey(doc, item)) + '"' + (item.flag ? ' data-flag="' + item.flag + '"' : '') + '>' + columns.map(column => '<td class="k-' + column.key + (column.first ? ' is-first' : '') + '" data-label="' + esc(column.label) + '"' +
        (can ? ' data-cell="' + column.key + '" data-row="' + esc(rowKey(doc, item)) + '"' + (column.options ? '' : ' tabindex="0"') : '') + '>' + cellHtml(doc, item, column) + '</td>').join('') + '<td class="c-edit">' +
        (can ? '<button type="button" class="more-btn" data-rowmenu="' + esc(rowKey(doc, item)) + '" aria-label="' + esc(rowTitle(item)) + ' 更多操作">⋯</button>' : '') + '</td></tr>';
    }).join('');
    const single = group => group.columns.length === 1;
    const head = '<tr>' + groups.map((group, index) => single(group) ? '<th scope="col" rowspan="2" class="' + (index ? 'is-first' : '') + '">' + esc(group.columns[0].label) + '</th>' : '<th scope="colgroup" colspan="' + group.columns.length + '" class="head-group' + (index ? ' is-first' : '') + '">' + group.title + '</th>').join('') +
      '<th scope="col" rowspan="2" class="c-edit"><span class="sr-only">操作</span></th></tr><tr>' + groups.filter(group => !single(group)).flatMap(group => group.columns).map(column => '<th scope="col" class="' + (column.first ? 'is-first' : '') + '">' + esc(column.label) + '</th>').join('') + '</tr>';
    app.setHtml($('planTable'), rows ? '<div class="table-box plan-box' + (extra > 1 ? ' is-scroll' : '') + '"><table class="plan" style="--extra:' + extra + '"><colgroup>' + columns.map(column => '<col class="w-' + (/^col\d/.test(column.key) ? 'extra' : 'k-' + column.key) + '">').join('') + '<col class="w-edit"></colgroup><thead>' + head + '</thead><tbody>' + rows + '</tbody></table></div>'
      : '<div class="empty-box"><p>' + (query ? '沒有符合「' + esc(state.query) + '」的事項' : doc.rows.length ? '這個分類沒有事項' : '這份企劃書的規劃表還沒有內容') + '</p></div>');
  }

  /* ---------- 甘特圖 ---------- */

  /* 時間軸以天計算：at 是畫面左緣的日期（1970 年起的天數），day 是一天的寬度（px）。縮放只改 day，各事項的位置由 styles.css 換算。 */
  const gantt = {at: null, top: 0, zoom: Number(saved('ganttZoom', 1)) || 1, least: 0.25, day: 0, view: 0, pin: 0, origin: 0, box: null, rows: [], drag: null, dragged: false, print: false};
  const MAX_ZOOM = 4, MIN_DAY = 2.5, REACH_MONTHS = 36;
  const dayNumber = iso => daysBetween('1970-01-01', iso), dayIso = number => addDays('1970-01-01', number), monthText = iso => iso.slice(0, 7).replace('-', '/');
  function monthStart(iso, shift) { const [year, month] = iso.split('-').map(Number); return new Date(Date.UTC(year, month - 1 + shift, 1)).toISOString().slice(0, 10); }
  /** 時間軸範圍：至少從前 6 個月到後 12 個月，事項更早或更晚就延長，最多前後三年，避免打錯年份把整張圖撐開。 */
  function ganttRange(today, items) {
    const low = monthStart(today, -REACH_MONTHS), high = addDays(monthStart(today, REACH_MONTHS + 1), -1), dated = items.filter(item => item.start && item.due >= low && item.start <= high);
    const first = dated.reduce((value, item) => item.start < value ? item.start : value, monthStart(today, -6)), last = dated.reduce((value, item) => item.due > value ? item.due : value, monthStart(today, 10));
    const start = monthStart(first < low ? low : first, 0), end = addDays(monthStart(last > high ? high : last, 3), -1);
    return {start: start, end: end, days: daysBetween(start, end) + 1};
  }
  function ganttItem(item, range) {
    if (!item.start) return null;
    const first = Math.max(0, daysBetween(range.start, item.start)), last = Math.min(range.days - 1, daysBetween(range.start, item.due));
    return last < 0 || first > range.days - 1 ? null : {from: first, days: last - first + 1};
  }
  /** 日期文字放哪裡：橫條在畫面外就停在該側邊緣，右邊放不下就放左邊，橫條比畫面長就疊在橫條上。 */
  function ganttSide(start, end, left, right, width) {
    if (end <= left) return 'left';
    if (start >= right) return 'right';
    if (end + width <= right) return '';
    if (start - width >= left) return 'before';
    return end > right && right - Math.max(start, left) > width ? 'over' : '';
  }
  /** 事項的完整文字：名稱一行，細項全部列在下面。 */
  function fullTitle(item) {
    const name = String(item.name || '').trim(), detail = String(item.detail || '').trim();
    return '<b>' + esc(name || detail || '未命名事項') + '</b>' + (name && detail && detail !== name ? '<span>' + esc(detail) + '</span>' : '');
  }
  function visibleSpan() {
    const start = dayIso(Math.floor(gantt.at + 0.5)), end = dayIso(Math.ceil(gantt.at + gantt.view / gantt.day - 0.5) - 1);
    return {start: start, end: end, days: daysBetween(start, end) + 1};
  }
  function renderGantt() {
    const list = plans.visible(), today = plans.today(), only = list.some(entry => entry.doc.id === $('ganttDoc').value) ? $('ganttDoc').value : '';
    app.setHtml($('ganttDoc'), '<option value="">全部企劃書</option>' + list.map(({doc}) => '<option value="' + esc(doc.id) + '">' + esc(projectName(doc.name)) + '</option>').join(''));
    $('ganttDoc').value = only;
    if (!list.length) { gantt.box = null; $('ganttRange').textContent = monthText(monthStart(today, -1)) + ' – ' + monthText(monthStart(today, 1)); app.setHtml($('ganttChart'), emptyHtml()); return; }
    // 列印時只畫目前看到的期間，其他時候畫整條時間軸。
    const range = gantt.print ? visibleSpan() : ganttRange(today, list.flatMap(entry => entry.summary.items)), months = [];
    for (let iso = range.start; iso <= range.end; iso = monthStart(iso, 1)) { const from = daysBetween(range.start, iso); months.push({iso: iso, from: from, days: Math.min(range.days, daysBetween(range.start, monthStart(iso, 1))) - from}); }
    const grid = '<div class="g-grid">' + months.slice(1).map(month => '<i class="g-month" style="--f:' + month.from + '"></i>').join('') + (today >= range.start && today <= range.end ? '<i class="g-today" style="--f:' + (daysBetween(range.start, today) + 0.5) + '"></i>' : '') + '</div>';
    const body = list.filter(entry => !only || entry.doc.id === only).map(({doc, summary}) => {
      const items = summary.items.filter(item => item.state !== 'skip' && ($('ganttDone').checked || item.state !== 'done')), can = plans.editable(doc);
      const shown = items.map(item => ({item: item, bar: ganttItem(item, range)})).filter(entry => entry.bar).sort((a, b) => a.item.start.localeCompare(b.item.start));
      const far = gantt.print ? [] : items.filter(item => item.start && !ganttItem(item, range)), unplaced = items.filter(item => !item.start || far.includes(item));
      const draw = ({item, bar}) => {
        const period = shortDate(item.start) + (item.start === item.due ? '' : ' – ' + shortDate(item.due)), label = rowTitle(item) + '，' + period + '，' + (item.status || '未填') + (dueText(item) ? '，' + dueText(item) : '');
        return '<div class="g-row" style="--f:' + bar.from + ';--n:' + bar.days + '"><div class="g-label">' + (can ? '<button type="button" class="g-name" data-jump="' + esc(rowKey(doc, item)) + '">' + fullTitle(item) + '</button>' : '<div class="g-name">' + fullTitle(item) + '</div>') +
          '</div><div class="g-track"><span class="g-bar" role="img"' + (can ? ' data-jump="' + esc(rowKey(doc, item)) + '"' : '') + ' aria-label="' + esc(label) + '" title="' + esc(label) + '" data-state="' + item.state + '"' + (item.flag === 'overdue' ? ' data-late' : '') +
          '></span><span class="g-text"' + (gantt.print && bar.from + bar.days > range.days * 0.72 ? ' data-side="before"' : '') + ' aria-hidden="true">' + period + (item.flag === 'overdue' ? ' · ' + dueText(item) : '') + '</span></div></div>';
      };
      const rows = [...new Set(items.map(item => item.process))].map(process => {
        const group = shown.filter(entry => entry.item.process === process);
        return group.length ? '<div class="g-block" style="--h:' + hueOf(summary, process) + '"><div class="g-process"><b>' + esc(process || '未分類') + '</b></div><div class="g-rows">' + grid + group.map(draw).join('') + '</div></div>' : '';
      }).join('');
      return '<section class="g-group"><header><button type="button" class="link" data-open-plan="' + esc(doc.id) + '">' + esc(projectName(doc.name)) + '</button><small>' + summary.done + '/' + summary.total + ' 完成</small></header>' + (rows || '<p class="g-none">' + (gantt.print ? '這段期間沒有排定日期的事項' : '沒有排定日期的事項') + '</p>') +
        (unplaced.length ? '<details><summary>' + unplaced.length + ' 項沒有明確日期' + (far.length ? '，或日期超過前後三年' : '') + '</summary><ul>' + unplaced.map(item => '<li>' + (can ? '<button type="button" class="g-name" data-jump="' + esc(rowKey(doc, item)) + '">' + fullTitle(item) + '</button>' : '<div class="g-name">' + fullTitle(item) + '</div>') + '<small>' + esc(item.date || '未填日期') + ' · ' + esc(item.status || '未填') + '</small></li>').join('') + '</ul></details>' : '') + '</section>';
    }).join('');
    const monthLabel = (month, index) => (gantt.print || !index || month.iso.slice(5, 7) === '01' ? month.iso.slice(0, 4) + '年' : '') + Number(month.iso.slice(5, 7)) + '月';
    app.setHtml($('ganttChart'), '<div class="legend"><span data-state="done">已完成</span><span data-state="active">進行中</span><span data-state="todo">待處理</span><span data-state="hold">擱置</span><span class="is-late">逾期</span><small>顏色代表流程，點事項可到時程規劃修改<span class="g-tip">；按住時間軸可拖曳，Ctrl＋滾輪可縮放</span></small></div>' +
      '<div class="gantt" tabindex="0" role="region" aria-label="甘特圖，可左右捲動" style="--days:' + range.days + '"><div class="g-block g-head"><div class="g-process">流程</div><div class="g-row"><div class="g-label">事項</div><div class="g-track">' +
      months.map((month, index) => '<b style="--f:' + month.from + ';--n:' + month.days + '"><em>' + monthLabel(month, index) + '</em></b>').join('') + '<div class="g-ticks">' + (gantt.print ? ticksHtml(range, tickStep(960 / range.days)) : '') + '</div></div></div></div>' + body + '</div>');
    if (gantt.print) { gantt.box = null; return; }
    const box = $('ganttChart').querySelector('.gantt');
    if (gantt.box !== box) {
      gantt.box = box;
      gantt.rows = [...box.querySelectorAll('.g-rows .g-row')].map(row => { const text = row.querySelector('.g-text'), from = Number(row.style.getPropertyValue('--f')); return {text: text, from: from, to: from + Number(row.style.getPropertyValue('--n')), width: text.offsetWidth + 12, side: ''}; });
    }
    gantt.range = range;
    gantt.origin = dayNumber(range.start);
    layoutGantt(0);
  }
  /** 日期刻度依寬度改成每天、每週、每兩週或每四週；週刻度從週一起算。 */
  const tickStep = day => [1, 7, 14, 28].find(step => step * day >= 42) || 28;
  function ticksHtml(range, step) {
    let html = '';
    for (let day = step === 1 ? 0 : (8 - new Date(range.start + 'T00:00:00Z').getUTCDay()) % 7; day < range.days; day += step) html += '<span style="--f:' + day + '">' + shortDate(addDays(range.start, day)) + '</span>';
    return html;
  }
  /** 100% 時從上個月初開始，和三個月的版面相同；今天會太靠邊或看不到時，改放在畫面中央。 */
  function ganttHome() {
    const now = dayNumber(plans.today()), home = dayNumber(monthStart(plans.today(), -1)), days = gantt.view / gantt.day;
    return now - home > days * 0.3 && now - home < days * 0.9 ? home : now + 0.5 - days / 2;
  }
  /** 依畫面寬度與比例計算一天的寬度，並保持 x（距時間軸左緣 px）那一天的位置不動。100% 是三個月剛好填滿。 */
  function layoutGantt(x) {
    const box = gantt.box, today = plans.today();
    if (!box || !box.clientWidth || gantt.print) return;
    const track = box.querySelector('.g-head .g-track'), ticks = box.querySelector('.g-ticks'), rem = parseFloat(global.getComputedStyle(global.document.documentElement).fontSize);
    gantt.pin = track.getBoundingClientRect().left - box.getBoundingClientRect().left - box.clientLeft + box.scrollLeft;
    gantt.view = Math.max(1, box.clientWidth - gantt.pin);
    const base = Math.max(gantt.view, parseFloat(global.getComputedStyle(box).getPropertyValue('--gt')) * rem) / daysBetween(monthStart(today, -1), monthStart(today, 2));
    const low = Math.ceil(Math.max(-2, Math.log2(MIN_DAY / base)) * 10) / 10, focus = gantt.at === null ? null : gantt.at + x / gantt.day;
    gantt.least = 2 ** low;
    const zoom = Math.min(MAX_ZOOM, Math.max(gantt.least, gantt.zoom)), percent = Math.round(zoom * 100) + '%';
    gantt.day = base * zoom;
    gantt.at = focus === null ? ganttHome() : focus - x / gantt.day;
    box.style.setProperty('--day', gantt.day + 'px');
    const step = String(tickStep(gantt.day));
    if (ticks.dataset.step !== step) { ticks.dataset.step = step; ticks.innerHTML = ticksHtml(gantt.range, Number(step)); }
    const left = (gantt.at - gantt.origin) * gantt.day, top = gantt.top;
    if (Math.abs(box.scrollLeft - left) > 1) box.scrollLeft = left;
    if (Math.abs(box.scrollTop - top) > 1) box.scrollTop = top;
    $('ganttZoom').min = low;
    $('ganttZoom').value = Math.log2(zoom);
    $('ganttZoom').setAttribute('aria-valuetext', percent);
    $('ganttZoomReset').textContent = percent;
    syncGantt();
  }
  /** 捲動後更新上方的月份與每一列日期文字的位置。 */
  function syncGantt() {
    const box = gantt.box;
    if (!box || !box.clientWidth || gantt.print) return;
    const left = box.scrollLeft, right = left + gantt.view, most = box.scrollWidth - box.clientWidth;
    gantt.at = gantt.origin + left / gantt.day;
    gantt.top = box.scrollTop;
    const span = visibleSpan(), first = monthText(span.start), last = monthText(span.end);
    $('ganttRange').textContent = first === last ? first : first + ' – ' + last;
    $('ganttPrev').disabled = left < 1;
    $('ganttNext').disabled = left > most - 1;
    gantt.rows.forEach(row => {
      const side = ganttSide(row.from * gantt.day, row.to * gantt.day, left, right, row.width);
      if (side !== row.side) { row.side = side; row.text.dataset.side = side; }
    });
  }
  function moveGantt(at) { if (gantt.box && gantt.day) { gantt.at = at; layoutGantt(0); } }
  function stepGantt(change) {
    const iso = dayIso(Math.round(gantt.at)), first = monthStart(iso, 0);
    moveGantt(dayNumber(change > 0 ? monthStart(iso, 1) : first < iso ? first : monthStart(iso, -1)));
  }
  function zoomGantt(value, x) {
    if (!gantt.box) return;
    gantt.zoom = Math.min(MAX_ZOOM, Math.max(gantt.least, value));
    save('ganttZoom', gantt.zoom.toFixed(4));
    layoutGantt(x === undefined ? gantt.view / 2 : x);
  }
  function connectGantt() {
    const chart = $('ganttChart');
    $('ganttDoc').addEventListener('change', () => { gantt.top = 0; renderGantt(); });
    $('ganttDone').addEventListener('change', renderGantt);
    $('ganttPrev').addEventListener('click', () => stepGantt(-1));
    $('ganttNext').addEventListener('click', () => stepGantt(1));
    $('ganttToday').addEventListener('click', () => moveGantt(ganttHome()));
    $('ganttZoom').addEventListener('input', event => zoomGantt(2 ** Number(event.target.value)));
    $('ganttZoomReset').addEventListener('click', () => zoomGantt(1));
    chart.addEventListener('scroll', event => { if (event.target === gantt.box) syncGantt(); }, {capture: true, passive: true});
    chart.addEventListener('wheel', event => {
      if (!(event.ctrlKey || event.metaKey) || !gantt.box || !gantt.box.contains(event.target)) return;
      event.preventDefault();
      const delta = event.deltaMode ? event.deltaY * 33 : event.deltaY, x = event.clientX - gantt.box.getBoundingClientRect().left - gantt.pin;
      zoomGantt(gantt.zoom * 2 ** (-delta / 400), Math.max(0, x));
    }, {passive: false});
    // 滑鼠按住時間軸拖曳；觸控使用瀏覽器原本的捲動。
    chart.addEventListener('pointerdown', event => {
      if (event.pointerType !== 'mouse' || event.button || !gantt.box || !event.target.closest('.g-track')) return;
      gantt.drag = {id: event.pointerId, x: event.clientX, y: event.clientY, left: gantt.box.scrollLeft, top: gantt.box.scrollTop};
    });
    chart.addEventListener('pointermove', event => {
      const drag = gantt.drag, box = gantt.box;
      if (!drag || !box || event.pointerId !== drag.id) return;
      const x = event.clientX - drag.x, y = event.clientY - drag.y;
      if (!gantt.dragged) { if (Math.hypot(x, y) < 5) return; gantt.dragged = true; chart.setPointerCapture(drag.id); chart.classList.add('is-dragging'); }
      box.scrollLeft = drag.left - x;
      box.scrollTop = drag.top - y;
    });
    const drop = () => { if (!gantt.drag) return; gantt.drag = null; chart.classList.remove('is-dragging'); global.setTimeout(() => { gantt.dragged = false; }); };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => chart.addEventListener(type, drop));
    chart.addEventListener('pointerleave', () => { if (!gantt.dragged) gantt.drag = null; });
    chart.addEventListener('click', event => {
      if (gantt.dragged) { event.preventDefault(); event.stopPropagation(); return; } // 拖曳放開時不算點事項。
      const row = gantt.rows.find(entry => entry.text === event.target);
      if (row && (row.side === 'left' || row.side === 'right')) moveGantt(gantt.origin + row.from - gantt.view / gantt.day * 0.3);
    }, true);
    global.addEventListener('resize', () => layoutGantt(0));
    global.addEventListener('beforeprint', () => { if (!$('view-gantt').hidden && gantt.box && gantt.day) { gantt.print = true; renderGantt(); } });
    global.addEventListener('afterprint', () => { if (gantt.print) { gantt.print = false; renderGantt(); } });
  }

  /* ---------- 企劃書 ---------- */

  function linkOptions(value) {
    const option = (key, label) => '<option value="' + esc(key) + '"' + (key === value ? ' selected' : '') + '>' + esc(label) + '</option>', current = value.split('|')[0];
    return option('', '自動對應') + app.getTrunks().filter(trunk => !trunk.archived || trunk.id === current).map(trunk => option(trunk.id + '|', trunk.name) +
      trunk.branches.filter(branch => !branch.archived || trunk.id + '|' + branch.id === value).map(branch => option(trunk.id + '|' + branch.id, '　└ ' + branch.name)).join('')).join('') + option('ignore', '不列入');
  }
  /* 專案與企劃書的樹狀清單：專案一層、枝幹一層，企劃書掛在其中一個上。 */
  const activeTrunks = () => app.getTrunks().filter(trunk => !trunk.archived), activeBranches = trunk => trunk.branches.filter(branch => !branch.archived);
  function nodeOf(key) {
    const [trunkId, branchId] = key.split('|'), trunk = activeTrunks().find(item => item.id === trunkId), branch = trunk && branchId ? trunk.branches.find(item => item.id === branchId) : null;
    return trunk && (branch || !branchId) ? {trunk: trunk, branch: branch} : null;
  }
  const docsAt = (trunk, branch) => plans.placed().filter(({target}) => target && target.trunk === trunk && (branch === undefined || (target.branch || null) === branch));
  function docLine({doc, summary}) {
    const days = daysBetween(taipeiDate(doc.modifiedAt), plans.today());
    return '<div class="tree-doc"><span><a class="doc-name" href="' + esc(plans.safeUrl(doc)) + '" target="_blank" rel="noopener noreferrer">' + esc(doc.name) + ' ↗</a>' + (doc.warnings || []).map(text => '<small class="is-warning">' + esc(text) + '</small>').join('') +
      '</span><button type="button" class="tree-progress" data-open-plan="' + esc(doc.id) + '" title="看規劃表">' + summary.done + '/' + summary.total + ' 完成' + (summary.overdue.length ? ' <em>逾期 ' + summary.overdue.length + '</em>' : '') +
      '</button><span class="tree-date">' + shortDate(taipeiDate(doc.modifiedAt)) + ' <small>' + (days <= 0 ? '今天' : days + ' 天前') + '</small></span></div>';
  }
  function nodeRow(trunk, branch) {
    const name = branch ? branch.name : trunk.name;
    return '<div class="tree-row ' + (branch ? 'is-branch' : 'is-project') + '" data-node="' + esc(trunk.id + '|' + (branch ? branch.id : '')) + '"><div class="tree-name"><span class="grip" aria-hidden="true" title="拖拉移動">⋮⋮</span><span>' + esc(name) + '</span></div><div class="tree-docs">' + docsAt(trunk, branch || null).map(docLine).join('') +
      '</div><button type="button" class="more-btn" data-nodemenu="' + esc(trunk.id + '|' + (branch ? branch.id : '')) + '" aria-label="' + esc(name) + ' 移動與更多操作">⋯</button></div>';
  }
  function renderDocuments() {
    // 拖拉途中延後重畫，避免手上的項目被換掉。
    if (drag && drag.active) { drag.deferred = true; return; }
    const link = issue => issue.id ? '<a href="' + esc(plans.documentUrl(issue.id)) + '" target="_blank" rel="noopener noreferrer">' + esc(issue.name) + ' ↗</a>' : esc(issue.name);
    // 沒有規劃表是正常情況，收起來當捷徑；讀取失敗才需要處理，直接列出。
    const plain = plans.issues().filter(issue => /^找不到規劃表/.test(issue.reason)).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')), failed = plans.issues().filter(issue => !plain.includes(issue));
    const loose = plans.placed().filter(({target}) => !target || !target.trunk || target.trunk.archived || (target.branch && target.branch.archived)), trunks = activeTrunks();
    const groups = trunks.map(trunk => '<section class="tree-group" data-group="' + esc(trunk.id) + '">' + nodeRow(trunk) + activeBranches(trunk).map(branch => nodeRow(trunk, branch)).join('') + '</section>').join('');
    app.setHtml($('docList'), (plans.placed().length ? '' : '<p class="notice">' + esc(plans.emptyText()) + '</p>') + (groups ? '<p class="hint">按住 ⋮⋮ 拖拉可以調整順序。拖到另一個專案上，會變成它的枝幹；把枝幹拖到兩個專案之間，會變成獨立專案。</p><div class="tree-row tree-head"><span>專案</span><div class="tree-doc"><span>企劃書</span><span>進度</span><span>最近修改</span></div></div><div class="tree" id="docTree">' + groups + '</div>'
      : '<div class="empty-box"><p>' + (app.isLoaded() ? '還沒有專案' : '載入專案中…') + '</p></div>') +
      (loose.length ? '<section class="issues"><h2>沒有列入專案的企劃書</h2><ul>' + loose.map(({doc, target}) => '<li>' + link(doc) + '<small>' + (target && target.ignored ? '不列入' : target ? '所屬專案已封存' : '還沒有對應的專案') + '</small><button type="button" class="btn btn-small" data-relink="' + esc(doc.id) + '">選擇專案</button></li>').join('') + '</ul></section>' : '') +
      (failed.length ? '<section class="issues"><h2>需要處理的文件</h2><ul>' + failed.map(issue => '<li>' + link(issue) + '<small>' + esc(issue.reason) + '</small></li>').join('') + '</ul></section>' : '') +
      (plain.length ? '<details class="issues"><summary>沒有規劃表的企劃書（' + plain.length + '）</summary><p class="hint">這些文件不會列入專案總表。要列入的話，在文件裡加上有「名稱、細項、完成日期、狀態」欄的規劃表。</p><ul>' + plain.map(issue => '<li>' + link(issue) + '</li>').join('') + '</ul></details>' : ''));
    $('docAdd').disabled = !plans.connected();
    $('docAdd').title = plans.connected() ? '' : '接上企劃書後才能新增';
  }
  function openLink(docId) {
    const entry = plans.placed().find(item => item.doc.id === docId), target = entry && entry.target;
    if (!entry) return;
    app.dialog({title: '更改所屬專案', submit: '儲存', body: '<p class="hint">' + esc(entry.doc.name) + '</p><label>所屬專案<select name="target">' + linkOptions(!target ? '' : target.ignored ? 'ignore' : target.trunk.id + '|' + (target.branch ? target.branch.id : '')) + '</select></label>',
      run: async form => { await plans.setLink(docId, form.elements.target.value); app.toast('已更新所屬專案'); }});
  }

  /* 移動專案與枝幹 */
  function perform(node, to) {
    const {trunk, branch} = node, children = activeBranches(trunk), target = to.level === 'branch' ? activeTrunks().find(item => item.id === to.trunkId) : null;
    // 專案底下只有一個同名枝幹時，把枝幹拉出來等於移動整個專案。
    if (branch && !target && children.length === 1 && tidy(branch.name) === tidy(trunk.name)) { perform({trunk: trunk, branch: null}, to); return; }
    if (!branch && target) {
      const notes = [];
      if (children.length > 1) notes.push('底下的 ' + children.length + ' 個枝幹會一起移過去');
      if (trunk.statusNote) notes.push('原本填的專案狀況會留在「已封存」的「' + trunk.name + '」裡');
      if (notes.length && !global.confirm('把「' + trunk.name + '」放進「' + target.name + '」？\n\n' + notes.join('。\n') + '。')) return;
    }
    const status = plans.statusOf(trunk) || '製作中';
    app.arrange({trunkId: trunk.id, branchId: branch ? branch.id : '', to: to, newId: app.uid('t'),
      branch: Object.assign(app.newBranch(app.uid('b'), trunk.name), {start: '', owners: trunk.owners.slice(), status: status, color: app.statusColor(status)}),
      docs: docsAt(trunk).map(({doc, target}) => ({docId: doc.id, branchId: target.branch ? target.branch.id : ''}))},
      target && target !== trunk ? '已放進「' + target.name + '」' : branch && !target ? '「' + branch.name + '」已變成獨立專案' : '已調整順序');
  }
  function moveInto(node) {
    const others = activeTrunks().filter(trunk => trunk !== node.trunk);
    app.dialog({title: '移動「' + (node.branch || node.trunk).name + '」', submit: '移動', body: '<label>放進哪個專案<select name="target">' + others.map(trunk => '<option value="' + esc(trunk.id) + '">' + esc(trunk.name) + '</option>').join('') + '</select></label>',
      run: form => { perform(node, {level: 'branch', trunkId: form.elements.target.value, before: ''}); }});
  }
  function nodeMenu(button) {
    const node = nodeOf(button.dataset.nodemenu);
    if (!node) return;
    const {trunk, branch} = node, siblings = branch ? activeBranches(trunk) : activeTrunks(), at = siblings.indexOf(branch || trunk), docs = docsAt(trunk, branch || null);
    const place = index => perform(node, Object.assign(branch ? {level: 'branch', trunkId: trunk.id} : {level: 'project'}, {before: siblings[index] ? siblings[index].id : ''}));
    app.menu(button, () => [
      ...at > 0 ? [{label: '往上移', run: () => place(at - 1)}] : [],
      ...at < siblings.length - 1 ? [{label: '往下移', run: () => place(at + 2)}] : [],
      {label: branch ? '移到其他專案…' : '放進其他專案…', run: () => moveInto(node)},
      ...branch ? [{label: '變成獨立專案', run: () => perform(node, {level: 'project', before: (activeTrunks()[activeTrunks().indexOf(trunk) + 1] || {id: ''}).id})}] : [],
      ...docs.map(({doc}) => ({label: '更改企劃書的所屬專案…' + (docs.length > 1 ? '（' + projectName(doc.name) + '）' : ''), run: () => openLink(doc.id)}))
    ]);
  }
  /** 依游標高度決定會放到哪裡；回傳 null 代表位置沒有改變。 */
  function dropTarget(node, groups, y) {
    const after = (items, index) => (items[index + 1] || {id: ''}).id, own = groups.findIndex(group => group.id === node.trunkId);
    const project = before => {
      if (!node.branchId && (before === node.trunkId || before === after(groups, own))) return null;
      const group = groups.find(item => item.id === before);
      return {to: {level: 'project', before: before}, line: group ? group.top : groups[groups.length - 1].bottom};
    };
    const inside = (group, before) => {
      if (group.id === node.trunkId && (!node.branchId || before === node.branchId || before === after(group.branches, group.branches.findIndex(item => item.id === node.branchId)))) return null;
      const next = group.branches.find(item => item.id === before);
      return {to: {level: 'branch', trunkId: group.id, before: before}, line: !node.branchId ? null : next ? next.top : group.bottom};
    };
    const index = groups.findIndex(group => y < group.bottom), group = groups[index];
    if (!group) return project('');
    if (!node.branchId) {
      const ratio = (y - group.top) / (group.bottom - group.top);
      return ratio < 0.35 ? project(group.id) : ratio > 0.65 ? project(after(groups, index)) : inside(group, '');
    }
    if (y < group.top + (group.head - group.top) * 0.3) return project(group.id);
    const next = y < group.head ? group.branches[0] : group.branches.find(item => y < (item.top + item.bottom) / 2);
    return inside(group, next ? next.id : '');
  }
  let drag = null;
  function dragStart(event) {
    const row = event.target.closest('#docTree [data-node]');
    if (!row || event.button || drag || (!event.target.closest('.grip') && (event.pointerType !== 'mouse' || event.target.closest('a,button')))) return;
    const [trunkId, branchId] = row.dataset.node.split('|'), node = nodeOf(row.dataset.node);
    if (!node) return;
    drag = {key: row.dataset.node, trunkId: trunkId, branchId: branchId, name: (node.branch || node.trunk).name, item: branchId ? row : row.closest('.tree-group'), pointer: event.pointerId, x: event.clientX, y: event.clientY, fromX: event.clientX, fromY: event.clientY, active: false, deferred: false, drop: null};
    DRAG_EVENTS.forEach(([type, run]) => global.addEventListener(type, run));
  }
  function dragMove(event) {
    if (event.pointerId !== drag.pointer) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (drag.active || Math.hypot(drag.x - drag.fromX, drag.y - drag.fromY) < 6) return;
    drag.active = true;
    drag.item.classList.add('is-lifted');
    global.document.body.classList.add('is-moving');
    drag.tag = global.document.createElement('div');
    drag.tag.className = 'drag-tag';
    drag.line = global.document.createElement('div');
    drag.line.className = 'tree-line';
    global.document.body.append(drag.tag);
    $('docTree').append(drag.line);
    dragFrame();
  }
  function dragFrame() {
    if (!drag || !drag.active) return;
    const edge = drag.y < 110 ? drag.y - 110 : drag.y > global.innerHeight - 70 ? drag.y - global.innerHeight + 70 : 0;
    if (edge) global.scrollBy(0, Math.max(-18, Math.min(18, edge / 4)));
    const box = $('docTree').getBoundingClientRect(), span = node => { const rect = node.getBoundingClientRect(); return {top: rect.top, bottom: rect.bottom}; };
    const nodes = Array.from($('docTree').querySelectorAll('.tree-group')), groups = nodes.map(group => Object.assign({id: group.dataset.group, head: span(group.firstElementChild).bottom,
      branches: Array.from(group.querySelectorAll('.is-branch')).map(row => Object.assign({id: row.dataset.node.split('|')[1]}, span(row)))}, span(group)));
    const drop = drag.drop = dropTarget(drag, groups, drag.y), to = drop && drop.to, target = to && to.level === 'branch' ? activeTrunks().find(trunk => trunk.id === to.trunkId) : null;
    nodes.forEach(group => group.classList.toggle('is-target', !!target && group.dataset.group === target.id && target.id !== drag.trunkId));
    drag.line.hidden = !drop || drop.line === null;
    drag.line.classList.toggle('is-inner', !!target);
    if (drop && drop.line !== null) drag.line.style.top = drop.line - box.top + (target ? -1 : drop.line === groups[groups.length - 1].bottom ? 3 : -6) + 'px';
    const next = to && !target && activeTrunks().find(trunk => trunk.id === to.before);
    const text = !drop ? '放開後位置不變' : target ? (target.id === drag.trunkId ? '調整枝幹順序' : '放進「' + target.name + '」') : drag.branchId ? '變成獨立專案' : next ? '移到「' + next.name + '」前面' : '移到最後';
    drag.tag.innerHTML = '<b>' + esc(drag.name) + '</b><span>' + esc(text) + '</span>';
    drag.tag.style.left = Math.max(8, Math.min(drag.x + 14, global.innerWidth - drag.tag.offsetWidth - 8)) + 'px';
    drag.tag.style.top = Math.min(drag.y + 16, global.innerHeight - drag.tag.offsetHeight - 8) + 'px';
    global.requestAnimationFrame(dragFrame);
  }
  function dragEnd(event) {
    if (event.type === 'keydown' ? event.key !== 'Escape' : event.pointerId !== drag.pointer) return;
    const done = drag, commit = event.type === 'pointerup';
    drag = null;
    DRAG_EVENTS.forEach(([type, run]) => global.removeEventListener(type, run));
    if (!done.active) return;
    done.tag.remove();
    done.line.remove();
    done.item.classList.remove('is-lifted');
    global.document.body.classList.remove('is-moving');
    global.document.querySelectorAll('.tree-group.is-target').forEach(group => group.classList.remove('is-target'));
    // 放開時瀏覽器會補送一次點擊，不能當成按了底下的連結。
    const swallow = click => { click.preventDefault(); click.stopPropagation(); };
    global.addEventListener('click', swallow, {capture: true, once: true});
    global.setTimeout(() => global.removeEventListener('click', swallow, true), 50);
    const node = nodeOf(done.key);
    if (done.deferred) app.render();
    if (commit && done.drop && node) perform(node, done.drop.to);
  }
  const DRAG_EVENTS = [['pointermove', dragMove], ['pointerup', dragEnd], ['pointercancel', dragEnd], ['keydown', dragEnd]];
  function openAdd() {
    app.dialog({title: '新增企劃書', submit: '新增', busy: '正在處理企劃書。可以先關閉這個視窗，完成後會通知，不用再按一次。', body: '<div class="segments" role="radiogroup" aria-label="新增方式"><label><input type="radio" name="mode" value="create" checked>建立新的</label><label><input type="radio" name="mode" value="add">加入現有的</label></div>' +
      '<label data-mode="create">專案名稱<input name="title" maxlength="80" placeholder="例如：派對模式"><small>會建立「專案名稱_企劃書」並放好空白的規劃表。文件放在負責企劃書連線的帳號，你會有編輯權限。</small></label>' +
      '<label data-mode="add" hidden>Google 文件連結<input name="url" type="url" placeholder="https://docs.google.com/document/d/…"><small>檔名含「企劃書」的文件會自動列入，其他文件才需要在這裡加入。</small></label>' +
      '<label>所屬專案<select name="target">' + linkOptions('').replace('自動對應', '同名專案，沒有就新增').replace(/<option value="ignore">.*?<\/option>/, '') + '</select></label>',
      ready: form => {
        const update = () => { form.querySelectorAll('[data-mode]').forEach(node => { node.hidden = node.dataset.mode !== form.elements.mode.value; }); };
        form.addEventListener('change', event => { if (event.target.name === 'mode') { update(); form.elements[form.elements.mode.value === 'create' ? 'title' : 'url'].focus(); } });
        form.elements.title.focus();
      },
      run: async form => {
        const fields = form.elements, target = fields.target.value;
        let added;
        if (fields.mode.value === 'create') {
          const name = fields.title.value.trim().replace(/[_\s-]*企[劃畫]書$/, '');
          if (!name) throw new Error('請填寫專案名稱');
          added = await plans.create(name, target);
        } else {
          const id = documentId(fields.url.value);
          if (!id) throw new Error('請貼上完整的 Google 文件連結');
          added = await plans.add(id, target);
        }
        app.toast('已新增「' + added.name + '」' + (added.note ? '。' + added.note : ''), {label: '開啟', run: () => global.open(plans.documentUrl(added.id), '_blank', 'noopener')});
      }});
  }

  /* ---------- 操作 ---------- */

  const VIEWS = {schedule: renderSchedule, gantt: renderGantt, documents: renderDocuments};
  function render(view) { if (VIEWS[view]) VIEWS[view](); }
  function connect(shared) {
    app = shared;
    global.document.querySelector('main').addEventListener('click', event => {
      const node = event.target.closest('[data-open-plan],[data-go],[data-jump],[data-choice],[data-rowmenu],[data-addto],[data-retry],[data-discard]');
      if (!node) return;
      if (node.dataset.choice) { chooseValue(node); return; }
      if (node.dataset.jump) { jump(node.dataset.jump); return; }
      if (node.dataset.rowmenu) { rowMenu(node); return; }
      if (node.dataset.addto) { const found = findRow(node.dataset.addto); if (found) addItem(found.doc, found.summary, found.item.process); return; }
      if (node.dataset.retry !== undefined) { openCell(node.closest('[data-cell]')); return; }
      if (node.dataset.discard) { discard(node.dataset.discard); return; }
      if (node.dataset.openPlan) pick(node.dataset.openPlan);
      app.show(node.dataset.go || 'schedule');
    });
    $('planList').addEventListener('click', event => { const button = event.target.closest('[data-doc]'); if (button) { pick(button.dataset.doc); app.render(); } });
    $('planSideToggle').addEventListener('click', () => { state.sideClosed = !state.sideClosed; save('planSide', state.sideClosed ? 'closed' : ''); renderSchedule(); });
    $('planAdd').addEventListener('click', () => { const current = selected(); if (current && plans.editable(current.doc)) addItem(current.doc, current.summary); });
    const table = $('planTable');
    let last = {id: '', at: 0};
    // 自己判斷點兩下，手機和平板才會有一樣的操作。
    table.addEventListener('click', event => {
      const cell = event.target.closest('[data-cell]');
      if (!cell || event.target.closest('a,button,.cell-editor')) return;
      const id = cell.dataset.row + '|' + cell.dataset.cell;
      if (last.id === id && event.timeStamp - last.at < 500) { last.id = ''; openCell(cell); } else last = {id: id, at: event.timeStamp};
    });
    table.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return; // 注音、拼音選字中的 Enter 不是儲存。
      const editor = state.editor, cell = event.target.closest('[data-cell]');
      if (editor && editor.cell.contains(event.target)) {
        if (event.key === 'Escape') { event.preventDefault(); closeCell(false, true); }
        else if (event.key === 'Enter' && (!editor.long || event.ctrlKey || event.metaKey)) { event.preventDefault(); closeCell(true, true); }
      } else if (cell && cell === event.target && (event.key === 'Enter' || event.key === 'F2')) { event.preventDefault(); openCell(cell); }
    });
    table.addEventListener('focusout', event => {
      // 切到別的視窗複製資料時不關閉。
      if (state.editor && state.editor.cell.contains(event.target) && !state.editor.cell.contains(event.relatedTarget) && global.document.hasFocus()) closeCell(true);
    });
    global.addEventListener('beforeunload', event => { if (state.ops.some(op => !op.error) || (state.editor && clean(state.editor.input.value) !== clean(state.editor.before))) event.preventDefault(); });
    $('planSearch').addEventListener('input', event => { state.query = event.target.value; renderSchedule(); });
    $('planFilters').addEventListener('click', event => { const button = event.target.closest('[data-segment]'); if (button) { state.segment = button.dataset.segment; app.render(); } });
    connectGantt();
    $('docAdd').addEventListener('click', openAdd);
    $('docList').addEventListener('pointerdown', dragStart);
    $('docList').addEventListener('click', event => {
      const button = event.target.closest('[data-nodemenu],[data-relink]');
      if (!button) return;
      if (button.dataset.nodemenu) nodeMenu(button); else openLink(button.dataset.relink);
    });
  }

  global.GamePMPlanner = {connect: connect, render: render, pure: {ganttRange: ganttRange, ganttItem: ganttItem, ganttSide: ganttSide, dropTarget: dropTarget}};
})(typeof window === 'undefined' ? globalThis : window);
