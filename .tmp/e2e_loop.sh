#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO
PORT=3203
DATA=/tmp/ljg-loop
rm -rf "$DATA"; mkdir -p "$DATA"

cat > /tmp/ljg-loop-rules.json <<'EOF'
{
  "agents": {
    "fake": {
      "program": "node /home/ubuntu/projects/LaojiaoGO/tests/fixtures/fake-agent.ts",
      "readSession": "SESSION=(\\S+)"
    }
  },
  "rules": [
    {
      "name": "发货确认",
      "when": { "source": "manual", "types": ["demo.ping"] },
      "to": "fake",
      "cwd": "/home/ubuntu/projects/LaojiaoGO",
      "prompt": "试试",
      "parallel": 1,
      "resume": true
    }
  ]
}
EOF

export LAOJIAOGO_DATA_DIR="$DATA"
export LAOJIAOGO_RULES=/tmp/ljg-loop-rules.json
export LAOJIAOGO_API_PORT=$PORT
export LAOJIAOGO_PUBLIC_URL="http://127.0.0.1:$PORT"
export LAOJIAOGO_SECRET=loop-secret
export FAKE_AGENT_MODE=ask

node apps/api/src/main.ts > /tmp/ljg-loop-api.log 2>&1 &
API_PID=$!
node apps/worker/src/main.ts > /tmp/ljg-loop-worker.log 2>&1 &
WORKER_PID=$!
sleep 4

echo "========== 1. 触发 → Agent 开卡片 =========="
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"loop-1"}' \
  "http://127.0.0.1:$PORT/api/events"; echo
sleep 4

LINK=$(curl -sS "http://127.0.0.1:$PORT/api/cards" | python3 -c "import sys,json; print(json.load(sys.stdin)['cards'][0]['link'])")
echo "卡片: $LINK"

echo
echo "========== 2. 回答（选第 2 项「自提」）=========="
CRED=$(echo "$LINK" | sed 's#.*/##')
ID=$(echo "$LINK" | sed 's#.*/c/\([0-9]*\)/.*#\1#')
AT=$(echo "$LINK" | sed 's#.*/c/[0-9]*/\([0-9]*\)/.*#\1#')
curl -sS -X POST -d "choice=1" "http://127.0.0.1:$PORT/c/$ID/$AT/$CRED" -o /dev/null -w 'HTTP %{http_code}\n'
sleep 4

echo
echo "========== 3. 闭环：Agent 被叫醒了吗 =========="
echo "--- state（应该有新一轮在跑或已跑完）---"
curl -sS "http://127.0.0.1:$PORT/api/state"; echo

echo
echo "--- 事实日志 ---"
sqlite3 "$DATA/facts.db" "select seq, kind from facts order by seq;"

echo
echo "--- worker 日志 ---"
cat /tmp/ljg-loop-worker.log

echo
echo "========== 4. 卡片状态 =========="
curl -sS "http://127.0.0.1:$PORT/api/cards" | python3 -m json.tool 2>/dev/null | grep -E '"(id|state|choice|answer|by|title)"'

kill $API_PID $WORKER_PID 2>/dev/null
wait 2>/dev/null
rm -rf "$DATA" /tmp/ljg-loop-rules.json
