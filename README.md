# 🚀 NovaHost v5.2 — Telegram-Native Hosting Platform

A premium Telegram bot that deploys & hosts **bots, scripts, websites, and full apps** — entirely inside Telegram. No web panel. No SSH. Just upload and go.

## ✨ What's new in v5.2

- **Massively expanded runtime support** (auto-detected):
  - **Node.js** — `.js .mjs .cjs .ts` / `package.json` (also runs `npm start`)
  - **Python 3** — `.py` / `requirements.txt` (**auto-generated from imports if missing!**)
  - **Go** — `go.mod`
  - **Ruby** — `Gemfile`
  - **PHP** — `composer.json`
  - **Bash** — `.sh`
  - **Static sites** — `.html` (auto-served via http-server)
- **Multi-format uploads** — single file *or* archive: `.zip .tar.gz .tgz .tar`
- **Auto-flatten** — projects packed inside a single root folder are auto-flattened
- **Entry-file picker** — after extract, choose auto-detected entry or pick any candidate from an inline keyboard
- **Smart Python deps** — scans `import` / `from ... import` statements, maps common names (`telebot` → `pyTelegramBotAPI`, `cv2` → `opencv-python`, `PIL` → `Pillow`, …), writes `requirements.txt`, then `pip install -r`
- **Real-time install logs** stream into a single Telegram message (live editor)
- **Strict expiry** — apps stop the instant the plan expires
- **Auto-resume** — bot restart restores every running deployment from disk
- **Crash-safe Markdown** — malformed messages auto-fallback to plain text

## 📦 Quick start (Termux / VPS)

```bash
unzip novahost-bot.zip
cd novahost
cp .env.example .env   # add BOT_TOKEN and ADMIN_IDS
bash start.sh
```

`start.sh` installs deps and auto-restarts on crash / network loss.

## 🎯 Deploy flow (user)

1. `/trial` → complete shortener → `/verify` (or `/buy` a plan)
2. `/deploy` → upload any supported file/archive
3. Bot extracts → detects runtime → asks you to **pick the entry file** (or tap ⚡ Auto)
4. Bot installs all dependencies live → starts the app
5. Manage with `/use <KEY>` — Logs / Restart / Stop / Status / Time / Delete

## 🛡 Admin

`/admin /users /allapps /payments /approve /reject /setplan /givetime /verifyuser /ban /killall /announce /backup /systeminfo /setqr /setshortener /getshortener /restartbot`

