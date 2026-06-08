require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuid } = require('uuid');

const db = require('./db');
const deployer = require('./deployer');
const { PLANS, USER_COMMANDS, ADMIN_COMMANDS, fmtPlan, fmtTime } = require('./commands');

const TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const BOOT_AT = Date.now();
const QR_PATH = path.join(__dirname, '..', 'assets', 'qr.jpg');
const TRIAL_TOKEN_TTL_MS = 10 * 60 * 1000;

if (!TOKEN) { console.error('❌ BOT_TOKEN missing in .env'); process.exit(1); }

const bot = new TelegramBot(TOKEN, {
  polling: { interval: 1000, autoStart: true, params: { timeout: 30 } }
});

const isAdmin = (id) => ADMIN_IDS.includes(String(id));
const conv = new Map();    // userId -> { step, data }
const payWindow = new Map(); // userId -> { paymentId, plan, expiresAt }
const liveLog = new Map(); // appId -> { chatId, msgId, buffer, lastEdit }

// ───────────────── Safe send (crash-proof Markdown) ─────────────────
async function safeSend(chatId, text, opts = {}) {
  try { return await bot.sendMessage(chatId, text, opts); }
  catch (e) {
    if (String(e.message).includes('parse')) {
      const { parse_mode, ...rest } = opts;
      try { return await bot.sendMessage(chatId, text, rest); } catch (e2) { console.error('send2:', e2.message); }
    } else console.error('send:', e.message);
  }
}
async function safeEdit(chatId, msgId, text, opts = {}) {
  try { return await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...opts }); }
  catch (e) {
    if (String(e.message).includes('parse')) {
      const { parse_mode, ...rest } = opts;
      try { return await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...rest }); } catch {}
    } else if (!String(e.message).includes('not modified')) console.error('edit:', e.message);
  }
}

// ───────────────── Register slash commands ─────────────────
async function registerCommands() {
  try {
    await bot.setMyCommands(USER_COMMANDS.map(([command, description]) => ({ command, description })), { scope: { type: 'default' } });
    for (const aid of ADMIN_IDS) {
      const all = [...USER_COMMANDS, ...ADMIN_COMMANDS].map(([command, description]) => ({ command, description }));
      try { await bot.setMyCommands(all, { scope: { type: 'chat', chat_id: Number(aid) } }); } catch {}
    }
    console.log('✅ Commands registered');
  } catch (e) { console.error('cmd register:', e.message); }
}

// ───────────────── Branding ─────────────────
function banner() {
  return [
    '┏━━━━━━━━━━━━━━━━━━━━━━━┓',
    '┃   🚀 *NOVA HOST*  ┃',
    '┃  Premium Telegram Hosting ┃',
    '┗━━━━━━━━━━━━━━━━━━━━━━━┛'
  ].join('\n');
}
function badge(u) { return u.verified ? ' ✅' : ''; }

// ───────────────── Helpers ─────────────────
function newKey() { return crypto.randomBytes(8).toString('hex').toUpperCase(); }
function planActive(u) { return u.expiresAt > Date.now(); }
function genAppId() { return uuid().slice(0, 8); }
function genTrialToken() { return crypto.randomBytes(6).toString('hex').toUpperCase(); }
function buildTrialLink(token) {
  const base = db.getShortener();
  return base
    .replace(/\{\{token\}\}/g, encodeURIComponent(token))
    .replace(/\{\{bot\}\}/g, encodeURIComponent(global.botUser?.username || 'Likexadminbot'));
}
function activateTrial(userId) {
  const u = db.getUser(userId);
  const expiresAt = Date.now() + PLANS.trial.minutes*60*1000;
  db.updateUser(u.id, { plan: 'trial', expiresAt, trialUsedAt: Date.now() });
  return expiresAt;
}
function resolveStartToken(raw) {
  if (!raw) return null;
  const match = String(raw).match(/^verified_([A-Z0-9]+)$/i);
  return match ? match[1].toUpperCase() : null;
}

// ───────────────── Spinner animation ─────────────────
const SPIN_FRAMES = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
async function spinner(chatId, label, durationMs = 2500) {
  const sent = await safeSend(chatId, `${SPIN_FRAMES[0]} ${label}`, { parse_mode:'Markdown' });
  if (!sent) return null;
  let i = 0;
  const end = Date.now() + durationMs;
  const iv = setInterval(() => {
    i = (i + 1) % SPIN_FRAMES.length;
    safeEdit(chatId, sent.message_id, `${SPIN_FRAMES[i]} ${label}`, { parse_mode:'Markdown' });
    if (Date.now() > end) clearInterval(iv);
  }, 350);
  return { msgId: sent.message_id, stop: (finalText) => { clearInterval(iv); if (finalText) safeEdit(chatId, sent.message_id, finalText, { parse_mode:'Markdown' }); } };
}

function appPanel(app) {
  const u = db.getUser(app.ownerId);
  const left = fmtTime(app.expiresAt - Date.now());
  const text =
`🟢 *${app.name}*${badge(u)}
🔑 Key: \`${app.key}\`
⚙️ Runtime: ${app.runtime}
📦 Entry: \`${app.entry || '—'}\`
🕒 Status: ${deployer.isRunning(app.id) ? 'RUNNING' : 'STOPPED'}
⏳ Time left: *${left}*`;
  const kb = { inline_keyboard: [
    [{text:'📜 Logs',callback_data:`app:logs:${app.id}`},{text:'♻️ Restart',callback_data:`app:restart:${app.id}`}],
    [{text:'⏹ Stop',callback_data:`app:stop:${app.id}`},{text:'▶️ Start',callback_data:`app:start:${app.id}`}],
    [{text:'📊 Status',callback_data:`app:status:${app.id}`},{text:'⏳ Time',callback_data:`app:time:${app.id}`}],
    [{text:'🗑 Delete',callback_data:`app:del:${app.id}`}]
  ]};
  return { text, kb };
}

