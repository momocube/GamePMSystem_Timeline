(function (global) {
  'use strict';

  /* 全員工作：每位成員一列，週三至次週二。 */
  const {esc, taipeiDate, addDays, shortDate} = global.GamePMDashboard.pure;
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  const $ = id => global.document.getElementById(id);
  const state = {week: 0, category: '', project: ''};
  let app = null;

  const weekday = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
  function weekStart(today, offset) { return addDays(today, -((weekday(today) + 4) % 7) + offset * 7); }

  function projectValue(report) {
    const trunk = app.getTrunks().find(item => item.branches.some(branch => branch.id === report.branch));
    return trunk ? trunk.id + '|' + report.branch : report.scheduleRootId ? report.scheduleRootId + '|' : '';
  }
  function projectLabel(report) {
    const [trunkId, branchId] = projectValue(report).split('|'), trunk = app.getTrunks().find(item => item.id === trunkId), branch = trunk && trunk.branches.find(item => item.id === branchId);
    return branch ? branch.name : trunk ? trunk.name : '';
  }
  function projectOptions(value) {
    const option = (key, label) => '<option value="' + esc(key) + '"' + (key === value ? ' selected' : '') + '>' + esc(label) + '</option>';
    return option('', '不指定') + app.getTrunks().filter(trunk => !trunk.archived || value.startsWith(trunk.id + '|')).map(trunk => option(trunk.id + '|', trunk.name) +
      trunk.branches.filter(branch => (!trunk.archived && !branch.archived) || value === trunk.id + '|' + branch.id).map(branch => option(trunk.id + '|' + branch.id, '　└ ' + branch.name)).join('')).join('');
  }
  function categoryOptions(value) {
    const labels = app.categories().map(item => item.label).concat('請假');
    return [...new Set(value ? labels.concat(value) : labels)].map(label => '<option' + (label === value ? ' selected' : '') + '>' + esc(label) + '</option>').join('');
  }
  function readFields(date, category, project, text) {
    const [trunkId, branchId] = project.value.split('|');
    if (!date.value) throw new Error('請選擇日期');
    if (!text.value.trim()) throw new Error('請填寫工作內容');
    return {date: date.value, cat: category.value, text: text.value.trim(), branch: branchId || '', scheduleRootId: trunkId || ''};
  }

  function render() {
    const today = taipeiDate(), start = weekStart(today, state.week), dates = Array.from({length: 7}, (_, index) => addDays(start, index)), {ready, list} = app.weekReports(start);
    $('workRange').textContent = shortDate(dates[0]) + ' – ' + shortDate(dates[6]);
    $('workToday').disabled = state.week === 0;
    if (global.document.activeElement !== $('workCategory')) app.setHtml($('workCategory'), categoryOptions(state.category));
    if (global.document.activeElement !== $('workProject')) app.setHtml($('workProject'), projectOptions(state.project));
    const date = $('workDate');
    if (!date.value || date.value === date.dataset.filled) date.value = date.dataset.filled = today;
    if (!ready) { $('workSummary').textContent = '讀取回報中…'; app.setHtml($('workTypes'), ''); app.setHtml($('workBoard'), '<div class="empty-box"><p>讀取回報中…</p></div>'); return; }

    const known = app.getMembers(), work = list.filter(report => report.cat !== '請假'), leave = list.length - work.length;
    const people = known.filter(member => member.active || list.some(report => report.member === member.id)).map(member => member.id).concat([...new Set(list.map(report => report.member))].filter(id => !known.some(member => member.id === id)));
    people.sort((a, b) => (b === app.getCurrentMemberId()) - (a === app.getCurrentMemberId()));
    $('workSummary').textContent = work.length + ' 筆工作' + (leave ? '，' + leave + ' 筆請假' : '');
    const counts = {};
    work.forEach(report => { counts[report.cat || '未分類'] = (counts[report.cat || '未分類'] || 0) + 1; });
    app.setHtml($('workTypes'), work.length ? '<section class="types"><h2>本週工作類型</h2>' + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([label, count]) => '<div class="type"><span>' + esc(label) + '</span><span class="bar"><i style="width:' + count / work.length * 100 + '%;background:' +
      app.categoryColor(label) + '"></i></span><b>' + count + ' 筆 · ' + Math.round(count / work.length * 100) + '%</b></div>').join('') + '</section>' : '');
    const cards = (id, iso) => list.filter(report => report.member === id && report.date === iso).map(report => '<button type="button" class="report" data-report="' + esc(report.id) + '" style="--c:' + app.categoryColor(report.cat) + '"><span class="report-type">' + esc(report.cat || '未分類') +
      '</span><span class="report-text">' + esc(report.text || '（沒有內容）') + '</span>' + (projectLabel(report) ? '<small>' + esc(projectLabel(report)) + '</small>' : '') + '</button>').join('');
    app.setHtml($('workBoard'), '<div class="table-box"><table class="week"><thead><tr><th scope="col">成員</th>' + dates.map(iso => '<th scope="col"' + (iso === today ? ' class="is-today"' : '') + '>週' + WEEK[weekday(iso)] + '<b>' + shortDate(iso) + '</b></th>').join('') + '</tr></thead><tbody>' +
      people.map(id => '<tr><th scope="row"><span class="person">' + app.avatar(id) + '<span>' + esc(app.memberName(id)) + '<small>' + list.filter(report => report.member === id).length + ' 筆</small></span></span></th>' +
        dates.map(iso => { const html = cards(id, iso); return '<td data-label="週' + WEEK[weekday(iso)] + ' ' + shortDate(iso) + '" class="' + (iso === today ? 'is-today' : '') + (html ? '' : ' is-blank') + '">' + html + '</td>'; }).join('') + '</tr>').join('') + '</tbody></table></div>');
  }
  function edit(report) {
    app.dialog({title: app.memberName(report.member) + '的回報', submit: '儲存', body: '<label>日期<input type="date" name="date" required value="' + esc(report.date) + '"' + (report.parentId ? ' disabled' : '') + '></label><label>工作類型<select name="cat">' + categoryOptions(report.cat) +
      '</select></label><label>所屬專案（可不選）<select name="project">' + projectOptions(projectValue(report)) + '</select></label><label>工作內容<textarea name="text" rows="6" required>' + esc(report.text) + '</textarea></label>',
      run: form => {
        const fields = readFields(form.elements.date, form.elements.cat, form.elements.project, form.elements.text);
        return app.saveReport(report, fields).then(() => app.toast('已儲存回報'));
      },
      remove: {label: '刪除', confirm: '確定刪除這筆回報？刪除後無法復原。', run: () => app.removeReport(report).then(() => app.toast('已刪除回報'))}});
  }
  function connect(shared) {
    app = shared;
    [['workPrev', -1], ['workNext', 1], ['workToday', 0]].forEach(([id, change]) => $(id).addEventListener('click', () => { state.week = change ? state.week + change : 0; app.render(); }));
    $('workCategory').addEventListener('change', event => { state.category = event.target.value; });
    $('workProject').addEventListener('change', event => { state.project = event.target.value; });
    $('workBoard').addEventListener('click', event => {
      const button = event.target.closest('[data-report]');
      const report = button && app.weekReports(weekStart(taipeiDate(), state.week)).list.find(item => item.id === button.dataset.report);
      if (report) edit(report);
    });
    $('workForm').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('[type=submit]'), error = $('workFormError');
      error.hidden = true;
      button.disabled = true;
      try {
        await app.saveReport(null, readFields($('workDate'), $('workCategory'), $('workProject'), $('workText')));
        $('workText').value = '';
        app.toast('已送出 ' + shortDate($('workDate').value) + ' 的回報');
      } catch (problem) { error.textContent = '沒有送出：' + (problem.message || '請稍後再試'); error.hidden = false; }
      button.disabled = false;
    });
  }

  global.GamePMWork = {connect: connect, render: render, pure: {weekStart: weekStart}};
})(typeof window === 'undefined' ? globalThis : window);
