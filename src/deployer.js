const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const AdmZip = require('adm-zip');
const kill = require('tree-kill');

const APPS_DIR = path.join(__dirname, '..', 'apps');
const LOGS_DIR = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(APPS_DIR)) fs.mkdirSync(APPS_DIR, { recursive: true });
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

// appId -> { proc, logs:[], onLog }
const processes = new Map();

function appDir(appId) { return path.join(APPS_DIR, appId); }
function logPath(appId) { return path.join(LOGS_DIR, `${appId}.log`); }

// ───────────────── Extract / Flatten ─────────────────
async function extract(appId, srcBuffer, originalName) {
  const dir = appDir(appId);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const lower = originalName.toLowerCase();

  if (lower.endsWith('.zip')) {
    new AdmZip(srcBuffer).extractAllTo(dir, true);
  } else if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar')) {
    const tmp = path.join(dir, '__archive__');
    fs.writeFileSync(tmp, srcBuffer);
    const args = lower.endsWith('.tar') ? ['-xf', tmp, '-C', dir] : ['-xzf', tmp, '-C', dir];
    spawnSync('tar', args);
    try { fs.unlinkSync(tmp); } catch {}
  } else {
    fs.writeFileSync(path.join(dir, originalName), srcBuffer);
  }

  // Flatten: if archive contains a single root folder, move its contents up
  flattenSingleRoot(dir);
  return dir;
}

function flattenSingleRoot(dir) {
  try {
    const items = fs.readdirSync(dir);
    if (items.length === 1) {
      const only = path.join(dir, items[0]);
      if (fs.statSync(only).isDirectory()) {
        for (const f of fs.readdirSync(only)) {
          fs.renameSync(path.join(only, f), path.join(dir, f));
        }
        fs.rmdirSync(only);
      }
    }
  } catch {}
}

function walk(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  for (const f of fs.readdirSync(dir)) {
    if (f === 'node_modules' || f === '__pycache__' || f === '.git' || f === 'venv' || f === '.venv') continue;
    const p = path.join(dir, f);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, out, depth + 1);
    else out.push(p);
  }
  return out;
}

// ───────────────── Runtime detection ─────────────────
function detectRuntime(dir) {
  if (fs.existsSync(path.join(dir, 'package.json'))) return 'node';
  if (fs.existsSync(path.join(dir, 'requirements.txt')) ||
      fs.existsSync(path.join(dir, 'Pipfile')) ||
      fs.existsSync(path.join(dir, 'pyproject.toml'))) return 'python';
  if (fs.existsSync(path.join(dir, 'go.mod'))) return 'go';
  if (fs.existsSync(path.join(dir, 'Gemfile'))) return 'ruby';
  if (fs.existsSync(path.join(dir, 'composer.json'))) return 'php';

  const files = walk(dir);
  const has = (ext) => files.some(f => f.toLowerCase().endsWith(ext));
  if (has('.py'))   return 'python';
  if (has('.js') || has('.mjs') || has('.cjs') || has('.ts')) return 'node';
  if (has('.go'))   return 'go';
  if (has('.rb'))   return 'ruby';
  if (has('.php'))  return 'php';
  if (has('.sh'))   return 'bash';
  if (has('.html')) return 'static';
  return 'node';
}

// ───────────────── Entry detection ─────────────────
const ENTRY_CANDIDATES = {
  node:   ['index.js','bot.js','main.js','app.js','server.js','start.js','run.js','index.mjs','index.cjs'],
  python: ['main.py','bot.py','app.py','index.py','run.py','start.py','telegram_bot.py'],
  go:     ['main.go'],
  ruby:   ['main.rb','bot.rb','app.rb'],
  php:    ['index.php','bot.php','app.php'],
  bash:   ['start.sh','run.sh','main.sh','bot.sh'],
};
const RUNTIME_EXT = {
  node: ['.js','.mjs','.cjs'],
  python: ['.py'],
  go: ['.go'],
  ruby: ['.rb'],
  php: ['.php'],
  bash: ['.sh'],
};

function detectEntry(dir, runtime) {
  if (runtime === 'node') {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.main && fs.existsSync(path.join(dir, pkg.main))) return pkg.main;
      if (pkg.scripts && pkg.scripts.start) return '__npm_start__';
    } catch {}
  }
  const cands = ENTRY_CANDIDATES[runtime] || [];
  for (const n of cands) if (fs.existsSync(path.join(dir, n))) return n;
  const exts = RUNTIME_EXT[runtime] || [];
  if (!exts.length) return runtime === 'static' ? '.' : null;
  const all = walk(dir).filter(f => exts.includes(path.extname(f).toLowerCase()));
  if (!all.length) return null;
  // Prefer shallowest
  all.sort((a,b)=> a.split(path.sep).length - b.split(path.sep).length);
  return path.relative(dir, all[0]);
}