// ───────────────── Live install editor ─────────────────
async function liveEditor(chatId, initial) {
  const m = await safeSend(chatId, initial, { parse_mode: 'Markdown' });
  return { chatId, msgId: m.message_id, buf: [initial], lastEdit: 0 };
}
async function liveAppend(ed, line) {
  ed.buf.push(line);
  if (ed.buf.length > 20) ed.buf = ed.buf.slice(-20);
  const now = Date.now();
  if (now - ed.lastEdit < 1500) return;
  ed.lastEdit = now;
  await safeEdit(ed.chatId, ed.msgId, '```\n' + ed.buf.join('\n').slice(-3500) + '\n```', { parse_mode: 'Markdown' });
}
async function liveDone(ed, finalText) {
  await safeEdit(ed.chatId, ed.msgId, finalText, { parse_mode: 'Markdown' });
}

// ───────────────── Deployment Pipeline ─────────────────
async function startDeployment(chatId, userId, fileMeta) {
  const u = db.getUser(userId);
  if (!planActive(u)) {
    return safeSend(chatId, '❌ You have no active hosting plan.\nUse /buy or /trial to get started.', { parse_mode:'Markdown' });
  }
  conv.set(userId, { step: 'await_name', data: { fileMeta } });
  await safeSend(chatId, '📝 *Step 1/2*: Send a *name* for your app (alphanumeric, max 30 chars).', { parse_mode: 'Markdown' });
}

// Pending deploys awaiting entry selection: userId -> { appId, name, runtime, dir, candidates, ed }
const pendingEntry = new Map();

async function performDeploy(chatId, userId, name) {
  const c = conv.get(userId);
  if (!c) return;
  const { fileMeta } = c.data;
  conv.delete(userId);
  const appId = genAppId();

  const ed = await liveEditor(chatId, `${banner()}\n\n⬇️ Downloading \`${fileMeta.file_name}\`...`);

  let buffer;
  try {
    const stream = bot.getFileStream(fileMeta.file_id);
    const chunks = [];
    await new Promise((res, rej) => { stream.on('data', c=>chunks.push(c)); stream.on('end', res); stream.on('error', rej); });
    buffer = Buffer.concat(chunks);
  } catch (e) { return liveDone(ed, '❌ Download failed: ' + e.message); }

  await liveAppend(ed, '📦 Extracting & flattening archive...');
  const dir = await deployer.extract(appId, buffer, fileMeta.file_name);
  const runtime = deployer.detectRuntime(dir);
  const auto = deployer.detectEntry(dir, runtime);
  const candidates = deployer.listEntries(dir, runtime);
  await liveAppend(ed, `🔍 Detected runtime: *${runtime}* | auto-entry: \`${auto || 'none'}\``);

  if (!auto && runtime !== 'static') {
    return liveDone(ed, '❌ No entry file detected for runtime *' + runtime + '*.');
  }

  pendingEntry.set(userId, { appId, name, runtime, dir, candidates, auto, ed, chatId });

  // Build entry-picker keyboard
  const rows = [];
  rows.push([{ text: `⚡ Auto: ${auto || '(static)'} `, callback_data: `entry:auto:${appId}` }]);
  for (let i = 0; i < candidates.length; i++) {
    const c2 = candidates[i];
    const label = c2 === '__npm_start__' ? 'npm start' : c2;
    rows.push([{ text: `📄 ${label}`, callback_data: `entry:pick:${appId}:${i}` }]);
  }
  rows.push([{ text: '❌ Cancel', callback_data: `entry:cancel:${appId}` }]);

  await safeSend(chatId,
`🎯 *Select entry file*

Auto-detected: \`${auto || '(static)'}\`
Or pick one of the ${candidates.length} candidate file(s) below:`,
    { parse_mode:'Markdown', reply_markup: { inline_keyboard: rows } });
}

async function finalizeDeploy(userId, chosenEntry) {
  const p = pendingEntry.get(userId);
  if (!p) return;
  pendingEntry.delete(userId);
  const u = db.getUser(userId);
  const { appId, name, runtime, dir, ed, chatId } = p;
  const entry = chosenEntry || p.auto;
  const key = newKey();

  await liveAppend(ed, `📌 Entry chosen: \`${entry}\``);
  await deployer.install(dir, runtime, line => liveAppend(ed, line));

  const expiresAt = u.expiresAt;
  const app = { id: appId, key, ownerId: userId, name, runtime, dir, entry, status: 'running', startedAt: Date.now(), expiresAt };
  db.addApp(app);

  await liveAppend(ed, '🚀 Starting app...');
  deployer.start(app, null, () => db.updateApp(appId, { status: 'stopped' }));

  await liveDone(ed,
`✅ *Deployment successful!*

🚀 *${name}*${badge(u)}
🔑 Your control key: \`${key}\`
⚙️ Runtime: ${runtime}
📦 Entry: \`${entry}\`
⏳ Expires in: *${fmtTime(expiresAt - Date.now())}*

👉 Use /use \`${key}\` to manage your app.
📜 Use /logs \`${key}\` to view live output.`);
  safeSend(chatId, `🟢 *${name}* is now live.\nKey: \`${key}\``, { parse_mode:'Markdown' });
}

// ───────────────── Strict expiry enforcer (every 10s) ─────────────────
setInterval(() => {
  const now = Date.now();
  for (const app of db.allApps()) {
    if (app.expiresAt && app.expiresAt <= now && deployer.isRunning(app.id)) {
      deployer.stop(app.id);
      db.updateApp(app.id, { status: 'expired' });
      safeSend(app.ownerId, `⏰ *Plan expired* — app *${app.name}* has been stopped.\n🔑 \`${app.key}\``, { parse_mode: 'Markdown' });
    }
  }
}, 10_000);

