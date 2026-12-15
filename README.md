<p align="center">
  <b>LaojiaoGO</b><br>
  <sub>把 AI 热点、Agent 编排和远程遥控，做成能落地的一套东西</sub>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-176b75?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/bothua111/LaojiaoGO"><img src="https://img.shields.io/badge/repo-bothua111%2FLaojiaoGO-176b75?style=flat-square" alt="bothua111/LaojiaoGO"></a>
  <img src="https://img.shields.io/badge/status-early%20stage-202a30?style=flat-square" alt="Status: Early Stage">
</p>

<p align="center">
  <a href="#这是什么">这是什么</a> ·
  <a href="#想解决什么">想解决什么</a> ·
  <a href="#项目结构">项目结构</a> ·
  <a href="#路线图">路线图</a> ·
  <a href="#本地开发">本地开发</a> ·
  <a href="#参与贡献">参与贡献</a>
</p>

---

## 这是什么

**LaojiaoGO** 是一个开源实验场：把三类每天真实消耗人力的事情拼成一套可复用的工程设施——

1. **信息入口**：自动从一批信源采集 AI / 行业动态，用模型做筛选、评分、聚类和成稿；
2. **Agent 中台**：让命令行 Agent 在后台自己接活、自己跟进到底，只在需要人拍板时才打扰你；
3. **远程遥控**：把跑在你自己电脑上的 Agent 会话，搬到手机 / 平板 / 手表上继续跟进。

三件事单独看都有成熟开源实现，本项目的价值在于把它们接在一起，并按“一个人也能运维”的标准做轻。

> **当前状态：早期搭建期。** 仓库刚初始化，先把地基和约定立住，功能模块会按路线图逐步落地。

## 想解决什么

| 现状痛点 | LaojiaoGO 的做法 |
|---|---|
| 每天要手动翻几十个信源，眼睛和时间都不够 | 采集 → 预筛 → 独立双评 → 聚簇 → 日报，全流程公开提示词，按你的行业替换 |
| Agent 必须人守着终端，人一走事情就断 | 零外部依赖的调度内核，Agent / 通知通道 / 信源全部可插拔 |
| Agent 跑在本地电脑，人不在电脑前就抓瞎 | 手机 / 微信小程序远程查看进度、审批、派新任务 |
| 机器上装一堆互相打架的 Agent 配置 | 一份配置接新 Agent，不改 Agent 源码 |

## 项目结构

```
LaojiaoGO/
├── .github/workflows/     # CI：类型检查、测试、冒烟、Docker Compose
├── packages/
│   ├── contracts/         # 共享契约：事件、规则、卡片（zod 校验）
│   ├── kernel/            # 调度内核：纯函数决策 + 视图重放 + 卡片页，零运行时依赖
│   └── store/             # 事实日志：node:sqlite 只追加，视图从中重建
├── apps/
│   ├── api/               # 入站 API：收事件、报状态、开卡片
│   ├── worker/            # 执行器：领活、跑 Agent、解析回执、送卡片
│   └── cli/               # 命令行：status / cards / answer
├── tests/                 # 契约与内核行为测试
├── deploy/
│   └── install-service.sh # systemd user service 安装器
├── docker-compose.yml     # 只跑有状态依赖（postgres + redis）
├── rules.json             # 规则：交给谁、在哪个目录、什么权限
└── 参考项目/               # 本地参考的上游仓库（不纳入版本管理）
```

`参考项目/` 存放只读的对照实现（各自带独立 `.git`），用于借鉴而非直接搬运，**不进入本仓历史**。

### 设计约定

- **内核是纯函数**：`decide(view, input, rules, now)` 只产生事实，不读时钟、不取随机数、不读环境。
- **事实日志是唯一权威**：视图随时可从日志重放重建，不写数据迁移。
- **指令数据分离**：外部事件只能带资料；派给谁、在哪跑、什么权限只由本机 `rules.json` 决定，事件里带 `cwd`/`agent`/`access` 一律拒收。
- **应用进程不进容器**：api / worker 用 systemd user service 托管；Docker 只跑 postgres 与 redis。
- **卡片页零脚本**：Agent 写的内容全部转义，页面只能加载它自己的样式。

## 审批卡片

Agent 跑到需要你拍板的地方，就在最后一条回复里附一个代码块：

````text
需要你决定发货方式。

```agent-autoloop
{ "ask": [{ "title": "怎么发货", "text": "两种方式今天都能发出", "options": ["快递", "自提"], "recommend": 0 }] }
```
````

中台会开一张卡片，送到你的通知通道，同时给你一个链接。点开是一个表单页，
选一个或写一句就提交回来——不需要登录、不跑脚本、不依赖中台的其它东西。

```bash
laojiaogo cards              # 列出卡片
laojiaogo answer 1 2         # 回答第 1 张卡片，选第 2 项
laojiaogo answer 1 "换个想法" # 回答第 1 张卡片，写一句
```

回执支持三种：

| 字段 | 用途 |
|---|---|
| `ask` | 提问。等你选，选完才算数。 |
| `notice` | 通知。只是告知，`fyi: true` 表示不需要按钮。 |
| `resolve` | 结掉之前某张卡片。 |

回执写错**不重做已经完成的业务**——解析失败就当没有回执，只记结局。

卡片链接的凭据由主密钥（`LAOJIAOGO_SECRET`）派生，从不落库；改了密钥旧链接就失效。

