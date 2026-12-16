#!/usr/bin/env bash
# LaojiaoGO 常驻服务安装器（systemd user service）
#
# 为什么用 user service 而不是 system service：
#   agent-autoloop、kiteline、orca 三个参考项目都选了 user service —— 不需要 root、
#   不与系统服务冲突、日志和配置都在用户自己的目录里。
#
# 用法：
#   ./deploy/install-service.sh              # 安装并启动
#   ./deploy/install-service.sh --uninstall  # 停止并移除
#
# 前置：WSL2 已开启 systemd（/etc/wsl.conf 里 [boot] systemd=true）；
#       WSL2 里还需装 dbus，否则 systemctl 连不上 bus。
set -euo pipefail

# 脚本在 laojiao-loop/deploy/，APP_DIR 是 laojiao-loop/；HOT_DIR 是兄弟目录 laojiao-hot/。
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(dirname "$APP_DIR")"
HOT_DIR="$REPO_ROOT/laojiao-hot"
UNIT_DIR="$HOME/.config/systemd/user"
STATE_DIR="$HOME/.local/state/laojiaogo"
API_PORT="${LAOJIAOGO_API_PORT:-3101}"
HOT_PORT="${LAOJIAOGO_HOT_PORT:-3201}"

if [ "${1:-}" = "--uninstall" ]; then
  systemctl --user disable --now laojiaogo-api.service laojiaogo-worker.service laojiaogo-hot.service 2>/dev/null || true
  rm -f "$UNIT_DIR/laojiaogo-api.service" "$UNIT_DIR/laojiaogo-worker.service" "$UNIT_DIR/laojiaogo-hot.service"
  systemctl --user daemon-reload
  echo "已移除服务。数据与日志保留在：$APP_DIR/.data、$HOT_DIR/data 和 $STATE_DIR"
  exit 0
fi

NODE_BIN="$(command -v node)"
if [ -z "$NODE_BIN" ]; then
  echo "找不到 node，请先安装 Node 24+ 并确保它在 PATH 里" >&2
  exit 1
fi
NODE_BIN="$(readlink -f "$NODE_BIN")"
NODE_DIR="$(dirname "$NODE_BIN")"

# 日志目录必须先于服务存在：systemd 打开 StandardOutput 时不创建目录，
# 目录不存在会以 209/STDOUT 直接失败。
mkdir -p "$UNIT_DIR" "$STATE_DIR" "$APP_DIR/.data" "$HOT_DIR/data"

for name in api worker hot; do
  case "$name" in
    api)    desc="LaojiaoGO API (Laojiao-Loop)";    script="$APP_DIR/apps/api/src/main.ts";;
    worker) desc="LaojiaoGO Worker (Laojiao-Loop)"; script="$APP_DIR/apps/worker/src/main.ts";;
    hot)    desc="Laojiao-Hot 热点采集";             script="$HOT_DIR/src/main.ts";;
  esac

  # systemd 不继承登录 shell 的 PATH；worker 要 spawn CLI Agent，
  # 必须把 Node bin 目录显式写进 Environment=PATH。
  cat > "$UNIT_DIR/laojiaogo-$name.service" <<EOF
[Unit]
Description=$desc
After=network.target docker.service

[Service]
Type=simple
WorkingDirectory=$APP_DIR
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
Environment=NODE_ENV=production
Environment=LAOJIAOGO_DATA_DIR=$APP_DIR/.data
Environment=LAOJIAOGO_RULES=$APP_DIR/rules.json
Environment=LAOJIAOGO_WORKFLOWS=$APP_DIR/workflows
Environment=LAOJIAOGO_API_PORT=$API_PORT
Environment=LAOJIAOGO_POLL_MS=2000
Environment=LAOJIAOGO_HOT_DATA_DIR=$HOT_DIR/data
Environment=LAOJIAOGO_HOT_LOOP_URL=http://127.0.0.1:$API_PORT
Environment=LAOJIAOGO_HOT_PORT=$HOT_PORT
ExecStart=$NODE_BIN $script
Restart=always
RestartSec=10
StandardOutput=append:$STATE_DIR/laojiaogo-$name.log
StandardError=append:$STATE_DIR/laojiaogo-$name.log

[Install]
WantedBy=default.target
EOF
done

systemctl --user daemon-reload
systemctl --user enable --now laojiaogo-api.service laojiaogo-worker.service laojiaogo-hot.service

# linger：WSL 里没有登录会话时，user manager 也要常驻。
# loginctl show-user 在 WSL 会报 "not logged in"，但 /var/lib/systemd/linger/<user> 存在即生效。
if [ ! -f "/var/lib/systemd/linger/$USER" ]; then
  sudo loginctl enable-linger "$USER" || echo "警告：enable-linger 失败，注销后服务会停"
fi

sleep 3
echo
echo "===== 服务状态 ====="
systemctl --user is-active laojiaogo-api.service laojiaogo-worker.service laojiaogo-hot.service
echo
echo "===== 健康检查 ====="
curl -sS "http://127.0.0.1:$API_PORT/api/health" || echo "（api 尚未就绪，看日志：$STATE_DIR/laojiaogo-api.log）"
echo
curl -sS "http://127.0.0.1:$HOT_PORT/api/health" || echo "（hot 尚未就绪，看日志：$STATE_DIR/laojiaogo-hot.log）"
echo
echo
echo "日志：$STATE_DIR/laojiaogo-{api,worker,hot}.log"
echo "查看：journalctl --user -u laojiaogo-api -f"