// ───────────────── Auto-resume on boot ─────────────────
async function restoreApps() {
  let n = 0;
  for (const app of db.allApps()) {
    if (app.status === 'running' && app.expiresAt > Date.now()) {
      if (fs.existsSync(app.dir)) {
        deployer.start(app, null, () => db.updateApp(app.id, { status: 'stopped' }));
        n++;
      } else db.updateApp(app.id, { status: 'missing' });
    }
  }
  console.log(`♻️  Restored ${n} running app(s)`);
}

// ═════════════════════ COMMAND HANDLERS ═════════════════════

bot.onText(/^\/start(?:\s+(.+))?$/, (msg, mt) => {
  const u = db.getUser(msg.from.id);
  db.updateUser(u.id, { username: msg.from.username || '' });
  const trialToken = resolveStartToken(mt?.[1]);
  if (trialToken) {
    const tokenEntry = db.getTrialToken(trialToken);
    const today = new Date().toDateString();
    if (!tokenEntry || tokenEntry.userId !== msg.from.id) {
      return safeSend(msg.chat.id, '❌ Invalid or expired verification token. Please use /trial again.');
    }
    if (tokenEntry.usedAt) {
      return safeSend(msg.chat.id, 'ℹ️ This verification token was already used. Your trial is already active.');
    }
    if (tokenEntry.expiresAt <= Date.now()) {
      return safeSend(msg.chat.id, '⏰ This verification token expired. Use /trial to generate a fresh secure link.');
    }
    if (u.trialUsedAt && new Date(u.trialUsedAt).toDateString() === today) {
      db.updateTrialToken(trialToken, { usedAt: Date.now() });
      return safeSend(msg.chat.id, '⛔ Trial already used today. Come back tomorrow or use /buy for a full plan.');
    }
    const expiresAt = activateTrial(msg.from.id);
    db.updateTrialToken(trialToken, { usedAt: Date.now() });
    return safeSend(msg.chat.id, `✅ Trial verified successfully.\n\n⏳ Active for *${PLANS.trial.minutes} minutes*\n🚀 You can now use /deploy to upload your bot.\n🕒 Expires in *${fmtTime(expiresAt - Date.now())}*`, { parse_mode: 'Markdown' });
  }
  safeSend(msg.chat.id,
`${banner()}

Welcome${msg.from.first_name ? ', *'+msg.from.first_name+'*' : ''}! 👋
Deploy Telegram bots, Python scripts & websites — all from inside Telegram.

🎯 Quick start:
• /trial — get 60 free minutes
• /buy — purchase a plan
• /deploy — upload your project
• /help — full command list`, { parse_mode: 'Markdown' });
});

bot.onText(/^\/help$/, (msg) => {
  const lines = ['🆘 *NovaHost — User Commands*',''];
  USER_COMMANDS.forEach(([c,d]) => lines.push(`/${c} — ${d}`));
  if (isAdmin(msg.from.id)) {
    lines.push('','🛡 *Admin Commands*','');
    ADMIN_COMMANDS.forEach(([c,d]) => lines.push(`/${c} — ${d}`));
  }
  safeSend(msg.chat.id, lines.join('\n'), { parse_mode: 'Markdown' });
});

bot.onText(/^\/about$/, m => safeSend(m.chat.id, `${banner()}\n\nNovaHost v5 — A premium Telegram-native hosting platform.\nBuilt with ❤️ for developers.`, { parse_mode: 'Markdown' }));
bot.onText(/^\/id$/, m => safeSend(m.chat.id, `🆔 Your ID: \`${m.from.id}\``, { parse_mode: 'Markdown' }));
bot.onText(/^\/ping$/, async m => { const t=Date.now(); const r=await safeSend(m.chat.id,'🏓...'); safeEdit(m.chat.id, r.message_id, `🏓 Pong! ${Date.now()-t}ms`); });
bot.onText(/^\/uptime$/, m => safeSend(m.chat.id, `⏱ Uptime: ${fmtTime(Date.now()-BOOT_AT)}`));
bot.onText(/^\/cancel$/, m => { conv.delete(m.from.id); payWindow.delete(m.from.id); safeSend(m.chat.id, '✅ Cancelled.'); });
bot.onText(/^\/runtime$/, m => safeSend(m.chat.id,
`⚙️ *Supported runtimes (auto-detected):*
• Node.js — .js / .mjs / .cjs / .ts / package.json
• Python 3 — .py / requirements.txt (auto-generated if missing)
• Go — go.mod / .go
• Ruby — Gemfile / .rb
• PHP — composer.json / .php
• Bash — .sh
• Static — .html (served via http-server)

📦 *Upload formats:* single file, .zip, .tar.gz, .tgz, .tar`, { parse_mode:'Markdown' }));
bot.onText(/^\/features$/, m => safeSend(m.chat.id, '✨ *Features*\n• Live install logs\n• Auto-detect runtime\n• Key-based control panel\n• Strict expiry\n• Auto-reconnect & resume\n• Verified badge\n• Crash-safe', { parse_mode:'Markdown' }));
bot.onText(/^\/rules$/, m => safeSend(m.chat.id, '📜 *Rules*\n1. No spam/illegal content\n2. No crypto miners\n3. No DDoS tools\n4. Respect quotas\nViolation → instant ban'));
bot.onText(/^\/support$/, m => safeSend(m.chat.id, '💬 Use /feedback <message> to reach admins.'));
bot.onText(/^\/changelog$/, m => safeSend(m.chat.id, '📋 *v5*\n• Company-level redesign\n• 55 commands\n• Inline control panels\n• Live install editor\n• Crash-safe Markdown\n• Strict 10s expiry checker', { parse_mode:'Markdown' }));
bot.onText(/^\/referral$/, m => safeSend(m.chat.id, `🔗 Your referral link:\nhttps://t.me/${(global.botUser||{}).username||'bot'}?start=ref_${m.from.id}`));

