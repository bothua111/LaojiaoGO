#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO
PORT=3201
DATA=/tmp/ljg-e2e
rm -rf "$DATA"; mkdir -p "$DATA"

cat > /tmp/ljg-e2e-rules.json <<'EOF'
{
  "agents": { "fake": { "program": "node /home/ubuntu/projects/LaojiaoGO/tests/fixtures/fake-agent.ts" } },
  "rules": [
    {
      "name": "发货确认",
      "when": { "source": "manual", "types": ["demo.ping"] },
      "to": "fake",
      "cwd": "/home/ubuntu/projects/LaojiaoGO",
      "prompt": "试试",
      "parallel": 1,
      "resume": false
    }
  ]
}
EOF

export LAOJIAOGO_DATA_DIR="$DATA"
export LAOJIAOGO_RULES=/tmp/ljg-e2e-rules.json
export LAOJIAOGO_API_PORT=$PORT
export LAOJIAOGO_PUBLIC_URL="http://127.0.0.1:$PORT"
export LAOJIAOGO_SECRET=e2e-secret
export FAKE_AGENT_MODE=ask

node apps/api/src/main.ts > /tmp/ljg-e2e-api.log 2>&1 &
API_PID=$!
node apps/worker/src/main.ts > /tmp/ljg-e2e-worker.log 2>&1 &
WORKER_PID=$!
sleep 4

echo "========== 1. 触发事件 → 假 Agent 交回 ask =========="
curl -sS -X POST -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"e2e-1"}' \
  "http://127.0.0.1:$PORT/api/events"; echo
sleep 4

echo
echo "========== 2. 卡片已开出 =========="
curl -sS "http://127.0.0.1:$PORT/api/cards" | python3 -m json.tool 2>/dev/null | head -30

LINK=$(curl -sS "http://127.0.0.1:$PORT/api/cards" | python3 -c "import sys,json; print(json.load(sys.stdin)['cards'][0]['link'])" 2>/dev/null)
echo
echo "卡片链接: $LINK"

echo
echo "========== 3. 打开卡片页（应是表单，无脚本）=========="
curl -sS "$LINK" | head -20
echo
echo "--- 页面安全头 ---"
curl -sSI "$LINK" | grep -iE 'content-security-policy|x-content-type|referrer|cache-control'

echo
echo "========== 4. 用链接回答（选第 2 项）=========="
CRED=$(echo "$LINK" | sed 's#.*/##')
ID=$(echo "$LINK" | sed 's#.*/c/\([0-9]*\)/.*#\1#')
AT=$(echo "$LINK" | sed 's#.*/c/[0-9]*/\([0-9]*\)/.*#\1#')
echo "id=$ID at=$AT"
curl -sS -X POST -d "choice=1" "http://127.0.0.1:$PORT/c/$ID/$AT/$CRED" -o /dev/null -w 'HTTP %{http_code}\n'
echo "--- 再看卡片页（应显示你选了「自提」）---"
curl -sS "$LINK" | tail -3

echo
echo "========== 5. 重复回答应被拒 =========="
curl -sS -X POST -d "choice=0" "http://127.0.0.1:$PORT/c/$ID/$AT/$CRED" -w ' HTTP %{http_code}\n'

echo
echo "========== 6. 伪造凭据应 404 =========="
curl -sS -o /dev/null -w 'HTTP %{http_code}\n' "http://127.0.0.1:$PORT/c/$ID/$AT/forgedcred"

echo
echo "========== 7. 事实日志 =========="
sqlite3 "$DATA/facts.db" "select seq, kind from facts order by seq;"

echo
echo "========== 8. CLI 列出卡片 =========="
LAOJIAOGO_API="http://127.0.0.1:$PORT" LAOJIAOGO_DATA_DIR="$DATA" node apps/cli/src/main.ts cards 2>&1 | head -12

kill $API_PID $WORKER_PID 2>/dev/null
wait 2>/dev/null
rm -rf "$DATA" /tmp/ljg-e2e-rules.json
echo
echo "========== worker 日志 =========="
tail -n 6 /tmp/ljg-e2e-worker.log