// Return list of plausible entries so user can pick
function listEntries(dir, runtime) {
  const out = [];
  if (runtime === 'node') {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
      if (pkg.scripts && pkg.scripts.start) out.push('__npm_start__');
      if (pkg.main && fs.existsSync(path.join(dir, pkg.main))) out.push(pkg.main);
    } catch {}
  }
  const exts = RUNTIME_EXT[runtime] || [];
  if (exts.length) {
    const all = walk(dir)
      .filter(f => exts.includes(path.extname(f).toLowerCase()))
      .map(f => path.relative(dir, f))
      .sort((a,b)=> a.split(path.sep).length - b.split(path.sep).length);
    for (const f of all) if (!out.includes(f)) out.push(f);
  }
  return out.slice(0, 12);
}

// ───────────────── Auto-generate requirements.txt from imports ─────────────────
const PY_STDLIB = new Set([
  'os','sys','re','json','time','datetime','math','random','threading','asyncio','subprocess',
  'pathlib','typing','collections','itertools','functools','hashlib','base64','urllib','http',
  'logging','sqlite3','socket','io','copy','glob','shutil','tempfile','uuid','argparse','signal',
  'platform','traceback','warnings','statistics','enum','queue','struct','zipfile','tarfile',
  'csv','xml','html','email','ssl','select','string','codecs','locale','gettext','contextlib'
]);
// Common import-name → pip-package mapping
const PY_MAP = {
  'telebot':'pyTelegramBotAPI', 'telegram':'python-telegram-bot', 'aiogram':'aiogram',
  'pyrogram':'pyrogram', 'telethon':'telethon', 'discord':'discord.py',
  'cv2':'opencv-python', 'PIL':'Pillow', 'bs4':'beautifulsoup4', 'yaml':'PyYAML',
  'sklearn':'scikit-learn', 'dotenv':'python-dotenv', 'jwt':'PyJWT', 'serial':'pyserial',
  'Crypto':'pycryptodome', 'magic':'python-magic', 'dateutil':'python-dateutil',
};

function scanPythonImports(dir) {
  const re = /^\s*(?:from\s+([a-zA-Z0-9_]+)|import\s+([a-zA-Z0-9_]+))/gm;
  const pkgs = new Set();
  for (const f of walk(dir).filter(f => f.endsWith('.py'))) {
    let txt = ''; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    let m; while ((m = re.exec(txt))) {
      const name = m[1] || m[2];
      if (!name || PY_STDLIB.has(name) || name.startsWith('_')) continue;
      // Skip local modules (file with same name exists in project)
      if (fs.existsSync(path.join(dir, name + '.py')) ||
          fs.existsSync(path.join(dir, name, '__init__.py'))) continue;
      pkgs.add(PY_MAP[name] || name);
    }
  }
  return [...pkgs];
}

function ensurePythonRequirements(dir, onLine) {
  const reqPath = path.join(dir, 'requirements.txt');
  if (fs.existsSync(reqPath)) {
    const content = fs.readFileSync(reqPath, 'utf8').trim();
    if (content) return reqPath;
  }
  const found = scanPythonImports(dir);
  if (!found.length) return null;
  onLine && onLine(`🔎 Auto-generating requirements.txt from imports: ${found.join(', ')}`);
  fs.writeFileSync(reqPath, found.join('\n') + '\n');
  return reqPath;
}

