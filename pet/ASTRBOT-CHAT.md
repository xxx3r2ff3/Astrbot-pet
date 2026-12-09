# 桌宠对话 → AstrBot（OpenAPI 反向桥）

让桌宠右键「对话」发出的文本走 AstrBot 的 `/api/v1/chat`，由 AstrBot 的会话、人格、模型和工具生成回复，再回到桌宠气泡显示。

- 输入：桌宠右键「对话」/ 对话面板
- 处理：AstrBot 的 WebChat / Agent 管道
- 输出：桌宠气泡
- 桌宠自己**不配模型**，也不再使用 `astrbot-memory.json` 这套本地记忆

> 这和 `astrbot_plugin_pet_bridge` 是反方向：
> - 本方案：桌宠输入 → AstrBot → 桌宠显示
> - 那个插件：QQ/WebUI 输入 → AstrBot → 桌宠只显示
>
> 两个可以同时开，插件会跳过本方案产生的 WebChat 回复，避免气泡写两遍。

---

## 1. 在 AstrBot 创建 API Key

打开 AstrBot WebUI：

```text
http://localhost:6185
```

进入「设置 → OpenAPI」→ 创建 API Key：

- 勾选 `chat` scope
- 不要用管理员账号名作为 `username`（否则还需要 `chat:admin`）
- 复制生成的 `abk_...` Key

接口地址默认是：

```text
http://127.0.0.1:6185/api/v1/chat
```

---

## 2. 写桌宠的配置文件

新建（桌宠首次启动也会自动生成一份空模板）：

```text
%USERPROFILE%\.dsh\dsh-pet\astrbot-openapi.json
```

内容：

```json
{
  "endpoint": "http://127.0.0.1:6185/api/v1/chat",
  "apiKey": "abk_把这里换成你的Key",
  "username": "dsh-pet",
  "sessionId": "dsh-pet"
}
```

字段：

| 字段 | 说明 |
| --- | --- |
| `endpoint` | AstrBot 对话接口，默认 `http://127.0.0.1:6185/api/v1/chat` |
| `apiKey` | AstrBot WebUI 创建的 `abk_...` |
| `username` | AstrBot 侧的 WebChat 用户标识；不要填管理员 ID |
| `sessionId` | AstrBot 会话 id；固定一个值才能保持上下文 |

也可以用环境变量（配置文件优先）：

```text
ASTRBOT_API_KEY=abk_xxx
ASTRBOT_OPENAPI_URL=http://127.0.0.1:6185/api/v1/chat
ASTRBOT_OPENAPI_USERNAME=dsh-pet
ASTRBOT_OPENAPI_SESSION=dsh-pet
```

---

## 3. 在桌宠里选中实现

启动桌宠：

```powershell
cd O:\env\pi\pet\dsh-pet\dsh-pet
npm run build
npm run standalone
```

设置页 →「配置」→「长期记忆」→ 记忆实现选：

```text
AstrBot 对话（Open API）
```

保存后，右键桌宠 →「对话」，输入文字，回复就会由 AstrBot 生成并写回气泡。

> `POST /api/v1/chat` 走 AstrBot 的默认模型/人格（WebChat 会话）；先在 WebUI 里确认默认服务商
> 就是你配的 opencode / deepseek-v4.1-flash。不是的话切一下默认服务商。
> 桌宠自己的 `whisperPrompt` 人设不参与这条链路；要改人格去 AstrBot 的「人格」页。

> 建议同时把桌宠自己的「碎碎念」关掉：它走的是独立模式 AI，和这条 AstrBot 链路无关。

> 这个实现只接管“生成”，不往 `astrbot-memory.json` 写本地记忆；上下文由 AstrBot 的 `sessionId` 维护。
>
> 当前只转发文本：桌宠对话里附带的图片不会进 AstrBot；要发图请走 AstrBot 自己的 WebUI / QQ。
>
> `sessionId` 是全局的：多只宠物会共用同一个 AstrBot 会话。需要一只宠物一个会话时再扩展配置。
>
> 桌宠自己的 `memory.json` 短期历史仍会写，但不再参与生成；清它不会清 AstrBot 那边的会话。
> 要重置上下文，去 AstrBot WebUI 删除/新建 `dsh-pet` 会话，或在配置文件里换一个 `sessionId`。

---

## 4. 和气泡推送插件的关系

如果 AstrBot 里还开着 `astrbot_plugin_pet_bridge`：

- 它会跳过 `webchat` 平台、用户名等于 `dsh-pet` 的回复
- 所以本方案产生的回复不会重复推送到气泡
- 如果你把本文件的 `username` 改成了别的值，请同步在 AstrBot 进程设置：

```text
DSH_PET_ASTRBOT_USERNAME=你改成的用户名
```

否则同一条回复会被推送两次。

---

## 5. 排错

**右键对话提示「未配置模型」或「AstrBot OpenAPI 未配置」**

说明没选中 `AstrBot 对话（Open API）`，或者配置没读到。检查：

```powershell
Get-Content "$env:USERPROFILE\.dsh\dsh-pet\astrbot-openapi.json"
```

如果设置页保存后记忆实现又变回原样，检查 `main-config.jsonc` 里的
`memory.powercontext.endpoint` 是否有值——当前设置页用它判断整段是否提交，留空会不保存。
填一个占位值（例如 `http://127.0.0.1:8000`）即可，不影响本实现。

**右键对话提示 AstrBot HTTP 401**

API Key 不对，或没有 `chat` scope。回 AstrBot WebUI 重新创建。

**右键对话提示连接失败**

AstrBot 没启动，或端口不是 6185。确认：

```text
http://localhost:6185/api/v1/docs
```

能打开就说明地址对。

**回复能出但气泡不变**

这条链路是“桌宠收到回复后自己写气泡”，不经过 `astrbot_plugin_pet_bridge`；检查桌宠 `display` 是否包含 `desktop` / `both`。
