#!/bin/bash
set -e

echo "===== 给 user@.service 补 XDG_RUNTIME_DIR ====="
sudo mkdir -p /etc/systemd/system/user@.service.d
sudo tee /etc/systemd/system/user@.service.d/10-xdg-runtime-dir.conf >/dev/null <<'EOF'
# WSL2 里 pam_systemd 不可用，systemd --user 启动时拿不到 XDG_RUNTIME_DIR，
# 会导致 user@1000.service 直接失败。这里显式补上，让 user manager 能起来。
[Service]
Environment=XDG_RUNTIME_DIR=/run/user/%i
EOF
echo "written"

echo
echo "===== 重载并启动 ====="
sudo systemctl daemon-reload
sudo systemctl restart user-runtime-dir@1000.service 2>&1 || true
sleep 1
sudo systemctl start user@1000.service 2>&1 || true
sleep 2

echo
echo "===== 验证 ====="
echo -n "user@1000.service: "
systemctl is-active user@1000.service 2>&1
echo -n "/run/user/1000: "
ls -ld /run/user/1000 2>&1
echo -n "bus socket: "
ls -l /run/user/1000/bus 2>&1
echo -n "user manager: "
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user is-system-running 2>&1
