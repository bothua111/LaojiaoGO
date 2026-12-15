#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO
PORT=3202
DATA=/tmp/ljg-hdr
rm -rf "$DATA"; mkdir -p "$DATA"
export LAOJIAOGO_DATA_DIR="$DATA"
export LAOJIAOGO_API_PORT=$PORT
export LAOJIAOGO_PUBLIC_URL="http://127.0.0.1:$PORT"
export LAOJIAOGO_SECRET=hdr-secret

node apps/api/src/main.ts > /tmp/ljg-hdr.log 2>&1 &
PID=$!
sleep 3

echo "=== 用 GET 看响应头（curl -I 是 HEAD，服务不处理）==="
curl -sS -D - -o /dev/null "http://127.0.0.1:$PORT/api/health"

echo
echo "=== 卡片页的安全头 ==="
# 先造一张卡片
sqlite3 "$DATA/facts.db" "create table if not exists facts (seq integer primary key, kind text, at integer, body text);" 2>/dev/null
LINK=$(curl -sS "http://127.0.0.1:$PORT/api/cards" >/dev/null; echo "http://127.0.0.1:$PORT/c/1/1000/x")
# 没有真实卡片时直接看 PAGE_HEADERS 声明
node -e "
import { PAGE_HEADERS } from './packages/kernel/src/card-page.ts';
for (const [k,v] of Object.entries(PAGE_HEADERS)) console.log(k + ': ' + v);
" 2>&1

kill $PID 2>/dev/null
rm -rf "$DATA"
