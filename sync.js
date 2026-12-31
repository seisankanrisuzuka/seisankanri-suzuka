/* =====================================================================
   sync.js  生産管理システム（Firebase本番接続・無料枠最優先版）
   役割：①Firebase Authentication認証 & 社員照合
        ②タブ別権限判定 (Policy: 2ロール・15業務タブ)
        ③同時編集・競合防止 (バージョン厳格照合・自動マージ禁止・強制上書き禁止)
        ④タブ別リアルタイム同期 (無料枠優先・開いているタブのみ購読)
        ⑤不要データ・履歴整理 (操作履歴の自動記録停止・削除済みゴミ箱/古い修正履歴の一括整理)
        ⑥完了案件の60日経過後削除 (管理者専用・事前バックアップ対応)
        ⑦手動バックアップ・復元 (週1回・読取節約版)
   Firebase SDK: v13.2.0 (統一)
   ===================================================================== */
(function(){
'use strict';
const CFG = window.APP_CONFIG || {};

// Firebase設定の検証（モックモード禁止）
const HAS_FS = !!(CFG.firebase && CFG.firebase.apiKey && CFG.firebase.projectId);
if (!HAS_FS || CFG.mode !== 'firestore') {
  console.error('Firebase本番設定が無効です。public/firebase-config.js を確認してください。');
}

window.SYNC_ON = true;

/* ---------- 共通ユーティリティ ---------- */
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
function canonicalJson(v){
  if(v === undefined) return undefined;
  if(v === null || typeof v !== 'object') return JSON.stringify(v);
  if(Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(v).filter(k => v[k] !== undefined && k !== '_rowId' && k !== '_selected').sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
}
const eq = (a, b) => canonicalJson(a) === canonicalJson(b);
const TS = { __ts: true };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isSafeDocId = id => typeof id === 'string' && id.length > 0 && id.length <= 200 && !id.includes('/') && id !== '.' && id !== '..' && id !== '__proto__' && id !== 'constructor' && id !== 'prototype';
const isUnsafeKey = k => k === '__proto__' || k === 'constructor' || k === 'prototype';
function getPath(o, p){ let t = o; for(const k of p){ if(isUnsafeKey(k) || t == null) return undefined; t = t[k]; } return t; }

/* 差分判定 */
function diff(base, cur, skip, path = [], ops = []){
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(cur || {})]);
  for(const k of keys){
    if(isUnsafeKey(k)) continue;
    const p = [...path, k]; if(skip && skip(p)) continue;
    const b = base ? base[k] : undefined, c = cur ? cur[k] : undefined;
    if(c === undefined){ if(b !== undefined) ops.push({ p, del: true }); continue; }
    if(isObj(b) && isObj(c)) diff(b, c, skip, p, ops);
    else if(!eq(b, c)) ops.push({ p, v: clone(c) });
  }
  return ops;
}
function applyOps(doc, ops){
  const d = clone(doc) || {};
  for(const o of ops){
    if(!o || !Array.isArray(o.p) || !o.p.length || o.p.some(isUnsafeKey)) continue;
    let t = d;
    for(let i = 0; i < o.p.length - 1; i++){ if(!isObj(t[o.p[i]])) t[o.p[i]] = {}; t = t[o.p[i]]; }
    const k = o.p[o.p.length - 1];
    if(o.del) delete t[k]; else t[k] = clone(o.v);
  }
  return d;
}
const topFields = ops => [...new Set(ops.map(o => o.p[0]))];
function chain(map, name, fn){
  const prev = map[name] || Promise.resolve();
  const next = prev.catch(() => null).then(fn);
  map[name] = next;
  return next;
}

/* ---------- 16業務タブと権限（2ロール構成：管理者 admin / 一般社員 staff） ---------- */
const ALL_BUSINESS_TABS = [
  { id: 'dashboard', label: '全体状況' },
  { id: 'register', label: 'リスト登録' },
  { id: 'production', label: '工程管理' },
  { id: 'stage-cut', label: '切断工程' },
  { id: 'stage-bandsaw', label: 'バンドソー工程' },
  { id: 'stage-kiri', label: 'キリ穴工程' },
  { id: 'stage-shot', label: 'ショット工程' },
  { id: 'stage-bevel', label: '開先工程' },
  { id: 'stage-bend', label: '曲げ工程' },
  { id: 'loading', label: '積み込み' },
  { id: 'unloading', label: '荷下ろし' },
  { id: 'delivery', label: '配達表' },
  { id: 'delivery-search', label: '配達検索' },
  { id: 'plan', label: '生産計画' },
  { id: 'report', label: '実績集計' },
  { id: 'settings', label: 'データ管理' }
];
const STAGE_TABS = ['stage-cut', 'stage-bandsaw', 'stage-kiri', 'stage-shot', 'stage-bevel', 'stage-bend'];
const PROC_TAB = { '切断': 'stage-cut', 'バンドソー': 'stage-bandsaw', 'キリ': 'stage-kiri', 'ショット': 'stage-shot', '開先': 'stage-bevel', '曲げ': 'stage-bend' };
const TAB_IDS = ALL_BUSINESS_TABS.map(t => t.id);

const FIELD_GROUP = {};
['serial','site','loadSite','processSites','sourceFile','due','dueStart','dueEnd','deliveryMethod','cutMethod','fullyOutsourced','job','customer','destination','processes','rows','processOrder','holeCount','holeDiameters','createdAt','createdByName','delivered'].forEach(k => FIELD_GROUP[k] = 'info');
FIELD_GROUP.deliveryNote = 'note';
['processStatus','processDates','processDoneDates','processCompleted','processCompletedBy','processStarted','processNotes'].forEach(k => FIELD_GROUP[k] = 'progress');
['piles','pileItems','loads','pileCount','pileMap'].forEach(k => FIELD_GROUP[k] = 'piles');
FIELD_GROUP.deliveryInfo = 'delivery';
const DERIVED = ['isOpen','closedDay'], STAMP = ['version','updatedAt','updatedBy','createdBy'], DELF = ['deleted','deletedAt','deletedBy'];
const ALL_LIST_FIELDS = [...Object.keys(FIELD_GROUP), ...DERIVED, ...STAMP, ...DELF];

const Policy = {
  active: s => !!s && s.active === true,
  admin: s => Policy.active(s) && s.role === 'admin',
  // 画面の閲覧・編集許可（管理者は全タブ、一般社員は許可タブのみ）
  hasTab: (s, tab) => Policy.active(s) && (s.role === 'admin' || (s.allowedTabs || []).includes(tab)),
  canAccessAny: (s, tabs) => Policy.active(s) && (s.role === 'admin' || tabs.some(t => (s.allowedTabs || []).includes(t))),
  view: (s, tabs) => Policy.canAccessAny(s, tabs),
  edit: (s, tabs) => Policy.canAccessAny(s, tabs),
  canDeleteList: s => Policy.admin(s) || (Policy.hasTab(s, 'register') && s.actions && s.actions.deleteList === true),

  /* 書き込み判定。拒否時は理由文、許可時は null */
  check(s, col, id, kind, changed) {
    if (!Policy.active(s)) return 'アカウントが無効です。管理者に連絡してください。';
    if (Policy.admin(s)) return null;

    if (col === 'lists') {
      if (kind === 'create') {
        return Policy.hasTab(s, 'register') ? null : 'リスト登録の権限がありません（「リスト登録」タブの許可が必要です）';
      }
      if (kind === 'delete') {
        return Policy.admin(s) ? null : '完全削除は管理者のみ実行できます';
      }
      for (const f of changed) {
        if (STAMP.includes(f) || DERIVED.includes(f)) continue;
        if (DELF.includes(f)) {
          return Policy.canDeleteList(s) ? null : 'リストの削除権限がありません';
        }
        if (FIELD_GROUP[f] === 'info') {
          if (!Policy.hasTab(s, 'register')) return `「${f}」の変更には「リスト登録」タブの許可が必要です`;
        } else if (FIELD_GROUP[f] === 'note') {
          if (!Policy.hasTab(s, 'register') && !Policy.hasTab(s, 'delivery')) return `備考の変更には「リスト登録」または「配達表」の許可が必要です`;
        } else if (FIELD_GROUP[f] === 'progress') {
          const hasProg = Policy.hasTab(s, 'production') || STAGE_TABS.some(t => Policy.hasTab(s, t));
          if (!hasProg) return `工程進捗の変更権限がありません`;
        } else if (FIELD_GROUP[f] === 'piles') {
          const hasPile = Policy.hasTab(s, 'production') || Policy.hasTab(s, 'loading') || Policy.hasTab(s, 'unloading') || STAGE_TABS.some(t => Policy.hasTab(s, t));
          if (!hasPile) return `積込・荷下ろし・山割当の変更権限がありません`;
        } else if (FIELD_GROUP[f] === 'delivery') {
          if (!Policy.hasTab(s, 'delivery')) return `納品情報の変更には「配達表」タブの許可が必要です`;
        }
      }
      return null;
    }
    if (col === 'events') {
      if (kind === 'delete') return Policy.admin(s) ? null : '完全削除は管理者のみ実行できます';
      return Policy.hasTab(s, 'delivery') ? null : '配達表の編集権限がありません（「配達表」タブの許可が必要です）';
    }
    if (col === 'boards') {
      const tab = String(id).split('__')[0];
      return Policy.hasTab(s, tab) ? null : `このメモの編集権限がありません（「${tab}」タブの許可が必要です）`;
    }
    if (col === 'settings') {
      return Policy.hasTab(s, 'plan') ? null : '生産計画の編集権限がありません（「生産計画」タブの許可が必要です）';
    }
    if (col === 'counters') {
      return Policy.hasTab(s, 'register') ? null : '工程番号採番の権限がありません';
    }
    if (col === 'auditLogs') {
      return kind === 'create' ? null : (kind === 'delete' && Policy.admin(s) ? null : '操作履歴の改ざんはできません');
    }
    if (col === 'listEditLogs') {
      if (kind === 'create') return (Policy.admin(s) || Policy.hasTab(s, 'register')) ? null : '修正履歴の記録権限がありません';
      return (kind === 'delete' && Policy.admin(s)) ? null : '修正履歴の改ざんはできません';
    }
    return '管理者のみ操作できます';
  }
};

/* ====================================================================
   Firebase Firestore アダプタ（SDK v13.2.0）
   ==================================================================== */
async function makeFirestore(){
  const SDK_VER = CFG.sdkVersion || '13.2.0';
  const [appMod, authMod, fsMod] = await Promise.all([
    import(`https://www.gstatic.com/firebasejs/${SDK_VER}/firebase-app.js`),
    import(`https://www.gstatic.com/firebasejs/${SDK_VER}/firebase-auth.js`),
    import(`https://www.gstatic.com/firebasejs/${SDK_VER}/firebase-firestore.js`)
  ]);

  const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(CFG.firebase);
  const inIframe = (() => { try { return window.self !== window.top; } catch (e) { return true; } })();
  let auth;
  try {
    if (inIframe && typeof authMod.initializeAuth === 'function') {
      const pers = [authMod.browserSessionPersistence, authMod.inMemoryPersistence].filter(Boolean);
      auth = authMod.initializeAuth(app, pers.length ? { persistence: pers } : {});
    } else {
      auth = authMod.getAuth(app);
    }
  } catch (e) {
    auth = authMod.getAuth(app);
  }
  let db;
  try {
    if ((CFG.persistentCache === false || inIframe) && typeof fsMod.initializeFirestore === 'function' && typeof fsMod.memoryLocalCache === 'function') {
      db = fsMod.initializeFirestore(app, { localCache: fsMod.memoryLocalCache() });
    } else if (CFG.persistentCache !== false && typeof fsMod.initializeFirestore === 'function' && typeof fsMod.persistentLocalCache === 'function') {
      const localCache = typeof fsMod.persistentMultipleTabManager === 'function'
        ? fsMod.persistentLocalCache({ tabManager: fsMod.persistentMultipleTabManager() })
        : fsMod.persistentLocalCache();
      db = fsMod.initializeFirestore(app, { localCache });
    } else {
      db = fsMod.getFirestore(app);
    }
  } catch (e) {
    console.warn('Firestore cache initialization fallback:', e);
    try {
      db = (typeof fsMod.initializeFirestore === 'function' && typeof fsMod.memoryLocalCache === 'function')
        ? fsMod.initializeFirestore(app, { localCache: fsMod.memoryLocalCache() })
        : fsMod.getFirestore(app);
    } catch (e2) {
      db = fsMod.getFirestore(app);
    }
  }

  const toFsVal = v => (v && v.__ts) ? fsMod.serverTimestamp() : v;
  const fromFsDoc = d => {
    if (!d.exists()) return null;
    const v = d.data();
    for (const k of Object.keys(v)) {
      if (v[k] && typeof v[k].toDate === 'function') v[k] = v[k].toDate().toISOString();
    }
    return v;
  };

  return {
    kind: 'firestore',
    auth: {
      onChange: fn => authMod.onAuthStateChanged(auth, fn),
      signIn: async (email, pw) => {
        try {
          return await authMod.signInWithEmailAndPassword(auth, email, pw);
        } catch (err) {
          const code = String((err && err.code) || '');
          const isStorageErr = code === 'auth/web-storage-unsupported'
            || /indexeddb|storage|cookie|security/i.test(String((err && err.message) || err));
          if (isStorageErr && typeof authMod.setPersistence === 'function' && authMod.inMemoryPersistence) {
            await authMod.setPersistence(auth, authMod.inMemoryPersistence);
            return await authMod.signInWithEmailAndPassword(auth, email, pw);
          }
          throw err;
        }
      },
      signOut: () => authMod.signOut(auth),
      changePassword: pw => authMod.updatePassword(auth.currentUser, pw)
    },
    clearCache: async () => {
      try { if (typeof fsMod.terminate === 'function') await fsMod.terminate(db); } catch (e) { console.warn('Firestore terminate skipped:', e); }
      try { if (typeof fsMod.clearIndexedDbPersistence === 'function') await fsMod.clearIndexedDbPersistence(db); } catch (e) { console.warn('IndexedDB cache clear skipped:', e); }
      try { if (typeof appMod.deleteApp === 'function') await appMod.deleteApp(app); } catch (e) { console.warn('Firebase deleteApp skipped:', e); }
    },
    docGet: async (col, id) => fromFsDoc(await fsMod.getDoc(fsMod.doc(db, col, id))),
    colGet: async (col, f, opts) => {
      const cr = fsMod.collection(db, col);
      const parts = [];
      if (Array.isArray(f)) f.forEach(x => parts.push(fsMod.where(x.field, x.op, x.value)));
      else if (f) parts.push(fsMod.where(f.field, f.op, f.value));
      if (opts && opts.orderBy) parts.push(fsMod.orderBy(opts.orderBy.field, opts.orderBy.dir || 'asc'));
      if (opts && opts.startAfter) parts.push(fsMod.startAfter(opts.startAfter));
      if (opts && opts.limit) parts.push(fsMod.limit(opts.limit));
      const q = parts.length ? fsMod.query(cr, ...parts) : cr;
      const snap = await fsMod.getDocs(q);
      return snap.docs.map(d => ({ id: d.id, data: fromFsDoc(d), _snap: d }));
    },
    docWatch: (col, id, onNext, onErr) => fsMod.onSnapshot(fsMod.doc(db, col, id), d => onNext(fromFsDoc(d)), onErr),
    colWatch: (col, f, onNext, onErr) => {
      const cr = fsMod.collection(db, col);
      const q = f ? fsMod.query(cr, fsMod.where(f.field, f.op, f.value)) : cr;
      return fsMod.onSnapshot(q, s => onNext(s.docs.map(d => ({ id: d.id, data: fromFsDoc(d) }))), onErr);
    },
    docDelete: async (col, id) => fsMod.deleteDoc(fsMod.doc(db, col, id)),
    runTx: fn => fsMod.runTransaction(db, async tx => {
      return fn({
        get: async (col, id) => fromFsDoc(await tx.get(fsMod.doc(db, col, id))),
        set: (col, id, val) => {
          const v = clone(val);
          Object.keys(v).forEach(k => { v[k] = toFsVal(v[k]); });
          tx.set(fsMod.doc(db, col, id), v);
        },
        update: (col, id, ops) => {
          const map = {};
          ops.forEach(o => { map[o.p.join('.')] = o.del ? fsMod.deleteField() : toFsVal(o.v); });
          tx.update(fsMod.doc(db, col, id), map);
        },
        delete: (col, id) => tx.delete(fsMod.doc(db, col, id))
      });
    })
  };
}

/* ====================================================================
   状態管理・変換ロジック
   ==================================================================== */
let STAFF_CACHE = [];
const STAFF_OPEN_UIDS = new Set();

const S = {
  store: null, uid: null, staff: null,
  B: null, started: false,
  base: { lists: new Map(), events: new Map(), boards: new Map(), settings: null, info: new Map() },
  raw: new Map(),
  pendingCreate: new Set(),
  activeTab: 'dashboard',
  tabUnsubs: [],       // 後方互換用
  tabSubs: new Map(),  // タブ別の購読解除関数マップ（セッション中は維持して往復再読込を防ぐ）
  listUnsubs: [],      // リスト購読解除関数リスト
  staffUnsub: null,
  authUnsub: null,
  qres: {},
  q: { lists: null, delivery: null, settings: null },
  enableAudit: false,  // 操作履歴は参照画面がないため記録停止（無料枠・読取回数節約）
  dayTimer: null, day: null, changingPw: false,
  reportClosedLists: new Map(),
  reportClosedBases: new Map(),
  reportLoadedSince: null,
  reportSummaries: new Map(),
  reportSummaryFetched: new Set(),
  reportMetaFetched: false,
  reportSummarizedUpTo: '',
  reportLoading: false,
  reportRulesWarn: false,
  unloadClosedLists: new Map(),
  unloadCursor: null,
  unloadHasMore: false,
  unloadLoading: false,
  unloadLoadedMode: null,
  searchEvents: new Map(),
  searchEventsSince: null,
  listEditLogs: new Map(),
  listEditLogsSince: null,
  listEditLogsRulesWarn: false
};

const idToEmail = id => id.includes('@') ? id : `${id}@${CFG.idDomain || 'seisankanri-suzuka-aa08c.firebaseapp.com'}`;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const toast = (m, kind) => {
  let b = document.getElementById('syncToast');
  if(!b){ b = document.createElement('div'); b.id = 'syncToast'; document.body.appendChild(b); }
  const el = document.createElement('div'); el.className = 'sync-toast ' + (kind || ''); el.textContent = m;
  b.appendChild(el); setTimeout(() => { el.remove(); }, kind === 'err' ? 6000 : 3500);
};

/* 画面の List オブジェクト ↔ Firestore ドキュメント */
function listToDoc(l){
  const d = {};
  ALL_LIST_FIELDS.forEach(k => { if(l[k] !== undefined) d[k] = clone(l[k]); });
  d.piles = (l.piles !== undefined && l.piles !== null && l.piles !== '') ? Number(l.piles) : null;
  d.pileItems = Array.isArray(l.pileItems) ? clone(l.pileItems) : [];
  d.loads = Array.isArray(l.loads) ? clone(l.loads) : [];
  const procs = Array.isArray(l.processes) ? l.processes : [];
  const procsDone = procs.length > 0 && procs.every(p => {
    const st = l.processStatus && l.processStatus[p];
    return st ? st === 'done' : !!(l.processCompleted && l.processCompleted[p]);
  });
  const loadDay = (S.B && S.B.loadCompleteDay) ? S.B.loadCompleteDay(l) : null;
  const doneMaxDay = (l.processDoneDates && Object.values(l.processDoneDates).filter(Boolean).sort().pop()) || '';
  const directShip = l.deliveryMethod === '外注先から直送';
  const directEnd = l.dueEnd || l.dueStart || l.due || '';
  const directExpired = directShip && !!directEnd && directEnd < today();
  d.isOpen = !(l.delivered === true || (loadDay !== null && (procs.length === 0 || procsDone)) || directExpired);
  d.closedDay = d.isOpen ? '' : ((loadDay && loadDay !== '0000-00-00') ? loadDay : (directExpired ? directEnd : (doneMaxDay || today())));
  return d;
}
function docToList(d, selMap){
  const l = clone(d) || {};
  if(l.piles !== undefined && l.piles !== null && l.piles !== '') l.piles = Number(l.piles);
  l.pileItems = Array.isArray(l.pileItems) ? l.pileItems : [];
  l.loads = Array.isArray(l.loads) ? l.loads : [];
  if(selMap && l.pileItems.length){
    l.pileItems.forEach(p => { if(selMap[p.id]) p._selected = true; });
  }
  return l;
}
const SERVER_STRIP = ['deleted','deletedAt','deletedBy','updatedAt','updatedBy','createdBy'];
const skipLocal = p => p[0] === 'version' || SERVER_STRIP.includes(p[0]);
function stripServer(d){ const x = clone(d); SERVER_STRIP.forEach(k => delete x[k]); return x; }


function allowed(col, id, kind, ops){
  const err = Policy.check(S.staff, col, id, kind, kind === 'create' ? [] : topFields(ops));
  if(err){ toast('この操作はできません：' + err, 'err'); return false; }
  return true;
}

// 必要最小限の操作履歴（書き込み過剰防止）
function auditDoc(col, id, version, op, ops, base){
  return {
    at: TS,
    by: S.uid,
    byId: (S.staff && S.staff.staffId) || S.uid,
    col,
    docId: id,
    op,
    version,
    fields: topFields(ops || [])
  };
}
const randId = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
  ? crypto.randomUUID().slice(0, 8)
  : Math.random().toString(36).slice(2, 10);
const logId = (col, id, v) => `${col}__${id}__${v}__${Date.now()}_${randId()}`;

/* ---------- 同時編集対策・厳格なバージョン照合 (自動マージ禁止・強制上書き禁止) ---------- */
async function txUpdate(tx, col, id, ops, base, pre){
  const cur = pre !== undefined ? pre : await tx.get(col, id);
  if(!cur) throw Object.assign(new Error('対象データが存在しません'), { code: 'missing' });

  // 厳格なバージョン照合：編集開始時の base.version とサーバーの cur.version を比較
  const curVer = cur.version || 1;
  const baseVer = (base && base.version) || 1;

  // 編集開始後に対象データが更新されていた場合、自動マージせず保存を拒否
  if(curVer !== baseVer){
    const err = new Error('conflict');
    err.code = 'conflict';
    err.col = col;
    err.id = id;
    err.cur = cur;
    err.base = base;
    err.curVer = curVer;
    err.baseVer = baseVer;
    err.updatedBy = cur.updatedBy || '他の社員';
    err.updatedAt = cur.updatedAt;
    throw err;
  }

  const nv = curVer + 1;
  tx.update(col, id, [
    ...ops,
    { p: ['version'], v: nv },
    { p: ['updatedAt'], v: TS },
    { p: ['updatedBy'], v: S.uid }
  ]);
  if(S.enableAudit){
    tx.set('auditLogs', logId(col, id, nv), auditDoc(col, id, nv, 'update', ops, cur));
  }
  return { latest: applyOps(cur, ops), version: nv };
}

async function txCreate(tx, col, id, doc, pre){
  const cur = pre !== undefined ? pre : await tx.get(col, id);
  if(cur) throw Object.assign(new Error('すでに登録されています'), { code: 'exists' });
  tx.set(col, id, { ...doc, deleted: false, version: 1, createdBy: S.uid, updatedAt: TS, updatedBy: S.uid });
  if(S.enableAudit){
    tx.set('auditLogs', logId(col, id, 1), auditDoc(col, id, 1, 'create', [], {}));
  }
}

function fail(e, what){
  console.error(what, e);
  if(e && e.code === 'conflict'){
    showConflictDialog(e);
    return;
  }
  const m = String((e && e.message) || e);
  toast((/permission/i.test(m) ? '権限がないため保存できませんでした。' : '保存に失敗しました。') + ' (' + what + ') ' + m.slice(0, 120), 'err');
  resync();
}

/* ---------- 競合検知ダイアログ（強制上書き不可・最新データ読み直し） ---------- */
function showConflictDialog(info){
  let dlg = document.getElementById('conflictDialog');
  if(!dlg){
    dlg = document.createElement('div');
    dlg.id = 'conflictDialog';
    dlg.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.8);backdrop-filter:blur(4px);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box';
    document.body.appendChild(dlg);
  }
  const whoUid = (info.cur && info.cur.updatedBy) || info.updatedBy || '';
  const isMe = whoUid && whoUid === S.uid;
  const staffObj = STAFF_CACHE.find(x => x && x.id === whoUid);
  const who = isMe
    ? 'あなた（別の端末または直前の操作）'
    : (staffObj && staffObj.data ? `${staffObj.data.name}（ID: ${staffObj.data.staffId}）` : (whoUid || '他の社員'));
  const when = info.updatedAt ? new Date(info.updatedAt).toLocaleTimeString('ja-JP') : '直前';

  const targetLabel = info.col === 'boards'
    ? `メモ表（${info.id}）`
    : (info.col === 'events' ? `配送イベント ${info.id}` : `工程番号 ${info.id}`);

  dlg.innerHTML = `
    <div style="background:#fff;border-radius:16px;width:min(94vw,540px);padding:24px;box-shadow:0 25px 50px -12px rgba(0,0,0,.3);border:2px solid #ef4444;box-sizing:border-box">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px">
        <span style="font-size:28px">⚠️</span>
        <h2 style="margin:0;font-size:18px;font-weight:800;color:#991b1b">最新データが更新されています</h2>
      </div>
      <p style="margin:0 0 14px;color:#1e293b;font-size:14px;line-height:1.6">
        <b>${esc(targetLabel)}</b> は、<b>${esc(who)}</b> によって <b>${esc(when)}</b> に更新されています。
      </p>
      <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;margin-bottom:16px;font-size:13px;color:#7f1d1d">
        <b>【保存できません】</b><br>
        データの上書き事故を防ぐため、保存は保留されました。<br>
        「最新データを読み直す」を押してから、編集してください。
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="cfReloadBtn" type="button" style="padding:12px;font-size:14px;font-weight:700;background:#2563eb;color:#fff;border:0;border-radius:10px;cursor:pointer">
          🔄 最新データを読み直す
        </button>
        <button id="cfCloseBtn" type="button" style="padding:8px;font-size:13px;color:#64748b;background:none;border:0;cursor:pointer;text-decoration:underline">
          閉じる
        </button>
      </div>
    </div>
  `;
  dlg.style.display = 'flex';

  document.getElementById('cfReloadBtn').onclick = () => {
    dlg.style.display = 'none';
    if(info.col === 'boards'){
      if(info.cur) ingestBoards([{ id: info.id, data: info.cur }]);
      toast('メモ表の最新データを読み直しました');
      return;
    }
    if(info.col === 'events'){
      resync();
      toast('最新データを読み直しました');
      return;
    }
    const latestDoc = { ...stripServer(info.cur), version: (info.cur && info.cur.version) || 1 };
    S.base.lists.set(info.id, latestDoc);
    const ls = docToList(latestDoc);
    ls.version = (info.cur && info.cur.version) || 1;
    S.B.normalize && S.B.normalize(ls);
    const all = S.B.getLists().slice();
    const idx = all.findIndex(l => String(l.serial) === String(info.id));
    if(idx >= 0) all[idx] = ls; else all.push(ls);
    S.B.setLists(all);
    S.B.renderSoon();
    toast(`工程番号 ${info.id} の最新データを読み直しました`);
  };

  document.getElementById('cfCloseBtn').onclick = () => {
    dlg.style.display = 'none';
    resync();
  };
}

