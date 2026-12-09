# AstrBot 桌宠改装版（AstrBot + dsh-pet）

把 **AstrBot** 当对话大脑，把 **dsh-pet** 当桌面皮套：

- 在 QQ / WebChat / Telegram 等 AstrBot 渠道聊天，AI 回复同步显示到桌宠气泡
- 也可以直接在桌宠右键「对话」里输入，交给 AstrBot 的 `/api/v1/chat` 处理
- 桌宠可以完全不配模型，只负责显示
- 额外提供 AstrBot 风格的本地长期记忆实现（JSON + 相似合并 + 衰减）

> 这不是官方整合包。AstrBot 与 dsh-pet 分别来自各自上游项目，本仓库把两者和桥接插件打包在一起，方便直接跑「AstrBot 驱动的桌宠」。

---

## 目录结构

```text
Astrbot-pet/
├── astrbot/                         # AstrBot 源码（含已装好的桥接插件）
│   └── data/plugins/
│       └── astrbot_plugin_pet_bridge/
├── pet/                             # dsh-pet 源码（改装版）
│   ├── dsh-pet/                     # npm 包，构建和启动都在这里
│   ├── ASTRBOT-CHAT.md              # 桌宠右键 → AstrBot 配置说明
│   └── ASTRBOT-MEMORY.md            # 本地记忆移植说明
└── README.md
```

运行产物（`node_modules/`、`lib/`、`.venv/`、AstrBot 的 `data/`）都不入库，克隆后按下面步骤生成。

---

## 前置要求

