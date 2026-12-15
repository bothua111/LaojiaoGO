#!/bin/bash
set -e

NODE_BIN=/opt/node-v24.22.3-linux-x64/bin/node
APP_DIR=/home/ubuntu/projects/LaojiaoGO
STATE_DIR=/home/ubuntu/.local/state/laojiaogo
UNIT_DIR=/home/ubuntu/.config/systemd/user

# 日志目录必须先于服务存在：systemd 打开 StandardOutput 时不会创建目录，
# 目录不存在就直接以 209/STDOUT 失败，ExecStartPre 也救不了（它同样走这个输出）。
mkdir -p "$STATE_DIR" "$UNIT_DIR" "$APP_DIR/.data"

for name in api worker; do
  case "$name" in
    api)    desc="LaojiaoGO API";    script="apps/api/src/main.ts";;
    worker) desc="LaojiaoGO Worker"; script="apps/worker/src/main.ts";;
  esac

  cat > "$UNIT_DIR/laojiaogo-$name.service" <<EOF
[Unit]
Description=$desc
After=network.target docker.service

[Service]
Type=simple
WorkingDirectory=$APP_DIR
Environment=PATH=/opt/node-v24.22.3-linux-x64/bin:/usr/local/bin:/usr/bin:/bin
Environment=NODE_ENV=production
Environment=LAOJIAOGO_DATA_DIR=$APP_DIR/.data
Environment=LAOJIAOGO_RULES=$APP_DIR/rules.json
Environment=LAOJIAOGO_API_PORT=3101
Environment=LAOJIAOGO_POLL_MS=2000
ExecStart=$NODE_BIN $APP_DIR/$script
Restart=always
RestartSec=10
StandardOutput=append:$STATE_DIR/laojiaogo-$name.log
StandardError=append:$STATE_DIR/laojiaogo-$name.log

[Install]
WantedBy=default.target
EOF
done
echo "units rewritten"

export XDG_RUNTIME_DIR=/run/user/1000
systemctl --user daemon-reload
systemctl --user restart laojiaogo-api.service laojiaogo-worker.service 2>&1
sleep 6

echo
echo "===== 状态 ====="
systemctl --user is-active laojiaogo-api.service laojiaogo-worker.service 2>&1
echo
echo "===== 端口 ====="
ss -tlnp 2>/dev/null | grep -E ':3101 ' || echo '3101 未监听'
echo
echo "===== health ====="
curl -sS http://127.0.0.1:3101/api/health 2>&1; echo
echo
echo "===== 日志 ====="
tail -n 6 "$STATE_DIR/laojiaogo-api.log" 2>&1
tail -n 6 "$STATE_DIR/laojiaogo-worker.log" 2>&1