/* ---------- リスト：差分送信 ---------- */
function pushLists(){ return chain(S.q, 'lists', async () => {
  const B = S.B, L = B.getLists(); B.ensure && L.forEach(B.ensure);
  const cur = new Map(L.map(l => [String(l.serial), listToDoc(l)]));
  const jobs = [];
  const staff = S.staff;
  const isAdmin = Policy.admin(staff);
  const hasRegister = Policy.hasTab(staff, 'register');
  const hasDelivery = Policy.hasTab(staff, 'delivery');
  const hasProg = Policy.hasTab(staff, 'production') || STAGE_TABS.some(t => Policy.hasTab(staff, t));
  const hasPile = Policy.hasTab(staff, 'production') || Policy.hasTab(staff, 'loading') || Policy.hasTab(staff, 'unloading') || STAGE_TABS.some(t => Policy.hasTab(staff, t));

  for(const [id, doc] of cur){
    const b = S.base.lists.get(id);
    if(!b) {
      if(isAdmin || hasRegister) jobs.push({ kind: 'create', id, doc });
    } else {
      let ops = diff(b, doc, skipLocal);
      if(!isAdmin){
        // ログイン社員に権限のないフィールドグループの差分を除外
        // （工程担当者が開始/完了を押した際に、部材明細(rows)や工事情報などの偽差分が混入してエラーになるのを防止）
        if(!hasRegister){
          ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'info');
        }
        if(!hasRegister && !hasDelivery){
          ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'note');
        }
        if(!hasDelivery){
          ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'delivery');
        }
        if(!hasProg){
          ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'progress');
        }
        if(!hasPile){
          ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'piles');
        }
        if(!hasRegister && !hasPile){
          ops = ops.filter(o => !DERIVED.includes(o.p[0]));
        }
      }
      if(ops.length) jobs.push({ kind: 'update', id, ops, base: b });
    }
  }
  for(const [id, b] of S.base.lists){
    if(!cur.has(id)){
      if(isAdmin || Policy.canDeleteList(staff)) jobs.push({ kind: 'delete', id, base: b });
    }
  }
  if(!jobs.length) return;

  for(const j of jobs){
    const useHardDel = j.kind === 'delete' && isAdmin;
    const chkKind = j.kind === 'delete' ? (useHardDel ? 'delete' : 'update') : j.kind;
    const ops = j.kind === 'delete' ? (useHardDel ? [] : [{ p: ['deleted'], v: true }, { p: ['isOpen'], v: false }, { p: ['closedDay'], v: '' }]) : j.ops;
    if(!allowed('lists', j.id, chkKind, ops)) return resync();
  }

  try {
    for(let i = 0; i < jobs.length; i += 5){
      const chunk = jobs.slice(i, i + 5);
      const res = await S.store.runTx(async tx => {
        const pre = [];
        for(const j of chunk) pre.push(await tx.get('lists', j.id));
        const out = [];
        for(let k = 0; k < chunk.length; k++){
          const j = chunk[k];
          if(j.kind === 'create'){
            await txCreate(tx, 'lists', j.id, j.doc, pre[k]);
            out.push({ j, latest: j.doc });
          } else if(j.kind === 'update'){
            if(!pre[k] || pre[k].deleted){ out.push({ j, gone: true }); continue; }
            out.push({ j, ...await txUpdate(tx, 'lists', j.id, j.ops, j.base, pre[k]) });
          } else if(isAdmin){
            if(pre[k]) tx.delete('lists', j.id);
            out.push({ j, deleted: true });
          } else {
            if(pre[k] && !pre[k].deleted){
              const nv = (pre[k].version || 0) + 1;
              tx.update('lists', j.id, [
                { p: ['deleted'], v: true },
                { p: ['isOpen'], v: false },
                { p: ['closedDay'], v: '' },
                { p: ['deletedAt'], v: TS },
                { p: ['deletedBy'], v: S.uid },
                { p: ['version'], v: nv },
                { p: ['updatedAt'], v: TS },
                { p: ['updatedBy'], v: S.uid }
              ]);
            }
            out.push({ j, deleted: true });
          }
        }
        return out;
      });

      for(const r of res){
        const id = r.j.id;
        if(r.deleted){ S.base.lists.delete(id); S.raw.delete(id); }
        else if(r.gone){ toast(`工程番号 ${id} は他社員に削除されています`, 'err'); }
        else {
          S.pendingCreate.delete(id);
          const savedDoc = r.j.kind === 'create'
            ? { ...clone(r.j.doc), version: 1 }
            : { ...stripServer(r.latest), version: r.version || (r.latest && r.latest.version) || 1 };
          S.base.lists.set(id, savedDoc);
        }
      }
    }
  } catch(e) {
    fail(e, 'リスト');
  }
});}

function pushClosedList(l){
  if(!l || l.serial == null) return Promise.resolve();
  const id = String(l.serial);
  return chain(S.q, 'lists', async () => {
    const base = S.reportClosedBases.get(id);
    if(!base) return;
    const staff = S.staff;
    const isAdmin = Policy.admin(staff);
    const hasRegister = Policy.hasTab(staff, 'register');
    const hasDelivery = Policy.hasTab(staff, 'delivery');
    const hasProg = Policy.hasTab(staff, 'production') || STAGE_TABS.some(t => Policy.hasTab(staff, t));
    const hasPile = Policy.hasTab(staff, 'production') || Policy.hasTab(staff, 'loading') || Policy.hasTab(staff, 'unloading') || STAGE_TABS.some(t => Policy.hasTab(staff, t));
    const doc = listToDoc(l);
    let ops = diff(base, doc, skipLocal);
    if(!isAdmin){
      if(!hasRegister) ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'info');
      if(!hasRegister && !hasDelivery) ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'note');
      if(!hasDelivery) ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'delivery');
      if(!hasProg) ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'progress');
      if(!hasPile) ops = ops.filter(o => FIELD_GROUP[o.p[0]] !== 'piles');
      if(!hasRegister && !hasPile) ops = ops.filter(o => !DERIVED.includes(o.p[0]));
    }
    if(!ops.length) return;
    if(!allowed('lists', id, 'update', ops)) return resync();
    try {
      const res = await S.store.runTx(async tx => {
        const pre = await tx.get('lists', id);
        if(!pre || pre.deleted) return { gone: true };
        return await txUpdate(tx, 'lists', id, ops, base, pre);
      });
      if(res && res.gone){
        S.reportClosedLists.delete(id);
        S.unloadClosedLists.delete(id);
        S.reportClosedBases.delete(id);
        toast(`工程番号 ${id} は他社員に削除されています`, 'err');
        if(S.B && S.B.renderSoon) S.B.renderSoon();
        return;
      }
      const savedDoc = { ...stripServer(res.latest), version: res.version || (res.latest && res.latest.version) || 1 };
      S.reportClosedBases.set(id, savedDoc);
      const ls = docToList(savedDoc);
      if(S.B && S.B.normalize) S.B.normalize(ls);
      if(S.reportClosedLists.has(id)) S.reportClosedLists.set(id, ls);
      if(S.unloadClosedLists.has(id)) S.unloadClosedLists.set(id, ls);
      if(!S.reportClosedLists.has(id) && !S.unloadClosedLists.has(id)) S.reportClosedLists.set(id, ls);
      if(S.B && S.B.renderSoon) S.B.renderSoon();
    } catch(e) {
      fail(e, 'リスト');
    }
  });
}

/* ---------- 配達表・メモの差分送信 ---------- */
const metaKeys = m => Object.keys(m || {});
function evDoc(e, meta){
  const d = clone(e);
  d.slip = (meta && meta['E:'+e.id] && meta['E:'+e.id].slip) || '';
  d.sales = (meta && meta['E:'+e.id] && meta['E:'+e.id].sales) || '';
  d.date = d.date || '';
  return d;
}
function boardDocFrom(key, arr){
  const memos = {};
  (arr || []).forEach((x, i) => {
    if(x && x.type === 'memo') memos[x.id] = { text: x.text || '', pos: i };
    else if(x && x.memo !== undefined) memos[x.key] = { text: x.memo || '', pos: i };
  });
  return memos;
}
function boardMeta(key){
  if(key === 'delivery') return { id: 'delivery', tab: 'delivery' };
  const [proc, group] = String(key).split('|');
  const tab = PROC_TAB[proc];
  return tab ? { id: `${tab}__${group || ''}`, tab } : null;
}

