# 接上飞书通道

飞书通道走官方 `lark-cli`：它拿着应用凭据，长连接把卡片点击带回来，
所以**这台机器不需要公网地址**。

## 一、装 lark-cli

```bash
# WSL 里
npm install -g @larksuite/cli
lark-cli --version        # 实测 1.0.101
```

## 二、配置应用

```bash
# 这个命令会阻塞到你打开链接完成配置，所以要放后台跑
nohup lark-cli config init --new > /tmp/lark-init.log 2>&1 &
sleep 10
cat /tmp/lark-init.log
```

日志里会给一个链接（形如 `https://open.feishu.cn/page/cli?user_code=XXXX-XXXX`），
浏览器打开它，按提示创建/选择一个自建应用并授权。

**已有的 app_id / app_secret 也可以直接配**（非交互）：

```bash
lark-cli config init --app-id cli_xxxxxxxxxxxx \
  --app-secret-stdin --brand feishu
# app_secret 从 stdin 读，不进进程列表
```

配完检查：

```bash
lark-cli auth status
```

## 三、开权限与事件

在[飞书开发者后台](https://open.feishu.cn/app)打开这个应用：

**权限管理** → 开通：
- `im:message:readonly`（`lark-cli event schema card.action.trigger` 明确要求的权限）

**事件与回调** → 事件订阅 → 添加事件：
- `card.action.trigger`（卡片按钮点击）

## 四、配到中台

在 `~/.config/systemd/user/laojiaogo-worker.service` 的 `[Service]` 段加：

```ini
Environment=LAOJIAOGO_CHANNEL_FEISHU_CLI=lark-cli
Environment=LAOJIAOGO_CHANNEL_FEISHU_USER=ou_xxxxxxxxxx
```

- `LAOJIAOGO_CHANNEL_FEISHU_CLI`：lark-cli 的可执行文件。**不设就不建监听**
  （长连接是常驻的，没用的连接白占飞书那边唯一监听的名额）
- `LAOJIAOGO_CHANNEL_FEISHU_USER`：收件人的 open_id（`ou_` 开头）。
  不填就用 `lark-cli auth status` 里登录的那个

改完：

```bash
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user daemon-reload
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user restart laojiaogo-worker
```

## 五、验证

```bash
# 触发一轮，看日志里有没有「已送达 feishu」
curl -X POST http://127.0.0.1:3101/api/events \
  -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"feishu-1"}'

tail -f ~/.local/state/laojiaogo/laojiaogo-worker.log
```

期望看到：

```
[worker] 飞书通道已接上，等卡片点击
[worker] 已送达 feishu：#1 选个颜色
```

然后在飞书里点卡片上的按钮，应该看到：

```
[worker] 收到飞书回答：#1 by ou_xxxx
```

## 常见问题

**「飞书那边还记着这个应用的另一条事件连接，拒绝再连」**
飞书会记着一条已经断开的连接数小时（`event status` / `event stop` 只管本机，
管不了飞书那边的旧连接）。等它放开，或者确认别的电脑上没有跑同一个应用的监听。

**「没通过飞书授权」**
多半是 bot 没开权限 —— 去开发者后台补上。跟「用户登没登录」没关系，
重新 `auth login` 也没用。

**卡片发出去但没有按钮**
检查 `im:message:readonly` 权限，以及卡片 JSON 是不是被转义坏了。
