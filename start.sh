#!/data/data/com.termux/files/usr/bin/bash
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "📦 Installing dependencies (first run)..."
  npm install --no-audit --no-fund --loglevel=error
fi
mkdir -p data apps logs
echo "🚀 Starting NovaHost (auto-restart enabled)..."
while true; do
  node src/index.js
  code=$?
  if [ "$code" -eq 0 ]; then
    echo "🛑 Bot stopped cleanly. Auto-restart skipped."
    break
  fi
  echo "⚠️ Bot exited (code=$code). Restarting in 3s..."
  sleep 3
done