function pushDelivery(stageOnly){ return chain(S.q, 'delivery', async () => {
  const B = S.B;
  const meta = B.getMeta(), evs = B.getEvents();
  const isAdmin = Policy.admin(S.staff);
  const hasDel = isAdmin || Policy.hasTab(S.staff, 'delivery');
  const jobs = [];

  if(!stageOnly && hasDel){
    for(const k of metaKeys(meta)){
      if(!k.startsWith('L:')) continue;
      const id = k.slice(2);
      const b = S.base.lists.get(id);
      if(!b) continue;
      const m = meta[k] || {};
      const baseInfo = (S.base.info && S.base.info.get(id)) || {};
      const ops = [];
      ['slip','sales'].forEach(f => { if((m[f] || '') !== (baseInfo[f] || '')) ops.push({ p: ['deliveryInfo', f], v: m[f] || '' }); });
      if(ops.length) jobs.push({ col: 'lists', id, ops, base: { deliveryInfo: baseInfo, version: b.version || 1 } });
    }

    const curEv = new Map(evs.map(e => [String(e.id), evDoc(e, meta)]));
    for(const [id, doc] of curEv){
      const b = S.base.events.get(id);
      if(!b) jobs.push({ col: 'events', id, create: true, doc });
      else {
        const ops = diff(b, doc, skipLocal);
        if(ops.length) jobs.push({ col: 'events', id, ops, base: b });
      }
    }
    for(const [id, b] of S.base.events){
      if(!curEv.has(id)){
        jobs.push({
          col: 'events',
          id,
          deleteEvent: true,
          ops: [],
          base: b
        });
      }
    }
  }

  const boards = [{ key: 'delivery', arr: B.getDeliveryBoard() }, ...Object.entries(B.getStageBoard() || {}).map(([key, arr]) => ({ key, arr }))];
  for(const bd of boards){
    if(stageOnly && bd.key === 'delivery') continue;
    const bm = boardMeta(bd.key); if(!bm || !isSafeDocId(bm.id)) continue;
    if(!isAdmin && !Policy.hasTab(S.staff, bm.tab)) continue;
    if(!S.base.boards.has(bm.id) && (!S.activeTab || bm.tab !== S.activeTab)) continue;
    const memos = boardDocFrom(bd.key, bd.arr);
    const b = S.base.boards.get(bm.id);
    if(!b){ if(Object.keys(memos).length) jobs.push({ col: 'boards', id: bm.id, create: true, doc: { tab: bm.tab, key: bd.key, memos } }); }
    else {
      const ops = diff({ memos: b.memos || {} }, { memos }, null);
      if(ops.length) jobs.push({ col: 'boards', id: bm.id, ops, base: { memos: b.memos || {}, version: b.version || 1 } });
    }
  }

  if(!jobs.length) return;
  for(const j of jobs){
    const useHardDel = j.deleteEvent && isAdmin;
    const kind = j.create ? 'create' : (useHardDel ? 'delete' : 'update');
    const ops = (j.deleteEvent && !useHardDel) ? [{ p: ['deleted'], v: true }, { p: ['date'], v: '' }] : (j.ops || []);
    if(!allowed(j.col, j.id, kind, ops)) return resync();
  }

  try {
    for(let i = 0; i < jobs.length; i += 5){
      const chunk = jobs.slice(i, i + 5);
      const res = await S.store.runTx(async tx => {
        const pre = []; for(const j of chunk) pre.push(await tx.get(j.col, j.id));
        const out = [];
        for(let k = 0; k < chunk.length; k++){
          const j = chunk[k];
          if(j.create){
            if(pre[k]){
              const ops = j.col === 'boards'
                ? diff({ memos: pre[k].memos || {} }, { memos: j.doc.memos || {} }, null)
                : diff(pre[k], j.doc, skipLocal);
              if(ops.length) out.push({ j, ...await txUpdate(tx, j.col, j.id, ops, pre[k], pre[k]) });
              else out.push({ j, latest: pre[k], version: pre[k].version || 1 });
            } else {
              await txCreate(tx, j.col, j.id, j.doc, pre[k]);
              out.push({ j, latest: j.doc, version: 1 });
            }
          } else if(j.deleteEvent){
            if(isAdmin){
              if(pre[k]) tx.delete('events', j.id);
            } else if(pre[k] && !pre[k].deleted){
              const nv = (pre[k].version || 0) + 1;
              tx.update('events', j.id, [
                { p: ['deleted'], v: true },
                { p: ['date'], v: '' },
                { p: ['deletedAt'], v: TS },
                { p: ['deletedBy'], v: S.uid },
                { p: ['version'], v: nv },
                { p: ['updatedAt'], v: TS },
                { p: ['updatedBy'], v: S.uid }
              ]);
            }
            out.push({ j, gone: true });
          } else {
            if(!pre[k] || pre[k].deleted){ out.push({ j, gone: true }); continue; }
            out.push({ j, ...await txUpdate(tx, j.col, j.id, j.ops, j.base, pre[k]) });
          }
        }
        return out;
      });

      for(const r of res){
        const j = r.j;
        if(r.gone || j.deleteEvent){
          if(j.col === 'events'){
            S.base.events.delete(j.id);
            S.searchEvents.delete(j.id);
          }
          continue;
        }
        if(j.col === 'lists'){
          S.base.info = S.base.info || new Map();
          S.base.info.set(j.id, { ...(S.base.info.get(j.id) || {}), ...Object.fromEntries(j.ops.map(o => [o.p[1], o.v])) });
          const bl = S.base.lists.get(j.id);
          if(bl && r.version) bl.version = r.version;
        } else if(j.col === 'events'){
          const evVer = r.version || (r.latest && r.latest.version) || 1;
          S.base.events.set(j.id, { ...clone(r.latest && stripEv(r.latest) || j.doc), version: evVer });
        } else if(j.col === 'boards'){
          const bdVer = r.version || (r.latest && r.latest.version) || 1;
          const bdSrc = r.latest || j.doc;
          S.base.boards.set(j.id, { tab: bdSrc.tab, key: bdSrc.key, memos: clone(bdSrc.memos || {}), version: bdVer });
        }
      }
    }
  } catch(e) {
    fail(e, stageOnly ? '工程メモ' : '配達表・メモ');
  }
});}
const stripEv = d => { const x = clone(d); SERVER_STRIP.forEach(k => delete x[k]); return x; };
function pushStage(){ return pushDelivery(true); }

/* ---------- 生産計画（切断速度）差分送信 ---------- */
function pushSettings(){ return chain(S.q, 'settings', async () => {
  const items = S.B.getCutSpeeds();
  if(S.base.settings && eq(S.base.settings.items, items)) return;
  if(!allowed('settings', 'cutSpeeds', 'update', [{ p: ['items'], v: items }])) return resync();
  try {
    await S.store.runTx(async tx => {
      const cur = await tx.get('settings', 'cutSpeeds');
      if(!cur) await txCreate(tx, 'settings', 'cutSpeeds', { items });
      else await txUpdate(tx, 'settings', 'cutSpeeds', [{ p: ['items'], v: items }], cur, cur);
    });
    S.base.settings = { items: clone(items) };
  } catch(e) {
    fail(e, '切断速度');
  }
});}

/* ---------- 工程番号採番（重複完全防止・鈴鹿=S / 亀山=K・99999到達後は00001〜の空き番号へ安全周回） ---------- */
async function nextSerial(prefix = 'S'){
  if(!Policy.hasTab(S.staff, 'register')) throw new Error('リスト登録の権限がありません（「リスト登録」タブの許可が必要です）');
  const p = (prefix === 'K' || prefix === '亀山') ? 'K' : 'S';
  const counterId = p === 'K' ? 'serialK' : 'serial';
  const MAX_NUM = 99999;
  const MAX_SCAN = 500;
  let n = 0;
  await S.store.runTx(async tx => {
    const c = await tx.get('counters', counterId);
    let cur = (c && typeof c.last === 'number' && Number.isInteger(c.last)) ? c.last : 0;
    if(cur < 0 || cur > MAX_NUM) cur = 0;
    let found = false;
    for(let t = 0; t < MAX_SCAN; t++){
      cur = (cur >= MAX_NUM) ? 1 : (cur + 1);
      const id = p + String(cur).padStart(5, '0');
      if(S.pendingCreate.has(id)) continue;
      const ex = await tx.get('lists', id);
      if(!ex){ found = true; break; }
    }
    if(!found){
      throw new Error(`工程番号（${p}）の空きが見つかりませんでした（直近${MAX_SCAN}件が使用中、または未整理の削除済みデータが残っています）。管理者に古い完了リストの整理をご相談ください。`);
    }
    if(c) tx.update('counters', counterId, [{ p: ['last'], v: cur }]);
    else tx.set('counters', counterId, { last: cur });
    n = cur;
  });
  const id = p + String(n).padStart(5, '0');
  S.pendingCreate.add(id);
  return id;
}

/* ---------- リアルタイム受信：データ反映 ---------- */
function ingestLists(union){
  const B = S.B; const prevMap = new Map(B.getLists().map(l => [String(l.serial), l]));
  const out = []; const seen = new Set(); let changed = false;
  union.forEach((sd, id) => {
    seen.add(id); const rawStr = JSON.stringify(sd);
    const prev = prevMap.get(id);
    if(S.raw.get(id) === rawStr && prev){ out.push(prev); return; }
    changed = true; S.raw.set(id, rawStr);
    const server = stripServer(sd);
    const old = S.base.lists.get(id);
    const pend = (prev && old) ? diff(old, listToDoc(prev), skipLocal) : [];
    const sel = {}; if(prev)(prev.pileItems || []).forEach(p => { if(p._selected) sel[p.id] = true; });
    const ls = docToList(server);
    ls.version = sd.version || 1;
    B.normalize && B.normalize(ls);
    B.ensure && B.ensure(ls);
    const baseDoc = listToDoc(ls);
    baseDoc.version = sd.version || 1;
    S.base.lists.set(id, baseDoc);
    const merged = pend.length ? docToList(applyOps(baseDoc, pend), sel) : docToList(baseDoc, sel);
    if(sd.deliveryInfo){
      S.base.info = S.base.info || new Map();
      S.base.info.set(id, { slip: sd.deliveryInfo.slip || '', sales: sd.deliveryInfo.sales || '' });
      const m = B.getMeta(); const k = 'L:' + id; const cur = m[k] || {};
      if(cur.slip !== (sd.deliveryInfo.slip || '') || cur.sales !== (sd.deliveryInfo.sales || '')){
        m[k] = { slip: sd.deliveryInfo.slip || '', sales: sd.deliveryInfo.sales || '' };
        B.setMeta(m);
      }
    }
    out.push(merged);
  });
  prevMap.forEach((l, id) => { if(!seen.has(id) && S.pendingCreate.has(id)) out.push(l); });
  for(const id of [...S.base.lists.keys()]){
    if(!seen.has(id) && !S.pendingCreate.has(id)){ S.base.lists.delete(id); S.raw.delete(id); changed = true; }
  }
  out.sort((a, b) => String(a.serial).localeCompare(String(b.serial)));
  if(changed || out.length !== B.getLists().length){ B.setLists(out); B.renderSoon(); }
}

function ingestEvents(docs){
  const B = S.B; const prevEv = new Map(B.getEvents().map(e => [String(e.id), e])); const meta = B.getMeta(); const out = []; let ch = false;
  const activeIds = new Set();
  docs.forEach(({ id, data }) => {
    if(!data || data.deleted) return;
    activeIds.add(id);
    const sd = stripEv(data); const old = S.base.events.get(id); const prev = prevEv.get(id);
    const pend = (prev && old) ? diff(old, evDoc(prev, meta), skipLocal) : [];
    S.base.events.set(id, sd);
    const merged = pend.length ? applyOps(sd, pend) : sd;
    const e = clone(merged); const slip = e.slip, sales = e.sales; delete e.slip; delete e.sales; out.push(e);
    const k = 'E:' + id;
    if(slip || sales){
      const m = meta[k] || {};
      if(m.slip !== slip || m.sales !== sales){ meta[k] = { slip: slip || '', sales: sales || '' }; ch = true; }
    }
  });
  for(const id of [...S.base.events.keys()]){
    if(!activeIds.has(id)) S.base.events.delete(id);
  }
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if(ch) B.setMeta(meta); B.setEvents(out); B.renderSoon();
}

function ingestBoards(docs){
  const B = S.B; const stage = B.getStageBoard() || {}; let dboard = B.getDeliveryBoard() || [];
  docs.forEach(({ id, data }) => {
    const old = S.base.boards.get(id); const key = data.key; const localArr = key === 'delivery' ? dboard : (stage[key] || []);
    const localMemos = boardDocFrom(key, localArr); const pend = old ? diff({ memos: old.memos || {} }, { memos: localMemos }, null) : [];
    const memos = applyOps({ memos: data.memos || {} }, pend).memos || {};
    S.base.boards.set(id, { tab: data.tab, key, memos: clone(data.memos || {}), version: data.version || 1 });
    const arr = localArr.filter(x => !(x && (x.type === 'memo' || x.memo !== undefined)));
    Object.entries(memos).sort((a, b) => (a[1].pos || 0) - (b[1].pos || 0)).forEach(([mid, m]) => {
      const item = key === 'delivery' ? { key: mid, memo: m.text } : { type: 'memo', id: mid, text: m.text };
      arr.splice(Math.min(m.pos || 0, arr.length), 0, item);
    });
    if(key === 'delivery') dboard = arr; else stage[key] = arr;
  });
  B.setStageBoard(stage); B.setDeliveryBoard(dboard); B.renderSoon();
}

function normalizeEditLog(id, data){
  const atIso = data && data.at ? String(data.at) : new Date().toISOString();
  const ms = Date.parse(atIso);
  return {
    id: String(id),
    at: atIso,
    atMs: Number.isFinite(ms) ? ms : Date.now(),
    by: String((data && data.by) || ''),
    byId: String((data && data.byId) || ''),
    byName: String((data && data.byName) || (data && data.byId) || ''),
    serial: String((data && data.serial) || ''),
    customer: String((data && data.customer) || ''),
    job: String((data && data.job) || ''),
    destination: String((data && data.destination) || ''),
    changes: Array.isArray(data && data.changes) ? clone(data.changes) : []
  };
}

function ingestListEditLogs(docs){
  (docs || []).forEach(({ id, data }) => {
    if(!data) return;
    S.listEditLogs.set(String(id), normalizeEditLog(id, data));
  });
  if(S.B && S.B.setListEditLogs){
    S.B.setListEditLogs([...S.listEditLogs.values()]);
  }
  if(S.B && S.B.renderSoon) S.B.renderSoon();
}

async function pushListEditLog(entry){
  if(!entry || !Array.isArray(entry.changes) || !entry.changes.length) return false;
  const safeSerial = String(entry.serial || 'item').replace(/[\/\s]+/g, '_').slice(0, 60) || 'item';
  const id = isSafeDocId(String(entry.id || ''))
    ? String(entry.id)
    : `edit__${safeSerial}__${Date.now()}_${randId()}`;
  const localRow = normalizeEditLog(id, {
    at: entry.at || new Date().toISOString(),
    by: S.uid || '',
    byId: (S.staff && S.staff.staffId) || entry.byId || '',
    byName: (S.staff && (S.staff.name || S.staff.staffId)) || entry.byName || '',
    serial: entry.serial || '',
    customer: entry.customer || '',
    job: entry.job || '',
    destination: entry.destination || '',
    changes: entry.changes
  });
  S.listEditLogs.set(id, localRow);
  if(S.B && S.B.setListEditLogs) S.B.setListEditLogs([...S.listEditLogs.values()]);
  if(S.B && S.B.renderSoon) S.B.renderSoon();
  if(!S.store || !S.staff) return false;
  if(!Policy.admin(S.staff) && !Policy.hasTab(S.staff, 'register')) return false;
  try {
    await S.store.runTx(async tx => {
      tx.set('listEditLogs', id, {
        at: TS,
        by: S.uid,
        byId: S.staff.staffId,
        byName: localRow.byName,
        serial: localRow.serial,
        customer: localRow.customer,
        job: localRow.job,
        destination: localRow.destination,
        changes: localRow.changes
      });
    });
    S.listEditLogsRulesWarn = false;
    return true;
  } catch(e) {
    const m = String((e && e.message) || e);
    if(/permission/i.test(m)){
      S.listEditLogsRulesWarn = true;
      toast('修正内容は保存しました（修正履歴ログのクラウド保存には firestore.rules の更新が必要です）', 'warn');
    } else {
      toast('修正履歴ログの保存に失敗：' + m.slice(0, 120), 'warn');
    }
    if(S.B && S.B.renderSoon) S.B.renderSoon();
    return false;
  }
}

async function ensureListEditLogsRange(start){
  if(!S.store || !S.staff) return;
  if(!Policy.admin(S.staff) && !Policy.hasTab(S.staff, 'register')) return;
  const s = String(start || '').trim();
  if(!s) return;
  if(S.listEditLogsSince && s >= S.listEditLogsSince && !S.listEditLogsRulesWarn) return;
  const d = new Date(s + 'T00:00:00');
  if(isNaN(d)) return;
  try {
    const docs = await S.store.colGet('listEditLogs', { field: 'at', op: '>=', value: d });
    S.listEditLogsRulesWarn = false;
    S.listEditLogsSince = s;
    ingestListEditLogs(docs);
  } catch(e) {
    const m = String((e && e.message) || e);
    if(/permission/i.test(m)) S.listEditLogsRulesWarn = true;
    if(S.B && S.B.renderSoon) S.B.renderSoon();
  }
}

/* ---------- 無料枠最優先・オンデマンド起動＆セッション維持リアルタイム購読 ---------- */
function stopTabSubs(){
  if(S.tabSubs){
    S.tabSubs.forEach(list => list.forEach(f => { try{ f(); }catch(e){} }));
    S.tabSubs.clear();
  }
  S.tabUnsubs.forEach(f => { try{ f(); }catch(e){} }); S.tabUnsubs = [];
}

function pruneTabSubs(){
  if(!S.tabSubs || !S.staff) return;
  for(const [k, list] of [...S.tabSubs.entries()]){
    const ok = k === 'staff' ? Policy.admin(S.staff) : Policy.hasTab(S.staff, k);
    if(!ok){
      list.forEach(f => { try{ f(); }catch(e){} });
      S.tabSubs.delete(k);
    }
  }
}

function stopData(){
  S.listUnsubs.forEach(f => { try{ f(); }catch(e){} }); S.listUnsubs = [];
  stopTabSubs();
  clearInterval(S.dayTimer);
}

function startLists(){
  S.listUnsubs.forEach(f => { try{ f(); }catch(e){} }); S.listUnsubs = []; S.qres = {};
  S.day = today();
  const apply = () => {
    const u = new Map();
    Object.values(S.qres).forEach(m => m.forEach((d, id) => { if(!d.deleted) u.set(id, d); }));
    ingestLists(u);
  };
  const sub = (key, filter) => {
    S.listUnsubs.push(S.store.colWatch('lists', filter, docs => {
      S.qres[key] = new Map(docs.map(d => [d.id, d.data]));
      apply();
    }, e => toast('リスト取得に失敗：' + (e.message || e), 'err')));
  };
  // 無料枠節約：未完了案件または本日以降完了案件のみを購読
  sub('open', { field: 'isOpen', op: '==', value: true });
  sub('recent', { field: 'closedDay', op: '>=', value: S.day });
}

