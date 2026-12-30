(function (global) {
  'use strict';

  const CONFIG = {
    endpoint: 'https://script.google.com/macros/s/AKfycbzJORhx1kTCmQjeh2WuXE-zN5qw9MBqx1JKvRSksXCmeBj_oFgFO-WP8pfg0u5gPohi/exec', // master-sync 部署後的網頁應用程式網址
    staleDays: 30,
    soonDays: 7,
    pollMinutes: 10,
    reportWindowDays: 120, // 每日回報預設只讀這段期間，避免每次開啟都讀完整歷史。
    defaultYear: 2026 // 與行事曆同步一致：企劃書日期未寫年份時，一律視為此年。
  };
  const DAY_MS = 86400000;
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const $ = id => global.document.getElementById(id);

  /* ---------- 日期與規劃表判讀 ---------- */

  function taipeiDate(value) {
    const parts = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'})
      .formatToParts(value == null ? new Date() : new Date(value));
    const pick = type => parts.find(part => part.type === type).value;
    return pick('year') + '-' + pick('month') + '-' + pick('day');
  }
  function daysBetween(from, to) { return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / DAY_MS); }
  function addDays(iso, days) { return new Date(Date.parse(iso + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10); }
  function shortDate(iso) { return iso ? Number(iso.slice(5, 7)) + '/' + Number(iso.slice(8, 10)) : ''; }
  function validIso(year, month, day) {
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : '';
  }
  /** 只接受明確日期或日期區間；「5月」「未定」「12/10前」回傳 null。 */
  function parseDates(text, defaultYear) {
    const cleaned = String(text || '').normalize('NFKC').replace(/\s/g, '').replace(/[～~–—]/g, '-');
    const single = '(?:(\\d{4})/)?(\\d{1,2})/(\\d{1,2})';
    const match = cleaned.match(new RegExp('^' + single + '(?:-' + single + ')?$'));
    if (!match) return null;
    const startYear = Number(match[1] || defaultYear);
    const start = validIso(startYear, Number(match[2]), Number(match[3]));
    if (!start) return null;
    if (!match[5]) return {start: start, end: start, yearAssumed: !match[1]};
    let endYear = Number(match[4] || startYear);
    if (!match[4] && Number(match[5]) * 100 + Number(match[6]) < Number(match[2]) * 100 + Number(match[3])) endYear++;
    const end = validIso(endYear, Number(match[5]), Number(match[6]));
    return end && end >= start ? {start: start, end: end, yearAssumed: !match[4] && !match[1]} : null;
  }
  /** 寫回企劃書的日期格式，與行事曆同步相同：預設年份省略，其他年份寫完整。 */
  function formatDates(start, end) {
    const full = Number(start.slice(0, 4)) !== CONFIG.defaultYear || start.slice(0, 4) !== end.slice(0, 4);
    const one = iso => (full ? Number(iso.slice(0, 4)) + '/' : '') + shortDate(iso);
    return one(start) + (start === end ? '' : '-' + one(end));
  }
  function rowState(status) {
    const value = String(status || '').replace(/\s/g, '');
    if (/不處理|取消/.test(value)) return 'skip';
    if (/擱置|暫緩|暫停/.test(value)) return 'hold';
    if (/未完成/.test(value)) return 'active';
    if (/完成/.test(value)) return 'done';
    if (/進行|製作|測試/.test(value)) return 'active';
    return 'todo';
  }
  function analyzeRows(rows, today) {
    const result = {total: 0, done: 0, active: 0, todo: 0, hold: 0, overdue: [], soon: [], yearUnclear: [], items: []};
    (rows || []).forEach(row => {
      const state = rowState(row.status), dates = parseDates(row.date, CONFIG.defaultYear);
      const item = Object.assign({}, row, {source: row, state: state, start: dates ? dates.start : '', due: dates ? dates.end : '', flag: ''});
      result.items.push(item);
      if (state === 'skip') return;
      result.total++;
      result[state]++;
      if (!dates || state === 'done' || state === 'hold') return;
      const late = daysBetween(dates.end, today);
      item.days = late;
      // 跨年後「1/5」會被當成今年年初，差距過大時請填表人補年份，不直接算逾期。
      if (dates.yearAssumed && late > 180) { item.flag = 'year'; result.yearUnclear.push(item); }
      else if (late > 0) { item.flag = 'overdue'; result.overdue.push(item); }
      else if (late >= -CONFIG.soonDays) { item.flag = 'soon'; result.soon.push(item); }
    });
    return result;
  }
  function mergeSummaries(list) {
    const result = {total: 0, done: 0, active: 0, todo: 0, hold: 0, overdue: [], soon: [], yearUnclear: []};
    list.forEach(summary => Object.keys(result).forEach(key => {
      result[key] = Array.isArray(result[key]) ? result[key].concat(summary[key]) : result[key] + summary[key];
    }));
    return result;
  }
  /** 把文字切成一般文字與連結；links 是企劃書裡設定的連結，其餘網址自動辨識。 */
  function linkParts(text, links) {
    const parts = [];
    const plain = value => {
      let at = 0;
      for (const match of value.matchAll(/https?:\/\/[^\s<>"'，。；、（）「」【】]+/gi)) {
        const url = match[0].replace(/[).,;:!?\]]+$/, '');
        if (match.index > at) parts.push({text: value.slice(at, match.index)});
        parts.push({text: url, url: url});
        at = match.index + url.length;
      }
      if (at < value.length) parts.push({text: value.slice(at)});
    };
    let at = 0;
    (links || []).forEach(link => {
      if (!/^https?:\/\//i.test(link.url) || link.start < at || link.end > text.length) return;
      plain(text.slice(at, link.start));
      parts.push({text: text.slice(link.start, link.end), url: link.url});
      at = link.end;
    });
    plain(text.slice(at));
    return parts;
  }
  function dueText(item) {
    if (item.flag === 'year') return '請補年份';
    if (item.flag === 'overdue') return '逾期 ' + item.days + ' 天';
    if (item.flag !== 'soon') return '';
    return item.days === 0 ? '今天' : item.days === -1 ? '明天' : -item.days + ' 天後';
  }
  function rowTitle(item) {
    const detail = String(item.detail || '').split('\n')[0];
    return item.name && detail && detail !== item.name ? item.name + '：' + detail : item.name || detail || '未命名事項';
  }

  /* ---------- 企劃書與專案的對應 ---------- */

  function projectName(documentName) {
    return String(documentName || '').replace(/[<>]/g, '').replace(/[_\s-]*企[劃畫]書.*$/, '').trim() || '未命名企劃書';
  }
  function matchKey(name) {
    return projectName(name).normalize('NFKC').toLowerCase().split(/[_\s-]+/).filter(part => part && part !== '704').join('')
      .replace(/模式$/, '').replace(/[^\p{L}\p{N}]/gu, '');
  }
  function documentId(url) {
    const match = /^https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([\w-]{20,})/.exec(String(url || '').trim());
    return match ? match[1] : '';
  }
  /** 依序採用：人工指定、自動建立的專案、同名專案、同名枝幹、已封存的同名專案。 */
  function resolveDocument(doc, trunks, links) {
    const link = (links || []).find(item => item && item.docId === doc.id);
    if (link && link.ignored) return {ignored: true};
    if (link) {
      const trunk = trunks.find(item => item.id === link.trunkId);
      const branch = trunk && link.branchId ? (trunk.branches || []).find(item => item.id === link.branchId) : null;
      if (trunk && (branch || !link.branchId)) return {trunk: trunk, branch: branch};
    }
    const own = trunks.find(item => item.id === 'doc_' + doc.id);
    if (own) return {trunk: own, branch: null};
    const key = matchKey(doc.name);
    if (!key) return null;
    const active = trunks.filter(item => !item.archived);
    const same = active.find(item => matchKey(item.name) === key);
    if (same) return {trunk: same, branch: null};
    const branches = active.flatMap(trunk => (trunk.branches || []).filter(branch => !branch.archived && matchKey(branch.name) === key)
      .map(branch => ({trunk: trunk, branch: branch})));
    if (branches.length === 1) return branches[0];
    const archived = trunks.find(item => item.archived && matchKey(item.name) === key);
    return archived ? {trunk: archived, branch: null} : null;
  }

  /* ---------- 專案提醒 ---------- */

  function holdReason(trunk, summaries) {
    if (trunk.holdState === 'hold') return '手動標示為擱置中';
    if (trunk.holdState === 'active') return '';
    const open = (trunk.branches || []).filter(branch => !branch.archived && branch.status !== '已完成');
    if (open.length && open.every(branch => branch.status === '擱置中')) return '未完成的枝幹都是擱置中';
    const note = String(trunk.statusNote || '').trim().match(/^(擱置|暫緩|暫停)/);
    if (note) return '專案狀況寫明「' + note[1] + '」';
    const planned = summaries.filter(summary => summary.total > summary.done);
    if (planned.length && planned.every(summary => summary.hold === summary.total - summary.done)) return '企劃書未完成的事項都是擱置';
    return '';
  }
  function isComplete(trunk, summaries) {
    const branches = (trunk.branches || []).filter(branch => !branch.archived);
    if (!branches.length && !summaries.length) return false;
    return branches.every(branch => branch.status === '已完成') && summaries.every(summary => summary.total > 0 && summary.done === summary.total);
  }
  function lastActivity(trunk, context) {
    const found = [];
    const add = (date, source) => { if (/^\d{4}-\d{2}-\d{2}$/.test(date || '') && date <= context.today) found.push({date: date, source: source}); };
    context.docs.forEach(doc => add(taipeiDate(doc.modifiedAt), '企劃書'));
    if (trunk.manualUpdatedAt) add(taipeiDate(trunk.manualUpdatedAt), '專案總表');
    const branchIds = new Set((trunk.branches || []).map(branch => branch.id));
    context.reports.forEach(report => { if (report.branch ? branchIds.has(report.branch) : report.scheduleRootId === trunk.id) add(report.date, '每日回報'); });
    (trunk.branches || []).forEach(branch => { if (!branch.archived) add(branch.start, '枝幹開始日'); });
    return found.sort((a, b) => b.date.localeCompare(a.date))[0] || null;
  }

  const pure = {esc, defaultYear: CONFIG.defaultYear, linkParts, isBlank, formatDates, parseDates, rowState, analyzeRows, mergeSummaries, dueText, rowTitle, projectName, matchKey, documentId, resolveDocument,
    holdReason, isComplete, lastActivity, taipeiDate, daysBetween, addDays, shortDate};

  /* ---------- 企劃書資料 ---------- */

  let app = null;
  const state = {phase: CONFIG.endpoint ? 'idle' : 'off', documents: [], issues: [], generatedAt: '', error: '', links: [], linksReady: false,
    wanted: new Set(), adding: new Set(), timer: null, unsubscribe: null, request: 0,
    filter: 'all', owner: 'all', archived: false, collapsed: new Set(), deferred: false};
  let cache = null;

  function invalidate() { cache = null; }
  function context() {
    if (!cache) {
      const today = taipeiDate();
      cache = {today: today, info: new Map(), placed: inOrder(state.documents.map(doc => ({doc: doc,
        target: resolveDocument(doc, app.getTrunks(), state.links), summary: analyzeRows(doc.rows, today)})))};
    }
    return cache;
  }
  /** 企劃書跟著專案與枝幹的順序排列，沒有專案的放最後。 */
  function inOrder(items) {
    const trunks = app.getTrunks(), rank = ({target}) => !target || !target.trunk ? Infinity : trunks.indexOf(target.trunk) * 1000 + (target.branch ? target.trunk.branches.indexOf(target.branch) + 1 : 0);
    return items.map(item => ({item: item, rank: rank(item)})).sort((a, b) => a.rank === b.rank ? 0 : a.rank - b.rank).map(entry => entry.item);
  }
  function docsFor(trunk, branch) {
    return context().placed.filter(item => item.target && item.target.trunk === trunk && (branch === undefined || (item.target.branch || null) === branch));
  }
  function documentUrl(id) { return 'https://docs.google.com/document/d/' + encodeURIComponent(id) + '/edit'; }
  function safeUrl(doc) { return /^https:\/\/docs\.google\.com\//.test(doc.url || '') ? doc.url : documentUrl(doc.id); }

  const MESSAGES = {
    sign_in_required: '登入已過期，請重新登入', busy: '企劃書更新中，請稍後再試', bad_name: '請輸入企劃書名稱，且不要使用「副本」「範本」等字',
    not_document: '這個連結不是 Google 文件', no_access: '讀取程式的帳號打不開這份文件，請先把文件分享給它',
    ask_owner: '無法確認你有這份文件的權限，請由負責企劃書連線的人加入', create_failed: '企劃書未能建立，請稍後再試',
    not_editor: '你沒有這份企劃書的編輯權限，請先在 Google 文件把你的登入信箱加為編輯者',
    no_edit: '負責企劃書連線的帳號沒有這份文件的編輯權限',
    conflict: '這一項剛在企劃書裡被改過，沒有覆蓋',
    chip: '這段文字裡有連結或人員方塊，網站無法改寫，請到企劃書修改',
    hidden: '要改的範圍裡有圖片或其他物件，為了避免刪掉它，請到企劃書修改',
    no_option: '企劃書的下拉選單沒有這個選項，請到企劃書調整',
    empty_row: '名稱和細項至少要填一個',
    merged_row: '這一列是合併儲存格的第一列，刪除會影響其他列，請到企劃書刪除',
    merged_insert: '規劃表的合併方式讓網站無法填入，企劃書裡多了一列空白，請直接在那一列填寫',
    no_table: '企劃書裡找不到規劃表', too_long: '內容太長，請到企劃書修改', write_failed: '企劃書沒有改成功，請稍後再試',
    reread: '已寫入企劃書，但還沒讀到最新內容，請按「更新企劃書」'
  };
  function fail(message) { const error = new Error(message); error.display = message; return error; }
  async function request(payload) {
    const user = app.getAuthUser();
    if (!CONFIG.endpoint) throw fail('企劃書尚未連線');
    if (!user) throw fail(MESSAGES.sign_in_required);
    const idToken = await user.getIdToken();
    // text/plain 可避免瀏覽器對 Apps Script 發出它不支援的預檢要求。
    const response = await global.fetch(CONFIG.endpoint, {method: 'POST', headers: {'Content-Type': 'text/plain;charset=utf-8'}, body: JSON.stringify(Object.assign({idToken: idToken}, payload))});
    const data = await response.json();
    if (!app.getAuthUser() || app.getAuthUser().uid !== user.uid) throw fail(MESSAGES.sign_in_required);
    if (!data.ok) throw Object.assign(fail(data.code === 'not_allowed' ? data.email + ' 沒有企劃書讀取權限' : MESSAGES[data.code] || '企劃書暫時無法更新'), {document: data.document});
    return data;
  }
  function accept(data) {
    if (!Array.isArray(data.documents)) return;
    state.documents = data.documents;
    state.issues = data.issues || [];
    state.generatedAt = data.generatedAt;
    state.error = '';
  }
  async function load(refresh) {
    if (!CONFIG.endpoint || !app.getAuthUser()) return;
    const ticket = ++state.request;
    state.phase = 'loading';
    renderStatus();
    try {
      const data = await request({refresh: !!refresh});
      if (ticket !== state.request) return;
      accept(data);
    } catch (error) {
      if (ticket !== state.request) return;
      console.warn('Master tables failed:', error);
      state.error = error.display || '企劃書暫時無法更新';
    }
    state.phase = 'ready';
    app.render();
    if (!state.error) addNewProjects();
  }
  /** 企劃書沒有對應專案時建立一筆；固定識別碼讓多人同時開啟也只會有一筆。 */
  async function addNewProjects() {
    // 專案清單沒有確實載入時，不能把企劃書當成新專案。
    if (!state.linksReady || !app.isLoaded() || !app.getCurrentMemberId()) return;
    invalidate();
    const placed = context().placed, at = state.generatedAt, missing = placed.filter(item => !item.target && (item.doc.rows.length || state.wanted.has(item.doc.id)) && !state.adding.has(item.doc.id));
    // 只靠名稱對到的已封存專案不記歸屬，之後建立同名專案時才會改用新的。
    const owned = placed.filter(({doc, target}) => target && target.trunk && (!target.trunk.archived || state.links.some(link => link && link.docId === doc.id)))
      .map(({doc, target}) => ({docId: doc.id, name: projectName(doc.name), trunkId: target.trunk.id, branchId: target.branch ? target.branch.id : ''}));
    const added = [];
    for (const {doc} of missing) {
      state.adding.add(doc.id);
      try {
        const name = projectName(doc.name);
        if (await app.createTrunk({id: 'doc_' + doc.id, name: name, manualUpdatedAt: 0, autoAddedAt: Date.now()})) added.push(name);
        owned.push({docId: doc.id, name: name, trunkId: 'doc_' + doc.id, branchId: ''});
        state.wanted.delete(doc.id);
      } catch (error) {
        state.adding.delete(doc.id);
        console.warn('Auto add failed:', error);
        app.toast('新專案「' + projectName(doc.name) + '」未能加入：' + error.message);
      }
    }
    if (added.length) app.toast('已自動加入專案：' + added.join('、'));
    try {
      const renamed = await app.followNames(owned, at);
      if (renamed.length) app.toast('企劃書改名了，專案名稱已跟著更新：' + renamed.join('、'));
    } catch (error) { console.warn('Follow names failed:', error); }
  }
  function isBlank(trunk) {
    return !(trunk.branches || []).length && !(trunk.plannerItems || []).length && !(trunk.owners || []).length && !(trunk.resources || []).length &&
      !(trunk.problemItems || []).length && !trunk.statusNote && !trunk.manualUpdatedAt;
  }
  /** value：'專案ID|枝幹ID'、'ignore'（不列入）或空白（恢復自動對應）。 */
  async function setLink(docId, value) {
    const previous = context().placed.find(item => item.doc.id === docId);
    const parts = String(value).split('|');
    const next = value === 'ignore' ? {docId: docId, ignored: true} : value ? {docId: docId, trunkId: parts[0], branchId: parts[1] || ''} : null;
    const reference = app.db.collection('settings').doc('masterLinks');
    state.links = await app.db.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference);
      const items = ((snapshot.exists && snapshot.data().items) || []).filter(item => item.docId !== docId).concat(next ? [next] : []);
      transaction.set(reference, {items: items});
      return items;
    });
    // 改連到既有專案後，移除當初自動建立且沒有人填過的空白專案。
    const own = previous && previous.target && previous.target.trunk;
    if (own && own.id === 'doc_' + docId && parts[0] !== own.id && isBlank(own)) await app.db.collection('trunks').doc(own.id).delete();
    state.adding.delete(docId);
    app.render();
    if (!next) addNewProjects();
  }
  async function addDocument(payload, target) {
    const data = await request(payload);
    if (!data.added) throw fail('企劃書讀取程式需要更新到最新版，才能在這裡新增');
    state.request++;
    state.phase = 'ready';
    accept(data);
    if (target) await setLink(data.added.id, target);
    else state.wanted.add(data.added.id);
    app.render();
    await addNewProjects();
    const issue = state.issues.find(item => item.id === data.added.id);
    return Object.assign({}, data.added, {note: data.added.note || (issue ? issue.reason : '')});
  }

  /** 修改、新增或刪除規劃表的一列；回來的是企劃書的實際內容。 */
  async function editDocument(payload) {
    const replace = doc => {
      if (!doc) return;
      // 取消還在路上的更新，避免較舊的內容蓋掉剛存好的修改。
      state.request++;
      state.phase = 'ready';
      state.documents = state.documents.map(item => item.id === doc.id ? doc : item);
      app.render();
    };
    try { const data = await request(payload); replace(data.document); }
    catch (error) { replace(error.document); throw error; }
  }

  function clock(iso) {
    return new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false}).format(new Date(iso));
  }
  function statusText() {
    if (state.phase === 'off') return ['企劃書尚未連線', 'off'];
    if (state.phase === 'loading' && !state.generatedAt) return ['讀取企劃書中…', 'busy'];
    if (state.error) return [state.error + (state.generatedAt ? '，目前顯示 ' + clock(state.generatedAt) + ' 的資料' : ''), 'error'];
    if (!state.generatedAt) return ['', 'off'];
    return ['企劃書 ' + clock(state.generatedAt) + ' 更新', 'ok'];
  }
  function renderStatus() {
    const info = statusText();
    global.document.querySelectorAll('[data-plan-status]').forEach(node => { node.textContent = info[0]; node.dataset.state = info[1]; });
    global.document.querySelectorAll('[data-plan-refresh]').forEach(button => {
      button.hidden = state.phase === 'off';
      button.disabled = state.phase === 'loading';
      button.textContent = state.phase === 'loading' ? '更新中…' : '更新企劃書';
    });
  }
  function emptyText() {
    if (state.phase === 'off') return '企劃書還沒有接上。接上後，這裡會直接顯示各專案的規劃表。';
    if (!state.generatedAt) return state.error ? state.error + '。請稍後再按「更新企劃書」。' : '讀取企劃書中…';
    return '目前沒有列入的企劃書。請到「企劃書」頁新增。';
  }

  const plans = {
    placed: () => context().placed,
    visible: () => context().placed.filter(item => !(item.target && item.target.ignored)),
    issues: () => state.issues,
    today: () => context().today,
    connected: () => !!CONFIG.endpoint,
    safeUrl, documentUrl, emptyText, setLink,
    edit: editDocument,
    links: () => state.links,
    useLinks: items => { state.links = items; },
    statusOf: trunk => trunkStatus(trunk),
    editable: doc => Array.isArray(doc.columns),
    create: (name, target) => addDocument({action: 'create', name: name}, target),
    add: (id, target) => addDocument({action: 'add', documentId: id}, target)
  };

  /* ---------- 專案總表 ---------- */

  function projectInfo(trunk) {
    const ctx = context();
    if (ctx.info.has(trunk)) return ctx.info.get(trunk);
    const placed = docsFor(trunk), summaries = placed.map(item => item.summary);
    const activity = lastActivity(trunk, {today: ctx.today, docs: placed.map(item => item.doc), reports: app.getReports()});
    const reason = holdReason(trunk, summaries), complete = isComplete(trunk, summaries);
    const days = activity ? daysBetween(activity.date, ctx.today) : Infinity;
    // 日報或企劃書還沒讀到時，不能斷定這個專案沒有更新。
    const waiting = !app.reportsReady() || (CONFIG.endpoint && !state.generatedAt);
    const info = {placed: placed, summary: mergeSummaries(summaries), held: !!reason, reason: reason, complete: complete, activity: activity, days: days,
      stale: !waiting && !reason && !complete && days >= CONFIG.staleDays,
      fresh: !!trunk.autoAddedAt && Date.now() - trunk.autoAddedAt < 14 * DAY_MS};
    ctx.info.set(trunk, info);
    return info;
  }
  function daysText(info) { return info.days > CONFIG.reportWindowDays ? '超過 ' + CONFIG.reportWindowDays + ' 天' : info.days + ' 天'; }
  const isUrgent = trunk => !!trunk.urgent || trunk.priority === 'urgent' || trunk.priority === 'highest';
  const FILTERS = {
    all: () => true,
    overdue: trunk => !projectInfo(trunk).held && projectInfo(trunk).summary.overdue.length > 0,
    held: trunk => projectInfo(trunk).held,
    stale: trunk => projectInfo(trunk).stale,
    urgent: isUrgent
  };
  const ORDER = ['測試中', '製作中', '待處理', '已完成', '擱置中'];
  function trunkStatus(trunk) {
    const info = projectInfo(trunk);
    if (info.held) return '擱置中';
    const branches = (trunk.branches || []).filter(branch => trunk.archived || !branch.archived);
    if (branches.length) return ORDER.find(label => branches.some(branch => branch.status === label)) || branches[0].status;
    if (!info.summary.total) return '';
    return info.complete ? '已完成' : info.summary.active || info.summary.done ? '製作中' : '待處理';
  }
  function matchesOwner(trunk) {
    return state.owner === 'all' || (trunk.owners || []).includes(state.owner) ||
      (trunk.branches || []).some(branch => !!branch.archived === state.archived && (branch.owners || []).includes(state.owner));
  }
  function baseList() {
    return app.getTrunks().filter(trunk => matchesOwner(trunk) &&
      (state.archived ? trunk.archived || (trunk.branches || []).some(branch => branch.archived) : !trunk.archived));
  }
  function branchesOf(trunk) { return (trunk.branches || []).filter(branch => state.archived ? trunk.archived || branch.archived : !branch.archived); }

  function tilesHtml(list) {
    const pick = key => list.filter(FILTERS[key]);
    const names = items => items.slice(0, 3).map(item => esc(item.name)).join('、') + (items.length > 3 ? ' 等 ' + items.length + ' 個' : '');
    const overdue = pick('overdue'), held = pick('held'), stale = pick('stale'), urgent = pick('urgent');
    const running = list.filter(trunk => ['製作中', '測試中'].includes(trunkStatus(trunk))).length;
    const tile = (key, label, count, note) => '<button type="button" class="tile" data-filter="' + key + '" data-tone="' + (count && key !== 'all' ? key : 'plain') +
      '" aria-pressed="' + (state.filter === key) + '"><span class="tile-label">' + label + '</span><b>' + count + '</b><span class="tile-note">' + note + '</span></button>';
    return tile('all', '全部專案', list.length, running + ' 個進行中') +
      tile('overdue', '逾期事項', overdue.reduce((sum, trunk) => sum + projectInfo(trunk).summary.overdue.length, 0), overdue.length ? names(overdue) : state.generatedAt ? '沒有逾期' : '接上企劃書後計算') +
      tile('held', '擱置中', held.length, held.length ? names(held) : '沒有擱置') +
      tile('stale', CONFIG.staleDays + ' 天沒更新', stale.length, stale.length ? names(stale) : '都有更新') +
      tile('urgent', '緊急', urgent.length, urgent.length ? names(urgent) : '沒有緊急專案');
  }
  function agendaHtml(list) {
    const items = [];
    list.forEach(trunk => {
      if (projectInfo(trunk).held) return;
      projectInfo(trunk).placed.forEach(({doc, summary}) => summary.overdue.concat(summary.soon).forEach(item => items.push({trunk: trunk, doc: doc, item: item})));
    });
    const column = (title, flag, entries, empty) => {
      const shown = entries.slice(0, 3), rest = entries.length - shown.length;
      return '<section class="agenda" data-flag="' + flag + '"><h2>' + title + '<span>' + entries.length + '</span></h2>' + (shown.length ? '<ul>' + shown.map(({trunk, doc, item}) =>
        '<li><span class="agenda-when">' + dueText(item) + '</span><button type="button" data-open-plan="' + esc(doc.id) + '"><b>' + esc(rowTitle(item)) + '</b><small>' +
        esc(trunk.name) + ' · ' + esc(item.date) + '</small></button></li>').join('') + '</ul>' + (rest ? '<p>另有 ' + rest + ' 項，可到「時程規劃」查看</p>' : '') : '<p>' + empty + '</p>') + '</section>';
    };
    const soon = items.filter(entry => entry.item.flag === 'soon').sort((a, b) => a.item.due.localeCompare(b.item.due));
    const late = items.filter(entry => entry.item.flag === 'overdue').sort((a, b) => b.item.due.localeCompare(a.item.due));
    return column(CONFIG.soonDays + ' 天內到期', 'soon', soon, '接下來 ' + CONFIG.soonDays + ' 天沒有到期事項') + column('已逾期', 'overdue', late, '沒有逾期事項');
  }
  function statusButton(label, action, name) {
    if (!label) return '<button type="button" class="status is-empty" data-act="' + action + '" aria-label="' + esc(name) + ' 狀態">未設定</button>';
    return '<button type="button" class="status" data-act="' + action + '" style="--c:' + app.statusColor(label) + '" aria-label="' + esc(name + ' 狀態：' + label) + '"><i></i>' + esc(label) + '</button>';
  }
  function ownersHtml(item) {
    const ids = item.owners || [], names = ids.map(id => app.memberName(id)).join('、');
    return '<button type="button" class="owners" data-act="owners" aria-label="' + esc(item.name + ' 負責人：' + (names || '未指派')) + '">' +
      (ids.length ? ids.slice(0, 3).map(id => app.avatar(id)).join('') + (ids.length > 3 ? '<span class="more">+' + (ids.length - 3) + '</span>' : '') : '<span class="assign">指派</span>') +
      '</button><span class="print-only">' + esc(names || '—') + '</span>';
  }
  function progressHtml(trunk, branch) {
    const placed = docsFor(trunk, branch);
    if (!placed.length) return '';
    const summary = mergeSummaries(placed.map(item => item.summary)), percent = summary.total ? Math.round(summary.done / summary.total * 100) : 0;
    const links = docsFor(trunk, branch || null).map(({doc}) => '<a class="doc-link" href="' + esc(safeUrl(doc)) + '" target="_blank" rel="noopener noreferrer" title="' + esc(doc.name) + '">企劃書 ↗</a>').join('');
    return '<button type="button" class="progress" data-open-plan="' + esc(placed[0].doc.id) + '" title="查看規劃表"><span class="bar"><i style="width:' + percent + '%"></i></span><span class="progress-text"><b>' +
      summary.done + '/' + summary.total + '</b> 完成' + (summary.overdue.length ? '<em>逾期 ' + summary.overdue.length + '</em>' : '') + '</span></button>' + links;
  }
  function updatedHtml(info) {
    if (info.days > CONFIG.reportWindowDays) return '<span class="updated' + (info.stale ? ' is-stale' : '') + '">' + (app.reportsReady() ? CONFIG.reportWindowDays + ' 天以上' : '') + '</span>';
    return '<span class="updated' + (info.stale ? ' is-stale' : '') + '" title="來源：' + esc(info.activity.source) + '">' + shortDate(info.activity.date) +
      '<small>' + (info.days === 0 ? '今天' : info.days + ' 天前') + '</small></span>';
  }
  function trunkRow(trunk, open, hidden) {
    const info = projectInfo(trunk), status = trunkStatus(trunk), priority = app.priority(trunk.priority), count = branchesOf(trunk).length;
    const tags = (info.held ? '<span class="tag" data-tone="held" title="' + esc(info.reason) + '">擱置</span>' : '') +
      (info.stale ? '<span class="tag" data-tone="stale">' + daysText(info) + '沒更新</span>' : '') +
      (info.fresh ? '<span class="tag" data-tone="fresh" title="由企劃書自動加入">新加入</span>' : '') +
      (state.archived && !trunk.archived ? '<span class="tag" data-tone="held">專案仍進行中</span>' : '') + (hidden ? '<span class="tag no-print" data-tone="held">列印隱藏</span>' : '');
    return '<tr class="project-row' + (isUrgent(trunk) && !info.held ? ' is-urgent' : '') + (info.held ? ' is-held' : '') + (hidden ? ' print-hidden' : '') + '" data-trunk="' + esc(trunk.id) + '">' +
      '<td class="c-name"><div class="name-line"><button type="button" class="caret" data-act="toggle" aria-expanded="' + open + '" aria-label="' + (open ? '收合' : '展開') + esc(trunk.name) + '的枝幹"' + (count ? '' : ' disabled') + '></button>' +
      '<span class="name">' + esc(trunk.name) + '</span>' + tags + '</div></td>' +
      '<td class="c-status">' + statusButton(status, 'hold', trunk.name) + '</td>' +
      '<td class="c-priority"><button type="button" class="priority" data-act="priority" data-level="' + (isUrgent(trunk) ? 'urgent' : esc(priority.id)) + '" aria-label="' + esc(trunk.name + ' 優先度：' + priority.label) + '">' + esc(priority.label) + '</button></td>' +
      '<td class="c-owners">' + ownersHtml(trunk) + '</td><td class="c-progress">' + progressHtml(trunk) + '</td><td class="c-updated">' + updatedHtml(info) + '</td>' +
      '<td class="c-note">' + (state.archived ? '<div class="note-text">' + esc(trunk.statusNote || '—') + '</div>' : '<textarea class="note-input" rows="1" aria-label="' + esc(trunk.name) + ' 專案狀況" placeholder="填寫專案狀況…">' + esc(trunk.statusNote) + '</textarea><div class="note-text print-only">' + esc(trunk.statusNote || '—') + '</div>') + '</td>' +
      '<td class="c-more">' + (state.archived ? (trunk.archived ? '<button type="button" class="btn btn-small" data-act="restore">還原</button>' : '') : '<button type="button" class="more-btn" data-act="menu" aria-label="' + esc(trunk.name) + ' 更多操作">⋯</button>') + '</td></tr>';
  }
  function branchRow(trunk, branch, hidden) {
    const todos = (branch.todos || []).filter(todo => todo && todo.text && !todo.plannerHidden).map((todo, index) =>
      '<button type="button" class="todo" role="checkbox" aria-checked="' + !!todo.done + '" data-act="todo" data-todo="' + index + '"><i></i><span>' + esc(todo.text) + '</span></button>').join('');
    return '<tr class="branch-row' + (hidden ? ' print-hidden' : '') + '" data-trunk="' + esc(trunk.id) + '" data-branch="' + esc(branch.id) + '"><td class="c-name"><div class="name-line"><span class="name">' + esc(branch.name) + '</span>' +
      (hidden ? '<span class="tag no-print" data-tone="held">列印隱藏</span>' : '') + '</div></td><td class="c-status">' + statusButton(branch.status, 'status', branch.name) + '</td><td class="c-priority"></td>' +
      '<td class="c-owners">' + ownersHtml(branch) + '</td><td class="c-progress">' + progressHtml(trunk, branch) + '</td><td class="c-updated"></td><td class="c-note">' + (todos ? '<div class="todos">' + todos + '</div>' : '') + '</td>' +
      '<td class="c-more">' + (state.archived ? (branch.archived ? '<button type="button" class="btn btn-small" data-act="restore">還原</button>' : '') : '<button type="button" class="more-btn" data-act="menu" aria-label="' + esc(branch.name) + ' 更多操作">⋯</button>') + '</td></tr>';
  }
  function printHidden() { try { return new Set(JSON.parse(global.localStorage.getItem('dash_print_hidden') || '[]')); } catch (_) { return new Set(); } }
  function togglePrint(trunk, branch) {
    const hidden = printHidden(), ids = branch ? [branch.id] : [trunk.id].concat(branchesOf(trunk).map(item => item.id));
    const all = ids.every(id => hidden.has(id));
    ids.forEach(id => all ? hidden.delete(id) : hidden.add(id));
    try { global.localStorage.setItem('dash_print_hidden', JSON.stringify([...hidden])); } catch (_) {}
    app.render();
  }
  function fitNotes() {
    global.document.querySelectorAll('.note-input').forEach(area => { area.style.height = 'auto'; area.style.height = area.scrollHeight + 2 + 'px'; });
  }
  function render() {
    renderStatus();
    const focused = global.document.activeElement;
    // 正在填寫時延後重畫，避免打斷中文輸入。
    if (focused && focused.matches('.note-input')) { state.deferred = true; return; }
    state.deferred = false;
    const list = baseList(), shown = state.archived ? list : list.filter(FILTERS[state.filter]), hidden = printHidden();
    $('dashOwner').innerHTML = '<option value="all">全部負責人</option>' + app.getMembers().filter(member => member.active).map(member =>
      '<option value="' + esc(member.id) + '"' + (member.id === state.owner ? ' selected' : '') + '>' + esc(member.name) + '</option>').join('');
    $('dashArchived').textContent = state.archived ? '回到進行中' : '已封存';
    $('dashArchived').setAttribute('aria-pressed', String(state.archived));
    $('dashTitle').textContent = state.archived ? '已封存' : '專案總表';
    $('dashOverview').hidden = state.archived;
    if (!state.archived) { $('dashTiles').innerHTML = tilesHtml(list); $('dashAgenda').innerHTML = state.generatedAt ? agendaHtml(list) : ''; }
    const expandable = shown.filter(trunk => branchesOf(trunk).length), allClosed = expandable.length > 0 && expandable.every(trunk => state.collapsed.has(trunk.id));
    $('dashCollapse').textContent = allClosed ? '展開枝幹' : '收合枝幹';
    $('dashRows').innerHTML = shown.map(trunk => {
      const open = !state.collapsed.has(trunk.id);
      return trunkRow(trunk, open, hidden.has(trunk.id)) + (open ? branchesOf(trunk).map(branch => branchRow(trunk, branch, hidden.has(trunk.id) || hidden.has(branch.id))).join('') : '');
    }).join('') || '<tr><td colspan="8" class="empty">' + (!app.isLoaded() ? '載入專案中…' : state.archived ? '沒有封存的項目' : state.filter !== 'all' || state.owner !== 'all' ? '沒有符合條件的專案' : '還沒有專案，請按「新增專案」') + '</td></tr>';
    fitNotes();
  }

  function exportRows() {
    invalidate();
    const rows = [['類型', '名稱', '狀態', '優先度', '負責人', '專案狀況', '企劃書進度', '逾期事項', '最近更新', '提醒']];
    const plan = placed => { const summary = mergeSummaries(placed.map(item => item.summary)); return placed.length ? [summary.done + '／' + summary.total, summary.overdue.length] : ['', '']; };
    const owners = item => (item.owners || []).map(id => app.memberName(id)).join('、');
    baseList().forEach(trunk => {
      const info = projectInfo(trunk);
      rows.push(['專案', trunk.name, trunkStatus(trunk), app.priority(trunk.priority).label, owners(trunk), trunk.statusNote, ...plan(info.placed), info.days <= CONFIG.reportWindowDays ? info.activity.date : app.reportsReady() ? daysText(info) + '前' : '',
        [info.held ? '擱置：' + info.reason : '', info.stale ? daysText(info) + '沒更新' : ''].filter(Boolean).join('；')]);
      branchesOf(trunk).forEach(branch => rows.push(['枝幹', branch.name, branch.status, '', owners(branch),
        (branch.todos || []).filter(todo => todo && todo.text).map(todo => (todo.done ? '✓ ' : '☐ ') + todo.text).join('\n'), ...plan(docsFor(trunk, branch)), '', '']));
    });
    return rows;
  }
  function exportExcel() {
    const html = '<html><head><meta charset="utf-8"></head><body><table border="1">' + exportRows().map(row => '<tr>' + row.map(cell =>
      '<td style="white-space:pre-wrap;mso-number-format:\'\\@\'">' + esc(cell) + '</td>').join('') + '</tr>').join('') + '</table></body></html>';
    app.download('\uFEFF' + html, '專案總表_' + taipeiDate() + '.xls', 'application/vnd.ms-excel');
  }

  /* ---------- 操作 ---------- */

  function targetOf(node) {
    const row = node.closest('tr'), trunk = row && app.getTrunks().find(item => item.id === row.dataset.trunk);
    return {trunk: trunk, branch: trunk && row.dataset.branch ? trunk.branches.find(item => item.id === row.dataset.branch) : null};
  }
  function editItem(trunkId, branchId, change) {
    return app.editTrunk(trunkId, trunk => {
      const item = branchId ? trunk.branches.find(branch => branch.id === branchId) : trunk;
      if (!item) throw new Error('這個枝幹已被移除');
      change(item, trunk);
    });
  }
  function find(trunkId, branchId) {
    const trunk = app.getTrunks().find(item => item.id === trunkId);
    return trunk && branchId ? trunk.branches.find(item => item.id === branchId) : trunk;
  }
  const actions = {
    toggle(trunk) { state.collapsed.has(trunk.id) ? state.collapsed.delete(trunk.id) : state.collapsed.add(trunk.id); app.render(); },
    hold(trunk, branch, anchor) {
      app.menu(anchor, () => [['', '自動判斷'], ['hold', '標示為擱置中'], ['active', '標示為持續進行']].map(entry => ({label: entry[1], checked: (trunk.holdState || '') === entry[0],
        run: () => editItem(trunk.id, '', item => { item.holdState = entry[0]; })})));
    },
    status(trunk, branch, anchor) {
      app.menu(anchor, () => app.statuses().map(status => ({label: status.label, checked: branch.status === status.label,
        run: () => editItem(trunk.id, branch.id, item => { item.status = status.label; item.color = status.color; })})));
    },
    priority(trunk, branch, anchor) {
      app.menu(anchor, () => app.priorities().map(priority => ({label: priority.label, checked: trunk.priority === priority.id,
        run: () => editItem(trunk.id, '', item => { item.priority = priority.id; item.urgent = priority.id === 'urgent'; })})));
    },
    owners(trunk, branch, anchor) {
      const branchId = branch ? branch.id : '';
      app.menu(anchor, () => {
        const owners = (find(trunk.id, branchId) || {}).owners || [];
        return app.getMembers().filter(member => member.active || owners.includes(member.id)).map(member => ({label: member.name, checked: owners.includes(member.id), keep: true,
          run: () => { const add = !owners.includes(member.id); editItem(trunk.id, branchId, item => { item.owners = item.owners.filter(id => id !== member.id).concat(add ? [member.id] : []); }); }}));
      });
    },
    todo(trunk, branch, anchor) {
      const todo = branch.todos.filter(item => item && item.text && !item.plannerHidden)[Number(anchor.dataset.todo)];
      if (todo) editItem(trunk.id, branch.id, item => { const same = item.todos.find(entry => entry && (todo.id ? entry.id === todo.id : entry.text === todo.text)); if (same) same.done = !todo.done; });
    },
    restore(trunk, branch) {
      if (branch) editItem(trunk.id, branch.id, (item, parent) => { item.archived = false; parent.archived = false; });
      else editItem(trunk.id, '', item => { item.archived = false; item.branches.forEach(child => { child.archived = false; }); });
    },
    menu(trunk, branch, anchor) {
      const item = branch || trunk, branchId = branch ? branch.id : '', hidden = printHidden().has(item.id);
      const rename = {label: '重新命名', run: () => app.ask({title: '重新命名', label: '名稱', value: item.name, submit: '儲存', run: name => editItem(trunk.id, branchId, target => { target.name = name; })})};
      const print = {label: hidden ? '列印時顯示' : '列印時隱藏', run: () => togglePrint(trunk, branch)};
      app.menu(anchor, () => branch ? [
        {label: '新增代辦', run: () => app.ask({title: '新增代辦：' + branch.name, label: '代辦內容', submit: '新增', run: text => { const id = app.uid('todo'); return editItem(trunk.id, branch.id, target => { target.todos = (target.todos || []).concat([{id: id, text: text, done: false, member: app.getCurrentMemberId(), date: taipeiDate()}]); }); }})},
        ...(branch.todos || []).some(todo => todo && todo.done) ? [{label: '清除已勾選的代辦', run: () => editItem(trunk.id, branch.id, target => { target.todos = target.todos.filter(todo => !todo.done); })}] : [],
        rename, print,
        {label: '封存枝幹', run: () => editItem(trunk.id, branch.id, target => { target.archived = true; })},
        {label: '刪除枝幹', danger: true, run: () => { if (global.confirm('確定刪除枝幹「' + branch.name + '」？')) editItem(trunk.id, '', target => { target.branches = target.branches.filter(child => child.id !== branch.id); }); }}
      ] : [
        {label: '新增枝幹', run: () => app.ask({title: '新增枝幹：' + trunk.name, label: '枝幹名稱', submit: '新增', run: name => { const id = app.uid('b'); return editItem(trunk.id, '', target => { target.branches = target.branches.concat([app.newBranch(id, name)]); }); }})},
        rename, print,
        {label: '封存專案', run: () => { if (global.confirm('封存「' + trunk.name + '」和所有枝幹？之後可從「已封存」還原。')) editItem(trunk.id, '', target => { target.archived = true; target.branches.forEach(child => { child.archived = true; }); }); }}
      ]);
    }
  };
  function commitNote(area) {
    const {trunk} = targetOf(area);
    if (trunk && (trunk.statusNote || '') !== area.value) { const value = area.value; editItem(trunk.id, '', item => { item.statusNote = value; }); }
  }

  function connect(shared) {
    app = shared;
    const screen = $('view-dashboard');
    screen.addEventListener('click', event => {
      const filter = event.target.closest('[data-filter]');
      if (filter) { state.filter = state.filter === filter.dataset.filter ? 'all' : filter.dataset.filter; app.render(); return; }
      const button = event.target.closest('[data-act]');
      if (!button) return;
      const {trunk, branch} = targetOf(button);
      if (!trunk || (state.archived && !['toggle', 'restore'].includes(button.dataset.act))) return;
      actions[button.dataset.act](trunk, branch, button);
    });
    screen.addEventListener('contextmenu', event => {
      const row = event.target.closest('tr[data-trunk]');
      if (!row || state.archived || event.target.closest('textarea,a')) return;
      event.preventDefault();
      const {trunk, branch} = targetOf(row);
      if (trunk) actions.menu(trunk, branch, {x: event.clientX, y: event.clientY});
    });
    screen.addEventListener('input', event => { if (event.target.matches('.note-input')) { event.target.style.height = 'auto'; event.target.style.height = event.target.scrollHeight + 2 + 'px'; } });
    screen.addEventListener('focusout', event => {
      if (!event.target.matches('.note-input')) return;
      commitNote(event.target);
      if (state.deferred) global.setTimeout(app.render, 0);
    });
    $('dashOwner').addEventListener('change', event => { state.owner = event.target.value; app.render(); });
    $('dashArchived').addEventListener('click', () => { state.archived = !state.archived; app.render(); });
    $('dashCollapse').addEventListener('click', () => {
      const list = baseList().filter(trunk => branchesOf(trunk).length), all = list.every(trunk => state.collapsed.has(trunk.id));
      list.forEach(trunk => all ? state.collapsed.delete(trunk.id) : state.collapsed.add(trunk.id));
      app.render();
    });
    $('dashAdd').addEventListener('click', () => app.ask({title: '新增專案', label: '專案名稱', submit: '新增', run: async name => {
      if (app.getTrunks().some(trunk => !trunk.archived && trunk.name.trim().toLowerCase() === name.toLowerCase())) throw new Error('已有同名專案');
      await app.createTrunk({name: name, manualUpdatedAt: Date.now()});
      state.filter = 'all'; state.archived = false;
      app.render();
    }}));
    $('dashExport').addEventListener('click', exportExcel);
    $('dashPrint').addEventListener('click', () => global.print());
    global.document.querySelectorAll('[data-plan-refresh]').forEach(button => button.addEventListener('click', () => load(true)));
    renderStatus();
  }
  function start() {
    stop();
    const reference = app.db.collection('settings').doc('masterLinks');
    state.unsubscribe = reference.onSnapshot(snapshot => {
      const first = !state.linksReady;
      state.links = (snapshot.exists && snapshot.data().items) || [];
      state.linksReady = !(snapshot.metadata && snapshot.metadata.fromCache);
      app.render();
      if (first && state.linksReady && state.phase === 'ready' && !state.error) addNewProjects();
    }, error => console.warn('Master links failed:', error));
    state.timer = global.setInterval(() => { if (!global.document.hidden) load(false); }, CONFIG.pollMinutes * 60000);
    load(false);
  }
  function stop() {
    state.request++;
    if (state.unsubscribe) state.unsubscribe();
    if (state.timer) global.clearInterval(state.timer);
    Object.assign(state, {phase: CONFIG.endpoint ? 'idle' : 'off', documents: [], issues: [], generatedAt: '', error: '', links: [], linksReady: false, unsubscribe: null, timer: null});
    state.adding.clear();
    state.wanted.clear();
    invalidate();
  }

  global.GamePMDashboard = {pure, plans, connect, start, stop, invalidate, render, renderStatus, loaded: addNewProjectsWhenReady, reportWindowDays: CONFIG.reportWindowDays};
  /** 專案清單比企劃書晚載入時，補做一次自動加入。 */
  function addNewProjectsWhenReady() { if (state.phase === 'ready' && !state.error && state.generatedAt) addNewProjects(); }
})(typeof window === 'undefined' ? globalThis : window);
