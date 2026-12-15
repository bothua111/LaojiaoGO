#!/bin/bash
set -e

NODE_BIN=/opt/node-v24.22.3-linux-x64/bin/node
APP_DIR=/home/ubuntu/projects/LaojiaoGO
UNIT_DIR=/home/ubuntu/.config/systemd/user
mkdir -p "$UNIT_DIR"

echo "===== node 绝对路径 ====="
echo "$NODE_BIN -> $($NODE_BIN -v)"

# ---------------------------------------------------------------
# 关键约束（照 agent-autoloop 的 systemd unit）：
# 1. systemd 不继承登录 shell 的 PATH —— worker 要 spawn codex/claude，
#    必须显式把 Node bin 目录写进 Environment=PATH。
# 2. 3001 在 WSL 里被 AIHOT 占用，LaojiaoGO 的 api 用 3101。
# 3. Restart=always + RestartSec=10：挂了 10 秒后重来。
# ---------------------------------------------------------------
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
StandardOutput=append:$APP_DIR/.data/laojiaogo-$name.log
StandardError=append:$APP_DIR/.data/laojiaogo-$name.log

[Install]
WantedBy=default.target
EOF
  echo "written: laojiaogo-$name.service"
done

echo
echo "===== 让服务启动前数据目录存在 ====="
mkdir -p "$APP_DIR/.data"
echo "ok"

echo
echo "===== 重载配置 ====="
export XDG_RUNTIME_DIR=/run/user/1000
systemctl --user daemon-reload
echo "reloaded"
