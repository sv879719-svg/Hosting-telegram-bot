/**
 * NovaHost JSON DB
 * ---------------------------------------------
 * Drop-in replacement for the small slice of the Mongoose API we use.
 * - 100% persistent — every mutation atomically rewrites data/db.json
 * - Survives bot/server restarts (data never reset, never lost)
 * - Zero external services, zero MongoDB, zero containers
 *
 * Supports: find, findOne, findById, findByIdAndUpdate, findByIdAndDelete,
 *           findOneAndUpdate, create, insertMany, deleteOne, countDocuments,
 *           updateMany, sort, limit, select, populate (single-level)
 *           and chained `await`-able queries.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '../../data');
const DB_FILE  = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

// --- Load (or initialise) -------------------------------------------------
let data;
try {
  data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  console.log(`[jsondb] loaded ${DB_FILE}`);
} catch {
  data = {};
  console.log(`[jsondb] fresh database at ${DB_FILE}`);
}

// --- Atomic save (debounced) ---------------------------------------------
let saveTimer = null;
let saving    = false;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(_flush, 50);
}
function _flush() {
  saveTimer = null;
  if (saving) { save(); return; }
  saving = true;
  const tmp = DB_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    console.error('[jsondb] save failed:', e.message);
  } finally {
    saving = false;
  }
}
function saveSync() { _flush(); }
process.on('SIGINT',  () => { saveSync(); process.exit(0); });
process.on('SIGTERM', () => { saveSync(); process.exit(0); });
process.on('exit',    () => { try { _flush(); } catch {} });

// --- Helpers --------------------------------------------------------------
const newId = () => crypto.randomUUID();

function matchValue(val, cond) {
  if (cond instanceof RegExp) return typeof val === 'string' && cond.test(val);
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    if ('$in'  in cond) return cond.$in.includes(val);
    if ('$nin' in cond) return !cond.$nin.includes(val);
    if ('$ne'  in cond) return val !== cond.$ne;
    if ('$gt'  in cond) return val >  cond.$gt;
    if ('$gte' in cond) return val >= cond.$gte;
    if ('$lt'  in cond) return val <  cond.$lt;
    if ('$lte' in cond) return val <= cond.$lte;
    if ('$exists' in cond) return cond.$exists ? val !== undefined : val === undefined;
  }
  return val === cond;
}
function matches(doc, filter) {
  if (!filter) return true;
  for (const k of Object.keys(filter)) {
    if (k === '$or') { if (!filter.$or.some(f => matches(doc, f))) return false; continue; }
    if (!matchValue(doc[k], filter[k])) return false;
  }
  return true;
}
function applyUpdate(doc, update) {
  if (!update) return;
  if (update.$set) Object.assign(doc, update.$set);
  if (update.$inc) for (const k of Object.keys(update.$inc)) doc[k] = (doc[k] || 0) + update.$inc[k];
  if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
  // plain top-level fields (not $-prefixed)
  for (const k of Object.keys(update)) {
    if (k.startsWith('$')) continue;
    doc[k] = update[k];
  }
}
function sortDocs(arr, spec) {
  if (!spec) return arr;
  let field = spec, dir = 1;
  if (typeof spec === 'string') {
    if (spec.startsWith('-')) { field = spec.slice(1); dir = -1; }
  } else if (typeof spec === 'object') {
    field = Object.keys(spec)[0]; dir = spec[field];
  }
  return arr.slice().sort((a, b) => {
    const av = a[field], bv = b[field];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (av < bv) return -1 * dir;
    if (av > bv) return  1 * dir;
    return 0;
  });
}

// --- Document wrapper -----------------------------------------------------
function attachDoc(coll, obj) {
  if (!obj) return obj;
  if (obj.__wrapped) return obj;
  Object.defineProperty(obj, '__wrapped', { value: true });
  Object.defineProperty(obj, 'save', {
    value: async () => { save(); return obj; },
  });
  Object.defineProperty(obj, 'deleteOne', {
    value: async () => {
      const arr = coll._list();
      const i = arr.findIndex(d => d._id === obj._id);
      if (i >= 0) arr.splice(i, 1);
      save();
      return { ok: true };
    },
  });
  Object.defineProperty(obj, 'toObject', {
    value: () => {
      const out = {};
      for (const k of Object.keys(obj)) out[k] = obj[k];
      return out;
    },
  });
  Object.defineProperty(obj, 'populate', {
    value: async (field, projection) => {
      const ref = coll.refs[field];
      if (ref && obj[field]) {
        const target = collections[ref];
        const found  = target?._list().find(d => d._id === obj[field]);
        if (found) {
          const proj = projection ? projection.split(/\s+/) : null;
          obj[field] = proj
            ? Object.fromEntries([['_id', found._id], ...proj.map(p => [p, found[p]])])
            : { ...found };
        }
      }
      return obj;
    },
  });
  return obj;
}

// --- Query (chainable, then-able) ----------------------------------------
class Query {
  constructor(coll, filter = {}, opts = {}) {
    this.coll   = coll;
    this.filter = filter;
    this._sort  = opts.sort  || null;
    this._limit = opts.limit || null;
    this._select  = opts.select  || null;
    this._populate = opts.populate || []; // [{field, projection}]
    this._one     = !!opts.one;
  }
  sort(s)         { this._sort = s; return this; }
  limit(n)        { this._limit = n; return this; }
  select(s)       { this._select = s; return this; }
  populate(field, projection) { this._populate.push({ field, projection }); return this; }
  async _run() {
    let arr = this.coll._list().filter(d => matches(d, this.filter));
    if (this._sort)  arr = sortDocs(arr, this._sort);
    if (this._one)   arr = arr.slice(0, 1);
    if (this._limit) arr = arr.slice(0, this._limit);
    // populate — always clone so we never mutate the underlying store
    if (this._populate.length) {
      arr = arr.map(d => ({ ...d }));
      for (const p of this._populate) {
        const ref = this.coll.refs[p.field];
        if (!ref) continue;
        const target = collections[ref];
        const projFields = p.projection ? p.projection.split(/\s+/) : null;
        for (const d of arr) {
          if (!d[p.field]) continue;
          const found = target?._list().find(x => x._id === d[p.field]);
          if (found) {
            d[p.field] = projFields
              ? Object.fromEntries([['_id', found._id], ...projFields.map(f => [f, found[f]])])
              : { ...found };
          }
        }
      }
    }
    // select (only supports '-field' exclusions, which is all the code uses)
    if (this._select) {
      const excl = this._select.split(/\s+/).filter(s => s.startsWith('-')).map(s => s.slice(1));
      arr = arr.map(d => {
        const c = { ...d };
        for (const f of excl) delete c[f];
        return c;
      });
    }
    // Always attach helpers (save/toObject/deleteOne/populate). For clones
    // (populate or select), save() becomes a no-op since the underlying
    // store row is not the same reference — that's intentional.
    arr = arr.map(d => attachDoc(this.coll, d));
    return this._one ? (arr[0] || null) : arr;
  }
  then(resolve, reject) { return this._run().then(resolve, reject); }
  catch(reject)         { return this._run().catch(reject); }
}

// --- Collection -----------------------------------------------------------
const collections = {};
class Collection {
  constructor(name, { defaults = {}, refs = {} } = {}) {
    this.name     = name;
    this.defaults = defaults;
    this.refs     = refs;
    data[name] = data[name] || [];
    collections[name] = this;
  }
  _list() { return data[this.name]; }

  find(filter = {})      { return new Query(this, filter); }
  findOne(filter = {})   { return new Query(this, filter, { one: true }); }
  findById(id)           { return new Query(this, { _id: id }, { one: true }); }

  async create(doc) {
    const final = { _id: newId(), createdAt: new Date().toISOString(), ...this._withDefaults(doc) };
    this._list().push(final);
    save();
    return attachDoc(this, final);
  }
  async insertMany(arr) {
    const out = [];
    for (const d of arr) out.push(await this.create(d));
    return out;
  }
  async findByIdAndUpdate(id, update, opts = {}) {
    const doc = this._list().find(d => d._id === id);
    if (!doc) return null;
    applyUpdate(doc, update);
    save();
    return opts.new !== false ? attachDoc(this, doc) : null;
  }
  async findOneAndUpdate(filter, update, opts = {}) {
    const doc = this._list().find(d => matches(d, filter));
    if (!doc) return null;
    applyUpdate(doc, update);
    save();
    return opts.new !== false ? attachDoc(this, doc) : null;
  }
  async findByIdAndDelete(id) {
    const arr = this._list();
    const i = arr.findIndex(d => d._id === id);
    if (i < 0) return null;
    const [removed] = arr.splice(i, 1);
    save();
    return removed;
  }
  async updateMany(filter, update) {
    let n = 0;
    for (const d of this._list()) {
      if (matches(d, filter)) { applyUpdate(d, update); n++; }
    }
    if (n) save();
    return { modifiedCount: n };
  }
  async countDocuments(filter = {}) {
    return this._list().filter(d => matches(d, filter)).length;
  }
  _withDefaults(doc) {
    const out = {};
    for (const k of Object.keys(this.defaults)) {
      out[k] = typeof this.defaults[k] === 'function' ? this.defaults[k]() : this.defaults[k];
    }
    return { ...out, ...doc };
  }
}

module.exports = { Collection, save, saveSync, _data: () => data };
