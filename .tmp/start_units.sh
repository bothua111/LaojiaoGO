#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO

echo "===== 启用并启动 ====="
systemctl --user enable --now laojiaogo-api.service laojiaogo-worker.service 2>&1

sleep 4

echo
echo "===== 状态 ====="
systemctl --user status laojiaogo-api.service --no-pager 2>&1 | head -12
echo "-----"
systemctl --user status laojiaogo-worker.service --no-pager 2>&1 | head -12

echo
echo "===== 端口监听 ====="
ss -tlnp 2>/dev/null | grep -E ':(3101) ' || echo '3101 未监听'

echo
echo "===== health ====="
curl -sS http://127.0.0.1:3101/api/health 2>&1; echo

echo
echo "===== 日志 ====="
echo '--- api ---'
tail -n 8 .data/laojiaogo-api.log 2>&1
echo '--- worker ---'
tail -n 8 .data/laojiaogo-worker.log 2>&1
