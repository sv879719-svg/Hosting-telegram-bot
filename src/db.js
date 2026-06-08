const fs = require('fs');
const path = require('path');

const DB_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DB_DIR, 'db.json');

if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

const defaults = {
  users: {},      // userId -> { id, username, plan, verified, expiresAt, trialUsedAt, joinedAt }
  apps: {},       // appId -> { id, key, ownerId, name, runtime, dir, entry, status, startedAt, expiresAt, password }
  payments: {},   // paymentId -> { userId, plan, status, screenshotFileId, createdAt }
  keys: {},       // key -> appId
  trialTokens: {}, // token -> { token, userId, issuedAt, expiresAt, usedAt }
  meta: { totalDeploys: 0, shortener: 'https://nebula-cloud-space.lovable.app/?token={{token}}&bot={{bot}}' }
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    if (fs.existsSync(DB_FILE)) {
      cache = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      for (const k of Object.keys(defaults)) if (!cache[k]) cache[k] = defaults[k];
      // ensure new meta keys exist on old databases
      for (const mk of Object.keys(defaults.meta)) if (cache.meta[mk] === undefined) cache.meta[mk] = defaults.meta[mk];
    } else cache = JSON.parse(JSON.stringify(defaults));
  } catch (e) {
    console.error('DB load failed, resetting:', e.message);
    cache = JSON.parse(JSON.stringify(defaults));
  }
  return cache;
}

function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

function getUser(id) {
  const db = load();
  if (!db.users[id]) {
    db.users[id] = { id, plan: 'none', verified: false, expiresAt: 0, trialUsedAt: 0, joinedAt: Date.now() };
    save();
  }
  return db.users[id];
}

function updateUser(id, patch) {
  const db = load();
  db.users[id] = { ...getUser(id), ...patch };
  save();
  return db.users[id];
}

function addApp(app) { const db = load(); db.apps[app.id] = app; db.keys[app.key] = app.id; db.meta.totalDeploys++; save(); }
function getApp(id) { return load().apps[id]; }
function getAppByKey(key) { const db = load(); return db.apps[db.keys[key]]; }
function updateApp(id, patch) { const db = load(); if (db.apps[id]) { db.apps[id] = { ...db.apps[id], ...patch }; save(); } return db.apps[id]; }
function removeApp(id) { const db = load(); const a = db.apps[id]; if (a) { delete db.keys[a.key]; delete db.apps[id]; save(); } }
function listAppsByOwner(uid) { return Object.values(load().apps).filter(a => a.ownerId == uid); }
function allApps() { return Object.values(load().apps); }
function allUsers() { return Object.values(load().users); }

function addPayment(p) { const db = load(); db.payments[p.id] = p; save(); }
function getPayment(id) { return load().payments[id]; }
function updatePayment(id, patch) { const db = load(); if (db.payments[id]) { db.payments[id] = { ...db.payments[id], ...patch }; save(); } }

function addTrialToken(entry) { const db = load(); db.trialTokens[entry.token] = entry; save(); return entry; }
function getTrialToken(token) { return load().trialTokens[token]; }
function updateTrialToken(token, patch) {
  const db = load();
  if (db.trialTokens[token]) {
    db.trialTokens[token] = { ...db.trialTokens[token], ...patch };
    save();
  }
  return db.trialTokens[token];
}
function clearUserTrialTokens(userId) {
  const db = load();
  let changed = false;
  for (const [token, entry] of Object.entries(db.trialTokens)) {
    if (String(entry.userId) === String(userId) && !entry.usedAt) {
      delete db.trialTokens[token];
      changed = true;
    }
  }
  if (changed) save();
}

function getShortener() { return load().meta.shortener; }
function setShortener(url) { const db = load(); db.meta.shortener = url; save(); return url; }

module.exports = {
  load, save, getUser, updateUser,
  addApp, getApp, getAppByKey, updateApp, removeApp, listAppsByOwner, allApps, allUsers,
  addPayment, getPayment, updatePayment,
  addTrialToken, getTrialToken, updateTrialToken, clearUserTrialTokens,
  getShortener, setShortener
};