bot.onText(/^\/profile$/, m => {
  const u = db.getUser(m.from.id);
  const apps = db.listAppsByOwner(u.id);
  safeSend(m.chat.id,
`👤 *Profile*${badge(u)}
🆔 ID: \`${u.id}\`
📦 Plan: *${fmtPlan(u.plan)}*
⏳ Expires: ${u.expiresAt ? fmtTime(u.expiresAt-Date.now()) : '—'}
🚀 Apps: ${apps.length}
📅 Joined: ${new Date(u.joinedAt).toDateString()}`, { parse_mode: 'Markdown' });
});

bot.onText(/^\/stats$/, m => {
  const apps = db.listAppsByOwner(m.from.id);
  const running = apps.filter(a => deployer.isRunning(a.id)).length;
  safeSend(m.chat.id, `📊 *Your stats*\nTotal apps: ${apps.length}\nRunning: ${running}\nStopped: ${apps.length-running}`, { parse_mode:'Markdown' });
});

bot.onText(/^\/feedback (.+)/i, (m, mt) => {
  const text = mt[1];
  for (const aid of ADMIN_IDS) safeSend(aid, `📨 Feedback from \`${m.from.id}\` (@${m.from.username||'?'}):\n${text}`, { parse_mode:'Markdown' });
  safeSend(m.chat.id, '✅ Sent to admins. Thank you!');
});

// Plans / Buy
bot.onText(/^\/plans$/, m => {
  const lines = ['💎 *Hosting Plans*',''];
  for (const k of ['basic','standard','pro','elite','mega','titan']) {
    const p = PLANS[k];
    lines.push(`${p.label}\n   Price: ₹${p.price}  •  Apps: ${p.apps}  •  RAM: ${p.ram}\n`);
  }
  lines.push('\n⚠️ No unlimited plans — every plan has a hard time limit.');
  lines.push('Tap /buy to purchase.');
  safeSend(m.chat.id, lines.join('\n'), { parse_mode:'Markdown' });
});

bot.onText(/^\/buy$/, async m => {
  const kb = { inline_keyboard: [
    [{text:PLANS.basic.label+` ₹${PLANS.basic.price}`,callback_data:'plan:basic'}],
    [{text:PLANS.standard.label+` ₹${PLANS.standard.price}`,callback_data:'plan:standard'}],
    [{text:PLANS.pro.label+` ₹${PLANS.pro.price}`,callback_data:'plan:pro'}],
    [{text:PLANS.elite.label+` ₹${PLANS.elite.price}`,callback_data:'plan:elite'}],
    [{text:PLANS.mega.label+` ₹${PLANS.mega.price}`,callback_data:'plan:mega'}],
    [{text:PLANS.titan.label+` ₹${PLANS.titan.price}`,callback_data:'plan:titan'}]
  ]};
  const caption = `💳 *Pay via UPI* (scan QR), then tap a plan below to submit your screenshot.\n\nAfter selecting a plan you'll have *5 minutes* to send the screenshot.`;
  if (fs.existsSync(QR_PATH))
    bot.sendPhoto(m.chat.id, QR_PATH, { caption, parse_mode:'Markdown', reply_markup: kb }).catch(e=>console.error('qr:',e.message));
  else
    safeSend(m.chat.id, caption + '\n\n(QR image not configured — admin must add assets/qr.jpg)', { parse_mode:'Markdown', reply_markup: kb });
});

// Trial
bot.onText(/^\/trial$/, m => {
  const u = db.getUser(m.from.id);
  const today = new Date().toDateString();
  if (u.trialUsedAt && new Date(u.trialUsedAt).toDateString() === today)
    return safeSend(m.chat.id, '⛔ Trial already used today. Try again tomorrow or /buy a plan.');
  db.clearUserTrialTokens(m.from.id);
  const token = genTrialToken();
  const issuedAt = Date.now();
  db.addTrialToken({ token, userId: m.from.id, issuedAt, expiresAt: issuedAt + TRIAL_TOKEN_TTL_MS, usedAt: 0 });
  const link = buildTrialLink(token);
  safeSend(m.chat.id, `🎁 *Free Trial Verification*\n\nTap the secure button below. The website will handle verification automatically and send you back with the correct */start* token.\n\n⏳ Link valid for *10 minutes*\n🔐 Token: \`${token}\``, {
    parse_mode:'Markdown',
    disable_web_page_preview:false,
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Open Secure Verification', url: link }],
      ],
    },
  });
});

// Deploy
bot.onText(/^\/deploy$/, m => {
  const u = db.getUser(m.from.id);
  if (!planActive(u)) return safeSend(m.chat.id, '❌ No active plan. /trial or /buy first.');
  safeSend(m.chat.id,
`📤 *Send your project now.*

Accepted:
• Single file — .js .mjs .cjs .ts .py .go .rb .php .sh .html
• Archive — .zip .tar.gz .tgz .tar (multi-file projects)

I'll auto-detect runtime, install dependencies (and auto-generate \`requirements.txt\` for Python if missing), then let you pick the entry file before launch.`,
    { parse_mode:'Markdown' });
});

// myapps
bot.onText(/^\/myapps$/, m => {
  const apps = db.listAppsByOwner(m.from.id);
  if (!apps.length) return safeSend(m.chat.id, '📭 You have no apps yet. Use /deploy.');
  const lines = ['🗂 *Your apps:*',''];
  apps.forEach(a => lines.push(`• *${a.name}* — \`${a.key}\` — ${deployer.isRunning(a.id)?'🟢':'🔴'} (${fmtTime(a.expiresAt-Date.now())})`));
  safeSend(m.chat.id, lines.join('\n'), { parse_mode:'Markdown' });
});