- Python **3.12+**（AstrBot）
- [uv](https://docs.astral.sh/uv/)
- Node.js **22.12+** 与 npm（桌宠）
- Windows / Linux / macOS 均可；下面命令以 Windows PowerShell 为例

```powershell
uv --version
node -v
npm -v
```

---

## 1. 启动 AstrBot

```powershell
cd Astrbot-pet\astrbot

# 第一次
uv sync

# 启动
uv run main.py
```

打开：

```text
http://localhost:6185
```

- 用户名：`astrbot`
- 初始密码：看 AstrBot 启动日志里的 `Initial password`
- 首次登录后先改密码

> 首次启动如果 `data/dist` 不存在，AstrBot 会自动下载匹配版本的 WebUI 资源（需要网络）。

桥接插件已经放在：

```text
astrbot/data/plugins/astrbot_plugin_pet_bridge/
```

AstrBot 启动日志出现下面这行即加载成功：

```text
Loading plugin astrbot_plugin_pet_bridge ...
```

---

## 2. 启动桌宠

```powershell
cd Astrbot-pet\pet\dsh-pet

# 第一次
npm install
npm run build

# 启动
npm run standalone
```

启动后：

- 桌面出现透明置顶小窗
- 终端打印 `http://127.0.0.1:3080/dsh-pet-7340/`（端口被占用会顺延）
- 首次没 Electron 会自动下载到 `C:\Users\<你>\.dsh\electron`
- 关闭：终端 `Ctrl+C`，或托盘菜单退出

> 不需要 DSH。独立模式已经带完整的桌宠窗口与设置页。

---

## 3. 两种对话方式

### 方式 A：在 AstrBot 渠道聊天，桌宠只显示（推荐先跑通）

AstrBot 插件会自动把最终 AI 回复推到桌宠气泡。

1. AstrBot WebUI 配好模型（服务商 + API Key + 模型）
2. 在 WebChat / QQ / Telegram 里跟 bot 说话
3. 桌宠气泡出现 AI 回复

不需要在桌宠里配任何模型。桌宠只负责显示。

### 方式 B：桌宠右键「对话」→ AstrBot

这条是反向桥：桌宠的输入交给 AstrBot 的 OpenAPI，回复写回桌宠气泡。

#### 3.1 创建 AstrBot OpenAPI Key

AstrBot WebUI → **设置 → OpenAPI**：

- 创建 API Key
- 至少勾选 `chat` scope
- 不要用管理员账号名作为 `username`
- 复制 `abk_...`

#### 3.2 写桌宠配置

首次启动桌宠会自动生成模板：

```text
C:\Users\<你>\.dsh\dsh-pet\astrbot-openapi.json
```

填成：

```json
{
  "endpoint": "http://127.0.0.1:6185/api/v1/chat",
  "apiKey": "abk_把这里换成你的Key",
  "username": "dsh-pet",
  "sessionId": "dsh-pet"
}
```

#### 3.3 在桌宠设置里选实现

右键桌宠 →「打开 AI 设置」→「配置」→「长期记忆」→ 记忆实现选：

```text
AstrBot 对话（Open API）
```

保存后，右键桌宠 →「对话」，输入内容即可。

注意：

- 走的是 AstrBot 的默认模型/人格（WebChat 会话），不是桌宠自己的 `whisperPrompt`
- 只转发文本，图片不会进 AstrBot
- 上下文在 AstrBot 的 `sessionId` 里；清桌宠的 `memory.json` 不会清 AstrBot 会话
- 桌宠自己的「碎碎念」建议关掉，它走独立模式 AI，和这条链路无关

完整说明见 [`pet/ASTRBOT-CHAT.md`](pet/ASTRBOT-CHAT.md)。

---

## 4. OpenCode 必须加请求头

如果 AstrBot 用 opencode（例如 `https://opencode.ai/zen/go/v1`），会报：

```text
Request is missing x-opencode-session and cannot be routed efficiently
```

在 **AstrBot 提供商源**里加：

AstrBot WebUI → 服务商 / 模型提供商 → 提供商源 `deepseek-v4.1-flash` → 高级配置 → 自定义请求头：

```text
x-opencode-session = <UUID>
```

生成 UUID：

```powershell
[guid]::NewGuid().ToString()
```

也可以改 `astrbot/data/cmd_config.json` 的 `provider_sources`：

```json
"custom_headers": {
  "x-opencode-session": "dsh-pet-astrbot"
}
```

改完重启 AstrBot。这个请求头是 opencode 服务商的要求，和桌宠无关。

---

## 5. 记忆实现

桌宠设置页「长期记忆」下拉里会出现这些实现：

| id | 作用 |
| --- | --- |
| `native` | 只带最近 `chatMemoryRounds` 轮，不写长期记忆 |
| `astrbot` | 本地事实记忆：JSON 落盘、相似合并、衰减、Hebbian 强化 |
| `astrbot-chat` | 桌宠右键对话交给 AstrBot OpenAPI（本仓库新增） |
| `powercontext` | 接本机 PowerContext 服务（外部依赖） |

`astrbot` 的详细算法和数据结构见 [`pet/ASTRBOT-MEMORY.md`](pet/ASTRBOT-MEMORY.md)。

---

## 6. 配置和密钥安全

- `astrbot/data/` 是 AstrBot 运行数据，包含 `cmd_config.json`、数据库、日志、API Key。**只提交了桥接插件，其他 data 文件已在 `.gitignore` 排除。**
- 桌宠的 `astrbot-openapi.json` 在 `C:\Users\<你>\.dsh\dsh-pet\`，不在仓库里；不要提交、不要截图分享。
- 如果 API Key 曾经进过 git 历史，立即去 AstrBot / opencode 后台吊销重发。
- 不要把 `astrbot-openapi.json`、`cmd_config.json`、`memory.json`、`astrbot-memory.json` 提交到公开仓库。

---

## 7. 常见问题

**桌宠右键对话提示「当前未配置模型」**

说明当前记忆实现不是 `astrbot-chat`，而是 `native`。去设置页选中「AstrBot 对话（Open API）」；或者给桌宠独立模式配自己的模型。

**桌宠右键对话提示「AstrBot OpenAPI 未配置」**

检查 `%USERPROFILE%\.dsh\dsh-pet\astrbot-openapi.json` 是否有 `apiKey`。

**提示 AstrBot HTTP 401**

API Key 无效或没有 `chat` scope。回 AstrBot WebUI 重新创建。

**提示 `x-opencode-session` 缺失**

按第 4 节加自定义请求头。

**气泡不动**

- 桌宠是否在跑
- 桌宠 `display` 是否包含 `desktop` / `both`
- AstrBot 日志是否有 `[pet-bridge] failed to push reply to dsh-pet`
- 手动测：README 对应插件目录里的 `README.md` 有 `Invoke-RestMethod` 示例

**设置页保存后记忆实现又变回原样**

`main-config.jsonc` 里的 `memory.powercontext.endpoint` 需要有值（设置页用它判断整段是否提交）。填一个占位地址即可，不影响 `astrbot` / `astrbot-chat`。

---

## 8. 相对上游改了什么

### AstrBot

- 新增插件 `astrbot/data/plugins/astrbot_plugin_pet_bridge`：把最终 AI 回复推到 dsh-pet 的 `/broadcast`
- 其余 AstrBot 代码保持上游

### dsh-pet

- 新增 `astrbot` 本地记忆实现（JSON + 字符相似度 + 合并/衰减）
- 新增 `astrbot-chat` 反向桥（调用 AstrBot `/api/v1/chat`）
- 修复 DeepSeek ASR 的 `BlobPart` 类型问题（TS 5.9）
- 补充 `ASTRBOT-MEMORY.md` / `ASTRBOT-CHAT.md`
- 保留当前工作区里的桌面运行时微调

构建产物、依赖和运行数据都不入库。

---

## 9. 上游与许可

- AstrBot：<https://github.com/AstrBotDevs/AstrBot>，AGPL-3.0-or-later（见 `astrbot/LICENSE`）
- dsh-pet：<https://github.com/PC2005-cloud/dsh-pet>，MIT（见 `pet/LICENSE`）

本仓库是二者的整合改装版，不是任一上游的官方发布。二次分发请同时遵守 AGPL-3.0-or-later 与 MIT。

> 本仓库是源码打包快照，不包含两个上游仓库的 Git 历史；跟进上游更新时请从各自仓库拉取后手动合并。
