#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
cd ~/projects/LaojiaoGO

echo "===== 同步 ====="
git fetch /mnt/d/BotDir/LaojiaoGO main 2>&1 | tail -1
git reset --hard FETCH_HEAD 2>&1 | tail -1
git log --oneline -1

echo
echo "===== 安装依赖 ====="
npm install --no-audit --no-fund 2>&1 | tail -2

echo
echo "===== 类型检查与测试 ====="
npm run typecheck 2>&1 | tail -2
npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)"

echo
echo "===== 重装服务 ====="
systemctl --user stop laojiaogo-api.service laojiaogo-worker.service 2>&1 || true
rm -rf .data
bash deploy/install-service.sh 2>&1 | tail -6

echo
echo "===== 验证 ====="
curl -sS http://127.0.0.1:3101/api/health; echo
curl -sS http://127.0.0.1:3101/api/cards; echo
