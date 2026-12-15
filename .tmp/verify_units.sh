#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO
STATE=/home/ubuntu/.local/state/laojiaogo

echo "========== 1. 端到端事件流 =========="
echo "--- POST 匹配事件 ---"
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"verify-1"}' \
  http://127.0.0.1:3101/api/events; echo
echo "--- POST 重复（应去重）---"
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"verify-1"}' \
  http://127.0.0.1:3101/api/events; echo
echo "--- POST 带指令字段（应 400）---"
curl -sS -o /dev/null -w 'HTTP %{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"x","cwd":"/etc"}' \
  http://127.0.0.1:3101/api/events
echo "--- state ---"
curl -sS http://127.0.0.1:3101/api/state; echo

echo
echo "========== 2. 崩溃自愈（kill 后能否自动拉起）=========="
APIPID=$(systemctl --user show laojiaogo-api.service -p MainPID --value)
echo "api PID = $APIPID，kill -9 ..."
kill -9 "$APIPID" 2>/dev/null
echo "等待 RestartSec=10s + 启动时间 ..."
sleep 14
echo -n "重启后状态: "; systemctl --user is-active laojiaogo-api.service
echo -n "新 PID: "; systemctl --user show laojiaogo-api.service -p MainPID --value
echo -n "health: "; curl -sS http://127.0.0.1:3101/api/health 2>&1; echo

echo
echo "========== 3. enabled（登录自启）=========="
ls -l ~/.config/systemd/user/default.target.wants/ 2>&1

echo
echo "========== 4. linger（无人登录也活）=========="
loginctl show-user ubuntu --property=Linger 2>&1

echo
echo "========== 5. 资源占用 =========="
systemctl --user status laojiaogo-api.service laojiaogo-worker.service --no-pager 2>&1 | grep -E 'Memory|Active|Main PID'
