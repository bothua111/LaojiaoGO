#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO

echo "========== 最终验证 =========="
echo "--- 1. 服务状态 ---"
systemctl --user is-active laojiaogo-api.service laojiaogo-worker.service 2>&1

echo
echo "--- 2. enabled（登录自启）---"
systemctl --user is-enabled laojiaogo-api.service laojiaogo-worker.service 2>&1

echo
echo "--- 3. health ---"
curl -sS http://127.0.0.1:3101/api/health; echo

echo
echo "--- 4. 端到端：事件 -> 决策 -> 派发 -> codex -> 回执 ---"
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"final"}' \
  http://127.0.0.1:3101/api/events; echo
sleep 12
echo "事实日志："
sqlite3 .data/facts.db "select seq, kind, json_extract(body,'\$.ok') from facts order by seq desc limit 4;" 2>&1

echo
echo "--- 5. 崩溃自愈 ---"
PID=$(systemctl --user show laojiaogo-api.service -p MainPID --value)
kill -9 "$PID" 2>/dev/null
sleep 13
echo -n "状态: "; systemctl --user is-active laojiaogo-api.service
echo -n "health: "; curl -sS http://127.0.0.1:3101/api/health; echo

echo
echo "--- 6. 数据持久化（重启后 seq 不归零）---"
curl -sS http://127.0.0.1:3101/api/state | head -c 120; echo

echo
echo "--- 7. 日志位置 ---"
ls -l ~/.local/state/laojiaogo/ 2>&1