// タブ切り替え時の購読制御（未購読タブだけ新規購読し、一度開いたタブの監視はセッション中維持して往復再読込を防ぐ）
function switchTab(tabId){
  S.activeTab = tabId || 'dashboard';
  if(!S.store || !S.staff) return;
  pruneTabSubs();

  // 1. 社員管理タブ
  if(tabId === 'staff'){
    if(Policy.admin(S.staff) && !S.tabSubs.has('staff')){
      const u = S.store.colWatch('staff', null, renderStaffAdmin, e => toast('社員一覧取得に失敗：' + (e.message || e), 'err'));
      S.tabSubs.set('staff', [u]);
    }
    return;
  }

  // 2. 配達表タブ（読取削減：直近14日分＋未日付のみ購読）
  if(tabId === 'delivery'){
    if(!S.tabSubs.has('delivery')){
      const cutoff = (() => { const d = new Date(); d.setDate(d.getDate() - 14); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })();
      const u1 = S.store.colWatch('events', { field: 'date', op: '>=', value: cutoff }, ingestEvents, e => toast('配送イベント取得に失敗：' + (e.message || e), 'err'));
      const u2 = S.store.colWatch('boards', { field: 'tab', op: '==', value: 'delivery' }, ingestBoards, e => toast('配達メモ取得に失敗：' + (e.message || e), 'err'));
      S.tabSubs.set('delivery', [u1, u2]);
    }
    if(!S.listUnsubs.length) startLists();
    return;
  }

  // 3. 各工程タブ（当該工程のメモ表のみを購読）
  if(STAGE_TABS.includes(tabId)){
    if(!S.tabSubs.has(tabId)){
      const u = S.store.colWatch('boards', { field: 'tab', op: '==', value: tabId }, ingestBoards, e => toast('工程メモ取得に失敗：' + (e.message || e), 'err'));
      S.tabSubs.set(tabId, [u]);
    }
    if(!S.listUnsubs.length) startLists();
    return;
  }

  // 4. 生産計画タブ
  if(tabId === 'plan'){
    if(!S.tabSubs.has('plan')){
      const u = S.store.docWatch('settings', 'cutSpeeds', d => {
        if(d && Array.isArray(d.items)){ S.base.settings = { items: clone(d.items) }; S.B.setCutSpeeds(clone(d.items)); S.B.renderSoon(); }
      }, e => toast('設定取得に失敗：' + (e.message || e), 'err'));
      S.tabSubs.set('plan', [u]);
    }
    if(!S.listUnsubs.length) startLists();
    return;
  }

  // 5. リスト登録タブ（修正履歴ログの直近14日のみ購読／過去は開始日指定で読込）
  if(tabId === 'register'){
    if(!S.listUnsubs.length) startLists();
    if(!S.tabSubs.has('register') && (Policy.admin(S.staff) || Policy.hasTab(S.staff, 'register'))){
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - 14);
      cutoff.setHours(0, 0, 0, 0);
      S.listEditLogsSince = `${cutoff.getFullYear()}-${String(cutoff.getMonth()+1).padStart(2,'0')}-${String(cutoff.getDate()).padStart(2,'0')}`;
      const u = S.store.colWatch('listEditLogs', { field: 'at', op: '>=', value: cutoff }, docs => {
        S.listEditLogsRulesWarn = false;
        ingestListEditLogs(docs);
      }, e => {
        const m = String((e && e.message) || e);
        if(/permission/i.test(m)){
          S.listEditLogsRulesWarn = true;
          if(S.B && S.B.renderSoon) S.B.renderSoon();
        } else {
          toast('修正履歴ログの取得に失敗：' + m, 'err');
        }
      });
      S.tabSubs.set('register', [u]);
    }
    return;
  }

  // 6. 工程・積込・荷下ろし・全体状況タブ
  if(['dashboard', 'production', 'loading', 'unloading'].includes(tabId)){
    if(!S.listUnsubs.length) startLists();
    return;
  }

  // 7. 配送検索タブ（直近60日の完了案件・イベントをオンデマンド読込）
  if(tabId === 'delivery-search'){
    if(!S.listUnsubs.length) startLists();
    if(!S.tabSubs.has('delivery') && !S.tabSubs.has('delivery-search')){
      const cutoff = repMinusDays(today(), 60);
      const u = S.store.colWatch('events', { field: 'date', op: '>=', value: cutoff }, ingestEvents, e => toast('配送イベント取得に失敗：' + (e.message || e), 'err'));
      S.tabSubs.set('delivery-search', [u]);
    }
    return;
  }

  // 8. 実績集計・データ管理タブ（常時購読不要）
}

function resync(){
  const B = S.B; S.raw.clear(); S.pendingCreate.clear(); B.setLists([]); S.base.lists.clear();
  S.reportClosedLists.clear(); S.reportClosedBases.clear(); S.reportLoadedSince = null;
  S.reportSummaries.clear(); S.reportSummaryFetched.clear();
  S.reportMetaFetched = false; S.reportSummarizedUpTo = '';
  S.unloadClosedLists.clear(); S.unloadCursor = null; S.unloadHasMore = false; S.unloadLoading = false; S.unloadLoadedMode = null;
  S.searchEvents.clear(); S.searchEventsSince = null;
  S.listEditLogs.clear(); S.listEditLogsSince = null; S.listEditLogsRulesWarn = false;
  stopTabSubs();
  startLists();
  switchTab(S.activeTab);
}

/* ====================================================================
   画面：ログイン／認証／タブ権限
   ==================================================================== */
function showConnectionError(e){
  let errBox = document.getElementById('firebaseFatalError');
  if(!errBox){
    errBox = document.createElement('div');
    errBox.id = 'firebaseFatalError';
    errBox.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.95);z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box';
    document.body.appendChild(errBox);
  }
  const m = String((e && e.message) || e);
  errBox.innerHTML = `
    <div style="background:#fff;border-radius:16px;padding:28px;max-width:520px;border:2px solid #dc2626;box-shadow:0 25px 50px rgba(0,0,0,.5);text-align:center">
      <div style="font-size:36px;margin-bottom:8px">🚫</div>
      <h2 style="margin:0 0 10px;font-size:20px;color:#991b1b;font-weight:800">Firebase本番接続エラー</h2>
      <p style="color:#334155;font-size:14px;line-height:1.6;margin:0 0 16px">
        Firebase本番データベースへの接続に失敗しました。<br>
        データの保護のため、保存および更新を一時停止しています。
      </p>
      <div style="background:#fef2f2;border:1px solid #fecaca;padding:12px;border-radius:8px;font-size:12px;color:#b91c1c;word-break:break-all;text-align:left;margin-bottom:16px">
        ${esc(m)}
      </div>
      <button onclick="window.location.reload()" style="padding:10px 20px;font-size:14px;font-weight:700;background:#2563eb;color:#fff;border:0;border-radius:8px;cursor:pointer">
        ページを再読み込みして再接続
      </button>
    </div>
  `;
}