// ───────────────── Install ─────────────────
function install(dir, runtime, onLine) {
  return new Promise((resolve) => {
    let cmd, args;

    if (runtime === 'node') {
      if (!fs.existsSync(path.join(dir, 'package.json'))) {
        onLine('ℹ️ No package.json — skipping npm install.');
        return resolve(true);
      }
      cmd = 'npm'; args = ['install','--no-audit','--no-fund','--loglevel=error'];
    } else if (runtime === 'python') {
      const req = ensurePythonRequirements(dir, onLine);
      if (!req) { onLine('ℹ️ No Python deps detected.'); return resolve(true); }
      cmd = process.platform === 'win32' ? 'pip' : 'pip3';
      args = ['install','--disable-pip-version-check','-r','requirements.txt'];
    } else if (runtime === 'go') {
      if (!fs.existsSync(path.join(dir, 'go.mod'))) return resolve(true);
      cmd = 'go'; args = ['mod','download'];
    } else if (runtime === 'ruby') {
      if (!fs.existsSync(path.join(dir, 'Gemfile'))) return resolve(true);
      cmd = 'bundle'; args = ['install'];
    } else if (runtime === 'php') {
      if (!fs.existsSync(path.join(dir, 'composer.json'))) return resolve(true);
      cmd = 'composer'; args = ['install','--no-interaction','--prefer-dist'];
    } else {
      return resolve(true);
    }

    onLine(`▶ Installing ${runtime} dependencies (${cmd} ${args.join(' ')})...`);
    const p = spawn(cmd, args, { cwd: dir, shell: true });
    p.stdout.on('data', d => d.toString().split('\n').forEach(l => l.trim() && onLine(l.trim())));
    p.stderr.on('data', d => d.toString().split('\n').forEach(l => l.trim() && onLine(l.trim())));
    p.on('close', code => { onLine(code === 0 ? '✅ Install complete' : `⚠ Install exited code ${code}`); resolve(code === 0); });
    p.on('error', e => { onLine(`❌ ${e.message}`); resolve(false); });
  });
}

// ───────────────── Start ─────────────────
function start(app, onLog, onExit) {
  const dir = app.dir;
  const runtime = app.runtime;
  let cmd, args;

  if (runtime === 'node') {
    if (app.entry === '__npm_start__') { cmd = 'npm'; args = ['start']; }
    else if (app.entry && app.entry.endsWith('.ts')) { cmd = 'npx'; args = ['-y','tsx', app.entry]; }
    else { cmd = 'node'; args = [app.entry]; }
  } else if (runtime === 'python') {
    cmd = process.platform === 'win32' ? 'python' : 'python3';
    args = ['-u', app.entry];
  } else if (runtime === 'go') {
    cmd = 'go'; args = ['run', app.entry || '.'];
  } else if (runtime === 'ruby') {
    cmd = 'ruby'; args = [app.entry];
  } else if (runtime === 'php') {
    cmd = 'php'; args = [app.entry];
  } else if (runtime === 'bash') {
    cmd = 'bash'; args = [app.entry];
  } else if (runtime === 'static') {
    cmd = 'npx'; args = ['-y','http-server','-p','0','.'];
  } else return null;

  const proc = spawn(cmd, args, { cwd: dir, shell: true, env: { ...process.env, FORCE_COLOR: '0' } });
  const logStream = fs.createWriteStream(logPath(app.id), { flags: 'a' });
  const entry = { proc, logs: [], onLog };
  processes.set(app.id, entry);

  const push = (line, type = 'out') => {
    const ts = new Date().toISOString().slice(11, 19);
    const formatted = `[${ts}] ${line}`;
    entry.logs.push(formatted);
    if (entry.logs.length > 500) entry.logs.shift();
    logStream.write(formatted + '\n');
    if (entry.onLog) try { entry.onLog(formatted, type); } catch {}
  };

  proc.stdout.on('data', d => d.toString().split('\n').forEach(l => l.trim() && push(l.trim(), 'out')));
  proc.stderr.on('data', d => d.toString().split('\n').forEach(l => l.trim() && push(l.trim(), 'err')));
  proc.on('close', code => { push(`⏹ Process exited (code=${code})`); logStream.end(); if (onExit) onExit(code); });
  proc.on('error', e => push(`❌ ${e.message}`, 'err'));

  return entry;
}

function stop(appId) {
  const e = processes.get(appId);
  if (!e) return false;
  try { kill(e.proc.pid); } catch {}
  processes.delete(appId);
  return true;
}

function isRunning(appId) { return processes.has(appId); }
function getLogs(appId, n = 40) {
  const e = processes.get(appId);
  if (!e) { try { const txt = fs.readFileSync(logPath(appId), 'utf8').split('\n'); return txt.slice(-n).join('\n'); } catch { return '(no logs)'; } }
  return e.logs.slice(-n).join('\n') || '(no output yet)';
}
function attachLogger(appId, onLog) { const e = processes.get(appId); if (e) e.onLog = onLog; }
function detachLogger(appId) { const e = processes.get(appId); if (e) e.onLog = null; }

module.exports = {
  extract, detectRuntime, detectEntry, listEntries,
  install, start, stop, isRunning, getLogs,
  attachLogger, detachLogger, appDir, processes,
};
