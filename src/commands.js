// Registers slash commands and exposes a router for non-stateful commands.
const db = require('./db');
const deployer = require('./deployer');

// NO unlimited plans — every plan has a hard time cap.
const PLANS = {
  trial:    { label: '🎁 Free Trial — 60 min',          minutes: 60,          price: 0,    apps: 1, ram: '256MB' },
  basic:    { label: '🥉 Basic — 1 day',                minutes: 60*24,       price: 19,   apps: 1, ram: '512MB' },
  standard: { label: '🥈 Standard — 7 days',            minutes: 60*24*7,     price: 79,   apps: 2, ram: '1GB'   },
  pro:      { label: '🥇 Pro — 30 days',                minutes: 60*24*30,    price: 199,  apps: 3, ram: '2GB'   },
  elite:    { label: '💎 Elite — 90 days',              minutes: 60*24*90,    price: 449,  apps: 5, ram: '4GB'   },
  mega:     { label: '👑 Mega — 180 days',              minutes: 60*24*180,   price: 799,  apps: 8, ram: '6GB'   },
  titan:    { label: '🛸 Titan — 365 days',             minutes: 60*24*365,   price: 1499, apps: 12, ram: '8GB'  }
};

const USER_COMMANDS = [
  ['start','Welcome & quick guide'],
  ['help','Full help menu'],
  ['deploy','Upload a bot/script/website to host'],
  ['myapps','List your deployed apps'],
  ['use','/use <key> — open app control panel'],
  ['logs','/logs <key> — view last logs'],
  ['restart','/restart <key> — restart app'],
  ['stop','/stop <key> — stop app'],
  ['status','/status <key> — app status'],
  ['remaining','/remaining <key> — time left'],
  ['delete','/delete <key> — remove app'],
  ['files','/files <key> — download project zip'],
  ['plans','View all hosting plans'],
  ['buy','Buy a hosting plan (QR + plans)'],
  ['paid','Submit payment screenshot'],
  ['profile','View your profile & plan'],
  ['trial','Open secure daily trial verification'],
  ['runtime','Supported runtimes'],
  ['features','Platform features'],
  ['ping','Bot latency check'],
  ['uptime','Bot uptime'],
  ['stats','Your usage stats'],
  ['rules','Usage rules & TOS'],
  ['support','Contact support'],
  ['referral','Your referral link'],
  ['feedback','Send feedback to admin'],
  ['changelog','Latest updates'],
  ['cancel','Cancel current operation'],
  ['id','Show your Telegram ID'],
  ['about','About NovaHost']
];

const ADMIN_COMMANDS = [
  ['admin','Admin panel'],
  ['users','List all users'],
  ['allapps','List ALL apps on the platform'],
  ['setplan','/setplan <user_id> <plan> — assign plan'],
  ['verifyuser','/verifyuser <user_id> — add verified badge'],
  ['unverify','/unverify <user_id> — remove verified badge'],
  ['ban','/ban <user_id>'],
  ['unban','/unban <user_id>'],
  ['kill','/kill <key> — force stop any app'],
  ['killall','Stop ALL running apps (danger)'],
  ['announce','Broadcast to all users'],
  ['broadcast','Alias for announce'],
  ['payments','Pending payments'],
  ['approve','/approve <payment_id>'],
  ['reject','/reject <payment_id>'],
  ['givetime','/givetime <user_id> <minutes>'],
  ['resetuser','/resetuser <user_id>'],
  ['adminstats','Platform stats'],
  ['logfile','/logfile <key> — full log file'],
  ['systeminfo','Host machine info'],
  ['restartbot','Restart the bot itself'],
  ['backup','Send DB JSON file'],
  ['delpayment','/delpayment <id>'],
  ['setqr','Replace payment QR (send image)'],
  ['announcequiet','Silent broadcast'],
  ['setshortener','/setshortener <url> — set trial shortener link'],
  ['getshortener','Show current shortener link'],
  ['shorten','/shorten <url> — wrap URL via active shortener']
];

function fmtPlan(p) { const cfg = PLANS[p]; return cfg ? cfg.label : p; }
function fmtTime(ms) {
  if (ms <= 0) return 'expired';
  const s = Math.floor(ms/1000);
  const d = Math.floor(s/86400), h = Math.floor((s%86400)/3600), m = Math.floor((s%3600)/60);
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s%60}s`;
}

module.exports = { PLANS, USER_COMMANDS, ADMIN_COMMANDS, fmtPlan, fmtTime };