function ui(){
  if(document.getElementById('authOverlay')) return;
  const st = document.createElement('style'); st.textContent = `
  body.locked>*:not(#authOverlay):not(#syncToast):not(#conflictDialog):not(#firebaseFatalError){display:none!important}
  body:not(.locked) #authOverlay{display:none!important}
  body.locked #authOverlay{display:flex!important}
  #authOverlay{position:fixed;inset:0;background:rgba(15,23,42,.85);backdrop-filter:blur(5px);display:flex;align-items:center;justify-content:center;z-index:5000;padding:16px;box-sizing:border-box}
  #authOverlay .card{background:#fff;border-radius:20px;padding:28px;width:min(94vw,420px);box-shadow:0 20px 45px -10px rgba(0,0,0,.35);border:1px solid #cbd5e1;box-sizing:border-box}
  #authOverlay h1{font-size:22px;margin:0;font-weight:800;color:#0f172a;letter-spacing:-0.02em}
  #authOverlay p{margin:0 0 16px;color:#64748b;font-size:13px}
  #authOverlay label{display:block;font-size:12px;font-weight:700;color:#334155;margin:12px 0 4px}
  #authOverlay input{width:100%;box-sizing:border-box;padding:11px 14px;font-size:15px;border:1.5px solid #cbd5e1;border-radius:10px;background:#f8fafc;outline:none;transition:border-color .15s}
  #authOverlay input:focus{border-color:#2563eb;background:#fff;box-shadow:0 0 0 3px rgba(37,99,235,.15)}
  #authOverlay .btn-primary{width:100%;box-sizing:border-box;margin-top:16px;padding:12px;font-size:15px;font-weight:700;background:#2563eb;color:#fff;border:0;border-radius:10px;cursor:pointer;transition:background .15s}
  #authOverlay .btn-primary:hover{background:#1d4ed8}
  #authOverlay .btn-secondary{width:100%;box-sizing:border-box;margin-top:8px;padding:10px;font-size:13px;font-weight:600;background:#f1f5f9;color:#334155;border:1px solid #cbd5e1;border-radius:10px;cursor:pointer;transition:background .15s}
  #authOverlay .btn-secondary:hover{background:#e2e8f0}
  #authOverlay .msg{margin-top:12px;color:#b91c1c;font-size:13px;min-height:18px;line-height:1.4}
  #syncToast{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:6000;display:flex;flex-direction:column;gap:6px;width:min(94vw,520px)}
  .sync-toast{background:#0f172a;color:#fff;padding:10px 14px;border-radius:10px;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.3)}
  .sync-toast.err{background:#b91c1c}.sync-toast.warn{background:#b45309}
  .user-box{margin-left:auto;display:flex;align-items:center;gap:8px;font-size:12px;color:#fff}
  .user-box button{background:rgba(255,255,255,.15);color:#fff;border:1px solid rgba(255,255,255,.4);border-radius:8px;padding:3px 10px;font-size:12px;cursor:pointer}
  body.not-admin .admin-only{display:none!important}
  .page.forbidden{display:none!important}
  `;
  document.head.appendChild(st);

  const ov = document.createElement('div'); ov.id = 'authOverlay';
  ov.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
      <h1>生産管理システム</h1>
      <span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe">本番認証</span>
    </div>
    <p>Firebase Authentication 社員ログイン</p>

    <div id="authForm">
      <label>社員ID または メールアドレス</label>
      <input id="authId" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="例: suzuki">
      <label>パスワード</label>
      <input id="authPw" type="password" autocomplete="current-password" placeholder="パスワードを入力">
      <button id="authBtn" type="button" class="btn-primary">ログイン</button>
    </div>

    <!-- 初回／変更時のパスワード設定フォーム -->
    <div id="authPwForm" style="display:none">
      <p id="authPwHint" style="font-size:13px;color:#334155;margin-bottom:10px">新しいパスワード（10文字以上）を設定してください。</p>
      <label>新しいパスワード</label>
      <input id="authNew1" type="password" autocomplete="new-password" placeholder="10文字以上">
      <label>もう一度入力</label>
      <input id="authNew2" type="password" autocomplete="new-password" placeholder="もう一度入力">
      <button id="authPwBtn" type="button" class="btn-primary">パスワードを設定して開始</button>
      <button id="authPwCancelBtn" type="button" class="btn-secondary">← ログイン画面に戻る</button>
    </div>

    <div class="msg" id="authMsg"></div>
  </div>`;
  document.body.appendChild(ov);

  document.getElementById('authBtn').onclick = doLogin;
  document.getElementById('authPwBtn').onclick = doChangePw;
  document.getElementById('authPwCancelBtn').onclick = () => {
    if(S.changingPw && S.staff){
      S.changingPw = false;
      document.body.classList.remove('locked');
      document.getElementById('authPwForm').style.display = 'none';
      return;
    }
    if(S.store && S.store.auth) S.store.auth.signOut().catch(() => {});
    showLogin();
  };

  document.getElementById('authPw').addEventListener('keydown', e => { if(e.key === 'Enter') doLogin(); });
  document.getElementById('authId').addEventListener('keydown', e => { if(e.key === 'Enter') doLogin(); });
}

const msg = t => { const m = document.getElementById('authMsg'); if(m) m.textContent = t || ''; };

async function doLogin(){
  const idEl = document.getElementById('authId'), pwEl = document.getElementById('authPw');
  if(!idEl || !pwEl) return;
  const rawId = idEl.value.trim().toLowerCase();
  const rawPw = pwEl.value.trim();
  if(!rawId || !rawPw){ msg('社員IDとパスワードを入力してください'); return; }
  msg('');
  const btn = document.getElementById('authBtn');
  if(btn) btn.disabled = true;
  try {
    if(!S.store){
      S.store = await makeFirestore();
      initAuthListener();
    }
    await S.store.auth.signIn(idToEmail(rawId), rawPw);
  } catch(e) {
    console.error('Login error:', e);
    const code = String((e && e.code) || '');
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found' || code === 'auth/invalid-email') {
      msg('社員IDまたはパスワードが正しくありません');
    } else if (code === 'auth/too-many-requests') {
      msg('ログイン試行が多すぎます。しばらく待ってから再度お試しください');
    } else if (code === 'auth/network-request-failed') {
      msg('ネットワークエラーでFirebaseに接続できませんでした。通信環境をご確認ください');
    } else {
      msg('ログインに失敗しました（' + (code || (e && e.message) || '不明なエラー') + '）');
    }
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function doChangePw(){
  const pw1El = document.getElementById('authNew1'), pw2El = document.getElementById('authNew2');
  const a = pw1El.value.trim(), b = pw2El.value.trim();
  if(a.length < 10){ msg('パスワードは10文字以上にしてください（前後の空白は除かれます）'); return; }
  if(a !== b){ msg('2つのパスワードが一致しません'); return; }
  try {
    await S.store.auth.changePassword(a);
    pw1El.value = ''; pw2El.value = '';
    const cur = await S.store.docGet('staff', S.uid);
    const nv = (cur.version || 0) + 1;
    await S.store.runTx(async tx => {
      tx.update('staff', S.uid, [
        { p: ['mustChangePassword'], v: false },
        { p: ['version'], v: nv },
        { p: ['updatedAt'], v: TS },
        { p: ['updatedBy'], v: S.uid }
      ]);
    });
    msg(''); S.staff.mustChangePassword = false; S.changingPw = false; enter();
  } catch(e) {
    msg('パスワードを変更できませんでした：' + (e.code || e.message));
  }
}

function showLogin(m){
  stopData(); S.started = false;
  const B = S.B;
  if(B){
    B.setLists([]); B.setEvents([]); B.setMeta({}); B.setStageBoard({}); B.setDeliveryBoard([]);
    if(B.setListEditLogs) B.setListEditLogs([]);
    S.base.lists.clear(); S.base.events.clear(); S.base.boards.clear(); S.raw.clear();
    S.reportClosedLists.clear(); S.reportClosedBases.clear(); S.reportLoadedSince = null;
    S.reportSummaries.clear(); S.reportSummaryFetched.clear();
    S.reportMetaFetched = false; S.reportSummarizedUpTo = '';
    S.unloadClosedLists.clear(); S.unloadCursor = null; S.unloadHasMore = false; S.unloadLoading = false; S.unloadLoadedMode = null;
    S.searchEvents.clear(); S.searchEventsSince = null;
    S.listEditLogs.clear(); S.listEditLogsSince = null; S.listEditLogsRulesWarn = false;
    B.renderSoon();
  }
  document.body.classList.add('locked');
  const ov = document.getElementById('authOverlay');
  if(ov) ov.style.display = 'flex';
  const authForm = document.getElementById('authForm');
  const authPwForm = document.getElementById('authPwForm');
  if(authForm) authForm.style.display = '';
  if(authPwForm) authPwForm.style.display = 'none';
  msg(m || '');
}

function applyPerms(){
  const st = S.staff, adm = Policy.admin(st);
  document.body.classList.toggle('not-admin', !adm);

  // 15業務タブの表示・非表示（許可されていないタブはUIから完全に隠す）
  document.querySelectorAll('nav button[data-page]').forEach(b => {
    const p = b.dataset.page;
    const ok = p === 'staff' ? adm : Policy.hasTab(st, p);
    b.style.display = ok ? '' : 'none';
  });

  // ページコンテナへのアクセス制限
  document.querySelectorAll('.page').forEach(sec => {
    const p = sec.id;
    const ok = p === 'staff' ? adm : Policy.hasTab(st, p);
    sec.classList.toggle('forbidden', !ok);
  });

  // 現在のタブが非許可なら最初の許可タブへ自動遷移
  const act = document.querySelector('nav button.active');
  if(!act || act.style.display === 'none'){
    const first = [...document.querySelectorAll('nav button[data-page]')].find(b => b.style.display !== 'none');
    if(first) first.click();
  }

  // 画面ヘッダーのユーザー情報
  let ub = document.querySelector('.user-box');
  if(!ub){
    ub = document.createElement('div');
    ub.className = 'user-box';
    const hdr = document.querySelector('header');
    if(hdr) hdr.appendChild(ub);
  }
  if(ub){
    ub.innerHTML = `<span>${esc(st.name || st.staffId)}（${adm ? '管理者' : '一般社員'}）</span><button id="ubPw" type="button">パスワード変更</button><button id="ubOut" type="button">ログアウト</button>`;
    const outBtn = document.getElementById('ubOut'); if(outBtn) outBtn.onclick = () => Sync.logout();
    const pwBtn = document.getElementById('ubPw'); if(pwBtn) pwBtn.onclick = () => {
      document.body.classList.add('locked');
      document.getElementById('authForm').style.display = 'none';
      document.getElementById('authPwForm').style.display = '';
      document.getElementById('authPwHint').textContent = '新しいパスワード（10文字以上）を入力してください。';
      S.changingPw = true;
    };
  }
  if(S.B && S.B.onStaffChange){
    try{ S.B.onStaffChange(st); }catch(e){}
  }
}

async function enter(){
  const ov = document.getElementById('authOverlay');
  const authForm = document.getElementById('authForm');
  const authPwForm = document.getElementById('authPwForm');
  if(authForm) authForm.style.display = 'none';
  if(S.staff && S.staff.mustChangePassword){
    if(ov) ov.style.display = 'flex';
    document.body.classList.add('locked');
    if(authPwForm) authPwForm.style.display = '';
    const hint = document.getElementById('authPwHint');
    if(hint) hint.textContent = '新しいパスワード（10文字以上）を設定してください。';
    return;
  }
  if(authPwForm) authPwForm.style.display = 'none';
  if(ov) ov.style.display = 'none';
  document.body.classList.remove('locked');
  applyPerms();
  toast('ログインしました（' + (S.staff.name || S.staff.staffId) + '）');

  if(!S.started){
    S.started = true;
    startLists();
    switchTab(S.activeTab);
    if(S.enableAudit){
      try {
        await S.store.runTx(async tx => {
          tx.set('auditLogs', `login__${S.uid}__${Date.now()}`, { at: TS, by: S.uid, byId: S.staff.staffId, col: 'auth', docId: S.uid, op: 'login', version: 0, fields: [] });
        });
      } catch(e){}
    }
  } else {
    switchTab(S.activeTab);
  }
}

/* ====================================================================
   社員管理画面（管理者専用・タブ別チェックボックス設定）
   ==================================================================== */
window.toggleStaffRow = function(uid){
  const body = document.getElementById('staffDetail_' + uid);
  const icon = document.getElementById('staffToggleIcon_' + uid);
  const btn = document.getElementById('staffToggleBtn_' + uid);
  if(!body) return;
  const isHidden = body.style.display === 'none';
  body.style.display = isHidden ? 'block' : 'none';
  if(icon) icon.textContent = isHidden ? '▼' : '▶';
  if(btn) btn.textContent = isHidden ? '閉じる ▲' : '権限を編集 ▼';
  if(isHidden) STAFF_OPEN_UIDS.add(uid); else STAFF_OPEN_UIDS.delete(uid);
};

window.expandAllStaff = function(open){
  STAFF_CACHE.forEach(r => {
    const body = document.getElementById('staffDetail_' + r.id);
    const icon = document.getElementById('staffToggleIcon_' + r.id);
    const btn = document.getElementById('staffToggleBtn_' + r.id);
    if(body){
      body.style.display = open ? 'block' : 'none';
      if(icon) icon.textContent = open ? '▼' : '▶';
      if(btn) btn.textContent = open ? '閉じる ▲' : '権限を編集 ▼';
    }
    if(open) STAFF_OPEN_UIDS.add(r.id); else STAFF_OPEN_UIDS.delete(r.id);
  });
};

window.filterStaffList = function(q){
  const term = String(q || '').trim().toLowerCase();
  document.querySelectorAll('.staff-row').forEach(el => {
    const hay = (el.dataset.search || '').toLowerCase();
    el.style.display = (!term || hay.includes(term)) ? '' : 'none';
  });
};

window.onStaffRoleChange = function(uid, newRole){
  const isAdmin = newRole === 'admin';
  const grid = document.getElementById('tabGrid_' + uid);
  const notice = document.getElementById('adminTabNotice_' + uid);
  if(grid){
    grid.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      if(isAdmin){ cb.checked = true; cb.disabled = true; }
      else { cb.disabled = false; }
    });
  }
  if(notice) notice.style.display = isAdmin ? 'block' : 'none';
  const row = document.querySelector(`.staff-row[data-uid="${CSS.escape(uid)}"]`);
  const siteSel = row ? row.querySelector('[data-f=siteScope]') : null;
  if(siteSel){
    if(isAdmin){ siteSel.value = 'all'; siteSel.disabled = true; }
    else { siteSel.disabled = false; }
  }
};

function renderStaffAdmin(docs){
  if(docs) STAFF_CACHE = docs;
  const box = document.getElementById('staffBody');
  if(!box || !Policy.admin(S.staff)) return;
  const rows = STAFF_CACHE.slice().sort((a, b) => String(a.data.staffId).localeCompare(String(b.data.staffId)));
  const adminsActive = rows.filter(r => r.data.role === 'admin' && r.data.active).length;

  box.innerHTML = `<div class="panel"><h2>社員情報の登録（Firebaseコンソール作成後の紐付け）</h2>
   <p class="help">
     ※ 本システムはFirebase無料プラン運用の安全のため、ユーザーアカウントはFirebaseコンソールのAuthentication画面で作成します。<br>
     作成されたユーザーの「UID」をコピーし、ここで社員情報と権限を紐付けて登録してください。
   </p>
   <div class="row">
     <div class="field"><label>Firebase UID（AuthenticationのユーザーUID）</label><input id="stfUid" autocomplete="off" placeholder="例: aB3dE... (Firebaseコンソールからコピー)"></div>
     <div class="field"><label>社員ID（半角英数字）</label><input id="stfId" autocomplete="off" placeholder="例: suzuki"></div>
     <div class="field"><label>表示名（氏名）</label><input id="stfName" placeholder="例: 鈴木 健一"></div>
   </div>
   <div class="row">
     <div class="field"><label>権限ロール</label><select id="stfRole"><option value="staff" selected>一般社員（許可タブのみ利用）</option><option value="admin">管理者（全機能・全タブ・社員管理）</option></select></div>
     <div class="field"><label>表示拠点（荷下ろし以外）</label><select id="stfSiteScope"><option value="all" selected>両拠点（切替可）</option><option value="鈴鹿">鈴鹿のみ（S）</option><option value="亀山">亀山のみ（K）</option></select></div>
   </div>
   <p class="help" style="margin:0 0 8px">※ 「鈴鹿のみ／亀山のみ」に設定すると、切断・バンドソー・キリ穴・ショット・開先・曲げ・積み込み等の各画面でその拠点のみ固定表示されます（「荷下ろし」は両拠点まとめて表示できます）。管理者は常に両拠点切替可です。</p>
   <button class="btn" type="button" id="stfAdd">社員情報を登録</button>
   <div class="help" id="stfMsg" style="margin-top:6px"></div>
  </div>
  <div class="panel">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px;border-bottom:1px solid #e2e8f0;padding-bottom:10px">
      <h2 style="margin:0;font-size:15px;font-weight:700;color:#0f172a">登録済み社員一覧とタブ別権限設定（${rows.length}人 / 有効な管理者 ${adminsActive}人）</h2>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn small secondary" onclick="window.expandAllStaff(true)">すべて開く ▼</button>
        <button type="button" class="btn small secondary" onclick="window.expandAllStaff(false)">すべて閉じる ▲</button>
      </div>
    </div>
    <div style="margin-bottom:12px">
      <input id="staffSearchInput" type="text" placeholder="🔍 社員名・社員ID・UIDで絞り込み検索（20人以上でもすぐ見つかります）..." style="padding:8px 12px;font-size:13px;width:100%;border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc" oninput="window.filterStaffList(this.value)">
    </div>
    <div id="staffListContainer">
      ${rows.map(r => staffRow(r, adminsActive)).join('') || '<div class="empty">登録されている社員がいません</div>'}
    </div>
  </div>`;

  document.getElementById('stfAdd').onclick = addStaffRecord;
  box.querySelectorAll('[data-staff-toggle]').forEach(el => { el.onclick = () => window.toggleStaffRow(el.dataset.staffToggle); });
  box.querySelectorAll('[data-staff-role]').forEach(sel => { sel.onchange = () => window.onStaffRoleChange(sel.dataset.staffRole, sel.value); });
  box.querySelectorAll('[data-save]').forEach(b => b.onclick = () => saveStaff(b.dataset.save));
  box.querySelectorAll('[data-del]').forEach(b => b.onclick = () => deleteStaff(b.dataset.del));
}

function staffRow(r, adminsActive){
  const d = r.data, self = r.id === S.uid;
  const isAdmin = d.role === 'admin';
  const allowed = d.allowedTabs || [];
  const isOpen = STAFF_OPEN_UIDS.has(r.id);

  // 担当工程・許可タブの概要ラベルチップ（閉じた状態でも一目で誰が何を担当しているかわかる）
  let summaryBadges = '';
  if(isAdmin){
    summaryBadges = '<span style="font-size:11px;padding:2px 7px;background:#dbeafe;color:#1e40af;border-radius:4px;font-weight:700">全タブ許可</span>';
  } else if(!allowed.length){
    summaryBadges = '<span style="font-size:11px;padding:2px 7px;background:#fef3c7;color:#92400e;border-radius:4px">許可タブなし</span>';
  } else {
    const tabLabels = allowed.map(tid => {
      const found = ALL_BUSINESS_TABS.find(t => t.id === tid);
      return found ? found.label : tid;
    });
    const maxShow = 4;
    const chips = tabLabels.slice(0, maxShow).join('・');
    const extra = tabLabels.length > maxShow ? ` 他${tabLabels.length - maxShow}件` : '';
    summaryBadges = `<span style="font-size:11px;padding:2px 7px;background:#dcfce7;color:#166534;border-radius:4px;font-weight:700">許可 ${allowed.length}タブ</span>
      <span style="font-size:11px;color:#64748b;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(tabLabels.join(', '))}">（${esc(chips)}${extra}）</span>`;
  }

  const tabsHtml = ALL_BUSINESS_TABS.map(t => {
    const checked = isAdmin || allowed.includes(t.id);
    const disabled = isAdmin ? 'disabled' : '';
    return `<label style="display:flex;align-items:center;gap:6px;padding:6px 8px;background:${checked ? '#f0fdf4' : '#f8fafc'};border:1px solid ${checked ? '#bbf7d0' : '#e2e8f0'};border-radius:6px;cursor:${isAdmin ? 'default' : 'pointer'};font-size:12px">
      <input type="checkbox" name="tab_${esc(r.id)}" value="${esc(t.id)}" ${checked ? 'checked' : ''} ${disabled}>
      <span style="font-weight:${checked ? '700' : '400'};color:${checked ? '#166534' : '#475569'}">${esc(t.label)}</span>
      <code style="font-size:10px;color:#94a3b8;margin-left:auto">${esc(t.id)}</code>
    </label>`;
  }).join('');

  const siteScope = isAdmin ? 'all' : ((d.siteScope === '鈴鹿' || d.siteScope === '亀山') ? d.siteScope : 'all');
  const siteBadge = siteScope === '亀山'
    ? '<span style="font-size:11px;font-weight:700;padding:2px 7px;border-radius:4px;background:#fef3c7;color:#92400e;border:1px solid #fcd34d">亀山のみ</span>'
    : siteScope === '鈴鹿'
      ? '<span style="font-size:11px;font-weight:700;padding:2px 7px;border-radius:4px;background:#dbeafe;color:#1e40af;border:1px solid #93c5fd">鈴鹿のみ</span>'
      : '';
  const searchIndex = `${d.staffId || ''} ${d.name || ''} ${r.id} ${isAdmin ? '管理者 admin' : '一般社員 staff'} ${siteScope === 'all' ? '両拠点' : siteScope + 'のみ'} ${allowed.join(' ')}`;

  return `<div class="staff-row ${d.active ? '' : 'off'}" data-uid="${esc(r.id)}" data-search="${esc(searchIndex)}" style="background:#fff;border:1px solid #cbd5e1;border-radius:10px;margin-bottom:8px;box-shadow:0 1px 3px rgba(0,0,0,.04);overflow:hidden">
    <!-- クリックで開閉できるヘッダー行（20人並んでも一覧でスッキリ見渡せる） -->
    <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:#f8fafc;cursor:pointer;user-select:none;gap:10px;flex-wrap:wrap" data-staff-toggle="${esc(r.id)}">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span id="staffToggleIcon_${esc(r.id)}" style="font-size:12px;color:#64748b;width:14px;display:inline-block">${isOpen ? '▼' : '▶'}</span>
        <b style="font-size:15px;color:#0f172a">${esc(d.staffId)}</b>
        <span style="font-size:14px;color:#334155;font-weight:600">${esc(d.name || '')}</span>
        <span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:${isAdmin ? '#eff6ff' : '#f1f5f9'};color:${isAdmin ? '#1d4ed8' : '#475569'};border:1px solid ${isAdmin ? '#bfdbfe' : '#cbd5e1'}">
          ${isAdmin ? '管理者' : '一般社員'}
        </span>
        ${siteBadge}
        <span style="font-size:12px;color:${d.active ? '#059669' : '#dc2626'};font-weight:700">
          ${d.active ? '● 有効' : '× 無効'}${self ? '（ログイン中）' : ''}
        </span>
        ${summaryBadges}
      </div>
      <button id="staffToggleBtn_${esc(r.id)}" type="button" class="btn small secondary" style="font-size:11px;padding:3px 9px;pointer-events:none">
        ${isOpen ? '閉じる ▲' : '権限を編集 ▼'}
      </button>
    </div>

    <!-- 開閉する権限設定フォーム部分 -->
    <div id="staffDetail_${esc(r.id)}" style="display:${isOpen ? 'block' : 'none'};padding:14px;border-top:1px solid #e2e8f0;background:#fff">
      <div style="font-size:11px;color:#94a3b8;margin-bottom:8px">
        Firebase UID: <code style="font-size:11px;color:#64748b">${esc(r.id)}</code>
      </div>
      ${self ? `<div class="help" style="color:#64748b">※ ログイン中の自分自身のアカウント権限は変更できません。</div>` : `
        <div class="row" style="margin-top:6px;gap:12px">
          <div class="field" style="flex:1"><label>権限ロール</label>
            <select data-f="role" data-staff-role="${esc(r.id)}">
              <option value="staff" ${!isAdmin ? 'selected' : ''}>一般社員（許可タブのみ利用）</option>
              <option value="admin" ${isAdmin ? 'selected' : ''}>管理者（全機能・全タブ・社員管理）</option>
            </select>
          </div>
          <div class="field" style="flex:1"><label>アカウント状態</label>
            <select data-f="active">
              <option value="1" ${d.active ? 'selected' : ''}>有効</option>
              <option value="0" ${d.active ? '' : 'selected'}>無効（ログインしてもアクセス遮断）</option>
            </select>
          </div>
          <div class="field" style="flex:1"><label>表示拠点（荷下ろし以外）</label>
            <select data-f="siteScope" ${isAdmin ? 'disabled' : ''}>
              <option value="all" ${siteScope === 'all' ? 'selected' : ''}>両拠点（切替可）</option>
              <option value="鈴鹿" ${siteScope === '鈴鹿' ? 'selected' : ''}>鈴鹿のみ（S）</option>
              <option value="亀山" ${siteScope === '亀山' ? 'selected' : ''}>亀山のみ（K）</option>
            </select>
          </div>
        </div>
        <div style="margin:10px 0 6px">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
            <label style="font-size:12px;font-weight:700;color:#334155">タブ別利用許可（閲覧・編集）：</label>
            <span style="font-size:11px;color:#64748b">チェックあり＝閲覧・編集可能 ／ チェックなし＝アクセス不可（非表示）</span>
          </div>
          <div id="tabGrid_${esc(r.id)}" style="display:grid;grid-template-columns:repeat(auto-fill, minmax(170px, 1fr));gap:6px">
            ${tabsHtml}
          </div>
          <div id="adminTabNotice_${esc(r.id)}" style="${isAdmin ? 'display:block' : 'display:none'};margin-top:4px;font-size:11px;color:#2563eb;font-weight:600">
            ※ 管理者はすべてのタブと機能が自動的に許可されます。
          </div>
        </div>
        <div style="margin:8px 0;padding:8px 10px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:6px">
          <label class="inline-check" style="display:inline-flex;gap:6px;align-items:center;font-size:12px;color:#334155">
            <input type="checkbox" data-f="deleteList" ${d.actions && d.actions.deleteList ? 'checked' : ''}>
            <span><b>リストの削除を許可</b>（「リスト登録」タブが許可されている場合のみ有効）</span>
          </label>
        </div>
        <div style="margin-top:10px;display:flex;justify-content:space-between;align-items:center;gap:8px">
          <button class="btn small" type="button" data-save="${esc(r.id)}">権限設定を保存</button>
          <button class="btn small" type="button" data-del="${esc(r.id)}" style="background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5;cursor:pointer">🗑️ 社員を削除</button>
        </div>
      `}
    </div>
  </div>`;
}

async function addStaffRecord(){
  const uid = document.getElementById('stfUid').value.trim();
  const id = document.getElementById('stfId').value.trim().toLowerCase();
  const name = document.getElementById('stfName').value.trim();
  const role = document.getElementById('stfRole').value;
  const siteScopeRaw = document.getElementById('stfSiteScope') ? document.getElementById('stfSiteScope').value : 'all';
  const siteScope = role === 'admin' ? 'all' : ((siteScopeRaw === '鈴鹿' || siteScopeRaw === '亀山') ? siteScopeRaw : 'all');
  const m = document.getElementById('stfMsg');

  if(!uid){ m.textContent = 'Firebase UIDを入力してください'; return; }
  if(!isSafeDocId(uid)){ m.textContent = 'Firebase UIDの形式が不正です（スラッシュ等は使用できません）'; return; }
  if(!id){ m.textContent = '社員IDを入力してください'; return; }
  if(!name){ m.textContent = '表示名を入力してください'; return; }

  try {
    const initialTabs = role === 'admin' ? TAB_IDS : [];
    await S.store.runTx(async tx => {
      const ex = await tx.get('staff', uid);
      if(ex) throw new Error('このUIDは既に登録されています');
      tx.set('staff', uid, {
        staffId: id,
        name,
        role,
        active: true,
        siteScope,
        allowedTabs: initialTabs,
        actions: { deleteList: role === 'admin' },
        mustChangePassword: false,
        version: 1,
        createdAt: TS,
        createdBy: S.uid,
        updatedAt: TS,
        updatedBy: S.uid
      });
      if(S.enableAudit){
        tx.set('auditLogs', logId('staff', uid, 1), auditDoc('staff', uid, 1, 'create', [], {}));
      }
    });
    m.textContent = `「${name}」(${id}) を登録しました。下の一覧で利用許可タブを設定してください。`;
    ['stfUid', 'stfId', 'stfName'].forEach(i => document.getElementById(i).value = '');
    if(document.getElementById('stfSiteScope')) document.getElementById('stfSiteScope').value = 'all';
  } catch(e) {
    m.textContent = '登録に失敗しました：' + (e.message || e);
  }
}

async function saveStaff(uid){
  const row = document.querySelector(`.staff-row[data-uid="${CSS.escape(uid)}"]`);
  const cur = STAFF_CACHE.find(x => x.id === uid);
  if(!row || !cur || uid === S.uid) return;

  const role = row.querySelector('[data-f=role]').value;
  const active = row.querySelector('[data-f=active]').value === '1';
  const del = row.querySelector('[data-f=deleteList]').checked;
  const siteSel = row.querySelector('[data-f=siteScope]');
  const siteScopeRaw = siteSel ? siteSel.value : 'all';
  const siteScope = role === 'admin' ? 'all' : ((siteScopeRaw === '鈴鹿' || siteScopeRaw === '亀山') ? siteScopeRaw : 'all');

  let allowedTabs = [];
  if(role === 'admin'){
    allowedTabs = TAB_IDS.slice();
  } else {
    row.querySelectorAll(`input[name="tab_${CSS.escape(uid)}"]:checked`).forEach(cb => {
      allowedTabs.push(cb.value);
    });
  }

  const wasAdminActive = cur.data.role === 'admin' && cur.data.active;
  const willAdminActive = role === 'admin' && active;
  if(wasAdminActive && !willAdminActive && STAFF_CACHE.filter(x => x.data.role === 'admin' && x.data.active).length <= 1){
    alert('有効な管理者が0人になってしまうため変更できません。');
    return;
  }

  const prevSiteScope = (cur.data.siteScope === '鈴鹿' || cur.data.siteScope === '亀山') ? cur.data.siteScope : 'all';
  const next = { role, active, siteScope, allowedTabs, actions: { deleteList: del } };
  const ops = diff({
    role: cur.data.role,
    active: cur.data.active,
    siteScope: prevSiteScope,
    allowedTabs: cur.data.allowedTabs || [],
    actions: cur.data.actions || {}
  }, next);

  if(!ops.length){ toast('変更はありません'); return; }
  try {
    await S.store.runTx(async tx => {
      const c = await tx.get('staff', uid);
      const nv = (c.version || 0) + 1;
      tx.update('staff', uid, [
        ...ops,
        { p: ['version'], v: nv },
        { p: ['updatedAt'], v: TS },
        { p: ['updatedBy'], v: S.uid }
      ]);
      if(S.enableAudit){
        tx.set('auditLogs', logId('staff', uid, nv), auditDoc('staff', uid, nv, 'permission', ops, c));
      }
    });
    toast('社員の権限設定を保存しました');
  } catch(e) {
    toast('保存できませんでした：' + (e.message || e), 'err');
  }
}

async function deleteStaff(uid){
  if(uid === S.uid){
    alert('ログイン中の自分自身のアカウントは削除できません。');
    return;
  }
  const cur = STAFF_CACHE.find(x => x.id === uid);
  const name = cur ? `${cur.data.name || ''}（ID: ${cur.data.staffId || ''}）` : uid;

  const wasAdminActive = cur && cur.data.role === 'admin' && cur.data.active;
  if(wasAdminActive && STAFF_CACHE.filter(x => x.data.role === 'admin' && x.data.active).length <= 1){
    alert('有効な管理者が0人になってしまうため削除できません。');
    return;
  }

  if(!confirm(`社員「${name}」を削除しますか？\n\n【注意】\n削除すると、この社員情報は一覧から消去され、システムにログインできなくなります。`)){
    return;
  }

  try {
    await S.store.runTx(async tx => {
      tx.delete('staff', uid);
      if(S.enableAudit){
        tx.set('auditLogs', logId('staff', uid, Date.now()), {
          at: TS, by: S.uid, byId: (S.staff && S.staff.staffId) || S.uid, col: 'staff', docId: uid, op: 'delete', version: 0, fields: []
        });
      }
    });
    toast(`社員「${name}」の登録情報を削除しました`);
  } catch(e) {
    toast('削除できませんでした：' + (e.message || e), 'err');
  }
}

/* ====================================================================
   不要データ・履歴整理（過去の操作履歴・削除済みゴミ箱・古い修正履歴）
   ==================================================================== */
async function cleanupUnusedData(){
  if(!Policy.admin(S.staff)) throw new Error('管理者のみ実行できます');
  toast('不要データ（過去の操作履歴・削除済みゴミ箱）を検索中...');
  let audits = [], delLists = [], delEvents = [];
  try { audits = await S.store.colGet('auditLogs', null); } catch(e){}
  try { delLists = await S.store.colGet('lists', { field: 'deleted', op: '==', value: true }); } catch(e){}
  try { delEvents = await S.store.colGet('events', { field: 'deleted', op: '==', value: true }); } catch(e){}
  const total = audits.length + delLists.length + delEvents.length;
  if(!total){
    alert('削除対象の不要データ（過去の操作履歴・削除済みデータ）はありません。');
    return { audits: 0, lists: 0, events: 0, total: 0 };
  }
  const msgText = [
    '読取回数を減らすため、以下の不要データをFirestoreから完全消去します：',
    `・過去の操作履歴（監査ログ）：${audits.length} 件`,
    `・過去の削除済みリスト：${delLists.length} 件`,
    `・過去の削除済み配送イベント：${delEvents.length} 件`,
    '',
    `合計 ${total} 件を完全に削除しますか？（進行中の案件や日報・修正履歴には影響しません）`
  ].join('\n');
  if(!confirm(msgText)){
    return { audits: 0, lists: 0, events: 0, total: 0, cancelled: true };
  }
  const deleteColDocs = async (col, docs) => {
    let n = 0;
    for(let i = 0; i < docs.length; i += 40){
      const chunk = docs.slice(i, i + 40);
      await S.store.runTx(async tx => {
        chunk.forEach(d => tx.delete(col, d.id));
      });
      n += chunk.length;
    }
    return n;
  };
  const dAudits = await deleteColDocs('auditLogs', audits);
  const dLists = await deleteColDocs('lists', delLists);
  const dEvents = await deleteColDocs('events', delEvents);
  const doneTotal = dAudits + dLists + dEvents;
  toast(`不要データ ${doneTotal} 件を完全消去しました`);
  return { audits: dAudits, lists: dLists, events: dEvents, total: doneTotal };
}

async function purgeOldAuditLogs(){
  const res = await cleanupUnusedData();
  return res.total || 0;
}

async function purgeOldEditLogs(days){
  if(!Policy.admin(S.staff)) throw new Error('管理者のみ実行できます');
  const n = Math.max(1, parseInt(days, 10) || 60);
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(0, 0, 0, 0);
  toast(`${n}日以上前の修正履歴を検索中...`);
  const logs = await S.store.colGet('listEditLogs', { field: 'at', op: '<=', value: d });
  if(!logs.length){
    alert(`${n}日以上経過した修正履歴はありません。`);
    return 0;
  }
  if(!confirm(`${n}日以上前の修正履歴が ${logs.length} 件見つかりました。\nこれらを完全に削除しますか？（案件リストや日報には影響しません）`)){
    return 0;
  }
  let deleted = 0;
  for(let i = 0; i < logs.length; i += 40){
    const chunk = logs.slice(i, i + 40);
    await S.store.runTx(async tx => {
      chunk.forEach(l => tx.delete('listEditLogs', l.id));
    });
    chunk.forEach(l => S.listEditLogs.delete(String(l.id)));
    deleted += chunk.length;
  }
  if(S.B && S.B.setListEditLogs){
    S.B.setListEditLogs([...S.listEditLogs.values()]);
  }
  if(S.B && S.B.renderSoon) S.B.renderSoon();
  toast(`${deleted} 件の古い修正履歴を削除しました`);
  return deleted;
}

/* ====================================================================
   日報サマリー（月別アーカイブ）＋ オンデマンド過去データ読込
   ==================================================================== */
const REP_ALIASES = {"穴あけ":"キリ","キリ穴":"キリ","キリ工程":"キリ","面取り":"開先","開先工程":"開先","ショットブラスト":"ショット","ショット工程":"ショット","切断工程":"切断","バンドソー工程":"バンドソー","帯鋸":"バンドソー","曲げ工程":"曲げ"};
const repNum = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const repNumFrom = v => { const m = String(v ?? '').normalize('NFKC').replace(/,/g, '').match(/\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : null; };
const repNormProc = v => { const raw = typeof v === 'string' ? v : (v && typeof v === 'object' ? (v.name || v.process || v.value || '') : ''); const s = String(raw).trim(); return REP_ALIASES[s] || s; };
const repCutLabel = l => (l.cutMethod || (l.rows || []).find(r => r.processType)?.processType || '') || '未指定';
const repDueStart = l => l.dueStart || l.due || '';
function repDoneDate(l, p){
  const v = l.processDoneDates && l.processDoneDates[p];
  if(v) return v;
  const iso = l.processCompleted && l.processCompleted[p];
  if(!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function repMonthsBetween(start, end){
  if(!start || !end || start > end) return [];
  const out = [];
  let [sy, sm] = start.slice(0, 7).split('-').map(Number);
  const [ey, em] = end.slice(0, 7).split('-').map(Number);
  let guard = 0;
  while((sy < ey || (sy === ey && sm <= em)) && guard++ < 120){
    out.push(`${sy}-${String(sm).padStart(2, '0')}`);
    if(++sm > 12){ sm = 1; sy++; }
  }
  return out;
}
function repMinusDays(ymd, days){
  const d = new Date(ymd + 'T00:00:00');
  if(isNaN(d)) return ymd;
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function repPlusDays(ymd, days){
  return repMinusDays(ymd, -days);
}
function repAddListToEntries(entries, l, targetMonth){
  const rowMats = [];
  const holeDias = {};
  const holeTotal = { holes: 0, qty: 0, w: 0 };
  let listHasRowHoles = false;
  (l.rows || []).forEach(r => {
    const q = repNum(r.qty);
    const w = r.angleWeight != null ? q * repNum(r.angleWeight) : repNum(r.weight);
    const mat = String(r.material || '').trim() || '材質未設定';
    const t = repNumFrom(r.thickness);
    const mk = mat + '\u0001' + (t === null ? '' : String(t));
    rowMats.push({ mk, mat, t, q, w });
    if(r.holes && typeof r.holes === 'object'){
      let rowHoleSum = 0;
      Object.entries(r.holes).forEach(([rawDia, rawCnt]) => {
        const dia = String(rawDia ?? '').normalize('NFKC').replace(/[φΦ]/g, '').trim();
        const hc = repNum(rawCnt);
        if(!dia || !(hc > 0)) return;
        const dObj = holeDias[dia] || (holeDias[dia] = { dia, holes: 0, qty: 0, w: 0 });
        dObj.holes += hc;
        dObj.qty += q;
        dObj.w += w;
        rowHoleSum += hc;
      });
      if(rowHoleSum > 0){
        listHasRowHoles = true;
        holeTotal.holes += rowHoleSum;
        holeTotal.qty += q;
        holeTotal.w += w;
      }
    }
  });
  const holeUntracked = (!listHasRowHoles && repNum(l.holeCount) > 0) ? repNum(l.holeCount) : 0;
  const repSiteOfList = list => {
    if(list && (list.site === '鈴鹿' || list.site === '亀山')) return list.site;
    return /^K/i.test(String(list && list.serial || '')) ? '亀山' : '鈴鹿';
  };
  const repProcessSiteOfList = (list, proc) => {
    const ps = list && list.processSites;
    if(ps && typeof ps === 'object'){
      const v = ps[proc];
      if(v === '鈴鹿' || v === '亀山') return v;
    }
    return repSiteOfList(list);
  };
  const addBucket = (kind, dt, proc, sub, siteVal) => {
    if(!dt || !/^\d{4}-\d{2}-\d{2}$/.test(dt) || dt.slice(0, 7) !== targetMonth) return;
    const site = (siteVal === '鈴鹿' || siteVal === '亀山') ? siteVal : repSiteOfList(l);
    const ek = `${kind}|${dt}|${proc}|${sub}|${site}`;
    const e = entries[ek] || (entries[ek] = { kind, date: dt, proc, sub, site, cnt: 0, mats: {} });
    e.cnt += 1;
    rowMats.forEach(rm => {
      const m = e.mats[rm.mk] || (e.mats[rm.mk] = { mat: rm.mat, t: rm.t, qty: 0, w: 0 });
      m.qty += rm.q;
      m.w += rm.w;
    });
    if(kind === 'done' && proc === 'キリ'){
      Object.entries(holeDias).forEach(([dia, hd]) => {
        e.holeDias = e.holeDias || {};
        const dst = e.holeDias[dia] || (e.holeDias[dia] = { dia, holes: 0, qty: 0, w: 0 });
        dst.holes += hd.holes;
        dst.qty += hd.qty;
        dst.w += hd.w;
      });
      if(holeTotal.holes > 0){
        e.holeTotal = e.holeTotal || { holes: 0, qty: 0, w: 0 };
        e.holeTotal.holes += holeTotal.holes;
        e.holeTotal.qty += holeTotal.qty;
        e.holeTotal.w += holeTotal.w;
      }
      if(holeUntracked > 0){
        e.holeUntracked = (e.holeUntracked || 0) + holeUntracked;
      }
    }
  };
  if(repCutLabel(l) === '外注'){
    addBucket('outcut', repDueStart(l), '切断', '外注', repSiteOfList(l));
  }
  const seen = new Set();
  (l.processes || []).map(repNormProc).forEach(p => {
    if(seen.has(p)) return; seen.add(p);
    if(p === 'バンドソー' || !l.processStatus || l.processStatus[p] !== 'done') return;
    const dt = repDoneDate(l, p);
    const sub = p === '切断' ? repCutLabel(l) : '';
    addBucket('done', dt, p, sub, repProcessSiteOfList(l, p));
  });
}
function repAffectedMonths(l){
  const ms = new Set();
  if(repCutLabel(l) === '外注'){
    const dt = repDueStart(l);
    if(dt && /^\d{4}-\d{2}-\d{2}$/.test(dt)) ms.add(dt.slice(0, 7));
  }
  (l.processes || []).map(repNormProc).forEach(p => {
    if(p === 'バンドソー' || !l.processStatus || l.processStatus[p] !== 'done') return;
    const dt = repDoneDate(l, p);
    if(dt && /^\d{4}-\d{2}-\d{2}$/.test(dt)) ms.add(dt.slice(0, 7));
  });
  return [...ms];
}

async function upsertReportSummaries(targetLists){
  const byMonth = new Map();
  (targetLists || []).forEach(l => {
    repAffectedMonths(l).forEach(m => {
      if(!byMonth.has(m)) byMonth.set(m, []);
      byMonth.get(m).push(l);
    });
  });
  for(const [month, mLists] of byMonth.entries()){
    let updatedDoc = null;
    await S.store.runTx(async tx => {
      const cur = await tx.get('reportSummaries', month);
      const archived = Array.isArray(cur && cur.archivedSerials) ? [...cur.archivedSerials] : [];
      const archSet = new Set(archived.map(String));
      const pending = mLists.filter(l => !archSet.has(String(l.serial)));
      if(!pending.length) return;
      const entries = clone((cur && cur.entries) || {});
      pending.forEach(l => {
        repAddListToEntries(entries, l, month);
        const sid = String(l.serial);
        if(!archSet.has(sid)){ archSet.add(sid); archived.push(sid); }
      });
      const nv = ((cur && cur.version) || 0) + 1;
      updatedDoc = {
        month,
        entries,
        archivedSerials: archived,
        version: nv,
        updatedAt: TS,
        updatedBy: S.uid
      };
      tx.set('reportSummaries', month, updatedDoc);
    });
    if(updatedDoc){
      S.reportSummaries.set(month, updatedDoc);
      S.reportSummaryFetched.add(month);
    }
  }
}

let _unloadPageJob = null;
async function ensureUnloadPage(opts){
  if(!S.store || !S.staff) return;
  while(_unloadPageJob) await _unloadPageJob;
  const o = opts || {};
  const date = String(o.date || '').trim();
  const limitCount = Math.max(10, Math.min(100, Number(o.limitCount) || 50));
  const mode = date ? `date:${date}` : 'recent';
  const tday = today();

  if(date && date >= tday){
    S.unloadLoadedMode = mode;
    S.unloadCursor = null;
    S.unloadHasMore = false;
    return;
  }
  if(!o.reset && !o.loadMore && S.unloadLoadedMode === mode){
    return;
  }
  if(o.loadMore && (!S.unloadHasMore || !S.unloadCursor || S.unloadLoadedMode !== mode)){
    return;
  }
  if(o.reset || S.unloadLoadedMode !== mode){
    S.unloadClosedLists.clear();
    S.unloadCursor = null;
    S.unloadHasMore = false;
    S.unloadLoadedMode = mode;
  }

  S.unloadLoading = true;
  const st = document.getElementById('unloadStatus');
  if(st) st.textContent = o.loadMore ? 'さらに過去の完了案件を読み込み中...' : '過去の積込済み案件を読み込み中...';

  _unloadPageJob = (async () => {
    let updated = false;
    try {
      const filters = date
        ? [{ field: 'closedDay', op: '>=', value: date }, { field: 'closedDay', op: '<', value: tday }]
        : [{ field: 'closedDay', op: '>=', value: repMinusDays(tday, 60) }, { field: 'closedDay', op: '<', value: tday }];
      const docs = await S.store.colGet('lists', filters, {
        orderBy: { field: 'closedDay', dir: date ? 'asc' : 'desc' },
        startAfter: S.unloadCursor || undefined,
        limit: limitCount
      });
      if(docs.length){
        S.unloadCursor = docs[docs.length - 1]._snap || null;
        S.unloadHasMore = docs.length === limitCount;
        docs.forEach(({ id, data }) => {
          if(!data || data.deleted || data.isOpen !== false) return;
          const server = stripServer(data);
          const ls = docToList(server);
          if(S.B && S.B.normalize) S.B.normalize(ls);
          const baseDoc = listToDoc(ls);
          baseDoc.version = data.version || 1;
          S.reportClosedBases.set(id, baseDoc);
          S.unloadClosedLists.set(id, docToList(baseDoc));
        });
      } else {
        S.unloadHasMore = false;
      }
      updated = true;
    } catch(e) {
      console.warn('ensureUnloadPage failed:', e);
      toast('過去データの読み込みに失敗：' + ((e && e.message) || e), 'err');
    } finally {
      S.unloadLoading = false;
      _unloadPageJob = null;
      if(st && !S.unloadLoading) st.textContent = '';
      if(updated && S.B && S.B.renderSoon) S.B.renderSoon();
    }
  })();
  return _unloadPageJob;
}

let _reportRangeJob = null;
async function ensureReportRange(start, end, forceRefresh = false, listsOnly = false, padDays = 60){
  if(!S.store || !S.staff || !start || !end || start > end) return;
  while(_reportRangeJob) await _reportRangeJob;
  if(forceRefresh){
    if(listsOnly){
      S.reportClosedLists.clear();
      S.reportClosedBases.clear();
      S.reportLoadedSince = null;
    } else {
      S.reportSummaries.clear();
      S.reportSummaryFetched.clear();
      S.reportMetaFetched = false;
      S.reportSummarizedUpTo = '';
      S.reportClosedLists.clear();
      S.reportClosedBases.clear();
      S.reportLoadedSince = null;
      S.searchEvents.clear();
      S.searchEventsSince = null;
    }
  }
  const tday = today();
  const yesterday = repMinusDays(tday, 1);
  const pad = Number.isFinite(Number(padDays)) ? Math.max(0, Number(padDays)) : 60;
  const fetchStart = pad > 0 ? repMinusDays(start, pad) : start;
  const months = listsOnly ? [] : repMonthsBetween(start, end);

  if(listsOnly){
    const needLists = !S.reportLoadedSince || fetchStart < S.reportLoadedSince;
    if(!needLists) return;
    S.reportLoading = true;
    _reportRangeJob = (async () => {
      let updated = false;
      try {
        const upperBound = S.reportLoadedSince && S.reportLoadedSince < tday ? S.reportLoadedSince : tday;
        if(fetchStart < upperBound){
          const docs = await S.store.colGet('lists', [
            { field: 'closedDay', op: '>=', value: fetchStart },
            { field: 'closedDay', op: '<', value: upperBound }
          ]);
          docs.forEach(({ id, data }) => {
            if(!data || data.deleted || data.isOpen !== false) return;
            const server = stripServer(data);
            const ls = docToList(server);
            if(S.B && S.B.normalize) S.B.normalize(ls);
            const baseDoc = listToDoc(ls);
            baseDoc.version = data.version || 1;
            S.reportClosedBases.set(id, baseDoc);
            S.reportClosedLists.set(id, docToList(baseDoc));
          });
          S.reportLoadedSince = fetchStart;
          updated = true;
        } else {
          S.reportLoadedSince = upperBound;
        }
      } catch(e) {
        console.warn('ensureReportRange(listsOnly) failed:', e);
      } finally {
        S.reportLoading = false;
        _reportRangeJob = null;
        if(updated && S.B && S.B.renderSoon) S.B.renderSoon();
      }
    })();
    return _reportRangeJob;
  }

  // 日報・グラフ集計モード：月次サマリー＋未確定分のみ読込（管理者アクセス時に昨日まで自動確定）
  const isAdmin = Policy.admin(S.staff);
  const needMeta = !S.reportMetaFetched;
  const missingMonths = months.filter(m => !S.reportSummaryFetched.has(m));
  const mayRollup = isAdmin && (!S.reportSummarizedUpTo || S.reportSummarizedUpTo < yesterday);
  const effectiveStart = S.reportSummarizedUpTo
    ? (fetchStart > repPlusDays(S.reportSummarizedUpTo, 1) ? fetchStart : repPlusDays(S.reportSummarizedUpTo, 1))
    : fetchStart;
  const mightNeedRawLists = !S.reportMetaFetched || mayRollup || (effectiveStart < tday && (!S.reportLoadedSince || effectiveStart < S.reportLoadedSince));

  if(!needMeta && !missingMonths.length && !mightNeedRawLists) return;

  S.reportLoading = true;
  {
    const st = document.getElementById('reportSyncStatus');
    if(st) st.textContent = '日報集計データを読み込み中...';
  }

  _reportRangeJob = (async () => {
    let updated = false;
    try {
      if(!S.reportMetaFetched){
        try {
          const metaDoc = await S.store.docGet('reportSummaries', '_meta');
          S.reportSummarizedUpTo = (metaDoc && typeof metaDoc.summarizedUpTo === 'string') ? metaDoc.summarizedUpTo : '';
          S.reportMetaFetched = true;
        } catch(e){
          S.reportMetaFetched = true;
          if(/permission/i.test(String(e && e.message || e))) S.reportRulesWarn = true;
        }
      }

      if(isAdmin && (!S.reportSummarizedUpTo || S.reportSummarizedUpTo < yesterday)){
        try {
          const rollupFrom = S.reportSummarizedUpTo ? repPlusDays(S.reportSummarizedUpTo, 1) : '2000-01-01';
          if(rollupFrom <= yesterday){
            const rawDocs = await S.store.colGet('lists', [
              { field: 'closedDay', op: '>=', value: rollupFrom },
              { field: 'closedDay', op: '<=', value: yesterday }
            ]);
            const toSummarize = [];
            rawDocs.forEach(({ data }) => {
              if(!data || data.deleted || data.isOpen !== false) return;
              const ls = docToList(stripServer(data));
              if(S.B && S.B.normalize) S.B.normalize(ls);
              toSummarize.push(ls);
            });
            if(toSummarize.length){
              await upsertReportSummaries(toSummarize);
            }
            await S.store.runTx(async tx => {
              const cur = await tx.get('reportSummaries', '_meta');
              const curDay = (cur && typeof cur.summarizedUpTo === 'string') ? cur.summarizedUpTo : '';
              if(curDay >= yesterday){
                S.reportSummarizedUpTo = curDay;
                return;
              }
              const nv = ((cur && cur.version) || 0) + 1;
              tx.set('reportSummaries', '_meta', {
                month: '_meta',
                summarizedUpTo: yesterday,
                version: nv,
                updatedAt: TS,
                updatedBy: S.uid
              });
              S.reportSummarizedUpTo = yesterday;
            });
            updated = true;
          }
        } catch(e) {
          if(/permission/i.test(String(e && e.message || e))) S.reportRulesWarn = true;
          else console.warn('report auto rollup skipped:', e);
        }
      }

      const stillMissing = months.filter(m => !S.reportSummaryFetched.has(m));
      for(const m of stillMissing){
        try {
          const doc = await S.store.docGet('reportSummaries', m);
          S.reportSummaries.set(m, doc || { month: m, entries: {}, archivedSerials: [] });
          S.reportSummaryFetched.add(m);
          updated = true;
        } catch(e){
          S.reportSummaryFetched.add(m);
          if(/permission/i.test(String(e && e.message || e))){
            S.reportRulesWarn = true;
          } else {
            console.warn('reportSummaries fetch failed:', m, e);
          }
        }
      }

      const rawNeedStart = S.reportSummarizedUpTo
        ? (fetchStart > repPlusDays(S.reportSummarizedUpTo, 1) ? fetchStart : repPlusDays(S.reportSummarizedUpTo, 1))
        : fetchStart;
      const upperBound = S.reportLoadedSince && S.reportLoadedSince < tday ? S.reportLoadedSince : tday;
      if(rawNeedStart < upperBound && (!S.reportLoadedSince || rawNeedStart < S.reportLoadedSince)){
        const docs = await S.store.colGet('lists', [
          { field: 'closedDay', op: '>=', value: rawNeedStart },
          { field: 'closedDay', op: '<', value: upperBound }
        ]);
        docs.forEach(({ id, data }) => {
          if(!data || data.deleted || data.isOpen !== false) return;
          const server = stripServer(data);
          const ls = docToList(server);
          if(S.B && S.B.normalize) S.B.normalize(ls);
          const baseDoc = listToDoc(ls);
          baseDoc.version = data.version || 1;
          S.reportClosedBases.set(id, baseDoc);
          S.reportClosedLists.set(id, docToList(baseDoc));
        });
        S.reportLoadedSince = rawNeedStart;
        updated = true;
      }
    } catch(e){
      console.warn('ensureReportRange failed:', e);
    } finally {
      S.reportLoading = false;
      _reportRangeJob = null;
      if(updated && S.B && S.B.renderSoon){
        S.B.renderSoon();
      } else {
        const st = document.getElementById('reportSyncStatus');
        if(st) st.textContent = S.reportRulesWarn ? '※ 削除済みアーカイブを表示するには最新の firestore.rules をFirebaseに反映してください。' : '';
      }
    }
  })();
  return _reportRangeJob;
}

async function ensureDeliverySearchRange(start, end, forceRefresh = false){
  if(!S.store || !S.staff) return;
  const tday = today();
  let s = start, e = end;
  if(!s && !e){ s = repMinusDays(tday, 60); e = tday; }
  else if(s && !e){ e = tday >= s ? tday : s; }
  else if(!s && e){ s = repMinusDays(e, 60); }
  if(s > e){ const tmp = s; s = e; e = tmp; }
  await ensureReportRange(s, e, !!forceRefresh, true);
  const cutoff60 = repMinusDays(tday, 60);
  const evStart = s < cutoff60 ? s : cutoff60;
  if(!S.searchEventsSince || evStart < S.searchEventsSince){
    try {
      const docs = await S.store.colGet('events', { field: 'date', op: '>=', value: evStart });
      docs.forEach(({ id, data }) => {
        if(!data || data.deleted){ S.searchEvents.delete(id); return; }
        const ev = stripEv(data);
        S.searchEvents.set(id, ev);
      });
      S.searchEventsSince = evStart;
    } catch(err) {
      console.warn('ensureDeliverySearchRange events failed:', err);
    }
  }
}

async function ensureExportData(start, end, includeExtras = false){
  if(!S.store || !S.staff) return;
  const tasks = [ensureDeliverySearchRange(start, end).catch(() => {})];
  if(includeExtras){
    tasks.push((async () => {
      try {
        const boardDocs = await S.store.colGet('boards', null);
        if(boardDocs && boardDocs.length) ingestBoards(boardDocs);
      } catch(err) {
        console.warn('ensureExportData boards failed:', err);
      }
    })());
    if(Policy.admin(S.staff) || Policy.hasTab(S.staff, 'register')){
      if(start){
        tasks.push(ensureListEditLogsRange(start).catch(() => {}));
      } else if(!S.listEditLogsSince){
        tasks.push((async () => {
          try {
            const docs = await S.store.colGet('listEditLogs', null, { orderBy: { field: 'at', dir: 'desc' }, limit: 500 });
            S.listEditLogsRulesWarn = false;
            ingestListEditLogs(docs);
          } catch(err) {
            const m = String((err && err.message) || err);
            if(/permission/i.test(m)) S.listEditLogsRulesWarn = true;
          }
        })());
      }
    }
  }
  await Promise.all(tasks);
}

/* ====================================================================
   完了案件の削除（60日経過後・管理者専用・事前バックアップ対応）
   ==================================================================== */
async function fetchPurgeTargets(days){
  if(!Policy.admin(S.staff)) throw new Error('管理者のみ実行できます');
  const n = Math.max(1, parseInt(days, 10) || 60);
  const d = new Date(); d.setDate(d.getDate() - n);
  const lim = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const docs = await S.store.colGet('lists', [
    { field: 'closedDay', op: '>=', value: '2000-01-01' },
    { field: 'closedDay', op: '<=', value: lim }
  ]);
  const map = new Map();
  docs.forEach(({ id, data }) => {
    if(!data || data.deleted || data.isOpen !== false || !data.closedDay || data.closedDay > lim) return;
    const ls = docToList(stripServer(data));
    if(S.B && S.B.normalize) S.B.normalize(ls);
    map.set(id, ls);
  });
  return [...map.values()].sort((a, b) => String(a.closedDay || '').localeCompare(String(b.closedDay || '')) || String(a.serial).localeCompare(String(b.serial)));
}

async function purgeCompletedLists(targetsOrSerials){
  if(!Policy.admin(S.staff)) throw new Error('管理者のみ実行できます');
  if(!targetsOrSerials || !targetsOrSerials.length) return 0;

  // 1. 削除対象リストの完全なデータを確保（削除前に日報サマリーを作成するため）
  const targetLists = [];
  const serials = [];
  for(const item of targetsOrSerials){
    if(item && typeof item === 'object' && item.serial){
      targetLists.push(item);
      serials.push(String(item.serial));
    } else {
      const id = String(item);
      serials.push(id);
      let l = S.B.getLists().find(x => String(x.serial) === id) || S.reportClosedLists.get(id);
      if(!l){
        const doc = await S.store.docGet('lists', id);
        if(doc && !doc.deleted){
          l = docToList(stripServer(doc));
          if(S.B && S.B.normalize) S.B.normalize(l);
        }
      }
      if(l) targetLists.push(l);
    }
  }

  // 2. 削除前に月別の日報・グラフ用サマリーを自動保存（冪等トランザクション）
  try {
    await upsertReportSummaries(targetLists);
  } catch(e){
    const msg = String((e && e.message) || e);
    if(/permission/i.test(msg)){
      throw new Error('日報アーカイブの保存権限がありません。最新の firestore.rules をFirebaseに反映してから再度お試しください。');
    }
    throw new Error('日報アーカイブの保存に失敗したため削除を中止しました: ' + msg);
  }

  // 3. サマリー保存完了後に本体リストを削除
  let count = 0;
  for(let i = 0; i < serials.length; i += 10){
    const chunk = serials.slice(i, i + 10);
    await S.store.runTx(async tx => {
      for(const id of chunk){
        tx.delete('lists', id);
        count++;
      }
    });
  }
  // 画面・キャッシュ同期
  const sSet = new Set(serials.map(String));
  serials.forEach(id => {
    S.base.lists.delete(id);
    S.raw.delete(id);
    S.reportClosedLists.delete(id);
    S.unloadClosedLists.delete(id);
  });
  const newLists = S.B.getLists().filter(l => !sSet.has(String(l.serial)));
  S.B.setLists(newLists);
  S.B.renderSoon();
  toast(`${count} 件の完了案件を削除しました（日報・グラフ集計は保存済み）`);
  return count;
}

async function resetAllData(){
  if(!Policy.admin(S.staff)) throw new Error('全データの初期化は管理者のみ実行できます');
  const st = S.store;
  if(!st) throw new Error('データベースに接続されていません');

  const targetCols = ['lists', 'events', 'boards', 'reportSummaries', 'listEditLogs', 'auditLogs', 'counters'];
  const counts = {};

  for(const col of targetCols){
    let docs = [];
    try {
      docs = await st.colGet(col, null);
    } catch(e) {
      const msg = String((e && e.message) || e);
      if(/permission/i.test(msg)){
        throw new Error(`${col} の取得権限がありません。最新の firestore.rules をFirebaseに反映してください。`);
      }
      throw e;
    }
    counts[col] = docs.length;
    for(let i = 0; i < docs.length; i += 20){
      const chunk = docs.slice(i, i + 20);
      await st.runTx(async tx => {
        for(const d of chunk){
          tx.delete(col, d.id);
        }
      });
    }
  }

  S.base.lists.clear();
  S.base.events.clear();
  S.base.boards.clear();
  if(S.base.info) S.base.info.clear();
  S.raw.clear();
  S.pendingCreate.clear();
  S.qres = {};
  S.reportClosedLists.clear();
  S.reportClosedBases.clear();
  S.reportLoadedSince = null;
  S.reportSummaries.clear();
  S.reportSummaryFetched.clear();
  S.reportMetaFetched = false;
  S.reportSummarizedUpTo = '';
  S.unloadClosedLists.clear();
  S.unloadCursor = null;
  S.unloadHasMore = false;
  S.unloadLoading = false;
  S.unloadLoadedMode = null;
  S.searchEvents.clear();
  S.searchEventsSince = null;
  S.listEditLogs.clear();
  S.listEditLogsSince = null;

  if(S.B){
    if(S.B.setLists) S.B.setLists([]);
    if(S.B.setEvents) S.B.setEvents([]);
    if(S.B.setMeta) S.B.setMeta({});
    if(S.B.setStageBoard) S.B.setStageBoard({});
    if(S.B.setDeliveryBoard) S.B.setDeliveryBoard([]);
    if(S.B.setListEditLogs) S.B.setListEditLogs([]);
    if(S.B.clearLocalCache) S.B.clearLocalCache();
  }

  resync();
  if(S.B && S.B.renderSoon) S.B.renderSoon();
  return counts;
}

/* ====================================================================
   手動バックアップ／復元（管理者のみ・週1回手動運用）
   ==================================================================== */
async function exportAll(opts){
  if(!Policy.admin(S.staff)) throw new Error('管理者のみ実行できます');
  const includeEditLogs = !!(opts && opts.includeEditLogs);
  const st = S.store;
  toast('バックアップデータを読み出し中...');
  const lists = (await st.colGet('lists', null)).filter(d => !d.data.deleted);
  const evs = (await st.colGet('events', null)).filter(d => !d.data.deleted);
  const boards = await st.colGet('boards', null);
  const settings = await st.docGet('settings', 'cutSpeeds');
  const counter = await st.docGet('counters', 'serial');
  let counterK = null;
  try { counterK = await st.docGet('counters', 'serialK'); } catch(e){}
  const staffDocs = await st.colGet('staff', null);
  let reportSummaryDocs = [];
  try { reportSummaryDocs = (await st.colGet('reportSummaries', null)).filter(r => r.id !== '_meta'); } catch(e){}
  let editLogDocs = [];
  if(includeEditLogs){
    try {
      editLogDocs = await st.colGet('listEditLogs', null, { orderBy: { field: 'at', dir: 'desc' }, limit: 500 });
      editLogDocs.reverse();
    } catch(e){}
  }

  const meta = {}, deliveryEvents = [];
  const outLists = lists.map(d => {
    const l = docToList(stripServer(d.data));
    if(d.data.deliveryInfo) meta['L:'+d.id] = { slip: d.data.deliveryInfo.slip || '', sales: d.data.deliveryInfo.sales || '' };
    return l;
  });
  evs.forEach(d => {
    const e = stripEv(d.data);
    if(e.slip || e.sales) meta['E:'+d.id] = { slip: e.slip || '', sales: e.sales || '' };
    delete e.slip; delete e.sales;
    deliveryEvents.push(e);
  });
  const stageBoard = {}; let deliveryBoard = [];
  boards.forEach(({ data }) => {
    const arr = [];
    Object.entries(data.memos || {}).sort((a, b) => (a[1].pos || 0) - (b[1].pos || 0)).forEach(([id, m]) => arr.push(data.key === 'delivery' ? { key: id, memo: m.text } : { type: 'memo', id, text: m.text }));
    if(data.key === 'delivery') deliveryBoard = arr; else stageBoard[data.key] = arr;
  });

  const staffList = staffDocs.map(sd => ({
    uid: sd.id,
    staffId: sd.data.staffId,
    name: sd.data.name,
    role: sd.data.role,
    active: sd.data.active,
    allowedTabs: sd.data.allowedTabs || [],
    actions: sd.data.actions || {},
    version: sd.data.version || 1,
    createdAt: sd.data.createdAt,
    updatedAt: sd.data.updatedAt
  }));

  const out = {
    format: 'production-backup-v2',
    source: 'firestore-production',
    projectId: CFG.firebase.projectId,
    exportedAt: new Date().toISOString(),
    lists: outLists,
    deliveryBoard,
    deliveryEvents,
    deliveryMeta: meta,
    stageBoard,
    cutSpeeds: settings ? settings.items : [],
    serialCounter: counter ? counter.last : 0,
    serialCounterK: counterK ? counterK.last : 0,
    reportSummaries: reportSummaryDocs.map(r => stripServer(r.data)),
    staff: staffList
  };
  if(includeEditLogs){
    out.listEditLogs = editLogDocs.map(a => normalizeEditLog(a.id, a.data));
  }
  return out;
}

function showRestoreConfirmDialog({ listCount, eventCount, cutSpeedCount, summaryCount, staffDiffs }){
  return new Promise(resolve => {
    let dlg = document.getElementById('restoreConfirmDialog');
    if(!dlg){
      dlg = document.createElement('div');
      dlg.id = 'restoreConfirmDialog';
      dlg.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.82);backdrop-filter:blur(4px);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box';
      document.body.appendChild(dlg);
    }

    const hasStaff = staffDiffs.length > 0;
    const hasEscalation = staffDiffs.some(x => x.isEscalation);
    const staffRowsHtml = staffDiffs.map(x => {
      const badge = x.isEscalation
        ? '<span style="background:#fee2e2;color:#991b1b;padding:1px 6px;border-radius:4px;font-size:11px;font-weight:700">管理者権限/昇格</span>'
        : '<span style="background:#f1f5f9;color:#475569;padding:1px 6px;border-radius:4px;font-size:11px">一般</span>';
      return `<tr style="${x.isEscalation ? 'background:#fef2f2' : ''}">
        <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700">${esc(x.staffId || x.uid)}</td>
        <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0">${esc(x.name || '')}</td>
        <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0">${badge}</td>
        <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#334155">${esc(x.summary)}</td>
      </tr>`;
    }).join('');

    dlg.innerHTML = `
      <div style="background:#fff;border-radius:16px;width:min(94vw,640px);max-height:88vh;overflow-y:auto;padding:24px;box-shadow:0 25px 50px -12px rgba(0,0,0,.35);border:2px solid #cbd5e1;box-sizing:border-box">
        <h2 style="margin:0 0 10px;font-size:18px;font-weight:800;color:#0f172a">バックアップ復元の確認</h2>
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px;font-size:13px;color:#1e293b;margin-bottom:14px">
          <div>・案件数: <b>${listCount}</b> 件</div>
          <div>・配送イベント: <b>${eventCount}</b> 件</div>
          <div>・設定（切断速度）: <b>${cutSpeedCount}</b> 件</div>
          <div>・日報月別サマリー: <b>${summaryCount}</b> 件</div>
        </div>
        ${hasStaff ? `
          <div style="border:1.5px solid ${hasEscalation ? '#ef4444' : '#cbd5e1'};background:${hasEscalation ? '#fff5f5' : '#f8fafc'};border-radius:10px;padding:12px;margin-bottom:14px">
            <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;font-size:13px;font-weight:700;color:#0f172a">
              <input id="restoreStaffChk" type="checkbox" style="width:auto;margin-top:3px">
              <span>社員権限情報（${staffDiffs.length} 名）も復元する（通常はオフ推奨：業務データのみ復元）</span>
            </label>
            <p style="margin:6px 0 8px;font-size:11.5px;color:#64748b">
              ※ 外部ファイルによる意図しない権限変更・管理者昇格を防ぐため、社員権限の復元は既定でオフになっています。
            </p>
            <div style="max-height:180px;overflow-y:auto;border:1px solid #e2e8f0;border-radius:8px;background:#fff">
              <table style="width:100%;border-collapse:collapse;font-size:12px;text-align:left">
                <thead><tr style="background:#f8fafc"><th style="padding:5px 6px;border-bottom:1px solid #e2e8f0">社員ID</th><th style="padding:5px 6px;border-bottom:1px solid #e2e8f0">氏名</th><th style="padding:5px 6px;border-bottom:1px solid #e2e8f0">種別</th><th style="padding:5px 6px;border-bottom:1px solid #e2e8f0">変更内容</th></tr></thead>
                <tbody>${staffRowsHtml}</tbody>
              </table>
            </div>
          </div>
        ` : ''}
        <p style="margin:0 0 14px;font-size:12.5px;color:#b91c1c;font-weight:600">
          ※ 復元を実行すると、該当する現在のデータがバックアップ内容で上書きされます。
        </p>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button id="restoreCancelBtn" type="button" style="padding:10px 16px;font-size:13px;font-weight:600;background:#e2e8f0;color:#334155;border:0;border-radius:8px;cursor:pointer">キャンセル</button>
          <button id="restoreOkBtn" type="button" style="padding:10px 18px;font-size:13px;font-weight:700;background:#2563eb;color:#fff;border:0;border-radius:8px;cursor:pointer">復元を実行</button>
        </div>
      </div>
    `;
    dlg.style.display = 'flex';

    document.getElementById('restoreCancelBtn').onclick = () => {
      dlg.style.display = 'none';
      resolve({ ok: false, includeStaff: false });
    };
    document.getElementById('restoreOkBtn').onclick = () => {
      const chk = document.getElementById('restoreStaffChk');
      const includeStaff = !!(chk && chk.checked);
      dlg.style.display = 'none';
      resolve({ ok: true, includeStaff });
    };
  });
}

async function restore(data){
  if(!Policy.admin(S.staff)) throw new Error('管理者のみ実行できます');
  if(!data || typeof data !== 'object') throw new Error('復元データの形式が正しくありません');

  const all = Array.isArray(data) ? data : (data.lists || []);
  const evs = Array.isArray(data.deliveryEvents) ? data.deliveryEvents : [];
  const meta = isObj(data.deliveryMeta) ? data.deliveryMeta : {};
  const staff = Array.isArray(data.staff) ? data.staff : [];
  const cutSpeeds = Array.isArray(data.cutSpeeds) ? data.cutSpeeds : [];
  const reportSummaries = Array.isArray(data.reportSummaries) ? data.reportSummaries : [];

  const st = S.store;
  const curStaffMap = new Map();
  if(staff.length){
    try {
      const curDocs = await st.colGet('staff', null);
      curDocs.forEach(d => curStaffMap.set(d.id, d.data));
    } catch(e){}
  }

  const validStaff = staff
    .filter(stf => stf && typeof stf === 'object' && isSafeDocId(String(stf.uid || '')) && stf.uid !== S.uid)
    .map(stf => {
      const uid = String(stf.uid);
      const role = stf.role === 'admin' ? 'admin' : 'staff';
      const active = !!stf.active;
      const allowedTabs = role === 'admin'
        ? TAB_IDS.slice()
        : (Array.isArray(stf.allowedTabs) ? stf.allowedTabs.filter(t => TAB_IDS.includes(t)) : []);
      const actions = { deleteList: !!(stf.actions && stf.actions.deleteList) };
      const prev = curStaffMap.get(uid);
      const prevRole = prev ? prev.role : '未登録';
      const prevActive = prev ? (prev.active ? '有効' : '無効') : '新規';
      const nextActive = active ? '有効' : '無効';
      const isEscalation = role === 'admin' && (!prev || prev.role !== 'admin' || !prev.active);
      const summary = prev
        ? `ロール:${prevRole}→${role} / 状態:${prevActive}→${nextActive} / タブ:${allowedTabs.length}件`
        : `新規登録 / ロール:${role} / 状態:${nextActive} / タブ:${allowedTabs.length}件`;
      return { uid, staffId: String(stf.staffId || uid), name: String(stf.name || ''), role, active, allowedTabs, actions, createdAt: stf.createdAt, isEscalation, summary };
    });

  const choice = await showRestoreConfirmDialog({
    listCount: all.length,
    eventCount: evs.length,
    cutSpeedCount: cutSpeeds.length,
    summaryCount: reportSummaries.length,
    staffDiffs: validStaff
  });
  if(!choice.ok) return null;

  let restoredLists = 0;

  try {
    const validLists = all.filter(l => l && typeof l === 'object' && isSafeDocId(String(l.serial || '')));
    for(let i = 0; i < validLists.length; i += 4){
      const chunk = validLists.slice(i, i + 4);
      await st.runTx(async tx => {
        const pre = []; for(const l of chunk) pre.push(await tx.get('lists', String(l.serial)));
        chunk.forEach((l, k) => {
          const id = String(l.serial);
          const doc = listToDoc(l);
          const info = meta['L:'+id];
          if(info) doc.deliveryInfo = { slip: info.slip || '', sales: info.sales || '' };
          const nv = (pre[k] && pre[k].version || 0) + 1;
          tx.set('lists', id, { ...doc, deleted: false, version: nv, createdBy: (pre[k] && pre[k].createdBy) || S.uid, updatedAt: TS, updatedBy: S.uid });
        });
      });
      restoredLists += chunk.length;
    }

    for(const e of evs){
      if(!e || typeof e !== 'object' || !isSafeDocId(String(e.id || ''))) continue;
      await st.runTx(async tx => {
        const id = String(e.id);
        const pre = await tx.get('events', id);
        const m = meta['E:'+id] || {};
        const nv = (pre && pre.version || 0) + 1;
        const cleanEv = {
          id,
          serial: String(e.serial || ''),
          date: String(e.date || ''),
          type: String(e.type || ''),
          customer: String(e.customer || ''),
          job: String(e.job || ''),
          destination: String(e.destination || ''),
          note: String(e.note || ''),
          createdAt: e.createdAt || new Date().toISOString()
        };
        tx.set('events', id, { ...cleanEv, slip: String(m.slip || ''), sales: String(m.sales || ''), deleted: false, version: nv, createdBy: S.uid, updatedAt: TS, updatedBy: S.uid });
      });
    }

    const boardEntries = [];
    if(Array.isArray(data.deliveryBoard)){
      boardEntries.push({ key: 'delivery', arr: data.deliveryBoard });
    }
    if(isObj(data.stageBoard)){
      for(const [key, arr] of Object.entries(data.stageBoard)){
        if(Array.isArray(arr)) boardEntries.push({ key, arr });
      }
    }
    for(const bd of boardEntries){
      const bm = boardMeta(bd.key);
      if(!bm || !isSafeDocId(bm.id)) continue;
      const memos = boardDocFrom(bd.key, bd.arr);
      await st.runTx(async tx => {
        const pre = await tx.get('boards', bm.id);
        if(!pre && !Object.keys(memos).length) return;
        const nv = ((pre && pre.version) || 0) + 1;
        if(!pre){
          tx.set('boards', bm.id, { tab: bm.tab, key: bd.key, memos, deleted: false, version: 1, createdBy: S.uid, updatedAt: TS, updatedBy: S.uid });
        } else {
          tx.update('boards', bm.id, [
            { p: ['memos'], v: memos },
            { p: ['version'], v: nv },
            { p: ['updatedAt'], v: TS },
            { p: ['updatedBy'], v: S.uid }
          ]);
        }
      });
    }

    if(cutSpeeds.length){
      const cleanSpeeds = cutSpeeds.map(x => ({ t: x && x.t, v: x && x.v }));
      await st.runTx(async tx => {
        const pre = await tx.get('settings', 'cutSpeeds');
        const nv = (pre && pre.version || 0) + 1;
        tx.set('settings', 'cutSpeeds', { items: cleanSpeeds, deleted: false, version: nv, createdBy: S.uid, updatedAt: TS, updatedBy: S.uid });
      });
    }

    const mx = validLists.reduce((a, l) => { const m = /^S(\d{5})$/.exec(String(l.serial)); return m ? Math.max(a, +m[1]) : a; }, 0);
    const targetCounter = Math.min(99999, Math.max(mx, parseInt(data.serialCounter, 10) || 0));
    if(targetCounter > 0){
      await st.runTx(async tx => {
        const c = await tx.get('counters', 'serial');
        if(!c) tx.set('counters', 'serial', { last: targetCounter });
        else if(c.last < targetCounter) tx.update('counters', 'serial', [{ p: ['last'], v: targetCounter }]);
      });
    }
    const mxK = validLists.reduce((a, l) => { const m = /^K(\d{5})$/.exec(String(l.serial)); return m ? Math.max(a, +m[1]) : a; }, 0);
    const targetCounterK = Math.min(99999, Math.max(mxK, parseInt(data.serialCounterK, 10) || 0));
    if(targetCounterK > 0){
      await st.runTx(async tx => {
        const c = await tx.get('counters', 'serialK');
        if(!c) tx.set('counters', 'serialK', { last: targetCounterK });
        else if(c.last < targetCounterK) tx.update('counters', 'serialK', [{ p: ['last'], v: targetCounterK }]);
      });
    }

    if(reportSummaries.length){
      for(const rs of reportSummaries){
        if(!rs || typeof rs !== 'object' || rs.month === '_meta' || !isSafeDocId(String(rs.month || ''))) continue;
        try {
          await st.runTx(async tx => {
            const month = String(rs.month);
            const pre = await tx.get('reportSummaries', month);
            const nv = ((pre && pre.version) || 0) + 1;
            tx.set('reportSummaries', month, {
              month,
              entries: isObj(rs.entries) ? clone(rs.entries) : {},
              archivedSerials: Array.isArray(rs.archivedSerials) ? rs.archivedSerials.map(String) : [],
              version: nv,
              updatedAt: TS,
              updatedBy: S.uid
            });
          });
        } catch(e){}
      }
    }
    try { await st.runTx(async tx => { tx.delete('reportSummaries', '_meta'); }); } catch(e){}

    if(choice.includeStaff && validStaff.length){
      for(const stf of validStaff){
        try {
          await st.runTx(async tx => {
            const pre = await tx.get('staff', stf.uid);
            const nv = (pre && pre.version || 0) + 1;
            tx.set('staff', stf.uid, {
              staffId: stf.staffId,
              name: stf.name,
              role: stf.role,
              active: stf.active,
              allowedTabs: stf.allowedTabs,
              actions: stf.actions,
              mustChangePassword: false,
              version: nv,
              createdAt: stf.createdAt || new Date().toISOString(),
              createdBy: S.uid,
              updatedAt: TS,
              updatedBy: S.uid
            });
          });
        } catch(e){}
      }
    }

    resync();
    alert(`復元が正常に完了しました（案件 ${restoredLists}件、配送イベント ${evs.length}件${choice.includeStaff ? `、社員権限 ${validStaff.length}名` : ''}）。\n画面を最新状態に再同期しました。`);
    return restoredLists;
  } catch(err) {
    console.error('復元エラー:', err);
    alert('復元中にエラーが発生しました。正常終了として扱えません：' + (err && err.message || err));
    throw err;
  }
}

/* ====================================================================
   起動と認証リスナー
   ==================================================================== */
function initAuthListener(){
  if(!S.store || !S.store.auth) return;
  if(S.authUnsub){ try{ S.authUnsub(); }catch(e){} S.authUnsub = null; }
  S.authUnsub = S.store.auth.onChange(async u => {
    if(S.staffUnsub){ try{ S.staffUnsub(); }catch(e){} S.staffUnsub = null; }
    if(!u){ S.uid = null; S.staff = null; showLogin(); return; }
    S.uid = u.uid; let first = true;
    S.staffUnsub = S.store.docWatch('staff', u.uid, async d => {
      if(!d){
        await S.store.auth.signOut();
        showLogin('社員情報が登録されていません。管理者に連絡してください。');
        return;
      }
      if(!d.active){
        await S.store.auth.signOut();
        showLogin('このアカウントは無効化されています。管理者に連絡してください。');
        return;
      }
      const prev = S.staff; S.staff = d;
      if(first){ first = false; enter(); }
      else if(prev && (!eq(prev.allowedTabs, d.allowedTabs) || prev.role !== d.role || !eq(prev.actions, d.actions) || (prev.siteScope || 'all') !== (d.siteScope || 'all'))){
        applyPerms();
        switchTab(S.activeTab);
        toast('あなたの利用権限が更新されました');
      }
    }, async e => {
      console.error(e);
      await S.store.auth.signOut();
      showLogin('社員情報の取得に失敗しました：' + (e.message || e));
    });
  });
}

const Sync = {
  on: true,
  mode: 'firestore',
  Policy, diff, applyOps,
  async boot(bridge){
    S.B = bridge; ui(); document.body.classList.add('locked');

    if(!HAS_FS || CFG.mode !== 'firestore'){
      showConnectionError('public/firebase-config.js の設定が無効です。本番設定を確認してください。');
      return;
    }

    try {
      S.store = await makeFirestore();
    } catch(e) {
      console.error('Firebase initialization failed:', e);
      showConnectionError(e);
      return;
    }

    initAuthListener();
  },
  pushLists, pushClosedList, pushDelivery, pushStage, pushSettings, nextSerial,
  pushListEditLog, ensureListEditLogsRange,
  getListEditLogs: () => [...S.listEditLogs.values()],
  hasListEditLogsRulesWarn: () => S.listEditLogsRulesWarn,
  exportAll, restore,
  switchTab,
  ensureReportRange,
  ensureUnloadPage,
  ensureSearchRange: ensureDeliverySearchRange,
  ensureExportData,
  getClosedLists: () => [...S.reportClosedLists.values()],
  getUnloadClosedLists: () => [...S.unloadClosedLists.values()],
  hasUnloadMore: () => S.unloadHasMore,
  isUnloadLoading: () => S.unloadLoading,
  getSearchEvents: () => [...S.searchEvents.values()],
  getReportClosedLists: () => [...S.reportClosedLists.values()],
  getReportSummaries: () => [...S.reportSummaries.values()],
  getReportSummarizedUpTo: () => S.reportSummarizedUpTo,
  isReportLoading: () => S.reportLoading,
  hasReportRulesWarn: () => S.reportRulesWarn,
  fetchPurgeTargets,
  purgeCompletedLists,
  cleanupUnusedData,
  purgeOldEditLogs,
  purgeOldAuditLogs,
  resetAllData,
  setAuditEnabled(){ S.enableAudit = false; },
  isAuditEnabled(){ return false; },
  async logout(){
    stopData();
    if(S.staffUnsub){ try{ S.staffUnsub(); }catch(e){} S.staffUnsub = null; }
    if(S.authUnsub){ try{ S.authUnsub(); }catch(e){} S.authUnsub = null; }
    if(S.store && S.store.auth){
      try{ await S.store.auth.signOut(); }catch(e){}
    }
    if(S.store && S.store.clearCache){
      try{ await S.store.clearCache(); }catch(e){}
    }
    S.store = null;
    S.uid = null;
    S.staff = null;
    if(S.B && S.B.clearLocalCache){
      try{ S.B.clearLocalCache(); }catch(e){}
    }
    if(S.B && S.B.onStaffChange){
      try{ S.B.onStaffChange(null); }catch(e){}
    }
    showLogin();
  },
  isAdmin: () => Policy.admin(S.staff),
  canDeleteList: () => Policy.canDeleteList(S.staff),
  siteScope: () => {
    if(!S.staff || Policy.admin(S.staff)) return 'all';
    return (S.staff.siteScope === '鈴鹿' || S.staff.siteScope === '亀山') ? S.staff.siteScope : 'all';
  },
  staffName: () => (S.staff && (S.staff.name || S.staff.staffId)) || '',
  staff: () => S.staff
};

window.Sync = Sync;
})();
