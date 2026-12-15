#!/bin/bash
set -e
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO

echo "===== 同步代码 ====="
git fetch /mnt/d/BotDir/LaojiaoGO main 2>&1 | tail -2
git reset --hard FETCH_HEAD 2>&1 | tail -1

echo
echo "===== 停服务、清数据、重启 ====="
systemctl --user stop laojiaogo-api.service laojiaogo-worker.service 2>&1 || true
rm -rf .data
systemctl --user start laojiaogo-api.service laojiaogo-worker.service 2>&1
sleep 5

echo
echo "===== 状态 ====="
systemctl --user is-active laojiaogo-api.service laojiaogo-worker.service 2>&1

echo
echo "===== 端口 ====="
ss -tlnp 2>/dev/null | grep -E ':3101 ' || echo '3101 未监听'

echo
echo "===== health ==="
curl -sS http://127.0.0.1:3101/api/health 2>&1; echo

echo
echo "===== 端到端：POST 事件 ====="
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"svc-1"}' \
  http://127.0.0.1:3101/api/events; echo

echo
echo "===== api 日志 ====="
tail -n 6 .data/laojiaogo-api.log 2>&1
echo "===== worker 日志 ====="
tail -n 6 .data/laojiaogo-worker.log 2>&1
