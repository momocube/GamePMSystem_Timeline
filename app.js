(function (global) {
  'use strict';

  const FIREBASE = {apiKey: 'AIzaSyDsnZYISd2r9SjfgmvZVUehNRj9q8oCkvI', authDomain: 'game-pm-system02.firebaseapp.com',
    databaseURL: 'https://game-pm-system02-default-rtdb.asia-southeast1.firebasedatabase.app', projectId: 'game-pm-system02',
    storageBucket: 'game-pm-system02.firebasestorage.app', messagingSenderId: '377937018386', appId: '1:377937018386:web:8e02615883c42591bea2cb', measurementId: 'G-728T3M7WZL'};
  const dashboard = global.GamePMDashboard, {esc, taipeiDate, addDays, isBlank, matchKey} = dashboard.pure;
  const VIEWS = ['dashboard', 'schedule', 'gantt', 'work', 'documents'];
  const DEFAULTS = {
    projectStatuses: [{id: 'todo', label: '待處理', color: '#94a3b8'}, {id: 'wip', label: '製作中', color: '#4f86df'}, {id: 'testing', label: '測試中', color: '#eba91e'},
      {id: 'done', label: '已完成', color: '#3ec295'}, {id: 'hold', label: '擱置中', color: '#a3a3a3'}],
    priorities: [{id: 'low', label: '低', color: '#94a3b8'}, {id: 'normal', label: '普通', color: '#4f86df'}, {id: 'high', label: '高', color: '#eba91e'}, {id: 'urgent', label: '緊急', color: '#cf6f74'}],
    categories: [{id: 'dev', label: '開發', color: '#2f74d8'}, {id: 'design', label: '設計', color: '#9b6bd8'}, {id: 'meet', label: '會議', color: '#6d7888'}, {id: 'test', label: '測試', color: '#13a474'}]
  };

  /* ---------- 資料格式 ---------- */

  const STATUS_ALIAS = {wip: '製作中', 'in-progress': '製作中', in_progress: '製作中', 'in progress': '製作中', testing: '測試中', review: '測試中', qa: '測試中',
    done: '已完成', completed: '已完成', todo: '待處理', pending: '待處理', backlog: '待處理', hold: '擱置中', 'on-hold': '擱置中', onhold: '擱置中', 'on hold': '擱置中', paused: '擱置中'};
  const LEGACY_CATEGORIES = {dev: '開發', design: '設計', outsource: '外包', doc: '文件', eng: '工務', maintain: '維護', outreach: '外展', misc: '雜項', leave: '請假', debug: '除錯', meet: '會議', test: '測試'};
  const list = value => Array.isArray(value) ? value.filter(item => item != null) : [];

  /** 補齊畫面需要的欄位；沒用到的既有欄位原樣保留。 */
  function normalizeTrunk(id, raw) {
    const source = JSON.parse(JSON.stringify(raw || {}));
    return Object.assign({}, source, {
      id: id, name: String(source.name || '未命名專案'), archived: !!source.archived, urgent: !!source.urgent, priority: source.priority || (source.urgent ? 'urgent' : 'normal'),
      owners: list(source.owners), statusNote: String(source.statusNote || ''), holdState: source.holdState || '',
      manualUpdatedAt: source.manualUpdatedAt || 0, autoAddedAt: source.autoAddedAt || 0,
      branches: list(source.branches).map((branch, index) => Object.assign({}, branch, {
        id: String(branch.id || 'b_' + id + '_' + index), name: String(branch.name || '未命名枝幹'), archived: !!branch.archived,
        status: STATUS_ALIAS[String(branch.status || 'wip').toLowerCase().trim()] || branch.status, owners: list(branch.owners), todos: list(branch.todos)
      }))
    });
  }
  /** 欄位順序不影響比較結果。 */
  function stable(value) {
    if (Array.isArray(value)) return '[' + value.map(stable).join() + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join() + '}';
    return JSON.stringify(value === undefined ? null : value);
  }
  function changedFields(before, after) {
    const patch = {};
    Object.keys(after).forEach(key => { if (key !== 'id' && stable(before[key]) !== stable(after[key])) patch[key] = after[key]; });
    return patch;
  }
  /** 舊版日報把多筆工作放在同一份文件的 entries，這裡攤平成一筆一筆。 */
  function flattenReports(documents, categories) {
    const label = code => { const found = list(categories).find(item => item.id === code); return found ? found.label : LEGACY_CATEGORIES[code] || code || '開發'; };
    return documents.flatMap(raw => Array.isArray(raw.entries) ? raw.entries.map((entry, index) => ({
      id: raw.id + '__' + index, parentId: raw.id, index: index, date: raw.date, member: raw.member, text: entry.note || '', cat: label(entry.cat), done: !!entry.done,
      branch: entry.branchId || '', scheduleRootId: entry.scheduleRootId || ''
    })) : [raw]);
  }
  /** 自動建立的成員代號是 g_ 加 Google UID。成員清單沒有這個代號、但同一個 Google 帳號已屬於某位成員時，回報算在那位成員名下。 */
  function claimReports(reports, members) {
    const ids = new Set(members.map(member => member.id)), owners = new Map(members.filter(member => member.googleUid).map(member => ['g_' + member.googleUid, member.id]));
    return reports.map(report => !ids.has(report.member) && owners.has(report.member) ? Object.assign({}, report, {member: owners.get(report.member)}) : report);
  }
  async function loadWeekly(database, start, end) {
    const [members, reports, projects] = await Promise.all([
      database.collection('members').get({source: 'server'}),
      database.collection('dailyReports').where('date', '>=', start).where('date', '<=', end).get({source: 'server'}),
      database.collection('trunks').get({source: 'server'})
    ]);
    const people = members.docs.map(doc => { const data = doc.data(); return {id: data.id || doc.id, name: data.name || '未命名成員', active: data.active !== false, googleUid: data.googleUid || ''}; });
    return {
      members: people,
      reports: claimReports(flattenReports(reports.docs.map(doc => Object.assign({}, doc.data(), {id: doc.id}))), people),
      projects: projects.docs.map(doc => { const data = doc.data(); return {id: data.id || doc.id, name: data.name || '',
        branches: list(data.branches).map(branch => ({id: branch.id, name: branch.name || ''}))}; })
    };
  }

  /** 已存的順序在前，沒排過的專案接在後面。 */
  function orderIds(order, ids) { const known = order.filter(id => ids.includes(id)); return known.concat(ids.filter(id => !known.includes(id))); }
  /**
   * 移動專案或枝幹，回傳新的內容；trunks 裡的 null 代表刪除。
   * to：{level:'project', before} 放在專案層級，{level:'branch', trunkId, before} 放進某個專案；before 空白代表最後。
   */
  function moveNode(model, move) {
    const next = JSON.parse(JSON.stringify(model)), to = move.to, source = next.trunks[move.trunkId], target = to.level === 'branch' ? next.trunks[to.trunkId] : null;
    const put = (items, item, idOf) => { const at = items.findIndex(entry => idOf(entry) === to.before); items.splice(at < 0 ? items.length : at, 0, item); };
    if (!source || (to.level === 'branch' && !target)) throw new Error('這個專案已被移除，請重新整理');
    if (!move.branchId && to.level === 'project') {
      next.order = next.order.filter(id => id !== source.id);
      put(next.order, source.id, id => id);
      return next;
    }
    if (!move.branchId && source.id === target.id) return next;
    const linked = id => next.links.filter(link => !link.ignored && link.trunkId === source.id && (link.branchId || '') === id).map(link => link.docId);
    const docsOf = id => [...new Set(move.docs.filter(doc => doc.branchId === id).map(doc => doc.docId).concat(linked(id)))];
    const relinks = [];
    let moved, home = target;
    if (move.branchId) {
      moved = source.branches.filter(branch => branch.id === move.branchId);
      if (!moved.length) throw new Error('這個枝幹已被移除，請重新整理');
      source.branches = source.branches.filter(branch => branch.id !== move.branchId);
    } else {
      // 只有兩層：專案放進別的專案時，進行中的枝幹跟著移過去；沒有枝幹就用專案名稱建立一個。
      const loose = docsOf(''), blank = isBlank(source);
      moved = source.branches.filter(branch => !branch.archived);
      if (!moved.length || (loose.length && moved.length > 1)) moved.unshift(move.branch);
      loose.forEach(docId => relinks.push([docId, moved[0].id]));
      if (blank) { next.trunks[source.id] = null; next.order = next.order.filter(id => id !== source.id); }
      else { source.archived = true; source.branches = source.branches.filter(branch => branch.archived); }
    }
    moved.forEach(branch => docsOf(branch.id).forEach(docId => relinks.push([docId, branch.id])));
    if (to.level === 'project') {
      home = normalizeTrunk(move.newId, {name: moved[0].name, owners: moved[0].owners, problemItems: [], resources: [], plannerItems: []});
      next.trunks[home.id] = home;
      put(next.order, home.id, id => id);
      home.branches = moved;
    } else moved.forEach(branch => put(home.branches, branch, item => item.id));
    if (home.id !== source.id) relinks.forEach(([docId, branchId]) => { next.links = next.links.filter(link => link.docId !== docId).concat(Object.assign({}, next.links.find(link => link.docId === docId), {docId: docId, trunkId: home.id, branchId: branchId})); });
    return next;
  }
  /** 企劃書從 before 改名為 after 時，回傳改好名稱的專案；專案或枝幹取了別的名字、或不需要改時回傳 null。 */
  function renameWith(trunk, branchId, before, after) {
    const next = JSON.parse(JSON.stringify(trunk)), key = matchKey(before), changed = matchKey(after) !== key;
    // 「雷射槍」對應「雷射槍模式_企劃書」這類寫法不同的名稱，只在名稱真的換掉時才跟著改。
    const same = item => item.name.trim() === before || (changed && !!key && matchKey(item.name) === key);
    const item = branchId ? next.branches.find(branch => branch.id === branchId) : next, children = next.branches.filter(branch => !branch.archived);
    if (!item || before === after || !same(item)) return null;
    // 專案底下只有一個同名枝幹時，兩層代表同一件事，一起改。
    const other = children.length !== 1 ? null : item === next ? children[0] : item === children[0] ? next : null;
    if (other && same(other)) other.name = after;
    item.name = after;
    return next;
  }

  const pure = {normalizeTrunk, orderIds, moveNode, renameWith, stable, changedFields, flattenReports, claimReports, loadWeekly};
  global.GamePMApp = {pure: pure};
  if (!global.document) return;

  /* ---------- 狀態 ---------- */

  const $ = id => global.document.getElementById(id);
  const state = {user: null, memberId: '', view: 'dashboard', members: [], membersLoaded: false, trunkDocs: [], trunks: [], order: [], trunksLoaded: false,
    settings: Object.assign({}, DEFAULTS), reportDocs: [], reports: [], reportsReady: false, week: null, unsubscribe: [], undo: [], redo: [], settingsTab: 'members'};
  let db = null, auth = null;

  const memberOf = id => state.members.find(member => member.id === id);
  // 找不到成員時，系統產生的長代號不直接顯示；早期的短代號看得出是誰，照常顯示。
  const nameOf = id => (memberOf(id) || {name: /^g_/.test(id || '') ? '未識別成員' : id}).name;
  const uid = prefix => prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const hex = (value, fallback) => /^#[0-9a-f]{3,8}$/i.test(String(value || '')) ? value : fallback;
  function initials(name) {
    const words = String(name || '?').trim().split(/\s+/);
    return words.length > 1 && /^[a-z]/i.test(words[0]) ? (words[0].length <= 2 ? words[0] : words[0][0] + words[1][0]).toUpperCase() : Array.from(words[0]).slice(0, 2).join('');
  }
  function avatar(id) {
    const member = memberOf(id) || {name: nameOf(id) || '?', color: '#6b7684'};
    const photo = /^https:\/\//.test(member.photoURL || '') ? '<img src="' + esc(member.photoURL) + '" alt="" referrerpolicy="no-referrer" onerror="this.remove()">' : '';
    return '<span class="avatar" style="--c:' + hex(member.color, '#6b7684') + '" title="' + esc(member.name) + '">' + esc(initials(member.name)) + photo + '</span>';
  }

  /* ---------- 共用元件 ---------- */

  let toastTimer = null;
  function toast(message, action) {
    const node = $('toast');
    node.textContent = message;
    if (action) {
      const button = global.document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.addEventListener('click', () => { node.hidden = true; action.run(); });
      node.append(button);
    }
    node.hidden = false;
    global.clearTimeout(toastTimer);
    toastTimer = global.setTimeout(() => { node.hidden = true; }, action ? 5000 : 3500);
  }
  let menuAnchor = null;
  function closeMenu(refocus) {
    if ($('menu').hidden) return;
    $('menu').hidden = true;
    if (refocus && menuAnchor && menuAnchor.isConnected) menuAnchor.focus();
    menuAnchor = null;
  }
  /** items 為函式，讓可複選的選單在點選後更新勾選狀態。 */
  function menu(anchor, items) {
    const node = $('menu');
    const draw = focusIndex => {
      const entries = items();
      node.innerHTML = entries.map((item, index) => '<button type="button" role="' + (item.checked === undefined ? 'menuitem' : 'menuitemcheckbox') + '"' + (item.checked === undefined ? '' : ' aria-checked="' + !!item.checked + '"') +
        ' data-index="' + index + '"' + (item.danger ? ' class="is-danger"' : '') + '>' + esc(item.label) + '</button>').join('') || '<p>沒有可選項目</p>';
      node.onclick = event => {
        const button = event.target.closest('[data-index]');
        if (!button) return;
        const index = Number(button.dataset.index), item = entries[index];
        if (!item.keep) closeMenu(true);
        item.run();
        if (item.keep) draw(index);
      };
      const target = node.querySelectorAll('button')[focusIndex];
      if (target) target.focus({preventScroll: true});
    };
    closeMenu(false);
    menuAnchor = anchor.getBoundingClientRect ? anchor : null;
    const rect = menuAnchor ? anchor.getBoundingClientRect() : {left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y};
    node.hidden = false;
    node.style.left = node.style.top = '0px';
    draw(-1);
    const width = node.offsetWidth, height = node.offsetHeight;
    node.style.left = Math.max(8, Math.min(rect.left, global.innerWidth - width - 8)) + 'px';
    node.style.top = (rect.bottom + height + 8 < global.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - height - 4)) + 'px';
    const first = node.querySelector('[aria-checked="true"]') || node.querySelector('button');
    if (first) first.focus({preventScroll: true});
  }
  /** run 回傳 false 或丟出錯誤時，對話框保持開啟並保留輸入內容。 */
  function dialog(options) {
    const node = $('dialog');
    node.classList.toggle('dialog-wide', !!options.wide);
    node.innerHTML = '<form method="dialog"><h2 id="dialogTitle">' + esc(options.title) + '</h2><div class="dialog-body">' + options.body + '</div><p class="hint form-busy" role="status" hidden></p><p class="form-error" role="alert" hidden></p><div class="dialog-actions">' +
      (options.remove ? '<button type="button" class="btn btn-danger" data-remove>' + esc(options.remove.label) + '</button>' : '') +
      '<button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">' + esc(options.submit) + '</button></div></form>';
    const form = node.querySelector('form'), error = node.querySelector('.form-error'), submit = node.querySelector('[type=submit]'), busy = node.querySelector('.form-busy'), cancel = node.querySelector('[data-close]');
    const perform = async (button, task) => {
      const label = button.textContent;
      error.hidden = true;
      button.disabled = submit.disabled = true;
      button.textContent = '處理中…';
      if (options.busy) { busy.textContent = options.busy; busy.hidden = false; cancel.textContent = '關閉'; }
      try {
        // 取消後又開了別的視窗時，不能把新視窗關掉。
        if (await task() !== false && form.isConnected) node.close();
      } catch (problem) {
        if (!form.isConnected || !node.open) toast('沒有完成：' + (problem.display || problem.message || '請稍後再試'));
        error.textContent = problem.display || problem.message || '沒有完成，請稍後再試';
        error.hidden = false;
      }
      button.disabled = submit.disabled = false;
      busy.hidden = true;
      cancel.textContent = '取消';
      if (button.isConnected) button.textContent = label;
    };
    form.addEventListener('submit', event => { event.preventDefault(); perform(submit, () => options.run(form)); });
    node.querySelector('[data-close]').addEventListener('click', () => node.close());
    const remove = node.querySelector('[data-remove]');
    if (remove) remove.addEventListener('click', () => { if (global.confirm(options.remove.confirm)) perform(remove, options.remove.run); });
    if (!node.open) node.showModal();
    if (options.ready) options.ready(form);
    return node;
  }
  function ask(options) {
    dialog({title: options.title, submit: options.submit, body: '<label>' + esc(options.label) + '<input name="value" required maxlength="200" value="' + esc(options.value) + '"></label>',
      run: form => { const value = form.elements.value.value.trim(); if (!value) throw new Error('請填寫' + options.label); return options.run(value); },
      ready: form => { form.elements.value.focus(); form.elements.value.select(); }});
  }
  function download(content, filename, mime) {
    const url = URL.createObjectURL(new Blob([content], {type: mime || 'text/plain'})), link = global.document.createElement('a');
    link.href = url;
    link.download = filename;
    global.document.body.append(link);
    link.click();
    global.setTimeout(() => { URL.revokeObjectURL(url); link.remove(); }, 200);
  }
  function setHtml(node, html) { if (node.dataset.html !== html) { node.innerHTML = html; node.dataset.html = html; } }

  /* ---------- 專案寫入 ---------- */

  function sortTrunks() { const ids = orderIds(state.order, state.trunks.map(trunk => trunk.id)); state.trunks.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); }
  function rebuildTrunks() { state.trunks = state.trunkDocs.map(doc => normalizeTrunk(doc.id, doc.data)); sortTrunks(); }
  /** 只寫入這次改到的欄位，並以交易讀取最新資料，避免蓋掉其他人的修改。 */
  async function editTrunk(id, change) {
    if (!state.memberId) { toast('登入身分尚未確認，請稍後再試'); return false; }
    const index = state.trunks.findIndex(trunk => trunk.id === id);
    try {
      const preview = normalizeTrunk(id, state.trunks[index]);
      change(preview);
      state.trunks[index] = preview;
      render();
      const reference = db.collection('trunks').doc(id);
      const record = await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists) throw new Error('這個專案已被刪除');
        const before = normalizeTrunk(id, snapshot.data()), after = normalizeTrunk(id, snapshot.data());
        change(after);
        const patch = changedFields(before, after);
        if (!Object.keys(patch).length) return null;
        const previous = Object.fromEntries(Object.keys(patch).map(key => [key, before[key]]));
        transaction.update(reference, Object.assign({}, patch, {manualUpdatedAt: Date.now()}));
        return {touch: true, changes: [{collection: 'trunks', id: id, before: previous, after: patch}]};
      });
      if (record) remember(record, '已儲存');
      return true;
    } catch (error) {
      console.warn('Edit failed:', error);
      rebuildTrunks();
      render();
      toast('沒有儲存：' + readableError(error));
      return false;
    }
  }
  function remember(record, message) {
    state.undo.push(record);
    if (state.undo.length > 30) state.undo.shift();
    state.redo = [];
    toast(message, {label: '復原', run: () => step(state.undo, state.redo, '已復原')});
  }
  /** 復原與重做：其他人已改過同一欄時不覆蓋。before 或 after 為 null 代表那份資料當時不存在。 */
  async function step(from, to, message) {
    const record = from.pop();
    if (!record) return;
    try {
      await db.runTransaction(async transaction => {
        const entries = [];
        for (const change of record.changes) {
          const reference = db.collection(change.collection).doc(change.id);
          entries.push({change: change, reference: reference, snapshot: await transaction.get(reference)});
        }
        entries.forEach(({change, snapshot}) => {
          const current = change.collection === 'settings' ? {items: snapshot.exists ? list(snapshot.data().items) : []} : snapshot.exists ? normalizeTrunk(change.id, snapshot.data()) : null;
          if (change.after ? !current || Object.keys(change.after).some(key => stable(current[key]) !== stable(change.after[key])) : current) throw new Error('這筆資料之後又有人修改，不能復原');
        });
        entries.forEach(({change, reference}) => {
          if (!change.before) transaction.delete(reference);
          else if (!change.after || change.collection === 'settings') transaction.set(reference, change.before);
          else transaction.update(reference, Object.assign({}, change.before, record.touch ? {manualUpdatedAt: Date.now()} : {}));
        });
      });
      to.push(Object.assign({}, record, {changes: record.changes.map(change => Object.assign({}, change, {before: change.after, after: change.before}))}));
      toast(message);
    } catch (error) { toast(readableError(error)); }
  }
  /** 調整專案的順序與層級。專案、順序、企劃書歸屬在同一個交易更新；不算專案進度，因此不改最近更新時間。 */
  async function arrange(move, message) {
    if (!state.memberId) { toast('登入身分尚未確認，請稍後再試'); return; }
    const plans = dashboard.plans, saved = {order: state.order, links: plans.links()}, ids = [...new Set([move.trunkId, move.to.trunkId].filter(Boolean))], everyone = state.trunkDocs.map(doc => doc.id);
    try {
      const local = moveNode({trunks: Object.fromEntries(ids.map(id => [id, state.trunks.find(trunk => trunk.id === id)])), order: orderIds(state.order, everyone), links: saved.links}, move);
      state.trunks = state.trunks.filter(trunk => !(trunk.id in local.trunks)).concat(Object.values(local.trunks).filter(Boolean));
      state.order = local.order;
      plans.useLinks(local.links);
      sortTrunks();
      render();
      const record = await db.runTransaction(async transaction => {
        const settings = db.collection('settings'), read = async reference => { const snapshot = await transaction.get(reference); return snapshot.exists ? list(snapshot.data().items) : []; };
        const before = {trunks: {}};
        for (const id of ids) { const snapshot = await transaction.get(db.collection('trunks').doc(id)); if (snapshot.exists) before.trunks[id] = normalizeTrunk(id, snapshot.data()); }
        const order = await read(settings.doc('projectOrder'));
        before.links = await read(settings.doc('masterLinks'));
        before.order = orderIds(order, everyone);
        const after = moveNode(before, move), changes = [];
        Object.keys(after.trunks).forEach(id => {
          const old = before.trunks[id], now = after.trunks[id], reference = db.collection('trunks').doc(id);
          if (!old) { transaction.set(reference, now); changes.push({collection: 'trunks', id: id, before: null, after: now}); return; }
          if (!now) { transaction.delete(reference); changes.push({collection: 'trunks', id: id, before: old, after: null}); return; }
          const patch = changedFields(old, now);
          if (!Object.keys(patch).length) return;
          transaction.update(reference, patch);
          changes.push({collection: 'trunks', id: id, before: Object.fromEntries(Object.keys(patch).map(key => [key, old[key]])), after: patch});
        });
        [['projectOrder', order, before.order, after.order], ['masterLinks', before.links, before.links, after.links]].forEach(([id, raw, old, now]) => {
          if (stable(old) === stable(now)) return;
          transaction.set(settings.doc(id), {items: now});
          changes.push({collection: 'settings', id: id, before: {items: raw}, after: {items: now}});
        });
        return changes.length ? {changes: changes} : null;
      });
      if (record) remember(record, message);
    } catch (error) {
      console.warn('Move failed:', error);
      state.order = saved.order;
      plans.useLinks(saved.links);
      rebuildTrunks();
      render();
      toast('沒有移動：' + readableError(error));
    }
  }
  async function createTrunk(fields) {
    if (!state.memberId) throw new Error('登入身分尚未確認，請稍後再試');
    const reference = db.collection('trunks').doc(fields.id || uid('t'));
    const record = Object.assign({archived: false, urgent: false, priority: 'normal', owners: [], statusNote: '', problemItems: [], resources: [], plannerItems: [], branches: [],
      holdState: '', manualUpdatedAt: 0, autoAddedAt: 0}, fields, {id: reference.id});
    return db.runTransaction(async transaction => {
      if ((await transaction.get(reference)).exists) return false;
      transaction.set(reference, record);
      return true;
    });
  }
  function newBranch(id, name) {
    return {id: id, name: name, status: '製作中', color: statusColor('製作中'), start: taipeiDate(), end: '', open: true, archived: false, owners: [], resources: [], todos: []};
  }
  /**
   * 記下每份企劃書的歸屬與名稱；名稱和上次記的不同就是改名，專案名稱在同一個交易更新，回傳改過的新名稱。
   * at 是這批企劃書的讀取時間；比紀錄舊的內容不採用，避免還沒更新的頁面把名稱改回去。
   */
  async function followNames(entries, at) {
    const known = dashboard.plans.links(), linkOf = (links, docId) => links.find(link => link && link.docId === docId), brief = link => stable(link ? [link.trunkId, link.branchId, link.name, link.ignored] : null);
    const pending = entries.filter(({docId, name}) => { const link = linkOf(known, docId); return !link || (!link.ignored && (!link.name || (link.name !== name && at > (link.nameAt || '')))); });
    if (!state.memberId || !pending.length) return [];
    const result = await db.runTransaction(async transaction => {
      const reference = db.collection('settings').doc('masterLinks'), snapshot = await transaction.get(reference), before = {}, after = {}, renamed = [];
      let links = snapshot.exists ? list(snapshot.data().items) : [];
      // 歸屬剛被別人改過的先不處理，下次讀取企劃書時再比對。
      const ready = pending.filter(({docId}) => brief(linkOf(links, docId)) === brief(linkOf(known, docId)));
      for (const {trunkId} of ready) {
        if (before[trunkId]) continue;
        const saved = await transaction.get(db.collection('trunks').doc(trunkId));
        if (saved.exists) before[trunkId] = after[trunkId] = normalizeTrunk(trunkId, saved.data());
      }
      const found = ready.filter(({trunkId}) => before[trunkId]);
      if (!found.length) return {links: links, renamed: renamed};
      found.forEach(({docId, name, trunkId, branchId}) => {
        const link = linkOf(links, docId), next = link && link.name ? renameWith(after[trunkId], branchId, link.name, name) : null;
        if (next) { after[trunkId] = next; renamed.push(name); }
        links = links.filter(item => item !== link).concat({docId: docId, trunkId: trunkId, branchId: branchId, name: name, nameAt: at});
      });
      Object.keys(after).forEach(id => { const patch = changedFields(before[id], after[id]); if (Object.keys(patch).length) transaction.update(db.collection('trunks').doc(id), patch); });
      transaction.set(reference, {items: links});
      return {links: links, renamed: renamed};
    });
    dashboard.plans.useLinks(result.links);
    return result.renamed;
  }
  function readableError(error) {
    const code = String(error && error.code || '');
    if (/resource-exhausted/.test(code)) return '今天的資料庫用量已滿，請稍後再試';
    if (/permission-denied/.test(code)) return '這個帳號沒有權限';
    if (/unavailable|failed-precondition/.test(code)) return '目前連不上資料庫，請檢查網路';
    return error && error.message || '請稍後再試';
  }

  /* ---------- 每日回報寫入 ---------- */

  function categoryCode(label) { return Object.keys(LEGACY_CATEGORIES).find(code => LEGACY_CATEGORIES[code] === label) || label; }
  async function saveReport(report, fields) {
    if (!state.memberId) throw new Error('登入身分尚未確認，請稍後再試');
    const collection = db.collection('dailyReports');
    if (!report) return collection.doc(uid('r')).set(Object.assign({member: state.memberId, done: true}, fields));
    if (!report.parentId) return collection.doc(report.id).update(fields);
    return editLegacy(report, entry => Object.assign({}, entry, {note: fields.text, cat: categoryCode(fields.cat), branchId: fields.branch, scheduleRootId: fields.scheduleRootId}));
  }
  function removeReport(report) {
    return report.parentId ? editLegacy(report, () => null) : db.collection('dailyReports').doc(report.id).delete();
  }
  function editLegacy(report, change) {
    const reference = db.collection('dailyReports').doc(report.parentId);
    return db.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference), entries = snapshot.exists ? list(snapshot.data().entries).slice() : [];
      if (!entries[report.index] || (entries[report.index].note || '') !== report.text) throw new Error('這筆回報剛被更新，請重新開啟再改');
      const next = change(entries[report.index]);
      if (next) entries[report.index] = next; else entries.splice(report.index, 1);
      if (entries.length) transaction.update(reference, {entries: entries}); else transaction.delete(reference);
    });
  }
  /** 日報預設只訂閱最近一段期間；翻到更早的週次時才讀那一週。 */
  function windowStart() { return addDays(taipeiDate(), -dashboard.reportWindowDays); }
  function weekReports(start) {
    const end = addDays(start, 6);
    if (start >= windowStart()) {
      if (state.week) { state.week.stop(); state.week = null; }
      return {ready: state.reportsReady, list: claimReports(state.reports.filter(report => report.date >= start && report.date <= end), state.members)};
    }
    if (!state.week || state.week.start !== start) {
      if (state.week) state.week.stop();
      const week = state.week = {start: start, ready: false, docs: [], stop: () => {}};
      week.stop = db.collection('dailyReports').where('date', '>=', start).where('date', '<=', end).onSnapshot(snapshot => {
        week.docs = readDocs(snapshot);
        week.ready = true;
        render();
      }, dataError);
    }
    return {ready: state.week.ready, list: claimReports(flattenReports(state.week.docs, state.settings.categories), state.members)};
  }

  /* ---------- 設定 ---------- */

  const statusColor = label => hex((state.settings.projectStatuses.find(item => item.label === label) || {}).color, '#6b7684');
  function categoryColor(label) { return hex((state.settings.categories.find(item => item.label === label) || {}).color, '#6b7684'); }
  const TABS = {members: '成員', projectStatuses: '專案狀態', priorities: '優先度', categories: '工作類型'};
  function renderSettings() {
    const node = $('settings'), tab = state.settingsTab;
    const rows = tab === 'members' ? state.members.map(member => '<li data-id="' + esc(member.id) + '">' + avatar(member.id) +
      '<input type="text" data-field="name" maxlength="40" aria-label="成員名稱" value="' + esc(member.name) + '"><input type="color" data-field="color" aria-label="' + esc(member.name) + ' 的顏色" value="' + hex(member.color, '#6b7684') + '">' +
      '<button type="button" class="btn btn-small" data-toggle aria-pressed="' + member.active + '">' + (member.active ? '在職' : '已停用') + '</button><button type="button" class="btn btn-small btn-danger" data-delete>刪除</button></li>')
      : state.settings[tab].map(item => '<li data-id="' + esc(item.id) + '"><input type="color" data-field="color" aria-label="' + esc(item.label) + ' 的顏色" value="' + hex(item.color, '#6b7684') + '">' +
        '<input type="text" data-field="label" maxlength="40" aria-label="名稱" value="' + esc(item.label) + '"><button type="button" class="btn btn-small btn-danger" data-delete>刪除</button></li>');
    node.innerHTML = '<div class="dialog-head"><h2 id="settingsTitle">設定</h2><button type="button" class="btn" data-close>關閉</button></div><div class="segments" role="group" aria-label="設定項目">' +
      Object.keys(TABS).map(key => '<button type="button" data-tab="' + key + '" aria-pressed="' + (key === tab) + '">' + TABS[key] + '</button>').join('') + '</div><p class="hint">' +
      (tab === 'members' ? '同事第一次用 Google 登入時會自動加入。離職請改成「已停用」，過去的回報會保留。' : '改名只影響之後的選項，已使用舊名稱的項目會保留原本的文字。') + '</p><ul class="settings-list">' + rows.join('') + '</ul><button type="button" class="btn" data-add>新增' + TABS[tab] + '</button>';
  }
  async function writeSetting(task) { try { await task(); } catch (error) { toast('沒有儲存：' + readableError(error)); renderSettings(); } }
  function editItems(key, change) {
    const reference = db.collection('settings').doc(key);
    return writeSetting(() => db.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference), saved = snapshot.exists ? list(snapshot.data().items) : [];
      transaction.set(reference, {items: change((saved.length ? saved : DEFAULTS[key]).map(item => Object.assign({}, item)))});
    }));
  }
  function bindSettings() {
    const node = $('settings');
    $('settingsBtn').addEventListener('click', () => { renderSettings(); node.showModal(); });
    node.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      const tab = state.settingsTab, id = button.closest('li') && button.closest('li').dataset.id, member = memberOf(id);
      if (button.dataset.close !== undefined) node.close();
      else if (button.dataset.tab) { state.settingsTab = button.dataset.tab; renderSettings(); }
      else if (button.dataset.toggle !== undefined) writeSetting(() => db.collection('members').doc(member.docId).set({active: !member.active}, {merge: true}));
      else if (button.dataset.delete !== undefined) {
        const name = member ? member.name : (state.settings[tab].find(item => item.id === id) || {}).label;
        if (!global.confirm('確定刪除「' + name + '」？' + (member ? '過去的回報會變成未識別成員；離職建議改用「已停用」。' : ''))) return;
        if (member) writeSetting(() => db.collection('members').doc(member.docId).delete());
        else editItems(tab, items => items.filter(item => item.id !== id));
      } else if (button.dataset.add !== undefined) {
        ask({title: '新增' + TABS[tab], label: '名稱', submit: '新增', run: async value => {
          const newId = uid(tab === 'members' ? 'm' : 'new');
          if (tab === 'members') await db.collection('members').doc(newId).set({id: newId, name: value, color: '#6d7888', active: true, email: '', photoURL: ''});
          else await editItems(tab, items => items.concat([{id: newId, label: value, color: '#6d7888', bg: '#eef0f3'}]));
        }});
      }
    });
    node.addEventListener('change', event => {
      const input = event.target, row = input.closest('li');
      if (!row || !input.dataset.field) return;
      const value = input.value.trim(), field = input.dataset.field, member = memberOf(row.dataset.id);
      if (!value) { renderSettings(); return; }
      if (member) writeSetting(() => db.collection('members').doc(member.docId).set({[field]: value}, {merge: true}));
      else editItems(state.settingsTab, items => items.map(item => item.id === row.dataset.id ? Object.assign(item, {[field]: value}) : item));
    });
  }

  /* ---------- 畫面 ---------- */

  function focusSelector(node) {
    if (!node || !node.closest('.view')) return '';
    const attribute = ['act', 'filter', 'todo', 'openPlan', 'link', 'segment', 'doc', 'report', 'jump', 'rowmenu', 'nodemenu', 'relink', 'choice', 'cell', 'row'].filter(key => node.dataset[key] !== undefined)
      .map(key => '[data-' + key.replace(/[A-Z]/g, char => '-' + char.toLowerCase()) + '="' + global.CSS.escape(node.dataset[key]) + '"]').join('');
    if (!attribute) return '';
    const row = node.closest('tr[data-trunk]');
    return (row ? 'tr[data-trunk="' + global.CSS.escape(row.dataset.trunk) + '"]' + (row.dataset.branch ? '[data-branch="' + global.CSS.escape(row.dataset.branch) + '"]' : ':not([data-branch])') + ' ' : '') + attribute;
  }
  function render() {
    if (!state.user) return;
    const selector = focusSelector(global.document.activeElement);
    dashboard.invalidate();
    dashboard.renderStatus();
    if (state.view === 'dashboard') dashboard.render();
    else if (state.view === 'work') global.GamePMWork.render();
    else global.GamePMPlanner.render(state.view);
    const active = global.document.activeElement;
    if (selector && (!active || active === global.document.body)) { const node = global.document.querySelector(selector); if (node) node.focus({preventScroll: true}); }
    const me = memberOf(state.memberId);
    setHtml($('userBtn'), me ? avatar(me.id) + '<span>' + esc(me.name) + '</span>' : '<span>' + esc(state.user.displayName || state.user.email || '帳號') + '</span>');
    if ($('settings').open && !$('settings').contains(global.document.activeElement && global.document.activeElement.closest('input'))) renderSettings();
  }
  function show(view) {
    state.view = VIEWS.includes(view) ? view : 'dashboard';
    VIEWS.forEach(name => { $('view-' + name).hidden = name !== state.view; });
    global.document.querySelectorAll('.tabs button').forEach(button => {
      if (button.dataset.view === state.view) { button.setAttribute('aria-current', 'page'); button.scrollIntoView({block: 'nearest', inline: 'nearest'}); }
      else button.removeAttribute('aria-current');
    });
    if (global.location.hash.slice(1) !== state.view) global.history.replaceState(null, '', '#' + state.view);
    global.scrollTo(0, 0);
    render();
  }

  /* ---------- 登入與即時資料 ---------- */

  function dataError(error) {
    console.error('Realtime read failed:', error);
    $('dataError').textContent = '資料沒有完整載入：' + readableError(error);
    $('dataError').hidden = false;
  }
  const readDocs = snapshot => snapshot.docs.map(doc => Object.assign({}, doc.data(), {id: doc.id}));
  /** 登入者依 Google UID、信箱對應成員；都沒有時建立一位。 */
  async function identify(user) {
    const email = String(user.email || '').trim(), key = email.toLowerCase();
    const member = state.members.find(item => item.googleUid && item.googleUid === user.uid) || (key && state.members.find(item => String(item.email || '').trim().toLowerCase() === key));
    if (member) {
      const updates = {};
      if (member.googleUid !== user.uid) updates.googleUid = user.uid;
      if (email && member.email !== email) updates.email = email;
      if (user.photoURL && member.photoURL !== user.photoURL) updates.photoURL = user.photoURL;
      if (Object.keys(updates).length) db.collection('members').doc(member.docId).set(updates, {merge: true}).catch(error => console.warn('Member update failed:', error));
      return member.id;
    }
    const id = 'g_' + user.uid;
    await db.collection('members').doc(id).set({id: id, name: String(user.displayName || '').trim() || email.split('@')[0] || 'Google 使用者', color: '#6d7888', active: true, email: email,
      photoURL: user.photoURL || '', googleUid: user.uid, isBoss: false}, {merge: true});
    return id;
  }
  function subscribe(user) {
    const watch = (query, next) => state.unsubscribe.push(query.onSnapshot(snapshot => { if (state.user === user) next(snapshot); }, dataError));
    const server = snapshot => !(snapshot.metadata && snapshot.metadata.fromCache);
    watch(db.collection('members'), snapshot => {
      state.members = snapshot.docs.map(doc => { const data = doc.data(); return Object.assign({}, data, {id: data.id || doc.id, docId: doc.id, name: data.name || doc.id, active: data.active !== false}); });
      const first = !state.membersLoaded && server(snapshot);
      if (first) {
        state.membersLoaded = true;
        identify(user).then(id => { if (state.user !== user) return; state.memberId = id; render(); dashboard.loaded(); })
          .catch(error => dataError(error));
      }
      render();
    });
    watch(db.collection('trunks'), snapshot => {
      state.trunkDocs = snapshot.docs.map(doc => ({id: doc.id, data: doc.data()}));
      rebuildTrunks();
      const first = !state.trunksLoaded && server(snapshot);
      if (first) state.trunksLoaded = true;
      render();
      if (first) dashboard.loaded();
    });
    watch(db.collection('settings'), snapshot => {
      snapshot.docs.forEach(doc => { const items = list((doc.data() || {}).items); if (DEFAULTS[doc.id] && items.length) state.settings[doc.id] = items; });
      const saved = snapshot.docs.find(doc => doc.id === 'projectOrder');
      state.order = saved ? list(saved.data().items) : [];
      sortTrunks();
      state.reports = flattenReports(state.reportDocs, state.settings.categories);
      render();
    });
    watch(db.collection('dailyReports').where('date', '>=', windowStart()), snapshot => {
      state.reportDocs = readDocs(snapshot);
      state.reports = flattenReports(state.reportDocs, state.settings.categories);
      if (server(snapshot)) state.reportsReady = true;
      render();
    });
  }
  function reset() {
    state.unsubscribe.forEach(stop => stop());
    if (state.week) state.week.stop();
    Object.assign(state, {memberId: '', members: [], membersLoaded: false, trunkDocs: [], trunks: [], order: [], trunksLoaded: false, settings: Object.assign({}, DEFAULTS),
      reportDocs: [], reports: [], reportsReady: false, week: null, unsubscribe: [], undo: [], redo: []});
    dashboard.stop();
    $('dataError').hidden = true;
  }
  function signInMessage(error) {
    const code = String(error && error.code || ''), detail = String(error && error.message || '');
    if (global.location.protocol === 'file:' || code === 'auth/operation-not-supported-in-this-environment') return '直接開啟檔案無法使用 Google 登入，請改用正式網址。';
    if (code === 'auth/unauthorized-domain') return '這個網址還沒有加入登入允許清單，請改用正式網址。';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return '登入視窗已關閉，請再試一次。';
    if (code === 'auth/popup-blocked') return '瀏覽器擋住了登入視窗，請允許彈出視窗後再試。';
    return '登入失敗：' + (detail || '請稍後再試');
  }

  function boot() {
    const loginError = message => { $('loginError').textContent = message; $('loginError').hidden = !message; };
    if (!global.firebase) { $('login').hidden = false; $('signIn').disabled = true; loginError('登入服務沒有載入，請檢查網路後重新整理。'); return; }
    global.firebase.initializeApp(FIREBASE);
    db = global.firebase.firestore();
    auth = global.firebase.auth();
    const shared = {
      db: db, uid: uid, toast: toast, menu: menu, dialog: dialog, ask: ask, download: download, setHtml: setHtml, render: render, show: show, avatar: avatar,
      getAuthUser: () => state.user, getCurrentMemberId: () => state.memberId, getMembers: () => state.members, memberName: id => nameOf(id) || '未指派',
      getTrunks: () => state.trunks, isLoaded: () => state.trunksLoaded, getReports: () => state.reports, reportsReady: () => state.reportsReady,
      statuses: () => state.settings.projectStatuses, priorities: () => state.settings.priorities, categories: () => state.settings.categories, statusColor: statusColor, categoryColor: categoryColor,
      priority: id => state.settings.priorities.find(item => item.id === (id === 'highest' ? 'urgent' : id)) || state.settings.priorities.find(item => item.id === 'normal') || state.settings.priorities[0],
      editTrunk: editTrunk, createTrunk: createTrunk, followNames: followNames, arrange: arrange, newBranch: newBranch, weekReports: weekReports, saveReport: saveReport, removeReport: removeReport
    };
    dashboard.connect(shared);
    global.GamePMPlanner.connect(shared);
    global.GamePMWork.connect(shared);
    global.GamePMWeeklyReport.connect({getCurrentUser: () => state.user, loadReports: (start, end) => loadWeekly(db, start, end), downloadBlob: download, toast: toast});
    bindSettings();

    global.document.querySelector('.tabs').addEventListener('click', event => { const button = event.target.closest('[data-view]'); if (button) show(button.dataset.view); });
    global.addEventListener('hashchange', () => { if (state.user) show(global.location.hash.slice(1)); });
    global.document.addEventListener('pointerdown', event => { if (!$('menu').contains(event.target)) closeMenu(false); });
    global.addEventListener('resize', () => closeMenu(false));
    $('menu').addEventListener('keydown', event => {
      const buttons = Array.from($('menu').querySelectorAll('button')), index = buttons.indexOf(global.document.activeElement);
      if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); closeMenu(true); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus(); }
    });
    global.document.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || event.target.closest('input,textarea,select,dialog')) return;
      const key = event.key.toLowerCase(), redo = key === 'y' || (key === 'z' && event.shiftKey);
      if (key !== 'z' && key !== 'y') return;
      event.preventDefault();
      if (redo) step(state.redo, state.undo, '已重做'); else step(state.undo, state.redo, '已復原');
    });
    $('userBtn').addEventListener('click', event => menu(event.currentTarget, () => [{label: '登出', run: () => auth.signOut()}]));
    $('signIn').addEventListener('click', async () => {
      loginError('');
      if (global.location.protocol === 'file:') { loginError(signInMessage()); return; }
      try { await auth.signInWithPopup(new global.firebase.auth.GoogleAuthProvider()); } catch (error) { loginError(signInMessage(error)); }
    });
    auth.onAuthStateChanged(user => {
      reset();
      state.user = user || null;
      $('login').hidden = !!user;
      $('app').hidden = !user;
      if (!user) return;
      subscribe(user);
      dashboard.start();
      show(global.location.hash.slice(1));
    });
  }
  boot();
})(typeof window === 'undefined' ? globalThis : window);
