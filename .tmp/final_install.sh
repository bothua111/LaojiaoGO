#!/bin/bash
set -e
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO

echo "===== 同步 ====="
git fetch /mnt/d/BotDir/LaojiaoGO main 2>&1 | tail -2
git reset --hard FETCH_HEAD 2>&1 | tail -1
chmod +x deploy/install-service.sh

echo
echo "===== 用安装器重装 ====="
bash deploy/install-service.sh 2>&1

echo
echo "===== 端到端复验 ====="
curl -sS http://127.0.0.1:3101/api/health; echo
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"final-check"}' \
  http://127.0.0.1:3101/api/events; echo
sleep 3
echo "--- state ---"
curl -sS http://127.0.0.1:3101/api/state; echo

echo
echo "===== 事实日志 ====="
sqlite3 .data/facts.db 'select seq, kind from facts order by seq;' 2>&1
