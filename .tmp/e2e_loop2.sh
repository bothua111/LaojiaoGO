#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO
PORT=3204
DATA=/tmp/ljg-loop2
rm -rf "$DATA"; mkdir -p "$DATA"

cat > /tmp/ljg-loop2-rules.json <<'EOF'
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
export LAOJIAOGO_RULES=/tmp/ljg-loop2-rules.json
export LAOJIAOGO_API_PORT=$PORT
export LAOJIAOGO_PUBLIC_URL="http://127.0.0.1:$PORT"
export LAOJIAOGO_SECRET=loop2-secret
export FAKE_AGENT_MODE=ask

node apps/api/src/main.ts > /tmp/ljg-loop2-api.log 2>&1 &
API_PID=$!
node apps/worker/src/main.ts > /tmp/ljg-loop2-worker.log 2>&1 &
WORKER_PID=$!
sleep 4

echo "========== 1. 触发 → Agent 开卡片 =========="
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"loop2"}' \
  "http://127.0.0.1:$PORT/api/events"; echo
sleep 4

LINK=$(curl -sS "http://127.0.0.1:$PORT/api/cards" | python3 -c "import sys,json; print(json.load(sys.stdin)['cards'][0]['link'])")
CRED=$(echo "$LINK" | sed 's#.*/##')
ID=$(echo "$LINK" | sed 's#.*/c/\([0-9]*\)/.*#\1#')
AT=$(echo "$LINK" | sed 's#.*/c/[0-9]*/\([0-9]*\)/.*#\1#')
echo "卡片: $LINK"

echo
echo "========== 2. 回答「自提」=========="
curl -sS -X POST -d "choice=1" "http://127.0.0.1:$PORT/c/$ID/$AT/$CRED" -o /dev/null -w 'HTTP %{http_code}\n'
sleep 5

echo
echo "========== 3. 闭环结果 =========="
echo "--- 事实日志 ---"
sqlite3 "$DATA/facts.db" "select seq, kind from facts order by seq;"
echo
echo "--- worker 日志 ---"
cat /tmp/ljg-loop2-worker.log
echo
echo "--- 最终状态 ---"
curl -sS "http://127.0.0.1:$PORT/api/state"; echo

echo
echo "========== 4. 卡片已答、内容正确 =========="
curl -sS "http://127.0.0.1:$PORT/api/cards" | python3 -c "
import sys,json
for c in json.load(sys.stdin)['cards']:
    print(f\"#{c['id']} {c['state']} choice={c['choice']} answer={c['answer']} by={c['by']}\")
"

kill $API_PID $WORKER_PID 2>/dev/null
wait 2>/dev/null
rm -rf "$DATA" /tmp/ljg-loop2-rules.json