// Key-based commands
function requireApp(m, key) {
  const app = db.getAppByKey((key||'').toUpperCase());
  if (!app) { safeSend(m.chat.id, '❌ Invalid key.'); return null; }
  if (app.ownerId != m.from.id && !isAdmin(m.from.id)) { safeSend(m.chat.id, '⛔ Not your app.'); return null; }
  return app;
}

bot.onText(/^\/use (.+)/i, (m, mt) => { const a = requireApp(m, mt[1]); if (!a) return; const p = appPanel(a); safeSend(m.chat.id, p.text, { parse_mode:'Markdown', reply_markup: p.kb }); });
bot.onText(/^\/logs (.+)/i, (m, mt) => { const a = requireApp(m, mt[1]); if (!a) return; safeSend(m.chat.id, '📜 Logs:\n```\n'+deployer.getLogs(a.id,40)+'\n```', { parse_mode:'Markdown' }); });
bot.onText(/^\/status (.+)/i, (m, mt) => { const a = requireApp(m, mt[1]); if (!a) return; safeSend(m.chat.id, `📊 ${a.name}: ${deployer.isRunning(a.id)?'🟢 RUNNING':'🔴 STOPPED'}\n⏳ ${fmtTime(a.expiresAt-Date.now())}`); });
bot.onText(/^\/remaining(?:\s+(.+))?/i, (m, mt) => {
  if (mt[1]) { const a = requireApp(m, mt[1]); if (!a) return; return safeSend(m.chat.id, `⏳ *${a.name}*: ${fmtTime(a.expiresAt-Date.now())}`, {parse_mode:'Markdown'}); }
  const apps = db.listAppsByOwner(m.from.id);
  if (!apps.length) return safeSend(m.chat.id, '📭 No apps.');
  const out = apps.map(a => `• ${a.name}: *${fmtTime(a.expiresAt-Date.now())}*`).join('\n');
  safeSend(m.chat.id, '⏳ *Remaining time*\n'+out, { parse_mode:'Markdown' });
});
bot.onText(/^\/restart (.+)/i, async (m, mt) => {
  const a = requireApp(m, mt[1]); if (!a) return;
  const sp = await spinner(m.chat.id, `Restarting *${a.name}*...`, 1800);
  deployer.stop(a.id);
  setTimeout(()=>{
    deployer.start(a, null, ()=>{});
    if (sp) sp.stop(`✅ *${a.name}* restarted successfully.`);
    else safeSend(m.chat.id, `♻️ Restarted *${a.name}*`, {parse_mode:'Markdown'});
  }, 1500);
});
bot.onText(/^\/stop (.+)/i, (m, mt) => { const a = requireApp(m, mt[1]); if (!a) return; deployer.stop(a.id); db.updateApp(a.id,{status:'stopped'}); safeSend(m.chat.id, `⏹ Stopped *${a.name}*`, {parse_mode:'Markdown'}); });
bot.onText(/^\/delete (.+)/i, (m, mt) => { const a = requireApp(m, mt[1]); if (!a) return; deployer.stop(a.id); try{fs.rmSync(a.dir,{recursive:true,force:true});}catch{} db.removeApp(a.id); safeSend(m.chat.id, `🗑 Deleted *${a.name}*`, {parse_mode:'Markdown'}); });

// /paid is admin notification helper
bot.onText(/^\/paid$/, m => safeSend(m.chat.id, 'ℹ️ Use /buy first, choose a plan, then send your screenshot within 5 minutes.'));

// ═════════ ADMIN ═════════
function adminOnly(m) { if (!isAdmin(m.from.id)) { safeSend(m.chat.id,'⛔ Admins only.'); return false; } return true; }

bot.onText(/^\/admin$/, m => { if(!adminOnly(m)) return; safeSend(m.chat.id, '🛡 *Admin Panel*\n/users /allapps /payments /adminstats /announce /backup /systeminfo', {parse_mode:'Markdown'}); });

bot.onText(/^\/users$/, m => { if(!adminOnly(m)) return;
  const us = db.allUsers();
  const out = us.slice(0,50).map(u => `• \`${u.id}\` ${u.username?'@'+u.username:''} ${fmtPlan(u.plan)}${badge(u)}`).join('\n') || '(none)';
  safeSend(m.chat.id, `👥 Users (${us.length}):\n${out}`, {parse_mode:'Markdown'});
});

bot.onText(/^\/allapps$/, m => { if(!adminOnly(m)) return;
  const apps = db.allApps();
  const out = apps.slice(0,50).map(a=>`• ${a.name} (\`${a.key}\`) owner=${a.ownerId} ${deployer.isRunning(a.id)?'🟢':'🔴'}`).join('\n') || '(none)';
  safeSend(m.chat.id, `🗂 Apps (${apps.length}):\n${out}`, {parse_mode:'Markdown'});
});

bot.onText(/^\/setplan (\d+) (\w+)/i, (m, mt) => { if(!adminOnly(m)) return;
  const uid = mt[1], plan = mt[2].toLowerCase();
  if (!PLANS[plan]) return safeSend(m.chat.id, '❌ Unknown plan.');
  const expiresAt = Date.now() + PLANS[plan].minutes*60*1000;
  db.updateUser(uid, { plan, expiresAt, verified: true });
  safeSend(m.chat.id, `✅ ${uid} → ${plan}`);
  safeSend(uid, `🎉 Your plan was upgraded to *${fmtPlan(plan)}*! ✅\nExpires in ${fmtTime(expiresAt-Date.now())}`, {parse_mode:'Markdown'});
});

