# 贡献指南

感谢你愿意参与 LaojiaoGO。

## 开发环境

- Git
- Node.js 24+（后续引入构建工具时以 `package.json` 的 `engines` 为准）
- Python 3.10+（如需运行采集/数据侧脚本）
- Docker + Docker Compose（用于本地起数据库等服务）

## 本地启动

```bash
git clone https://github.com/bothua111/LaojiaoGO.git
cd LaojiaoGO
```

具体的依赖安装与启动命令会在项目模块落地后补充到本节，并同步更新 `README.md`。

## 目录约定

- `参考项目/` 为本地参考的上游仓库，**不纳入版本管理**，仅用于对照实现思路。
- 其余目录按模块划分，模块内自带 README 说明职责与边界。

## 提交规范

使用 Conventional Commits：

```
<type>(<scope>): <subject>
```

常用 type：`feat`、`fix`、`docs`、`refactor`、`test`、`chore`、`ci`、`build`。

## 分支与 PR

- 主干分支为 `main`。
- 功能分支建议命名 `feat/<主题>`、`fix/<主题>`。
- 提交 PR 前请确保本地 CI 通过，并在 PR 描述中说明动机与影响范围。

## 开源约定

- 本项目采用 MIT 协议，详见 [LICENSE](LICENSE)。
- 引用或借鉴第三方代码时，请在对应文件处注明来源与原协议。
- 不要提交密钥、令牌或含个人隐私的数据；本地配置请使用 `.env`（已在 `.gitignore` 中）。
