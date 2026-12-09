# 桌宠气泡桥接（astrbot_plugin_pet_bridge）

把 AstrBot 的**最终 AI 回复**投喂给 dsh-pet 独立模式的桌宠气泡。

- AstrBot 仍然是唯一的对话/模型入口：QQ、Telegram、WebChat 等管道照常收发。
- 桌宠不跑模型、不写记忆，只显示 AstrBot 已经生成的那段文字。
- 用户发送的消息不会进桌宠；桌面弹窗里也不会向 AstrBot 发消息（纯展示）。

## 前置

1. dsh-pet 独立模式已经启动：

   ```powershell
   cd O:\env\pi\pet\dsh-pet\dsh-pet
   npm install
   npm run build
   npm run standalone
   ```

   启动后 `%USERPROFILE%\.dsh\dsh-pet\standalone-runtime.json` 会带当前端口与令牌；
   插件从这里自动发现，不需要手填端口。

2. 建议把桌宠自己的模型/碎碎念关掉，让它只当皮套：

   - 设置页 →「配置」→ 碎碎念：关闭
   - 不要配置独立模式的 AI 服务商（桌宠自己的对话入口不使用即可）

## 安装

把本目录放到 AstrBot 的插件目录，然后重启 AstrBot（或 WebUI 插件页重载）：

```text
AstrBot/data/plugins/astrbot_plugin_pet_bridge/
  main.py
  metadata.yaml
```

AstrBot 启动日志出现 `Loading plugin astrbot_plugin_pet_bridge ...` 即加载成功。

## 工作方式

`on_llm_response` 钩子拿到最终 `LLMResponse.completion_text`，异步 POST 到：

```text
http://127.0.0.1:<standalone 端口>/dsh-pet-7340/broadcast?pet=main&surface=desktop
```

请求带 `x-dsh-pet-token`，文本写进桌宠的 `pets.<id>.say`，桌面窗口约 1 秒内显示在气泡里。
气泡时长按文本长度计算：8–60 秒。

## 可选环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_PET_ID` | 投喂哪只桌宠，默认 `main` |
| `DSH_HOME` | 桌宠数据目录，默认 `%USERPROFILE%\.dsh` |
| `DSH_PET_BROADCAST_URL` | 手动指定完整 broadcast 地址（含 `?pet=`），优先于自动发现 |
| `DSH_PET_TOKEN` | 配合上一项使用；手动指定地址时必填 |

AstrBot 和桌宠不在同一台机器（或 AstrBot 在 Docker 里）时，用后两项：

```text
DSH_PET_BROADCAST_URL=http://<桌宠主机>:3080/dsh-pet-7340/broadcast?pet=main&surface=desktop
DSH_PET_TOKEN=<standalone-runtime.json 里的 token>
```

### 和反向桥同时开

如果桌宠右键对话也接到了 AstrBot（`astrbot-chat`，见 dsh-pet 仓库的 `ASTRBOT-CHAT.md`），
本插件会跳过 `webchat` 平台、用户名等于 `dsh-pet` 的回复——那条回复已经由桌宠自己的
聊天面板显示，不需要再推一次。

反向桥用了别的 `username` 时，在 AstrBot 进程设置同名环境变量：

```text
DSH_PET_ASTRBOT_USERNAME=反向桥里写的 username
```

## 排错

先手动测桌宠端点（不经过 AstrBot）：

```powershell
$rt = Get-Content "$env:USERPROFILE\.dsh\dsh-pet\standalone-runtime.json" | ConvertFrom-Json
Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:$($rt.port)/dsh-pet-7340/broadcast?pet=main&surface=desktop" `
  -Headers @{ 'x-dsh-pet-token' = $rt.token } `
  -ContentType 'application/json' `
  -Body '{"text":"桥接测试","duration":10000,"anim":true}'
```

气泡出现即桌宠端没问题，故障在 AstrBot 插件侧；不出现就检查桌宠是否在跑、`display` 是否含
`desktop` / `both`、以及上面的 `port` / `token` 是否和当前进程一致。

- 气泡一直不动：看 AstrBot 日志有没有 `[pet-bridge] failed to push reply to dsh-pet`。
  常见原因是桌宠没启动、端口变了（重启桌宠后插件会自动读到新端口）、或 `display` 不含
  `desktop` / `both`。
- 想确认桌宠端收到没有：打开 `http://127.0.0.1:<端口>/dsh-pet-7340/state`，看
  `pets.main.say.data.text`。
- 只想要某一只宠物：设置 `DSH_PET_ID` 后重启 AstrBot。