bot.onText(/^\/verifyuser (\d+)/i, (m,mt)=>{ if(!adminOnly(m)) return; db.updateUser(mt[1],{verified:true}); safeSend(m.chat.id,'✅ Verified.'); safeSend(mt[1],'✅ You have been verified!'); });
bot.onText(/^\/unverify (\d+)/i, (m,mt)=>{ if(!adminOnly(m)) return; db.updateUser(mt[1],{verified:false}); safeSend(m.chat.id,'❎ Unverified.'); });
bot.onText(/^\/ban (\d+)/i, (m,mt)=>{ if(!adminOnly(m)) return; db.updateUser(mt[1],{banned:true,expiresAt:0}); db.listAppsByOwner(mt[1]).forEach(a=>deployer.stop(a.id)); safeSend(m.chat.id,'🔨 Banned.'); });
bot.onText(/^\/unban (\d+)/i, (m,mt)=>{ if(!adminOnly(m)) return; db.updateUser(mt[1],{banned:false}); safeSend(m.chat.id,'✅ Unbanned.'); });
bot.onText(/^\/givetime (\d+) (\d+)/i, (m,mt)=>{ if(!adminOnly(m)) return;
  const u = db.getUser(mt[1]);
  const base = Math.max(u.expiresAt, Date.now());
  const exp = base + parseInt(mt[2])*60*1000;
  db.updateUser(u.id,{expiresAt:exp});
  safeSend(m.chat.id,'⏱ Added.');
  safeSend(u.id, `⏱ Admin added ${mt[2]} min. New expiry: ${fmtTime(exp-Date.now())}`);
});
bot.onText(/^\/kill (.+)/i, (m,mt)=>{ if(!adminOnly(m)) return; const a=db.getAppByKey(mt[1].toUpperCase()); if(!a) return safeSend(m.chat.id,'❌'); deployer.stop(a.id); safeSend(m.chat.id,`⏹ Killed ${a.name}`); });
bot.onText(/^\/killall$/, m=>{ if(!adminOnly(m)) return; let n=0; for(const a of db.allApps()) if(deployer.isRunning(a.id)){deployer.stop(a.id);n++;} safeSend(m.chat.id,`⏹ Killed ${n} apps.`); });
bot.onText(/^\/(announce|broadcast|announcequiet) (.+)/i, (m,mt)=>{ if(!adminOnly(m)) return;
  const silent = mt[1]==='announcequiet';
  const text = '📢 *Announcement*\n\n'+mt[2];
  let n=0; for (const u of db.allUsers()) { safeSend(u.id, text, {parse_mode:'Markdown', disable_notification:silent}); n++; }
  safeSend(m.chat.id, `✅ Sent to ${n} users.`);
});
bot.onText(/^\/adminstats$/, m=>{ if(!adminOnly(m)) return;
  const us=db.allUsers(), apps=db.allApps();
  safeSend(m.chat.id, `📈 *Platform Stats*\nUsers: ${us.length}\nVerified: ${us.filter(u=>u.verified).length}\nApps: ${apps.length}\nRunning: ${apps.filter(a=>deployer.isRunning(a.id)).length}\nUptime: ${fmtTime(Date.now()-BOOT_AT)}`, {parse_mode:'Markdown'});
});
bot.onText(/^\/payments$/, m=>{ if(!adminOnly(m)) return;
  const ps = Object.values(db.load().payments).filter(p=>p.status==='pending');
  if(!ps.length) return safeSend(m.chat.id,'📭 No pending payments.');
  ps.forEach(p=>safeSend(m.chat.id, `💳 \`${p.id}\` user=${p.userId} plan=${p.plan} created=${new Date(p.createdAt).toLocaleString()}`, {parse_mode:'Markdown'}));
});
bot.onText(/^\/approve (\S+)/i, (m,mt)=>{ if(!adminOnly(m)) return;
  const p = db.getPayment(mt[1]); if(!p) return safeSend(m.chat.id,'❌');
  const expiresAt = Date.now()+PLANS[p.plan].minutes*60*1000;
  db.updateUser(p.userId,{plan:p.plan,expiresAt,verified:true});
  db.updatePayment(p.id,{status:'approved'});
  safeSend(m.chat.id,'✅ Approved.');
  safeSend(p.userId, `🎉 Payment *approved*! Plan: *${fmtPlan(p.plan)}* ✅\nExpires in ${fmtTime(expiresAt-Date.now())}`, {parse_mode:'Markdown'});
});
bot.onText(/^\/reject (\S+)/i, (m,mt)=>{ if(!adminOnly(m)) return;
  const p = db.getPayment(mt[1]); if(!p) return safeSend(m.chat.id,'❌');
  db.updatePayment(p.id,{status:'rejected'});
  safeSend(m.chat.id,'❎ Rejected.');
  safeSend(p.userId,'❌ Your payment was rejected. Contact /support.');
});
bot.onText(/^\/delpayment (\S+)/i, (m,mt)=>{ if(!adminOnly(m)) return; const d=db.load(); delete d.payments[mt[1]]; db.save(); safeSend(m.chat.id,'🗑 Done.'); });
bot.onText(/^\/resetuser (\d+)/i, (m,mt)=>{ if(!adminOnly(m)) return; db.updateUser(mt[1],{plan:'none',expiresAt:0,verified:false,trialUsedAt:0}); safeSend(m.chat.id,'🔄 Reset.'); });

