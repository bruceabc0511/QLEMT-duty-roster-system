/**
 * 核心排班規則與防呆機制自動化測試（零外部相依，直接載入 apps-script/Code.gs 與 js/api.js）
 * 執行方式：node tests/rules.test.js
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const CODE_GS = fs.readFileSync(path.join(ROOT, 'apps-script', 'Code.gs'), 'utf8');
const CONFIG_JS = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
const API_JS = fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8');

function createGasEnv({ fixedNow } = {}) {
  const propsStore = new Map([['SALT', 'test-salt']]);
  const cacheStore = new Map();
  const sheets = new Map();
  const triggers = [];
  let lockAcquiredCount = 0;
  let lockHeld = false;
  let uuidSeq = 1;

  function makeSheet(name, initialRows = []) {
    const grid = initialRows.map(r => r.slice());
    let bgHistory = [];
    let borderCalls = 0;
    const sheetObj = {
      _name: name,
      _grid: grid,
      _bgHistory: bgHistory,
      get _borderCalls() { return borderCalls; },
      getName: () => name,
      getSheetId: () => 100 + sheets.size,
      getLastRow: () => grid.length,
      getLastColumn: () => grid.reduce((m, r) => Math.max(m, r.length), 0),
      getMaxRows: () => Math.max(grid.length, 40),
      getMaxColumns: () => 20,
      insertRowsAfter: () => {},
      insertColumnsAfter: () => {},
      setFrozenRows: () => {},
      autoResizeColumns: () => {},
      setRowHeight: () => {},
      setColumnWidth: () => {},
      setColumnWidths: () => {},
      clear: () => { grid.length = 0; bgHistory.length = 0; },
      deleteRow: (row) => { grid.splice(row - 1, 1); },
      appendRow: (arr) => { grid.push(arr.slice()); },
      getRange(r, c, nr = 1, nc = 1) {
        const range = {
          getValues() {
            const out = [];
            for (let i = 0; i < nr; i++) {
              const row = grid[r - 1 + i] || [];
              const line = [];
              for (let j = 0; j < nc; j++) line.push(row[c - 1 + j] ?? '');
              out.push(line);
            }
            return out;
          },
          setValues(vals) {
            for (let i = 0; i < vals.length; i++) {
              while (grid.length < r - 1 + i + 1) grid.push([]);
              const row = grid[r - 1 + i];
              for (let j = 0; j < vals[i].length; j++) row[c - 1 + j] = vals[i][j];
            }
            return range;
          },
          setValue(v) { return range.setValues([[v]]); },
          setBackgrounds(bgs) { bgHistory.push({ r, c, bgs }); return range; },
          setBackground: () => range,
          setFontWeights: () => range,
          setFontWeight: () => range,
          setFontColors: () => range,
          setFontColor: () => range,
          setFontSize: () => range,
          setHorizontalAlignment: () => range,
          setVerticalAlignment: () => range,
          setWrap: () => range,
          setNumberFormat: () => range,
          clearContent: () => range,
          breakApart: () => range,
          merge: () => range,
          setBorder: () => { borderCalls++; return range; },
        };
        return range;
      },
    };
    sheets.set(name, sheetObj);
    return sheetObj;
  }

  const RealDate = Date;
  let currentNowMs = fixedNow ? RealDate.parse(fixedNow) : RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNowMs);
      else super(...args);
    }
    static now() { return currentNowMs; }
  }

  function formatTaipei(d, fmt) {
    const t = new RealDate(d.getTime() + 8 * 3600 * 1000);
    const pad = n => String(n).padStart(2, '0');
    const Y = t.getUTCFullYear(), M = pad(t.getUTCMonth() + 1), D = pad(t.getUTCDate());
    const H = pad(t.getUTCHours()), m = pad(t.getUTCMinutes()), s = pad(t.getUTCSeconds());
    if (fmt === 'yyyy-MM-dd') return `${Y}-${M}-${D}`;
    if (fmt === 'yyyy-MM-dd-HH') return `${Y}-${M}-${D}-${H}`;
    if (fmt === 'yyyy-MM-dd HH:mm:ss') return `${Y}-${M}-${D} ${H}:${m}:${s}`;
    if (fmt === "yyyy-MM-dd'T'HH:mm:ss'+08:00'") return `${Y}-${M}-${D}T${H}:${m}:${s}+08:00`;
    throw new Error('Unsupported format in test mock: ' + fmt);
  }

  const ss = {
    getId: () => 'ss-test',
    getUrl: () => 'https://docs.google.com/spreadsheets/d/ss-test',
    getSheetByName: (n) => sheets.get(n) || null,
    insertSheet: (n) => {
      if (sheets.has(n)) throw new Error('A sheet with the name ' + n + ' already exists');
      return makeSheet(n);
    },
    getSheets: () => Array.from(sheets.values()),
  };

  const sandbox = {
    Date: FakeDate,
    console,
    Logger: { log: () => {} },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      flush: () => {},
      BorderStyle: { SOLID: 'SOLID' },
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (propsStore.has(k) ? propsStore.get(k) : null),
        setProperty: (k, v) => propsStore.set(k, String(v)),
      }),
    },
    CacheService: {
      getScriptCache: () => ({
        get: k => (cacheStore.has(k) ? cacheStore.get(k) : null),
        put: (k, v) => cacheStore.set(k, String(v)),
        remove: k => cacheStore.delete(k),
      }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { lockAcquiredCount++; lockHeld = true; return true; },
        releaseLock: () => { lockHeld = false; },
      }),
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: t => {
        const idx = triggers.indexOf(t);
        if (idx !== -1) triggers.splice(idx, 1);
      },
      newTrigger: fnName => {
        const cfg = { fnName, hour: null };
        const builder = {
          timeBased: () => builder,
          everyDays: () => builder,
          onMonthDay: () => builder,
          atHour: h => { cfg.hour = h; return builder; },
          at: () => builder,
          create: () => triggers.push({ getHandlerFunction: () => cfg.fnName, hour: cfg.hour }),
        };
        return builder;
      },
    },
    Utilities: {
      getUuid: () => 'uuid-' + (uuidSeq++),
      formatDate: (d, _tz, fmt) => formatTaipei(d, fmt),
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (_alg, str) => Array.from(crypto.createHash('sha256').update(str, 'utf8').digest()),
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: s => ({ setMimeType: () => s }),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    CODE_GS + '\n;this.__EXPORTS = { MEMBER_HEADERS, SHIFT_HEADERS, HOLIDAY_HEADERS, ROUTES, COLOR };',
    sandbox
  );
  Object.assign(sandbox, sandbox.__EXPORTS);

  return {
    ctx: sandbox,
    propsStore,
    cacheStore,
    sheets,
    triggers,
    makeSheet,
    getLockCount: () => lockAcquiredCount,
    isLockHeld: () => lockHeld,
    setNow: iso => { currentNowMs = RealDate.parse(iso); },
  };
}

function seedMembersAndShifts(env, members) {
  const { ctx, makeSheet } = env;
  const rows = [ctx.MEMBER_HEADERS];
  members.forEach(m => {
    rows.push([m.name, ctx.hashPin_(m.name, m.pin), m.role || 'member', m.active === false ? '停用' : '啟用', m.mustChange ? 'Y' : 'N', '2026-01-01']);
  });
  makeSheet('人員清單', rows);
  makeSheet('排班紀錄', [ctx.SHIFT_HEADERS]);
  makeSheet('假日設定', [ctx.HOLIDAY_HEADERS]);
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS:', name);
  } catch (err) {
    console.error('FAIL:', name);
    throw err;
  }
}

(async () => {
  // 1. 強制改 PIN 檢查（必須擋掉所有一般 API，只放行 changePin）
  await test('Item 1: mustChange=true blocks getMonth/addShifts until changePin succeeds', () => {
    const env = createGasEnv({ fixedNow: '2026-12-16T10:00:00+08:00' });
    seedMembersAndShifts(env, [{ name: '王小明', pin: '0000', mustChange: true }]);
    const login = env.ctx.apiLogin({ name: '王小明', pin: '0000' });
    assert.strictEqual(login.mustChangePin, true);

    assert.throws(() => env.ctx.apiGetMonth({ token: login.token, year: 2026, month: 12 }), /MUST_CHANGE_PIN/);
    assert.throws(() => env.ctx.apiChangePin({ token: login.token, oldPin: '0000', newPin: '0000' }), /請勿使用預設 PIN 碼/);

    assert.strictEqual(env.ctx.apiChangePin({ token: login.token, oldPin: '0000', newPin: '1234' }), true);
    const month = env.ctx.apiGetMonth({ token: login.token, year: 2026, month: 12 });
    assert.strictEqual(month.year, 2026);
    assert.match(month.serverTime, /\+08:00$/);
  });

  // 2. 月表完整重建時星期標題列左上角底色正確（不再全白）
  await test('Item 2: renderMonthSheet_ sets weekday header background on both merged cells', () => {
    const env = createGasEnv({ fixedNow: '2026-12-16T10:00:00+08:00' });
    seedMembersAndShifts(env, [{ name: '王小明', pin: '1234' }]);
    const sh = env.ctx.renderMonthSheet_(2026, 12, { forceFull: true });
    const fullBg = sh._bgHistory[0].bgs;
    for (let d = 0; d < 7; d++) {
      const c = 1 + d * 2;
      const expected = (d === 0 || d === 6) ? '#F4CCCC' : '#CFE2F3';
      assert.strictEqual(fullBg[1][c], expected, `col ${c} should have header color`);
      assert.strictEqual(fullBg[1][c + 1], expected, `col ${c + 1} should have header color`);
    }
  });

  // 3. 20 號 19:59 vs 20:00 開放規則與跨年月份（12 月開 1 月）
  await test('Item 3 & rules: checkEditable_ enforces 20th 20:00 Taiwan time across year boundary', () => {
    const env = createGasEnv({ fixedNow: '2026-12-20T19:59:59+08:00' });
    assert.throws(() => env.ctx.checkEditable_('2027-01-05', false), /將於本月 20 日 20:00/);
    assert.throws(() => env.ctx.checkEditable_('2026-12-19', false), /已過去的日期/);
    // 管理員不受限
    assert.doesNotThrow(() => env.ctx.checkEditable_('2027-01-05', true));
    assert.doesNotThrow(() => env.ctx.checkEditable_('2026-12-19', true));

    // 到達 20:00:00 立即開放次月，但下下月仍鎖
    env.setNow('2026-12-20T20:00:00+08:00');
    assert.doesNotThrow(() => env.ctx.checkEditable_('2027-01-05', false));
    assert.throws(() => env.ctx.checkEditable_('2027-02-01', false), /尚未開放/);
  });

  // 4. 自動建表改為 19 點觸發且上鎖建立次月工作表
  await test('Item 4: setupAutoOpenTrigger_ schedules at 19:00 and dailyAutoOpenCheck_ uses lock', () => {
    const env = createGasEnv({ fixedNow: '2026-12-20T19:05:00+08:00' });
    seedMembersAndShifts(env, [{ name: '王小明', pin: '1234' }]);
    env.ctx.setupAutoOpenTrigger_();
    assert.strictEqual(env.triggers.length, 1);
    assert.strictEqual(env.triggers[0].hour, 19);

    const beforeLocks = env.getLockCount();
    env.ctx.dailyAutoOpenCheck_();
    assert.ok(env.getLockCount() > beforeLocks, 'dailyAutoOpenCheck_ must acquire script lock');
    assert.ok(env.sheets.has('116年1月'), 'next month sheet should be pre-created before 20:00');
  });

  // 5. 二車鎖定移除 -00 虛擬標記，且相容舊資料與驗證同月日期
  await test('Item 5: Tier 2 lock defaults to all locked without -00 marker and strips legacy -00', () => {
    const env = createGasEnv({ fixedNow: '2026-12-16T10:00:00+08:00' });
    seedMembersAndShifts(env, [{ name: '管理員', pin: '9999', role: 'admin' }]);
    const admin = env.ctx.apiLogin({ name: '管理員', pin: '9999' });

    const defLocked = env.ctx.getLockedT2Dates_(2026, 12);
    assert.strictEqual(defLocked.length, 31);
    assert.ok(!defLocked.includes('2026-12-00'));

    // 模擬舊版資料（含 -00 或不含 -00）
    env.propsStore.set('T2_LOCK_2026-11', JSON.stringify(['2026-11-00', '2026-11-05']));
    assert.deepStrictEqual(Array.from(env.ctx.getLockedT2Dates_(2026, 11)), ['2026-11-05']);

    // 解鎖單日不應該補回 -00
    const res = env.ctx.apiSetTier2Lock({ token: admin.token, dates: ['2026-12-20'], locked: false });
    assert.strictEqual(res.lockedT2Dates.length, 30);
    assert.ok(!res.lockedT2Dates.includes('2026-12-20'));
    assert.ok(!res.lockedT2Dates.includes('2026-12-00'));

    // 拒絕跨月混填
    assert.throws(
      () => env.ctx.apiSetTier2Lock({ token: admin.token, dates: ['2026-12-31', '2027-01-01'], locked: false }),
      /僅限同一月份/
    );
  });

  // 6. 排班驗證：一車優先於二車、同人同時段衝突、同車別先到先得
  await test('Item 6 & rules: validateShift_ enforces T1-before-T2, overlap, and same-person conflicts', () => {
    const env = createGasEnv({ fixedNow: '2026-12-16T10:00:00+08:00' });
    env.propsStore.set('T2_LOCK_2026-12', JSON.stringify([])); // 全月開放二車

    // 一車尚未排班不可先排二車
    assert.throws(
      () => env.ctx.validateShift_([], { date: '2026-12-20', tier: 2, start: 8, name: '甲', isAdmin: false }),
      /尚未有任何排班/
    );

    const existing = [{ id: 's1', date: '2026-12-20', tier: 1, start: 8, end: 12, name: '甲' }];
    // 同人不可同時排一車與二車
    assert.throws(
      () => env.ctx.validateShift_(existing, { date: '2026-12-20', tier: 2, start: 8, name: '甲', isAdmin: false }),
      /同一時間已登記另一車/
    );
    // 同車同時段不可重複搶班
    assert.throws(
      () => env.ctx.validateShift_(existing, { date: '2026-12-20', tier: 1, start: 8, name: '乙', isAdmin: false }),
      /搶先登記/
    );
    // 不同人可排二車同班別
    assert.doesNotThrow(
      () => env.ctx.validateShift_(existing, { date: '2026-12-20', tier: 2, start: 8, name: '乙', isAdmin: false })
    );
  });

  // 7. 快取版本號存在 PropertiesService，不受 CacheService 清空影響
  await test('Item 7: member/holiday versions persist in PropertiesService across cache eviction', () => {
    const env = createGasEnv({ fixedNow: '2026-12-16T10:00:00+08:00' });
    const v1 = env.ctx.getMembersVer_();
    env.cacheStore.clear(); // 模擬 5 分鐘 Cache 過期
    assert.strictEqual(env.ctx.getMembersVer_(), v1);

    env.ctx.invalidateMembersCache_(true);
    assert.notStrictEqual(env.ctx.getMembersVer_(), v1);
  });

  // 8. 登入失敗 5 次即鎖定（上鎖保護）且登入成功重設
  await test('Item 8: apiLogin locks out after 5 wrong PINs under lock', () => {
    const env = createGasEnv({ fixedNow: '2026-12-16T10:00:00+08:00' });
    seedMembersAndShifts(env, [{ name: '王小明', pin: '1234' }]);
    const beforeLocks = env.getLockCount();
    for (let i = 0; i < 5; i++) {
      assert.throws(() => env.ctx.apiLogin({ name: '王小明', pin: '9999' }), /姓名或 PIN 碼錯誤/);
    }
    assert.strictEqual(env.getLockCount() - beforeLocks, 5);
    assert.throws(() => env.ctx.apiLogin({ name: '王小明', pin: '1234' }), /登入失敗次數過多/);
  });

  // 10 & 12. RemoteApi 處理非 JSON / HTTP 錯誤與未設定 API_URL，且無 LocalApi
  await test('Item 10 & 12: RemoteApi handles HTTP 503 and HTML responses cleanly without LocalApi', async () => {
    const makeApi = (url, fetchImpl) => {
      const box = { window: {}, fetch: fetchImpl };
      vm.createContext(box);
      vm.runInContext(CONFIG_JS, box);
      box.window.APP_CONFIG.API_URL = url;
      vm.runInContext(API_JS, box);
      return box.window.API;
    };

    const apiNoUrl = makeApi('', () => { throw new Error('should not fetch'); });
    await assert.rejects(() => apiNoUrl.call('members'), /尚未設定系統連線網址/);

    const api503 = makeApi('https://example.com/exec', async () => ({ ok: false, status: 503 }));
    await assert.rejects(() => api503.call('members'), /HTTP 503/);

    const apiHtml = makeApi('https://example.com/exec', async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    }));
    await assert.rejects(() => apiHtml.call('members'), /回應格式異常/);
  });

  // 13 & 14. 確認 addShift 與死函式已從 Code.gs 移除
  await test('Item 13 & 14: dead route addShift and unused helpers are removed', () => {
    const env = createGasEnv();
    assert.strictEqual(env.ctx.ROUTES.addShift, undefined);
    assert.strictEqual(typeof env.ctx.apiAddShift, 'undefined');
    assert.strictEqual(typeof env.ctx.getShiftByRow_, 'undefined');
    assert.strictEqual(env.ctx.COLOR.na, undefined);
  });

  // 登記時間註記格式 (MMDD,HH:MM:SS) 與本人/管理員顏色區分
  await test('Timestamp note: formats (MMDD,HH:MM:SS) for all shifts with black/purple distinction', () => {
    const env = createGasEnv({ fixedNow: '2026-12-24T18:01:02+08:00' });
    seedMembersAndShifts(env, [
      { name: '管理員', pin: '9999', role: 'admin' },
      { name: '王小明', pin: '1234', role: 'member' },
      { name: '陳小華', pin: '5678', role: 'member' },
    ]);
    const user = env.ctx.apiLogin({ name: '王小明', pin: '1234' });
    const admin = env.ctx.apiLogin({ name: '管理員', pin: '9999' });

    const selfRes = env.ctx.apiAddShifts({ token: user.token, date: '2026-12-25', items: [{ tier: 1, start: 8 }] });
    assert.strictEqual(selfRes.added[0].createdAt, '2026-12-24 18:01:02');
    assert.strictEqual(selfRes.added[0].adminNote, '');

    env.setNow('2026-12-24T18:05:09+08:00');
    const admRes = env.ctx.apiAddShifts({
      token: admin.token, date: '2026-12-25', items: [{ tier: 1, start: 12 }], targetName: '陳小華',
    });
    assert.strictEqual(admRes.added[0].createdAt, '2026-12-24 18:05:09');
    assert.strictEqual(admRes.added[0].adminNote, '管理員異動');

    const mini = env.ctx.buildDayMiniGrid_(
      [selfRes.added[0], admRes.added[0]],
      true,
      3
    );
    assert.strictEqual(mini.vals[0][0], '王小明\n1224,18:01:02');
    assert.strictEqual(mini.colors[0][0], '#000000');
    assert.strictEqual(mini.vals[1][0], '陳小華\n1224,18:05:09');
    assert.strictEqual(mini.colors[1][0], '#7b1fa2');

    // 本人修改自己的班會更新登記時間並恢復為本人樣式
    env.setNow('2026-12-24T19:00:00+08:00');
    const updSelf = env.ctx.apiUpdateShift({ token: user.token, id: selfRes.added[0].id, tier: 1, start: 16 });
    assert.strictEqual(updSelf.createdAt, '2026-12-24 19:00:00');
    assert.strictEqual(updSelf.adminNote, '');
  });

  console.log(`\nAll ${passed} tests passed!`);
})();
