/* =========================================================
   協勤排班系統 前端主程式
   ========================================================= */
(function () {
  const CFG = window.APP_CONFIG;
  const API = window.API;
  const $ = s => document.querySelector(s);
  const pad = n => String(n).padStart(2, '0');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const WD = ['日', '一', '二', '三', '四', '五', '六'];
  const SHIFT_ROWS = CFG.SHIFT_ROWS || [
    { row: 1, label: '早班', time: '08-12' },
    { row: 2, label: '中班', time: '12-16' },
    { row: 3, label: '晚班', time: '16-22' },
  ];
  const SLOT_ROWS = SHIFT_ROWS.length;
  const SESSION_KEY = 'vems_session';
  const RATE_TARGET = CFG.RATE_TARGET || 90;
  const REQ_T1_PER_MEMBER = CFG.REQUIRED_T1_PER_MEMBER || 2;
  const REQ_TOTAL_PER_MEMBER = CFG.REQUIRED_TOTAL_PER_MEMBER || 4;
  const OPEN_DAY = CFG.OPEN_NEXT_MONTH_DAY || 20;
  const OPEN_HOUR = CFG.OPEN_NEXT_MONTH_HOUR != null ? CFG.OPEN_NEXT_MONTH_HOUR : 20;
  const MAX_MULTI_SHIFTS = 3;

  const now = new Date();
  const state = {
    session: JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'),
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    data: { shifts: [], lockedT2Dates: [], members: [], holidays: {}, sheetUrl: '' },
    shiftsByDate: new Map(),
    lockedT2Set: new Set(),
    holidaysMap: {},
    trainingOverrides: {},
    monthCache: new Map(),
    lastSyncAt: 0,
    serverOffsetMs: 0,
    lastRenderedToday: '',
    lastRenderedOpen: null,
    openTimer: null,
    monthReqId: 0,
    modal: null,          // { date, editing, tier, selections: [{tier, start}], targetName }
    pollTimer: null,
    busy: false,
  };

  // ---------------- 共用工具 ----------------
  const isAdmin = () => state.session && state.session.role === 'admin';
  function syncServerTime(iso) {
    if (!iso) return;
    const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : iso + '+08:00';
    const ts = Date.parse(normalized);
    if (!Number.isNaN(ts)) state.serverOffsetMs = ts - Date.now();
  }
  function taipeiNowParts() {
    const nowMs = Date.now() + state.serverOffsetMs;
    const d = new Date(nowMs + 8 * 3600 * 1000);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      nowMs,
    };
  }
  const todayStr = () => { const t = taipeiNowParts(); return `${t.year}-${pad(t.month)}-${pad(t.day)}`; };
  const hhmm = h => `${pad(h)}:00`;
  const range = (s, e) => `${hhmm(s)}–${hhmm(e)}`;
  function formatCreatedTag(createdAt) {
    const m = String(createdAt || '').match(/^\d{4}-(\d{2})-(\d{2})[ T](\d{2}:\d{2}:\d{2})/);
    return m ? `${m[1]}${m[2]},${m[3]}` : '';
  }

  function getShiftDef(tier, start) {
    const t = CFG.TIER[tier];
    return (t && t.shifts) ? t.shifts.find(s => s.start === Number(start)) : null;
  }
  function getShiftByRow(tier, row) {
    const t = CFG.TIER[tier];
    return (t && t.shifts) ? t.shifts.find(s => s.row === row) : null;
  }
  function getShiftEnd(tier, start, fallbackEnd) {
    const def = getShiftDef(tier, start);
    if (def) return def.end;
    return fallbackEnd != null ? Number(fallbackEnd) : Number(start) + 4;
  }
  function getShiftLabel(tier, start, fallbackEnd) {
    const def = getShiftDef(tier, start);
    const e = getShiftEnd(tier, start, fallbackEnd);
    return def ? `${def.name}（${range(start, e)}）` : range(start, e);
  }
  function getShiftShortLabel(tier, start, fallbackEnd) {
    const def = getShiftDef(tier, start);
    const e = getShiftEnd(tier, start, fallbackEnd);
    return def ? `${def.name} ${pad(start)}-${pad(e)}` : `${pad(start)}-${pad(e)}`;
  }
  function resolveShiftRow(s) {
    const def = getShiftDef(s.tier, s.start);
    if (def) return def.row;
    return s.start < 12 ? 1 : (s.start < 16 ? 2 : 3);
  }
  function resolveShiftSpan(s) {
    const def = getShiftDef(s.tier, s.start);
    if (def && def.span) return def.span;
    return 1;
  }

  /** 檢查指定年月是否已開放一般成員選填（每月 20 號 20:00 開放次月班表，依台灣時間） */
  function getMonthOpenInfo(year, month) {
    const { year: ty, month: tm, day: td, hour: th, nowMs } = taipeiNowParts();
    const diff = (year - ty) * 12 + (month - tm);
    const timeStr = `${pad(OPEN_HOUR)}:00`;
    if (diff < 0) return { open: false, reason: '已過去的月份無法再變更', banner: '', msUntilOpen: 0 };
    if (diff === 0) return { open: true, reason: '', banner: '', msUntilOpen: 0 };
    if (diff === 1) {
      const isOpened = td > OPEN_DAY || (td === OPEN_DAY && th >= OPEN_HOUR);
      if (isOpened) {
        return {
          open: true,
          reason: '',
          bannerType: 'open',
          banner: `🔓 ${year - 1911}年${month}月班表已開放選填`,
          msUntilOpen: 0,
        };
      }
      const openUtcMs = Date.UTC(ty, tm - 1, OPEN_DAY, OPEN_HOUR - 8, 0, 0);
      return {
        open: false,
        reason: `次月（${month}月）班表將於本月 ${OPEN_DAY} 日 ${timeStr} 自動開放選填`,
        bannerType: 'wait',
        banner: `⏰ ${year - 1911}年${month}月班表將於本月 ${OPEN_DAY} 號 ${timeStr} 自動開放選填（目前僅供預覽，管理員可先行排班）`,
        msUntilOpen: Math.max(0, openUtcMs - nowMs),
      };
    }
    return {
      open: false,
      reason: `${month}月班表尚未開放選填（每月 ${OPEN_DAY} 日 ${timeStr} 開放次月班表）`,
      bannerType: 'wait',
      banner: `🔒 ${year - 1911}年${month}月班表尚未開放選填（將於前一個月 ${OPEN_DAY} 號 ${timeStr} 自動開放）`,
      msUntilOpen: 0,
    };
  }

  function checkDateBookable(dateStr) {
    if (isAdmin()) return { ok: true };
    if (!CFG.ALLOW_PAST_EDIT && dateStr < todayStr()) {
      return { ok: false, msg: '已過去的日期無法再變更' };
    }
    const [y, m] = dateStr.split('-').map(Number);
    const info = getMonthOpenInfo(y, m);
    if (!info.open) return { ok: false, msg: info.reason };
    return { ok: true };
  }

  /** 計算該月第一個星期三的日期（1~7） */
  function firstWednesdayDay(year, month) {
    const firstDow = new Date(year, month - 1, 1).getDay(); // 0=日..3=三
    return 1 + ((3 - firstDow + 7) % 7);
  }
  function getTrainingDay(year, month) {
    if (state.data && state.data.year === year && state.data.month === month && state.data.trainingDay) {
      return Number(state.data.trainingDay);
    }
    const ym = `${year}-${pad(month)}`;
    if (state.trainingOverrides && state.trainingOverrides[ym]) {
      return Number(state.trainingOverrides[ym]);
    }
    return firstWednesdayDay(year, month);
  }
  function isTrainingDate(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return d === getTrainingDay(y, m);
  }
  function isT2Locked(dateStr) {
    return state.lockedT2Set.has(dateStr);
  }
  function isPastMonth(year, month) {
    const t = taipeiNowParts();
    return year < t.year || (year === t.year && month < t.month);
  }
  function rebuildIndexes(data) {
    const byDate = new Map();
    (data.shifts || []).forEach(s => {
      let arr = byDate.get(s.date);
      if (!arr) { arr = []; byDate.set(s.date, arr); }
      arr.push(s);
    });
    state.shiftsByDate = byDate;
    state.lockedT2Set = new Set(data.lockedT2Dates || []);
    state.holidaysMap = data.holidays || {};
    if (data.year && data.month && data.trainingDay) {
      state.trainingOverrides[`${data.year}-${pad(data.month)}`] = Number(data.trainingDay);
    }
  }

  function getDateHolidayInfo(dateStr, dow) {
    const h = state.holidaysMap && state.holidaysMap[dateStr];
    if (h) {
      const isMakeup = h.type === '補班';
      return { isRed: !isMakeup, isMakeup, label: h.name || (isMakeup ? '補班' : '假日') };
    }
    return { isRed: dow === 0 || dow === 6, isMakeup: false, label: '' };
  }

  function toast(msg, type = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = msg;
    $('#toastWrap').appendChild(el);
    setTimeout(() => el.remove(), type === 'err' ? 5000 : 3000);
  }
  function loading(on) { $('#loading').classList.toggle('hidden', !on); }

  async function call(action, payload = {}, { silent = false } = {}) {
    if (!silent) loading(true);
    try {
      return await API.call(action, Object.assign({ token: state.session && state.session.token }, payload));
    } catch (e) {
      const msg = String(e.message || '');
      if (msg.startsWith('SESSION_EXPIRED')) {
        logout();
        toast(msg.replace(/^SESSION_EXPIRED：/, ''), 'err');
      } else if (msg.startsWith('MUST_CHANGE_PIN') && state.session) {
        state.session.mustChangePin = true;
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.session));
        clearInterval(state.pollTimer);
        openPinModal(true);
        toast(msg.replace(/^MUST_CHANGE_PIN：/, ''), 'err');
      }
      throw e;
    } finally {
      if (!silent) loading(false);
    }
  }

  // ---------------- 登入 / 登出 ----------------
  async function initLogin() {
    $('#loginView').classList.remove('hidden');
    $('#appView').classList.add('hidden');
    $('#userArea').classList.add('hidden');
    $('#topbarQuick').classList.add('hidden');
    if (API.mode !== 'google') {
      $('#mockHint').innerHTML = `目前尚未設定 Google 試算表連線網址（<code>js/config.js</code> 的 <code>API_URL</code>）。`;
    } else {
      $('#mockHint').innerHTML = '';
    }
    try {
      const names = await API.call('members');
      $('#loginName').innerHTML = '<option value="">— 請選擇姓名 —</option>' +
        names.map(n => `<option>${esc(n)}</option>`).join('');
    } catch (e) {
      $('#loginName').innerHTML = '<option value="">無法載入人員清單</option>';
      toast(e.message, 'err');
    }
  }

  $('#loginForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('#loginName').value, pin = $('#loginPin').value;
    if (!name) return toast('請選擇姓名', 'err');
    try {
      const s = await call('login', { name, pin });
      state.session = s;
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));   // 每個分頁獨立登入
      $('#loginPin').value = '';
      toast(`歡迎，${s.name}！`, 'ok');
      await enterApp();
    } catch (err) { toast(err.message, 'err'); }
  });

  function logout() {
    sessionStorage.removeItem(SESSION_KEY);
    state.session = null;
    state.monthCache.clear();
    state.shiftsByDate.clear();
    state.lockedT2Set.clear();
    state.holidaysMap = {};
    clearInterval(state.pollTimer);
    clearTimeout(state.openTimer);
    if (dayObserver) { dayObserver.disconnect(); dayObserver = null; }
    if (todayObserver) { todayObserver.disconnect(); todayObserver = null; }
    const fab = $('#todayFab');
    if (fab) fab.classList.add('hidden');
    const topFab = $('#topFab');
    if (topFab) topFab.classList.add('hidden');
    document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
    initLogin();
  }
  $('#logoutBtn').onclick = logout;

  // ---------------- 主畫面與上方區塊收合控制 ----------------
  function setTopMenuCollapsed(collapsed) {
    const ua = $('#userArea');
    ua.classList.toggle('collapsed', collapsed);
    $('#menuArrow').textContent = collapsed ? '▾' : '▴';
  }

  function setDashboardCollapsed(collapsed) {
    const dp = $('#dashboardPanel');
    dp.classList.toggle('collapsed', collapsed);
    $('#dashArrow').textContent = collapsed ? '▾' : '▴';
  }

  $('#toggleMenuBtn').onclick = () => {
    setTopMenuCollapsed(!$('#userArea').classList.contains('collapsed'));
  };

  $('#toggleDashBtn').onclick = () => {
    setDashboardCollapsed(!$('#dashboardPanel').classList.contains('collapsed'));
  };

  // 點選上方工具列任一功能按鈕後，於手機版自動收合工具列
  $('#userArea').addEventListener('click', e => {
    if (window.innerWidth <= 760 && e.target.closest('.btn')) {
      setTopMenuCollapsed(true);
    }
  });

  // 手機版向下捲動進入月曆時，自動收合展開中的上方工具列與統計區，並更新回頂部按鈕狀態
  let lastScrollY = 0;
  function updateTopFab() {
    const topFab = $('#topFab');
    if (!topFab) return;
    if (!state.session || window.innerWidth > 760) {
      topFab.classList.add('hidden');
      return;
    }
    topFab.classList.remove('hidden');
    const y = window.scrollY || window.pageYOffset || 0;
    topFab.classList.toggle('fab-hidden', y < 160);
  }
  window.addEventListener('scroll', () => {
    const y = window.scrollY || 0;
    if (window.innerWidth <= 760 && y > 140 && y - lastScrollY > 25) {
      if (!$('#userArea').classList.contains('collapsed')) setTopMenuCollapsed(true);
    }
    updateTopFab();
    lastScrollY = y;
  }, { passive: true });

  async function enterApp() {
    $('#loginView').classList.add('hidden');
    $('#appView').classList.remove('hidden');
    $('#userArea').classList.remove('hidden');
    $('#topbarQuick').classList.remove('hidden');
    $('#userChip').textContent = (isAdmin() ? '👨🏻‍🚒 ' : '🔰 ') + state.session.name;
    $('#adminBtn').classList.toggle('hidden', !isAdmin());
    $('#t2ManageBtn').classList.toggle('hidden', !isAdmin());
    $('#trainingManageBtn').classList.toggle('hidden', !isAdmin());
    $('#holidayManageBtn').classList.toggle('hidden', !isAdmin());
    const mb = $('#modeBadge');
    mb.textContent = API.mode === 'google' ? 'Google試算表已連線' : '未設定連線網址';
    mb.classList.toggle('mock', API.mode !== 'google');
    mb.classList.toggle('hidden', !isAdmin());
    $('#sheetLink').classList.toggle('hidden', !isAdmin() || !state.data?.sheetUrl);

    // 預設自動收合上方工具列與統計面板，減少畫面干擾
    setTopMenuCollapsed(true);
    setDashboardCollapsed(true);

    if (state.session.mustChangePin) {
      clearInterval(state.pollTimer);
      clearTimeout(state.openTimer);
      openPinModal(true);
      return;
    }

    await loadMonth();
    if (window.innerWidth <= 760) {
      setTimeout(() => scrollToToday({ smooth: false, highlight: true }), 120);
    }
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      if (!document.hidden && !isPastMonth(state.year, state.month)) loadMonth(true);
    }, CFG.POLL_SECONDS * 1000);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.session && !isPastMonth(state.year, state.month)) {
      if (Date.now() - state.lastSyncAt >= CFG.POLL_SECONDS * 1000) loadMonth(true);
    }
  });

  function applyMonthData(d) {
    d.lockedT2Dates = (d.lockedT2Dates || []).filter(x => !String(x).endsWith('-00'));
    const ym = `${d.year}-${pad(d.month)}`;
    state.monthCache.set(ym, d);
    if (d.year !== state.year || d.month !== state.month) return;
    state.data = d;
    rebuildIndexes(d);
    state.lastSyncAt = Date.now();
    $('#syncText').textContent = '最後更新 ' + new Date().toLocaleTimeString('zh-TW', { hour12: false });
    render();
    if (state.modal) renderModal();
    if (!$('#t2Modal').classList.contains('hidden')) renderT2Modal();
  }

  async function loadMonth(silent = false, { force = false, year = state.year, month = state.month, commitMonth = false, reqId = null } = {}) {
    const reqYear = year, reqMonth = month;
    const ym = `${reqYear}-${pad(reqMonth)}`;
    const cached = !force ? state.monthCache.get(ym) : null;
    try {
      const d = await call('getMonth', {
        year: reqYear,
        month: reqMonth,
        version: cached && cached.version ? cached.version : undefined,
        force: force || undefined,
      }, { silent });
      syncServerTime(d.serverTime);
      if (reqId != null && reqId !== state.monthReqId) return false;
      if (commitMonth) {
        state.year = d.year;
        state.month = d.month;
      } else if (d.year !== state.year || d.month !== state.month) {
        return false;  // 使用者已切換月份
      }
      if (d.unchanged) {
        state.lastSyncAt = Date.now();
        $('#syncText').textContent = '最後更新 ' + new Date().toLocaleTimeString('zh-TW', { hour12: false });
        const curOpen = getMonthOpenInfo(state.year, state.month).open;
        if (todayStr() !== state.lastRenderedToday || curOpen !== state.lastRenderedOpen) {
          render();
          if (state.modal) renderModal();
        }
        return true;
      }
      applyMonthData(d);
      return true;
    } catch (e) {
      if (!silent && !String(e.message || '').startsWith('MUST_CHANGE_PIN')) toast(e.message, 'err');
      return false;
    }
  }

  function shiftsOn(date) { return state.shiftsByDate.get(date) || []; }

  function render() {
    const { year, month } = state;
    $('#monthLabel').textContent = `${year - 1911}年${month}月（${year}）`;
    const link = $('#sheetLink');
    link.classList.toggle('hidden', !isAdmin() || !state.data.sheetUrl);
    if (state.data.sheetUrl) link.href = state.data.sheetUrl;

    const openInfo = getMonthOpenInfo(year, month);
    state.lastRenderedToday = todayStr();
    state.lastRenderedOpen = openInfo.open;
    clearTimeout(state.openTimer);
    if (!openInfo.open && openInfo.msUntilOpen > 0 && openInfo.msUntilOpen <= 3600 * 1000) {
      state.openTimer = setTimeout(() => {
        if (state.session) { render(); if (state.modal) renderModal(); }
      }, openInfo.msUntilOpen + 300);
    }
    const bannerEl = $('#monthOpenBanner');
    if (openInfo.banner) {
      bannerEl.textContent = openInfo.banner;
      bannerEl.className = 'open-banner ' + (openInfo.bannerType || '');
    } else {
      bannerEl.className = 'open-banner hidden';
    }

    renderCalendar();
    renderStats();
    renderDateStrip();
    setupDayObserver();
    setupTodayObserver();
  }

  function renderCalendar() {
    const { year, month } = state;
    const firstDow = new Date(year, month - 1, 1).getDay();
    const days = new Date(year, month, 0).getDate();
    const weeks = Math.ceil((firstDow + days) / 7);
    const trainingDay = getTrainingDay(year, month);
    const openInfo = getMonthOpenInfo(year, month);
    const today = todayStr();
    const me = state.session.name;
    const adm = isAdmin();
    let html = '<div class="cal-head corner"></div>' +
      WD.map((w, i) => `<div class="cal-head ${i === 0 || i === 6 ? 'weekend' : ''}">星期${w}</div>`).join('');

    const axis = '<div class="axis"><span></span>' +
      SHIFT_ROWS.map(r => {
        const def = getShiftByRow(1, r.row);
        const timeStr = r.time || (def ? `${pad(def.start)}-${pad(def.end)}` : '');
        return `<span><span>${esc(r.label)}</span>${timeStr ? `<small>${esc(timeStr)}</small>` : ''}</span>`;
      }).join('') + '</div>';

    for (let w = 0; w < weeks; w++) {
      html += axis;
      for (let d = 0; d < 7; d++) {
        const dayNum = w * 7 + d - firstDow + 1;
        if (dayNum < 1 || dayNum > days) { html += '<div class="day empty"></div>'; continue; }
        const date = `${year}-${pad(month)}-${pad(dayNum)}`;
        const list = shiftsOn(date);
        const t1n = list.filter(s => s.tier === 1).length;
        const locked2 = isT2Locked(date);
        const isTrain = dayNum === trainingDay;
        const notBookable = (date < today || !openInfo.open) && !adm;
        const hInfo = getDateHolidayInfo(date, d);
        const cls = ['day', hInfo.isRed ? 'weekend' : '', date === today ? 'today' : '', notBookable ? 'past' : '', adm ? 'admin-view' : ''].join(' ');
        let grid = '';
        for (let i = 0; i < SLOT_ROWS; i++) {
          const rowInfo = SHIFT_ROWS[i];
          const def = getShiftByRow(1, rowInfo.row);
          const timeStr = rowInfo.time || (def ? `${pad(def.start)}-${pad(def.end)}` : '');
          grid += `<div class="tl" style="grid-row:${rowInfo.row}"><span>${esc(rowInfo.label)}</span>${timeStr ? `<small>${esc(timeStr)}</small>` : ''}</div>`;
        }
        (CFG.TIER[1].shifts || []).forEach(t1Def => {
          const span1 = t1Def.span || 1;
          grid += `<div class="slot t1" style="grid-row:${t1Def.row} / span ${span1}" data-date="${date}" data-tier="1" data-hour="${t1Def.start}" title="一車 ${t1Def.name}（${range(t1Def.start, t1Def.end)}）"><span class="slot-hint">${esc(t1Def.name)}</span></div>`;
        });
        (CFG.TIER[2].shifts || []).forEach(t2Def => {
          const span2 = t2Def.span || 1;
          grid += locked2
            ? `<div class="slot locked" style="grid-row:${t2Def.row} / span ${span2}" data-date="${date}" data-tier="2" data-hour="${t2Def.start}" title="本日無二車"></div>`
            : `<div class="slot t2" style="grid-row:${t2Def.row} / span ${span2}" data-date="${date}" data-tier="2" data-hour="${t2Def.start}" title="二車 ${t2Def.name}（${range(t2Def.start, t2Def.end)}）"><span class="slot-hint">${esc(t2Def.name)}</span></div>`;
        });
        list.forEach(s => {
          const row = resolveShiftRow(s);
          const span = resolveShiftSpan(s);
          const def = getShiftDef(s.tier, s.start);
          const dispEnd = getShiftEnd(s.tier, s.start, s.end);
          const shiftName = def ? def.name : '';
          const mine = s.name === me;
          const canEdit = (mine && !notBookable) || adm;
          const tsTag = formatCreatedTag(s.createdAt);
          const isAdminFill = !!s.adminNote;
          const tagText = tsTag || s.adminNote;
          const noteHtml = tagText
            ? `<span class="adm-tag ${isAdminFill ? 'adm-by-admin' : 'adm-by-self'}">${esc(tagText)}</span>`
            : '';
          const noteTitle = tagText ? ` [${isAdminFill ? '管理員填寫 ' : ''}${tagText}]` : '';
          grid += `<div class="shift t${s.tier} ${mine ? 'mine' : ''} ${canEdit ? 'editable' : ''}" style="grid-row:${row} / span ${span}"
            ${canEdit ? `data-id="${s.id}"` : ''} title="${CFG.TIER[s.tier].name} ${shiftName ? shiftName + ' ' : ''}${range(s.start, dispEnd)}｜${esc(s.name)}${noteTitle}${canEdit ? '（點擊可修改）' : ''}">
            <span>${esc(s.name)}</span>${noteHtml}</div>`;
        });
        const lockBtn = adm
          ? `<button type="button" class="t2-lock-toggle ${locked2 ? 'locked' : ''}" data-lock-date="${date}" title="點擊切換當日二車開放/鎖定">${locked2 ? '🔒二車' : '🔓二車'}</button>`
          : (locked2 ? `<span class="t2-lock-toggle locked" title="本日二車未開放">🔒二車</span>` : '');
        html += `<div class="${cls}" id="day-${date}" data-day-date="${date}">
          <div class="day-head">
            <span><span class="day-num">${dayNum}</span>${isTrain ? '<span class="day-training">(定訓)</span>' : ''}<span class="day-wd">星期${WD[d]}</span></span>
            <span class="day-head-right">${lockBtn}<span class="badge ${t1n >= CFG.REQUIRED_T1_PER_DAY ? 'full' : ''}" title="一車已排 / 應排">${t1n}/${CFG.REQUIRED_T1_PER_DAY}</span></span>
          </div>
          <div class="day-grid">${grid}</div></div>`;
      }
    }
    $('#calendar').innerHTML = html;
  }

  function renderStats() {
    const { year, month } = state;
    const days = new Date(year, month, 0).getDate();
    const shifts = state.data.shifts;
    const t1 = shifts.filter(s => s.tier === 1);
    const required = days * CFG.REQUIRED_T1_PER_DAY;
    const rate = required ? Math.min(100, t1.length / required * 100) : 0;
    const reached = rate >= RATE_TARGET;
    const today = todayStr();
    const isPast = isPastMonth(year, month);
    let t1Remaining = 0;
    let t2Remaining = 0;
    const t1Defs = CFG.TIER[1]?.shifts || [];
    const t2Defs = CFG.TIER[2]?.shifts || [];

    for (let d = 1; d <= days; d++) {
      const date = `${year}-${pad(month)}-${pad(d)}`;
      if (date < today) continue; // 已經過去的日期無法再排班，統計顯示僅計系統當日至月底

      const dayShifts = state.shiftsByDate.get(date) || [];
      t1Defs.forEach(def => {
        const taken = dayShifts.some(s => s.tier === 1 && s.start === def.start);
        if (!taken) t1Remaining++;
      });

      if (!isT2Locked(date)) {
        t2Defs.forEach(def => {
          const taken = dayShifts.some(s => s.tier === 2 && s.start === def.start);
          if (!taken) t2Remaining++;
        });
      }
    }
    $('#rateCard').classList.toggle('reached', reached);
    const gb = $('#goalBadge');
    gb.textContent = reached ? `✓ 已達標（≥${RATE_TARGET}%）` : `未達標（目標 ${RATE_TARGET}%）`;
    gb.classList.toggle('reached', reached);
    $('#rateValue').textContent = rate.toFixed(1) + '%';
    $('#rateBar').style.width = rate + '%';
    $('#rateSub').textContent = `一車已排 ${t1.length} 班 ／ 應排 ${required} 班（${days} 天 × ${CFG.REQUIRED_T1_PER_DAY} 班）｜達標門檻 ${RATE_TARGET}%`;
    $('#gapValue').textContent = t1Remaining;
    if (isPast) {
      $('#gapSub').textContent = '過去月份不計剩餘班數';
    } else {
      $('#gapSub').textContent = t1Remaining ? '尚有空班，請踴躍登記' : '一車已全數排滿 🎉';
    }
    $('#t2Value').textContent = t2Remaining;
    const lockedCount = state.lockedT2Set.size;
    const openT2Count = Math.max(0, days - lockedCount);
    $('#t2Sub').textContent = openT2Count ? `不列入排班率（本月開放 ${openT2Count} 天）` : '不列入排班率（全月鎖定）';
    const me = state.session ? state.session.name : '';
    const mine = shifts.filter(s => s.name === me);
    const myT1 = mine.filter(s => s.tier === 1).length;
    const myT2 = mine.filter(s => s.tier === 2).length;
    const myTotal = myT1 + myT2;
    const myReached = myT1 >= REQ_T1_PER_MEMBER && myTotal >= REQ_TOTAL_PER_MEMBER;
    const myDiff = Math.max(0, REQ_T1_PER_MEMBER - myT1, REQ_TOTAL_PER_MEMBER - myTotal);
    const myStatusText = myReached ? '本月已達標' : `本月未達標 (差 ${myDiff} 班)`;

    $('#myValue').textContent = mine.length;
    const isAdm = isAdmin();
    const statsEl = $('.stats');
    if (statsEl) statsEl.classList.toggle('admin-view', isAdm);
    const myCard = $('#myStatCard');
    if (myCard) {
      myCard.classList.toggle('hidden', isAdm);
      myCard.classList.toggle('reached', myReached);
      myCard.classList.toggle('unreached', !myReached);
    }
    const myBadge = $('#myGoalBadge');
    if (myBadge) {
      myBadge.textContent = myStatusText;
      myBadge.classList.toggle('reached', myReached);
    }
    $('#mySub').textContent = `一車 ${myT1} 班、二車 ${myT2} 班`;
    if (isAdm) {
      $('#dashMiniSummary').textContent = `協勤統計資訊`;
    } else {
      $('#dashMiniSummary').textContent = `我已排班 ${mine.length} 班【${myStatusText}】`;
    }

    const stat = new Map();
    state.data.members.forEach(n => stat.set(n, { t1: 0, t2: 0 }));
    shifts.forEach(s => {
      if (!stat.has(s.name)) stat.set(s.name, { t1: 0, t2: 0 });
      stat.get(s.name)[s.tier === 1 ? 't1' : 't2']++;
    });
    $('#statTable tbody').innerHTML = [...stat.entries()].map(([n, v]) => {
      const total = v.t1 + v.t2;
      const unreached = v.t1 < REQ_T1_PER_MEMBER || total < REQ_TOTAL_PER_MEMBER;
      const diff = Math.max(0, REQ_T1_PER_MEMBER - v.t1, REQ_TOTAL_PER_MEMBER - total);
      const title = unreached
        ? `${n}：一車 ${v.t1} 班、合計 ${total} 班（未達標，差 ${diff} 班）`
        : `${n}：一車 ${v.t1} 班、合計 ${total} 班（已達標）`;
      return `<tr class="${n === me ? 'me' : ''} ${total ? '' : 'zero'}" title="${esc(title)}">
        <td title="${esc(title)}">${esc(n)}</td>
        <td class="${unreached ? 't1-unreached' : ''}" title="${esc(title)}">${v.t1}</td>
        <td>${v.t2}</td>
        <td class="${unreached ? 't1-unreached' : ''}" title="${esc(title)}"><b>${total}</b></td>
      </tr>`;
    }).join('');
  }

  // ---------------- 手機版：日期快選膠囊、滾動定位與 FAB ----------------
  let dayObserver = null;
  let todayObserver = null;

  function renderDateStrip() {
    const wrap = $('#dateStripWrap');
    if (!wrap) return;
    const { year, month } = state;
    const days = new Date(year, month, 0).getDate();
    const today = todayStr();
    const me = state.session ? state.session.name : '';
    let html = '';
    for (let d = 1; d <= days; d++) {
      const date = `${year}-${pad(month)}-${pad(d)}`;
      const dowIdx = new Date(year, month - 1, d).getDay();
      const dow = WD[dowIdx];
      const isToday = date === today;
      const hInfo = getDateHolidayInfo(date, dowIdx);
      const hasMine = (state.shiftsByDate.get(date) || []).some(s => s.name === me);
      const titleLabel = hInfo.label ? ` [${hInfo.label}]` : '';
      html += `<button type="button" class="date-pill ${isToday ? 'today' : ''} ${hInfo.isRed ? 'weekend' : ''} ${hasMine ? 'has-mine' : ''}" data-pill-date="${date}" title="${year - 1911}年${month}月${d}日（星期${dow}）${esc(titleLabel)}">
        <span class="pill-day">${d}</span>
        <span class="pill-wd">週${dow}</span>
      </button>`;
    }
    $('#dateStrip').innerHTML = html;
  }

  let isScrollingToDate = false;
  let scrollTimeout = null;

  function centerPill(pill, smooth = true) {
    if (!pill) return;
    const wrap = document.getElementById('dateStripWrap');
    if (!wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const pillRect = pill.getBoundingClientRect();
    const currentLeftInWrap = pillRect.left - wrapRect.left + wrap.scrollLeft;
    const targetLeft = currentLeftInWrap - (wrap.clientWidth - pillRect.width) / 2;
    wrap.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  function scrollToDate(dateStr, { smooth = true, highlight = true } = {}) {
    const el = document.getElementById('day-' + dateStr);
    if (!el) return false;

    isScrollingToDate = true;
    if (scrollTimeout) clearTimeout(scrollTimeout);
    scrollTimeout = setTimeout(() => { isScrollingToDate = false; }, smooth ? 650 : 150);

    const topbar = document.getElementById('topbar');
    const stripWrap = document.getElementById('dateStripWrap');
    const topbarH = topbar ? topbar.offsetHeight : 48;
    const stripH = (stripWrap && window.innerWidth <= 760) ? stripWrap.offsetHeight : 0;
    const stickyOffset = topbarH + stripH + 8;

    const elRect = el.getBoundingClientRect();
    const targetY = window.pageYOffset + elRect.top - stickyOffset;

    window.scrollTo({
      top: Math.max(0, targetY),
      behavior: smooth ? 'smooth' : 'auto',
    });

    if (highlight) {
      el.classList.remove('highlight-focus');
      void el.offsetWidth;
      el.classList.add('highlight-focus');
    }

    document.querySelectorAll('.date-pill').forEach(p => {
      const isTarget = p.dataset.pillDate === dateStr;
      p.classList.toggle('active', isTarget);
      if (isTarget) centerPill(p, smooth);
    });

    return true;
  }

  function scrollToToday({ smooth = true, highlight = true } = {}) {
    const tStr = todayStr();
    const [ty, tm] = tStr.split('-').map(Number);
    if (state.year === ty && state.month === tm) {
      scrollToDate(tStr, { smooth, highlight });
    } else {
      switchToMonth(ty, tm, { autoScroll: 'today', smoothScroll: smooth });
    }
  }

  function setupDayObserver() {
    if (dayObserver) dayObserver.disconnect();
    if (window.innerWidth > 760 || typeof IntersectionObserver === 'undefined') return;

    dayObserver = new IntersectionObserver(entries => {
      if (isScrollingToDate) return;
      let bestEntry = null;
      let minTop = Infinity;
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const top = entry.boundingClientRect.top;
          if (top >= 0 && top < minTop) {
            minTop = top;
            bestEntry = entry;
          }
        }
      });
      if (!bestEntry) {
        const intersecting = entries.filter(e => e.isIntersecting);
        if (intersecting.length) bestEntry = intersecting[intersecting.length - 1];
      }
      if (bestEntry) {
        const d = bestEntry.target.dataset.dayDate;
        if (d) {
          document.querySelectorAll('.date-pill').forEach(p => {
            p.classList.toggle('active', p.dataset.pillDate === d);
          });
          const activePill = document.querySelector(`.date-pill[data-pill-date="${d}"]`);
          centerPill(activePill, true);
        }
      }
    }, { rootMargin: '-80px 0px -60% 0px', threshold: 0 });

    document.querySelectorAll('.day[data-day-date]').forEach(el => dayObserver.observe(el));
  }

  function setupTodayObserver() {
    updateTopFab();
    if (todayObserver) todayObserver.disconnect();
    const fab = $('#todayFab');
    if (!fab) return;
    if (!state.session || window.innerWidth > 760) {
      fab.classList.add('hidden');
      return;
    }
    fab.classList.remove('hidden');
    const todayEl = document.querySelector('.day.today');
    if (!todayEl) {
      fab.classList.remove('fab-hidden');
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      fab.classList.remove('fab-hidden');
      return;
    }
    todayObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        fab.classList.toggle('fab-hidden', entry.isIntersecting);
      });
    }, { threshold: 0.1 });
    todayObserver.observe(todayEl);
  }

  $('#dateStrip').addEventListener('click', e => {
    const b = e.target.closest('[data-pill-date]');
    if (!b) return;
    scrollToDate(b.dataset.pillDate, { smooth: true, highlight: true });
  });

  const fabEl = $('#todayFab');
  if (fabEl) {
    fabEl.addEventListener('click', () => scrollToToday({ smooth: true, highlight: true }));
  }

  const topFabEl = $('#topFab');
  if (topFabEl) {
    topFabEl.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      const firstPill = document.querySelector('.date-pill');
      if (firstPill) {
        document.querySelectorAll('.date-pill').forEach(p => p.classList.toggle('active', p === firstPill));
        centerPill(firstPill, true);
      }
    });
  }

  // ---------------- 月份切換 ----------------
  function switchToMonth(year, month, { autoScroll = 'smart', smoothScroll = true } = {}) {
    const reqId = ++state.monthReqId;
    const ym = `${year}-${pad(month)}`;
    const cached = state.monthCache.get(ym);
    const afterRender = () => {
      if (window.innerWidth <= 760) {
        const tStr = todayStr();
        const [ty, tm] = tStr.split('-').map(Number);
        if (autoScroll === 'today' || (autoScroll === 'smart' && year === ty && month === tm)) {
          setTimeout(() => scrollToDate(tStr, { smooth: smoothScroll, highlight: true }), 80);
        } else if (autoScroll === 'smart') {
          setTimeout(() => scrollToDate(`${year}-${pad(month)}-01`, { smooth: smoothScroll, highlight: false }), 80);
        }
      }
    };
    if (cached) {
      state.year = year;
      state.month = month;
      state.data = cached;
      rebuildIndexes(cached);
      render();
      afterRender();
      loadMonth(true, { year, month });
    } else {
      loadMonth(false, { year, month, commitMonth: true, reqId }).then(ok => {
        if (ok) afterRender();
      });
    }
  }
  function shiftMonth(delta) {
    const d = new Date(state.year, state.month - 1 + delta, 1);
    switchToMonth(d.getFullYear(), d.getMonth() + 1);
  }
  $('#prevMonth').onclick = () => shiftMonth(-1);
  $('#nextMonth').onclick = () => shiftMonth(1);
  $('#todayBtn').onclick = () => { const t = taipeiNowParts(); switchToMonth(t.year, t.month, { autoScroll: 'today' }); };
  $('#refreshBtn').onclick = () => loadMonth(false, { force: true });

  // ---------------- 二車鎖定管理（預設全部鎖定） ----------------
  async function toggleT2DateLock(date, locked) {
    try {
      const res = await call('setTier2Lock', { dates: [date], locked });
      toast(`${date} 二車已${locked ? '鎖定' : '開放'}`, 'ok');
      if (res && res.monthData) {
        applyMonthData(res.monthData);
      } else {
        state.data.lockedT2Dates = (res.lockedT2Dates || []).filter(x => !String(x).endsWith('-00'));
        rebuildIndexes(state.data);
        render();
        if (state.modal) renderModal();
        if (!$('#t2Modal').classList.contains('hidden')) renderT2Modal();
      }
    } catch (e) { toast(e.message, 'err'); }
  }

  async function batchSetT2Lock(locked) {
    const { year, month } = state;
    const days = new Date(year, month, 0).getDate();
    const ym = `${year}-${pad(month)}`;
    const dates = Array.from({ length: days }, (_, i) => `${ym}-${pad(i + 1)}`);
    try {
      const res = await call('setTier2Lock', { dates, locked });
      toast(`本月二車已全數${locked ? '鎖定' : '開放'}`, 'ok');
      if (res && res.monthData) {
        applyMonthData(res.monthData);
      } else {
        state.data.lockedT2Dates = (res.lockedT2Dates || []).filter(x => !String(x).endsWith('-00'));
        rebuildIndexes(state.data);
        render();
        renderT2Modal();
      }
    } catch (e) { toast(e.message, 'err'); }
  }

  $('#t2ManageBtn').onclick = () => {
    renderT2Modal();
    $('#t2Modal').classList.remove('hidden');
  };

  function renderT2Modal() {
    const { year, month } = state;
    const days = new Date(year, month, 0).getDate();
    const trainDay = getTrainingDay(year, month);
    $('#t2ModalTitle').textContent = `${year - 1911}年${month}月 二車時段開放／鎖定管理`;
    let html = '';
    for (let d = 1; d <= days; d++) {
      const date = `${year}-${pad(month)}-${pad(d)}`;
      const wd = WD[new Date(year, month - 1, d).getDay()];
      const locked = isT2Locked(date);
      const tLabel = d === trainDay ? '(定訓)' : '';
      html += `<button type="button" class="t2-day-btn ${locked ? 'locked' : ''}" data-t2-date="${date}">
        ${d}${tLabel}（${wd}）<small>${locked ? '🔒 已鎖定' : '🔓 開放中'}</small></button>`;
    }
    $('#t2DayGrid').innerHTML = html;
  }

  $('#t2DayGrid').addEventListener('click', e => {
    const b = e.target.closest('button[data-t2-date]');
    if (!b) return;
    const date = b.dataset.t2Date;
    toggleT2DateLock(date, !isT2Locked(date));
  });
  $('#unlockAllT2Btn').onclick = () => batchSetT2Lock(false);
  $('#lockAllT2Btn').onclick = () => batchSetT2Lock(true);

  // ---------------- 排班對話框（支援單日多選最多 3 班） ----------------
  $('#calendar').addEventListener('click', e => {
    const lockBtn = e.target.closest('button[data-lock-date]');
    if (lockBtn && isAdmin()) {
      const d = lockBtn.dataset.lockDate;
      return toggleT2DateLock(d, !isT2Locked(d));
    }
    const editableShift = e.target.closest('.shift.editable');
    if (editableShift) {
      const s = state.data.shifts.find(x => x.id === editableShift.dataset.id);
      if (!s) return;
      const chk = checkDateBookable(s.date);
      if (!chk.ok) return toast(chk.msg, 'err');
      return openShiftModal(s.date, s, s.tier, s.start);
    }
    const lockedSlot = e.target.closest('.slot.locked');
    if (lockedSlot) {
      if (isAdmin()) {
        return openShiftModal(lockedSlot.dataset.date, null, 2, null);
      }
      return toast('本日無二車，時段已鎖定未開放排班', 'err');
    }
    const slot = e.target.closest('.slot');
    if (!slot) return;
    const date = slot.dataset.date;
    const chk = checkDateBookable(date);
    if (!chk.ok) return toast(chk.msg, 'err');
    const tier = Number(slot.dataset.tier);
    let start = Number(slot.dataset.hour);
    if (tier === 2) {
      const def = getShiftDef(tier, start);
      const shiftName = def ? def.name : '';
      const hasT1Shift = shiftsOn(date).some(s => s.tier === 1 && s.start === start);
      if (!hasT1Shift) {
        return toast(`當日一車${shiftName}尚未有人排班，不可先選二車${shiftName}`, 'err');
      }
    }
    const targetName = isAdmin() ? (state.data.members[0] || state.session.name) : state.session.name;
    const opts = slotOptions(date, tier, null, targetName);
    if (!opts.find(o => o.start === start && !o.taken)) {
      const alt = opts.find(o => !o.taken);
      start = alt ? alt.start : null;
    }
    openShiftModal(date, null, tier, start);
  });

  /** 計算某日某車別所有可選班別與占用狀況 */
  function slotOptions(date, tier, editing, personName) {
    const t = CFG.TIER[tier];
    const who = personName || (editing ? editing.name : state.session.name);
    const list = shiftsOn(date).filter(s => !editing || s.id !== editing.id);
    const locked2 = tier === 2 && isT2Locked(date);
    return (t.shifts || []).map(def => {
      const st = def.start;
      const en = def.end;
      const clash = list.filter(s => {
        const sEnd = getShiftEnd(s.tier, s.start, s.end);
        return s.start < en && st < sEnd;
      });
      const sameTier = clash.find(s => s.tier === tier);
      const selfOther = clash.find(s => s.tier !== tier && s.name === who);
      const hasT1Shift = list.some(s => s.tier === 1 && s.start === st);
      let taken = '';
      if (locked2) taken = '二車時段已鎖定';
      else if (tier === 2 && !hasT1Shift) taken = `需先有一車${def.name}`;
      else if (sameTier) taken = `已被 ${sameTier.name} 登記`;
      else if (selfOther) taken = `${who} 同時段已有另一車`;
      return { name: def.name, start: st, end: en, taken };
    });
  }

  function openShiftModal(date, editing, tier, start) {
    const defaultTarget = editing
      ? editing.name
      : (isAdmin() ? (state.data.members[0] || state.session.name) : state.session.name);
    const selections = start != null ? [{ tier, start }] : [];
    state.modal = { date, editing, tier, selections, targetName: defaultTarget };
    renderModal();
    $('#shiftModal').classList.remove('hidden');
  }

  function isShiftsOverlap(a, b) {
    const ea = getShiftEnd(a.tier, a.start, a.end);
    const eb = getShiftEnd(b.tier, b.start, b.end);
    return a.start < eb && b.start < ea;
  }

  function renderModal() {
    const m = state.modal;
    if (!m) return;
    if (m.editing && !state.data.shifts.find(s => s.id === m.editing.id)) {
      closeModal('#shiftModal');
      return toast('此班次已不存在', 'err');
    }
    const [y, mo, d] = m.date.split('-').map(Number);
    const wd = WD[new Date(y, mo - 1, d).getDay()];
    const trainTag = isTrainingDate(m.date) ? '(定訓)' : '';
    const adm = isAdmin();
    const editingOther = m.editing && m.editing.name !== state.session.name;
    $('#shiftTitle').textContent = `${y - 1911}年${mo}月${d}日${trainTag}（${wd}）${m.editing ? (editingOther ? ` 管理員修改「${m.editing.name}」的排班` : ' 修改我的排班') : ' 登記協勤'}`;

    const editTag = m.editing ? (formatCreatedTag(m.editing.createdAt) || m.editing.adminNote) : '';
    const noteInfo = editTag
      ? `（登記時間：<span class="adm-tag ${m.editing.adminNote ? 'adm-by-admin' : 'adm-by-self'}">${esc(editTag)}</span>${m.editing.adminNote ? ' 管理員填寫' : ''}）`
      : '';
    $('#shiftExisting').innerHTML = m.editing
      ? `<div class="existing">目前登記：<b>${esc(m.editing.name)} — ${CFG.TIER[m.editing.tier].name} ${getShiftLabel(m.editing.tier, m.editing.start, m.editing.end)}</b> ${noteInfo}<br>可改選其他班別${adm ? '或更換人員' : ''}後按「儲存修改」，或按「取消此班」。</div>`
      : '';

    const adminPanel = $('#adminShiftPanel');
    adminPanel.classList.toggle('hidden', !adm);
    if (adm) {
      const names = Array.from(new Set([...state.data.members, ...(m.editing ? [m.editing.name] : [])]));
      const sel = $('#shiftTargetMember');
      sel.innerHTML = names.map(n => `<option value="${esc(n)}" ${n === m.targetName ? 'selected' : ''}>${esc(n)}${n !== state.session.name ? '（管理員代排）' : ''}</option>`).join('');
      const locked2 = isT2Locked(m.date);
      $('#t2LockStatusText').textContent = `當日二車狀態：${locked2 ? '🔒 已鎖定（隊員無法選填）' : '🔓 開放排班中'}`;
      const btn = $('#toggleDayT2Btn');
      btn.textContent = locked2 ? '🔓 開放當日二車' : '🔒 鎖定當日二車';
      btn.onclick = () => toggleT2DateLock(m.date, !locked2);
    }

    // 移除已被他人搶先、被鎖定或無一車排班時先選的二車時段
    m.selections = m.selections.filter(sel => {
      const tierOpts = slotOptions(m.date, sel.tier, m.editing, m.targetName);
      const found = tierOpts.find(o => o.start === sel.start);
      return found && !found.taken;
    });

    const locked2 = isT2Locked(m.date);
    const t2Defs = CFG.TIER[2].shifts || [];
    const hasAnyT1ForT2 = t2Defs.some(def =>
      shiftsOn(m.date).filter(s => !m.editing || s.id !== m.editing.id).some(s => s.tier === 1 && s.start === def.start)
    );
    $('#tier2TabBtn').classList.toggle('locked-tab', locked2 || !hasAnyT1ForT2);
    $('#tier2TabSub').textContent = locked2 ? '🔒 已鎖定未開放' : (!hasAnyT1ForT2 ? '⚠️ 需先有一車對應班' : '早08–12｜中12–16｜晚16–22');

    document.querySelectorAll('.tier-tab').forEach(b => b.classList.toggle('active', Number(b.dataset.tier) === m.tier));

    // 渲染多選提示列
    const multiBar = $('#multiSelectBar');
    if (m.editing) {
      multiBar.innerHTML = `<span>請點選下方要更改的新班別（單選）</span>`;
    } else {
      const chips = m.selections.map((sel, idx) =>
        `<span class="multi-chip" data-del-idx="${idx}" title="點擊取消此班">${CFG.TIER[sel.tier].name} ${getShiftShortLabel(sel.tier, sel.start)} ✕</span>`
      ).join('');
      multiBar.innerHTML = `<span>💡 同一天可點選多班（已選 <b>${m.selections.length} / ${MAX_MULTI_SHIFTS}</b> 班）</span>
        <div class="multi-chips">${chips || '<span class="muted">尚未選取班別</span>'}</div>`;
    }

    const opts = slotOptions(m.date, m.tier, m.editing, m.targetName);
    $('#slotList').innerHTML = opts.map(o => {
      const selIdx = m.selections.findIndex(s => s.tier === m.tier && s.start === o.start);
      const isSelected = selIdx !== -1;
      const overlapsSelected = !isSelected && m.selections.some(s => isShiftsOverlap(s, { tier: m.tier, start: o.start, end: o.end }));
      let subText = '可登記';
      if (o.taken) subText = esc(o.taken);
      else if (isSelected) subText = m.editing ? '✓ 已選取' : `✓ 已選（第 ${selIdx + 1} 班）`;
      else if (overlapsSelected) subText = '點擊可改選此班';
      return `<button type="button" class="slot-opt ${isSelected ? 'selected' : ''} ${overlapsSelected && !o.taken ? 'overlap-selected' : ''}" data-start="${o.start}" ${o.taken ? 'disabled' : ''}>
        <span class="slot-opt-title">${esc(o.name)}</span>
        <span class="slot-opt-time">${range(o.start, o.end)}</span>
        <small>${subText}</small></button>`;
    }).join('');

    const curOne = m.selections[0];
    const unchanged = m.editing && curOne && m.editing.tier === curOne.tier && m.editing.start === curOne.start && m.editing.name === m.targetName;
    $('#saveShiftBtn').disabled = m.selections.length === 0 || unchanged;
    $('#saveShiftBtn').textContent = m.editing
      ? '儲存修改'
      : (m.selections.length > 1 ? `送出登記（${m.selections.length} 班）` : '送出登記');
    $('#deleteShiftBtn').classList.toggle('hidden', !m.editing);
  }

  $('#multiSelectBar').addEventListener('click', e => {
    const chip = e.target.closest('[data-del-idx]');
    if (!chip || !state.modal) return;
    const idx = Number(chip.dataset.delIdx);
    state.modal.selections.splice(idx, 1);
    renderModal();
  });

  $('#shiftTargetMember').addEventListener('change', e => {
    if (!state.modal) return;
    state.modal.targetName = e.target.value;
    renderModal();
  });

  $('#tierTabs').addEventListener('click', e => {
    const b = e.target.closest('.tier-tab');
    if (!b || !state.modal) return;
    const nextTier = Number(b.dataset.tier);
    const m = state.modal;
    if (nextTier === 2) {
      const t2Defs = CFG.TIER[2].shifts || [];
      const hasAny = t2Defs.some(def =>
        shiftsOn(m.date).filter(s => !m.editing || s.id !== m.editing.id).some(s => s.tier === 1 && s.start === def.start)
      );
      if (!hasAny) {
        toast('當日一車尚未有人排班，不可先排二車', 'err');
      }
    }
    m.tier = nextTier;
    if (m.editing) m.selections = [];
    renderModal();
  });

  $('#slotList').addEventListener('click', e => {
    const b = e.target.closest('.slot-opt');
    if (!b || b.disabled || !state.modal) return;
    const m = state.modal;
    const st = Number(b.dataset.start);

    if (m.editing) {
      m.selections = [{ tier: m.tier, start: st }];
      return renderModal();
    }

    const existingIdx = m.selections.findIndex(s => s.tier === m.tier && s.start === st);
    if (existingIdx !== -1) {
      // 再次點擊已選時段 → 取消選取
      m.selections.splice(existingIdx, 1);
      return renderModal();
    }

    // 檢查是否與已選時段重疊（同一人同時段不可重疊）
    const candidate = { tier: m.tier, start: st };
    const nonOverlapping = m.selections.filter(s => !isShiftsOverlap(s, candidate));
    if (nonOverlapping.length < m.selections.length) {
      // 若點擊了與已選時段重疊的時段，直接替換該重疊時段
      nonOverlapping.push(candidate);
      nonOverlapping.sort((a, b) => a.start - b.start || a.tier - b.tier);
      m.selections = nonOverlapping;
      return renderModal();
    }

    if (m.selections.length >= MAX_MULTI_SHIFTS) {
      return toast(`同一天單次最多可選填 ${MAX_MULTI_SHIFTS} 班`, 'err');
    }
    m.selections.push(candidate);
    m.selections.sort((a, b) => a.start - b.start || a.tier - b.tier);
    renderModal();
  });

  $('#saveShiftBtn').onclick = async () => {
    const m = state.modal;
    if (!m || m.selections.length === 0 || state.busy) return;
    state.busy = true;
    try {
      const payloadTarget = isAdmin() ? m.targetName : undefined;
      let res;
      if (m.editing) {
        const sel = m.selections[0];
        res = await call('updateShift', { id: m.editing.id, tier: sel.tier, start: sel.start, targetName: payloadTarget });
        const updTag = formatCreatedTag(res && res.createdAt);
        toast(updTag ? `已更新排班（${updTag}）` : '已更新排班', 'ok');
      } else {
        const ordered = [...m.selections].sort((a, b) => a.tier - b.tier || a.start - b.start);
        res = await call('addShifts', {
          date: m.date,
          items: ordered.map(sel => ({ tier: sel.tier, start: sel.start })),
          targetName: payloadTarget,
        });
        const addedLabels = ordered.map(sel => `${CFG.TIER[sel.tier].name}${getShiftShortLabel(sel.tier, sel.start)}`);
        toast(`登記成功（${addedLabels.length} 班）：${addedLabels.join('、')}`, 'ok');
      }
      closeModal('#shiftModal');
      if (res && res.monthData) applyMonthData(res.monthData);
      else await loadMonth(true);
    } catch (e) {
      toast(e.message, 'err');
      await loadMonth(true);   // 取得最新狀態（例如已被他人搶先）
    } finally { state.busy = false; }
  };

  $('#deleteShiftBtn').onclick = async () => {
    const m = state.modal;
    if (!m || !m.editing || state.busy) return;
    if (!confirm(`確定取消 ${m.date} ${m.editing.name} ${CFG.TIER[m.editing.tier].name} ${getShiftLabel(m.editing.tier, m.editing.start, m.editing.end)} 的班？`)) return;
    state.busy = true;
    try {
      const res = await call('deleteShift', { id: m.editing.id });
      toast('已取消此班', 'ok');
      closeModal('#shiftModal');
      if (res && res.monthData) applyMonthData(res.monthData);
      else await loadMonth(true);
    } catch (e) { toast(e.message, 'err'); await loadMonth(true); }
    finally { state.busy = false; }
  };

  function closeModal(sel) {
    $(sel).classList.add('hidden');
    if (sel === '#shiftModal') state.modal = null;
  }
  document.querySelectorAll('.modal').forEach(md => {
    md.addEventListener('click', e => {
      if (md.dataset.locked) return;
      if (e.target === md || e.target.closest('[data-close]')) closeModal('#' + md.id);
    });
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('.modal:not(.hidden)').forEach(md => { if (!md.dataset.locked) closeModal('#' + md.id); });
  });

  // ---------------- 變更 PIN ----------------
  function openPinModal(force) {
    const md = $('#pinModal');
    $('#pinForm').reset();
    $('#pinNotice').textContent = force ? '首次登入，請先變更您的個人 PIN 碼（請勿使用預設值）。' : 'PIN 碼為 4～8 位數字，請妥善保管。';
    md.querySelectorAll('[data-close]').forEach(b => b.classList.toggle('hidden', !!force));
    if (force) md.dataset.locked = '1'; else delete md.dataset.locked;
    md.classList.remove('hidden');
  }
  $('#pinBtn').onclick = () => openPinModal(false);
  $('#pinForm').addEventListener('submit', async e => {
    e.preventDefault();
    const oldPin = $('#oldPin').value, newPin = $('#newPin').value;
    if (newPin !== $('#newPin2').value) return toast('兩次輸入的新 PIN 碼不一致', 'err');
    try {
      await call('changePin', { oldPin, newPin });
      const wasForced = !!(state.session && state.session.mustChangePin);
      if (state.session) {
        state.session.mustChangePin = false;
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.session));
      }
      delete $('#pinModal').dataset.locked;
      closeModal('#pinModal');
      toast('PIN 碼已變更', 'ok');
      if (wasForced) await enterApp();
    } catch (err) { toast(err.message, 'err'); }
  });

  // ---------------- 人員管理（管理員） ----------------
  $('#adminBtn').onclick = async () => { $('#adminModal').classList.remove('hidden'); await loadMembers(); };

  function renderMemberTable(list) {
    $('#memberTable tbody').innerHTML = list.map(m => `
      <tr class="${m.active ? '' : 'inactive'}">
        <td>${esc(m.name)}</td>
        <td class="${m.role === 'admin' ? 'role-admin' : ''}">${m.role === 'admin' ? '管理員' : '成員'}</td>
        <td>${m.active ? '啟用' : '已刪除（停用）'}</td>
        <td>
          ${m.active
        ? `<button class="btn btn-light btn-sm" data-act="reset" data-name="${esc(m.name)}">重設 PIN</button>
               <button class="btn btn-danger btn-sm" data-act="remove" data-name="${esc(m.name)}">刪除</button>`
        : `<button class="btn btn-ghost-dark btn-sm" data-act="restore" data-name="${esc(m.name)}">恢復</button>`}
        </td>
      </tr>`).join('');
  }

  function applyRosterUpdate(roster) {
    if (!Array.isArray(roster)) return;
    state.data.members = roster;
    state.monthCache.forEach(c => { c.members = roster; c.version = null; });
    renderStats();
  }

  async function loadMembers() {
    try {
      const list = await call('adminListMembers');
      renderMemberTable(list);
    } catch (e) { toast(e.message, 'err'); }
  }

  $('#memberTable').addEventListener('click', async e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const name = b.dataset.name, act = b.dataset.act;
    try {
      let res;
      if (act === 'remove') {
        if (!confirm(`確定刪除「${name}」？（帳號停用，歷史排班紀錄保留）`)) return;
        res = await call('adminRemoveMember', { name });
        toast(`已刪除 ${name}`, 'ok');
      } else if (act === 'restore') {
        res = await call('adminRestoreMember', { name });
        toast(`已恢復 ${name}`, 'ok');
      } else if (act === 'reset') {
        const pin = prompt(`將「${name}」的 PIN 重設為（4～8 位數字，留空則為 0000）：`, '');
        if (pin === null) return;
        await call('adminResetPin', { name, pin: pin || '0000' });
        toast(`已重設 ${name} 的 PIN，下次登入需變更`, 'ok');
        return;
      }
      if (res && res.members) {
        renderMemberTable(res.members);
        applyRosterUpdate(res.roster);
      } else {
        await loadMembers();
        loadMonth(true);
      }
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#addMemberForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('#newMemberName').value.trim();
    try {
      const res = await call('adminAddMember', { name, pin: $('#newMemberPin').value || '0000', role: $('#newMemberRole').value });
      toast(`已新增 ${name}`, 'ok');
      e.target.reset();
      if (res && res.members) {
        renderMemberTable(res.members);
        applyRosterUpdate(res.roster);
      } else {
        await loadMembers();
        loadMonth(true);
      }
    } catch (err) { toast(err.message, 'err'); }
  });

  // ---------------- 國定假日與補班管理（管理員） ----------------
  function renderHolidayTable(list) {
    const tb = $('#holidayTable tbody');
    if (!tb) return;
    if (!list || !list.length) {
      tb.innerHTML = '<tr><td colspan="4" class="muted" style="text-align:center">尚無假日設定，可點擊上方「一鍵匯入政府行事曆」或手動新增。</td></tr>';
      return;
    }
    tb.innerHTML = list.map(h => `
      <tr>
        <td>${esc(h.date)}</td>
        <td>${esc(h.name)}</td>
        <td><span class="${h.type === '補班' ? 'badge-makeup' : 'badge-holiday'}">${esc(h.type)}</span></td>
        <td>
          <button type="button" class="btn btn-danger btn-sm" data-del-holiday="${esc(h.date)}">刪除</button>
        </td>
      </tr>`).join('');
  }

  async function loadHolidays() {
    try {
      const list = await call('adminListHolidays');
      renderHolidayTable(list);
    } catch (e) { toast(e.message, 'err'); }
  }

  function applyHolidayResult(res) {
    state.monthCache.clear();
    if (res && Array.isArray(res.holidaysList)) renderHolidayTable(res.holidaysList);
    if (res && res.monthData) {
      applyMonthData(res.monthData);
    } else {
      loadMonth(true, { force: true });
    }
  }

  const holidayBtn = $('#holidayManageBtn');
  if (holidayBtn) {
    holidayBtn.onclick = async () => {
      $('#holidayModal').classList.remove('hidden');
      await loadHolidays();
    };
  }

  const importHolidaysBtn = $('#importHolidaysBtn');
  if (importHolidaysBtn) {
    importHolidaysBtn.onclick = async () => {
      try {
        const res = await call('adminImportHolidays', {
          year: state.year,
          years: [state.year, state.year + 1],
          activeYear: state.year,
          activeMonth: state.month,
        });
        toast(`已匯入 ${res.added || 0} 筆政府行事曆（共 ${res.total || 0} 筆）`, 'ok');
        applyHolidayResult(res);
      } catch (err) { toast(err.message, 'err'); }
    };
  }

  const saveHolidayForm = $('#saveHolidayForm');
  if (saveHolidayForm) {
    saveHolidayForm.addEventListener('submit', async e => {
      e.preventDefault();
      const date = $('#holidayDate').value;
      const name = $('#holidayName').value.trim();
      const type = $('#holidayType').value;
      try {
        const res = await call('adminSaveHoliday', {
          date, name, type,
          activeYear: state.year,
          activeMonth: state.month,
        });
        toast(`已儲存 ${date}（${name}）`, 'ok');
        $('#holidayName').value = '';
        applyHolidayResult(res);
      } catch (err) { toast(err.message, 'err'); }
    });
  }

  const holidayTable = $('#holidayTable');
  if (holidayTable) {
    holidayTable.addEventListener('click', async e => {
      const b = e.target.closest('button[data-del-holiday]');
      if (!b) return;
      const date = b.dataset.delHoliday;
      if (!confirm(`確定刪除 ${date} 的假日設定？`)) return;
      try {
        const res = await call('adminDeleteHoliday', {
          date,
          activeYear: state.year,
          activeMonth: state.month,
        });
        toast(`已刪除 ${date} 假日設定`, 'ok');
        applyHolidayResult(res);
      } catch (err) { toast(err.message, 'err'); }
    });
  }

  // ---------------- 定訓日期設定（管理員） ----------------
  let trainingOverridesCache = [];

  function renderTrainingMonthControls() {
    const ym = $('#trainingMonth').value;
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    const [y, m] = ym.split('-').map(Number);
    const days = new Date(y, m, 0).getDate();
    const defDay = firstWednesdayDay(y, m);
    const ov = trainingOverridesCache.find(x => x.ym === ym);
    const curDay = ov ? ov.day : (state.data && state.data.year === y && state.data.month === m && state.data.trainingDay ? Number(state.data.trainingDay) : defDay);
    const defWd = WD[new Date(y, m - 1, defDay).getDay()];
    const curWd = WD[new Date(y, m - 1, curDay).getDay()];
    const isOv = curDay !== defDay;

    $('#trainingCurrentInfo').innerHTML =
      `預設：<b>${y - 1911}年${m}月${defDay}日（${defWd}）</b> ｜ 目前設定：<b>${y - 1911}年${m}月${curDay}日（${curWd}）</b>` +
      (isOv ? ' <span class="badge-holiday">已手動異動</span>' : ' <span class="badge-makeup">預設週三</span>');

    let opts = '';
    for (let d = 1; d <= days; d++) {
      const wd = WD[new Date(y, m - 1, d).getDay()];
      const tag = d === defDay ? '（預設週三）' : '';
      opts += `<option value="${d}" ${d === curDay ? 'selected' : ''}>${m}月${d}日（${wd}）${tag}</option>`;
    }
    $('#trainingDaySelect').innerHTML = opts;
    $('#resetTrainingBtn').disabled = !isOv;
  }

  function renderTrainingTable(list) {
    trainingOverridesCache = Array.isArray(list) ? list : [];
    const tbody = $('#trainingTable tbody');
    if (!trainingOverridesCache.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="muted">目前無手動異動紀錄（各月皆為第一個星期三）</td></tr>';
      renderTrainingMonthControls();
      return;
    }
    tbody.innerHTML = trainingOverridesCache.map(item => {
      const defWd = WD[new Date(item.year, item.month - 1, item.defaultDay).getDay()];
      const newWd = WD[new Date(item.year, item.month - 1, item.day).getDay()];
      return `<tr>
        <td><b>${item.year - 1911}年${item.month}月</b></td>
        <td>${item.defaultDate}（${defWd}）</td>
        <td><span class="badge-holiday">${item.date}（${newWd}）</span></td>
        <td>
          <button type="button" class="btn btn-light btn-sm" data-edit-training="${esc(item.ym)}">修改</button>
          <button type="button" class="btn btn-danger btn-sm" data-reset-training="${esc(item.ym)}">恢復預設</button>
        </td>
      </tr>`;
    }).join('');
    renderTrainingMonthControls();
  }

  async function loadTrainingOverrides() {
    try {
      const list = await call('adminListTrainingOverrides');
      renderTrainingTable(list);
    } catch (e) { toast(e.message, 'err'); }
  }

  function applyTrainingResult(res) {
    state.monthCache.clear();
    state.trainingOverrides = {};
    if (res && Array.isArray(res.list)) {
      res.list.forEach(item => { state.trainingOverrides[item.ym] = item.day; });
      renderTrainingTable(res.list);
    }
    if (res && res.monthData) {
      applyMonthData(res.monthData);
    } else {
      loadMonth(true, { force: true });
    }
  }

  const trainingBtn = $('#trainingManageBtn');
  if (trainingBtn) {
    trainingBtn.onclick = async () => {
      $('#trainingMonth').value = `${state.year}-${pad(state.month)}`;
      $('#trainingModal').classList.remove('hidden');
      renderTrainingMonthControls();
      await loadTrainingOverrides();
    };
  }

  const trainingMonthInput = $('#trainingMonth');
  if (trainingMonthInput) {
    trainingMonthInput.addEventListener('change', renderTrainingMonthControls);
  }

  const saveTrainingForm = $('#saveTrainingForm');
  if (saveTrainingForm) {
    saveTrainingForm.addEventListener('submit', async e => {
      e.preventDefault();
      const ym = $('#trainingMonth').value;
      const day = Number($('#trainingDaySelect').value);
      if (!/^\d{4}-\d{2}$/.test(ym)) return toast('請選擇月份', 'err');
      const [year, month] = ym.split('-').map(Number);
      try {
        const res = await call('adminSaveTrainingDay', {
          year, month, day,
          activeYear: state.year,
          activeMonth: state.month,
        });
        toast(`已將 ${year - 1911}年${month}月定訓日期設為 ${month}/${day}`, 'ok');
        applyTrainingResult(res);
      } catch (err) { toast(err.message, 'err'); }
    });
  }

  const resetTrainingBtn = $('#resetTrainingBtn');
  if (resetTrainingBtn) {
    resetTrainingBtn.addEventListener('click', async () => {
      const ym = $('#trainingMonth').value;
      if (!/^\d{4}-\d{2}$/.test(ym)) return;
      const [year, month] = ym.split('-').map(Number);
      try {
        const res = await call('adminResetTrainingDay', {
          year, month,
          activeYear: state.year,
          activeMonth: state.month,
        });
        toast(`已恢復 ${year - 1911}年${month}月定訓為預設第一個星期三`, 'ok');
        applyTrainingResult(res);
      } catch (err) { toast(err.message, 'err'); }
    });
  }

  const trainingTable = $('#trainingTable');
  if (trainingTable) {
    trainingTable.addEventListener('click', async e => {
      const editBtn = e.target.closest('button[data-edit-training]');
      if (editBtn) {
        $('#trainingMonth').value = editBtn.dataset.editTraining;
        renderTrainingMonthControls();
        return;
      }
      const resetBtn = e.target.closest('button[data-reset-training]');
      if (!resetBtn) return;
      const ym = resetBtn.dataset.resetTraining;
      const [year, month] = ym.split('-').map(Number);
      if (!confirm(`確定將 ${year - 1911}年${month}月定訓恢復為第一個星期三？`)) return;
      try {
        const res = await call('adminResetTrainingDay', {
          year, month,
          activeYear: state.year,
          activeMonth: state.month,
        });
        toast(`已恢復 ${year - 1911}年${month}月定訓為預設值`, 'ok');
        applyTrainingResult(res);
      } catch (err) { toast(err.message, 'err'); }
    });
  }

  // ---------------- 啟動 ----------------
  $('#unitName').textContent = CFG.UNIT_NAME;
  if (state.session) enterApp().catch(() => logout());
  else initLogin();
})();