// Shortener management
bot.onText(/^\/setshortener\s+(\S+)/i, (m, mt) => {
  if (!adminOnly(m)) return;
  let url = mt[1].trim();
  if (!/^https?:\/\//i.test(url)) return safeSend(m.chat.id, '❌ URL must start with http:// or https://');
  db.setShortener(url);
  safeSend(m.chat.id, `✅ *Shortener updated*\n\nBase link:\n${url}\n\nTip: use *{{token}}* for the generated token and *{{bot}}* for the bot username.\nAll users will now open this from /trial.`, { parse_mode:'Markdown' });
});
bot.onText(/^\/getshortener$/i, m => {
  if (!adminOnly(m)) return;
  safeSend(m.chat.id, `🔗 *Current shortener template:*\n${db.getShortener()}`, { parse_mode:'Markdown' });
});
bot.onText(/^\/logfile (.+)/i, (m,mt)=>{ if(!adminOnly(m)) return;
  const a = db.getAppByKey(mt[1].toUpperCase()); if(!a) return safeSend(m.chat.id,'❌');
  const p = path.join(__dirname,'..','logs',`${a.id}.log`);
  if (fs.existsSync(p)) bot.sendDocument(m.chat.id, p).catch(e=>safeSend(m.chat.id, e.message));
  else safeSend(m.chat.id,'(no log file)');
});
bot.onText(/^\/systeminfo$/, m=>{ if(!adminOnly(m)) return;
  const os = require('os');
  safeSend(m.chat.id, `🖥 *System*\nPlatform: ${os.platform()} ${os.arch()}\nNode: ${process.version}\nMem: ${(os.totalmem()/1e9).toFixed(1)}GB total / ${(os.freemem()/1e9).toFixed(1)}GB free\nLoad: ${os.loadavg().map(n=>n.toFixed(2)).join(', ')}\nUptime: ${fmtTime(os.uptime()*1000)}`, {parse_mode:'Markdown'});
});
bot.onText(/^\/backup$/, m=>{ if(!adminOnly(m)) return;
  const p = path.join(__dirname,'..','data','db.json');
  if (fs.existsSync(p)) bot.sendDocument(m.chat.id, p).catch(()=>safeSend(m.chat.id,'❌'));
});
bot.onText(/^\/restartbot$/, m=>{ if(!adminOnly(m)) return; safeSend(m.chat.id,'♻️ Restarting...'); setTimeout(()=>process.exit(1), 800); });
bot.onText(/^\/setqr$/, m=>{ if(!adminOnly(m)) return; conv.set(m.from.id,{step:'await_qr'}); safeSend(m.chat.id,'📤 Send the new QR image now.'); });

// ═════════ CALLBACK QUERIES ═════════
bot.on('callback_query', async cq => {
  const data = cq.data || '';
  try {
    if (data.startsWith('plan:')) {
      // handled below
    }
    if (data.startsWith('entry:')) {
      const parts = data.split(':');
      const verb = parts[1], appId = parts[2];
      const p = pendingEntry.get(cq.from.id);
      if (!p || p.appId !== appId) return bot.answerCallbackQuery(cq.id, { text: 'Expired' });
      if (verb === 'cancel') {
        pendingEntry.delete(cq.from.id);
        try { fs.rmSync(p.dir, { recursive: true, force: true }); } catch {}
        await bot.answerCallbackQuery(cq.id, { text: 'Cancelled' });
        return safeEdit(cq.message.chat.id, cq.message.message_id, '❌ Deployment cancelled.');
      }
      let chosen = p.auto;
      if (verb === 'pick') {
        const idx = parseInt(parts[3], 10);
        chosen = p.candidates[idx] || p.auto;
      }
      await bot.answerCallbackQuery(cq.id, { text: `Entry: ${chosen}` });
      safeEdit(cq.message.chat.id, cq.message.message_id, `📌 Entry selected: \`${chosen}\`\n⏳ Installing & starting...`, { parse_mode:'Markdown' });
      return finalizeDeploy(cq.from.id, chosen);
    }
    if (data.startsWith('plan:')) {
      const plan = data.slice(5);
      if (!PLANS[plan]) return;
      const pid = uuid().slice(0,8);
      db.addPayment({ id: pid, userId: cq.from.id, plan, status:'pending', createdAt: Date.now() });
      payWindow.set(cq.from.id, { paymentId: pid, plan, expiresAt: Date.now()+5*60*1000 });
      await bot.answerCallbackQuery(cq.id, { text: 'Send your payment screenshot now (5 min)' });
      safeSend(cq.message.chat.id, `📸 Send your *payment screenshot* now.\nPayment ID: \`${pid}\`\nPlan: ${fmtPlan(plan)}\nWindow: 5 minutes.`, { parse_mode:'Markdown' });
      return;
    }
    if (data.startsWith('app:')) {
      const [,action,appId] = data.split(':');
      const app = db.getApp(appId);
      if (!app) return bot.answerCallbackQuery(cq.id,{text:'Gone.'});
      if (app.ownerId != cq.from.id && !isAdmin(cq.from.id)) return bot.answerCallbackQuery(cq.id,{text:'Not yours'});
      if (action==='logs') { await bot.answerCallbackQuery(cq.id); safeSend(cq.message.chat.id,'📜\n```\n'+deployer.getLogs(app.id,40)+'\n```',{parse_mode:'Markdown'}); }
      else if (action==='restart') { deployer.stop(app.id); setTimeout(()=>deployer.start(app,null,()=>{}),700); bot.answerCallbackQuery(cq.id,{text:'♻️ Restarted'}); }
      else if (action==='stop') { deployer.stop(app.id); db.updateApp(app.id,{status:'stopped'}); bot.answerCallbackQuery(cq.id,{text:'⏹ Stopped'}); }
      else if (action==='start') { if (app.expiresAt<=Date.now()) return bot.answerCallbackQuery(cq.id,{text:'Expired'}); deployer.start(app,null,()=>{}); db.updateApp(app.id,{status:'running'}); bot.answerCallbackQuery(cq.id,{text:'▶️ Started'}); }
      else if (action==='status') bot.answerCallbackQuery(cq.id,{text: deployer.isRunning(app.id)?'🟢 RUNNING':'🔴 STOPPED', show_alert:true});
      else if (action==='time') bot.answerCallbackQuery(cq.id,{text:'⏳ '+fmtTime(app.expiresAt-Date.now()), show_alert:true});
      else if (action==='del') { deployer.stop(app.id); try{fs.rmSync(app.dir,{recursive:true,force:true});}catch{} db.removeApp(app.id); bot.answerCallbackQuery(cq.id,{text:'🗑 Deleted'}); safeEdit(cq.message.chat.id,cq.message.message_id,'🗑 App deleted.'); }
      else if (action==='approve_pay') { /* admin approve via button */ }
      return;
    }
    if (data.startsWith('pay:')) {
      const [,verb,pid] = data.split(':');
      if (!isAdmin(cq.from.id)) return bot.answerCallbackQuery(cq.id,{text:'⛔'});
      const p = db.getPayment(pid); if (!p) return bot.answerCallbackQuery(cq.id,{text:'Gone'});
      if (verb==='approve') {
        const expiresAt = Date.now()+PLANS[p.plan].minutes*60*1000;
        db.updateUser(p.userId,{plan:p.plan,expiresAt,verified:true});
        db.updatePayment(p.id,{status:'approved'});
        bot.answerCallbackQuery(cq.id,{text:'✅ Approved'});
        safeEdit(cq.message.chat.id,cq.message.message_id,`✅ Approved → user ${p.userId} → ${p.plan}`);
        safeSend(p.userId, `🎉 Payment *approved*! Plan: *${fmtPlan(p.plan)}* ✅\nExpires in ${fmtTime(expiresAt-Date.now())}`, {parse_mode:'Markdown'});
      } else {
        db.updatePayment(p.id,{status:'rejected'});
        bot.answerCallbackQuery(cq.id,{text:'❎ Rejected'});
        safeEdit(cq.message.chat.id,cq.message.message_id,`❎ Rejected → user ${p.userId}`);
        safeSend(p.userId,'❌ Your payment was rejected. /support');
      }
    }
  } catch (e) { console.error('cq:', e.message); }
});

// ═════════ MESSAGE PIPELINE (files, screenshots, name input) ═════════
bot.on('message', async (msg) => {
  if (msg.text && msg.text.startsWith('/')) return;
  const uid = msg.from.id;
  const c = conv.get(uid);

  // Admin replacing QR
  if (c && c.step === 'await_qr' && msg.photo) {
    const f = msg.photo[msg.photo.length-1];
    const stream = bot.getFileStream(f.file_id);
    const out = fs.createWriteStream(QR_PATH);
    stream.pipe(out);
    out.on('finish', () => { conv.delete(uid); safeSend(msg.chat.id,'✅ QR updated.'); });
    return;
  }

  // Awaiting deployment name
  if (c && c.step === 'await_name' && msg.text) {
    const name = msg.text.trim().slice(0,30).replace(/[^\w\- ]/g,'');
    if (!name) return safeSend(msg.chat.id,'❌ Invalid name. Try again or /cancel.');
    return performDeploy(msg.chat.id, uid, name);
  }

  // Payment screenshot
  const pw = payWindow.get(uid);
  if (pw && msg.photo && pw.expiresAt > Date.now()) {
    const f = msg.photo[msg.photo.length-1];
    db.updatePayment(pw.paymentId, { screenshotFileId: f.file_id });
    payWindow.delete(uid);
    safeSend(msg.chat.id, '✅ Screenshot received. Awaiting admin approval.');
    const kb = { inline_keyboard: [[
      { text:'✅ Approve', callback_data:`pay:approve:${pw.paymentId}` },
      { text:'❎ Reject',  callback_data:`pay:reject:${pw.paymentId}` }
    ]]};
    for (const aid of ADMIN_IDS)
      bot.sendPhoto(aid, f.file_id, {
        caption: `💳 New payment\nUser: \`${uid}\` (@${msg.from.username||'?'})\nPlan: *${fmtPlan(pw.plan)}*\nID: \`${pw.paymentId}\``,
        parse_mode:'Markdown', reply_markup: kb
      }).catch(()=>{});
    return;
  }

  // Document upload → start deploy flow (broad runtime support)
  if (msg.document) {
    const name = msg.document.file_name || '';
    if (/\.(zip|tar\.gz|tgz|tar|js|mjs|cjs|ts|py|go|rb|php|sh|html)$/i.test(name)) {
      return startDeployment(msg.chat.id, uid, msg.document);
    }
    return safeSend(msg.chat.id,
      '❌ Unsupported file type.\nAccepted: .zip .tar.gz .tgz .tar .js .mjs .cjs .ts .py .go .rb .php .sh .html');
  }
});

// ═════════ Resilience ═════════
bot.on('polling_error', e => console.error('🔌 polling:', e.code || e.message));
bot.on('webhook_error', e => console.error('🔌 webhook:', e.message));
process.on('unhandledRejection', e => console.error('⚠ unhandledRejection:', e?.message || e));
process.on('uncaughtException',  e => console.error('⚠ uncaughtException:', e?.message || e));
['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, async () => {
    console.log(`🛑 Received ${signal}, shutting down cleanly...`);
    try {
      if (typeof bot.stopPolling === 'function') await bot.stopPolling({ cancel: true });
    } catch (e) {
      console.error('stop polling:', e.message);
    }
    process.exit(0);
  });
});

// ═════════ Boot ═════════
(async () => {
  try {
    const me = await bot.getMe();
    global.botUser = me;
    console.log(`✅ NovaHost online as @${me.username}`);
    await registerCommands();
    await restoreApps();
    for (const aid of ADMIN_IDS) safeSend(aid, `🚀 *NovaHost online*\n@${me.username}\nAdmins: ${ADMIN_IDS.length}\nApps restored: ${db.allApps().filter(a=>deployer.isRunning(a.id)).length}`, {parse_mode:'Markdown'});
    await new Promise(() => {});
  } catch (e) { console.error('Boot error:', e.message); }
})();