### 闭环：你拍板 → Agent 接着干

回答不是直接塞回 Agent，而是走一遍事件的路：

```
事件 → 派活 → Agent 开卡片 → 第一轮结束（不占进程、不花 Token）
                                    ↓
                            你在卡片上选一个
                                    ↓
        card.decided → card.answered 事件 → 重新入队原规则 → Agent 接着干
```

这样"一轮不等人"和"事项接着往前走"两件事都成立：等你回答时没有 Agent 进程挂着，
你一回答，它接上原来的会话把剩下的活干完。

会话续接遵循三条规则：

- 规则没写 `resume: true` 就不接会话，每次开新的。
- 那个会话还被别的轮次占着时，也不接——不能让两个进程开同一个会话。
- 会话编号由 Agent 自己报告（`readSession`），中台不猜。

Agent 那边收到的补充资料：

| 方式 | 内容 |
|---|---|
| `{prompt}` | 规则提示词（回答的内容会附在后面） |
| `LAOJIAOGO_RESUME` | 要接着的会话编号 |
| `LAOJIAOGO_ANSWERS` | 你的回答，原样作为资料传递 |

### 通知通道

设一个环境变量就是一个 webhook 通道（飞书、钉钉、企业微信都能用）：

```bash
LAOJIAOGO_CHANNEL_FEISHU_URL=https://open.feishu.cn/open-apis/bot/v2/hook/xxxx
LAOJIAOGO_CHANNEL_FEISHU_HEADER={"Authorization":"Bearer xxx"}   # 可选
```

送不出去不影响卡片本身——链接还在那儿等你回答。

## 路线图

- [x] 仓库初始化：MIT 协议、目录约定、贡献指南、CI
- [x] 骨架：契约 / 内核 / 事实日志 / api / worker / 依赖容器
- [x] 常驻部署：systemd user service + compose
- [x] 审批卡片：契约、内核、卡片页、通知通道、CLI
- [x] 闭环：回答→事件→重新入队、会话续接
- [ ] 热点引擎：信源采集、精选评分、事件聚簇、成稿与发布
- [ ] Agent 插件体系与多轮会话续接
- [ ] 远程端：移动端 / 微信小程序遥控入口

## 本地开发

```bash
git clone https://github.com/bothua111/LaojiaoGO.git
cd LaojiaoGO
npm install

# 起依赖（postgres:5433 + redis:6379）
docker compose up -d

# 两个进程
npm run dev:api      # http://127.0.0.1:3001
npm run dev:worker
```

验证：

```bash
npm run typecheck
npm test

# 收一条事件，看是否派活
curl -X POST http://127.0.0.1:3001/api/events \
  -H 'content-type: application/json' \
  -d '{"source":"manual","type":"demo.ping","subject":"test-1"}'
curl http://127.0.0.1:3001/api/state
```

## 常驻运行（Linux / WSL2）

```bash
./deploy/install-service.sh              # 装成 systemd user service 并启动
./deploy/install-service.sh --uninstall  # 停掉并移除
```

装好后 api 与 worker 在登录后常驻、挂了 10 秒自动重启。日志在
`~/.local/state/laojiaogo/`，用 `journalctl --user -u laojiaogo-api -f` 跟进。

用 **user service**（`~/.config/systemd/user/`）而不是系统服务，和 agent-autoloop、
kiteline、orca 的做法一致：不需要 root，不与系统服务冲突。

### WSL2 上的三个前置条件

| 条件 | 不处理的后果 | 处理方式 |
|---|---|---|
| 开启 systemd | `systemctl` 完全不可用 | `/etc/wsl.conf` 里 `[boot] systemd=true` |
| 安装 dbus | `systemctl` 报 "Failed to connect to bus" | `sudo apt install -y dbus` |
| 补 `XDG_RUNTIME_DIR` | `systemctl --user` 不可用，服务起不来 | 见下方 drop-in |
| 开启 linger | 关掉终端后服务被回收 | `sudo loginctl enable-linger $USER` |

WSL 里 `pam_systemd` 缺失，`systemd --user` 启动时拿不到 `XDG_RUNTIME_DIR`，
需要补一个 drop-in：

```ini
# /etc/systemd/system/user@.service.d/10-xdg-runtime-dir.conf
[Service]
Environment=XDG_RUNTIME_DIR=/run/user/%i
```

> 注意：WSL 里 `loginctl show-user` 会报 "not logged in or lingering"，这是
> `pam_systemd` 缺失导致的已知现象；只要 `/var/lib/systemd/linger/<用户>` 文件存在，
> linger 就是生效的。


## 参与贡献

欢迎提 Issue 和 PR，细节见 [CONTRIBUTING.md](CONTRIBUTING.md)。本项目采用 MIT 协议，详见 [LICENSE](LICENSE)。

## 参考与致谢

本项目在设计过程中参考了以下开源项目的思路，在此致谢：

- [Agent Autoloop](https://github.com/) —— 命令行 Agent 的自动化调度内核
- [AIHOT](https://aihot.news/) —— 行业热点采集、精选与成稿框架
- [Kiteline](https://tars.betac.cn) —— 跨设备遥控本地 Agent 会话

上述项目版权归各自作者所有；本仓库不使用其名称与 Logo。参考代码若被引入，会在对应文件处注明来源与原协议。

## License

[MIT](LICENSE) © 2026 LaojiaoGO Contributors
