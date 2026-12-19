# dsh-qq-approval

把 **DeepSeek Harness（DSH）桌面会话**中的执行许可请求转发到 QQ，让你在手机上用「允许一次 / 拒绝」按钮远程答复，再把结果返回桌面会话。

> 当前版本：`1.0.0`。已在 Windows、DSH `0.3.0-rc.4` 和官方 QQ 机器人插件配置下实测。

## 前提

- 已安装并启用 DSH 官方 QQ 机器人插件 `@tencent-connect/dsh-qqbot`，且机器人已能正常向你发送 QQ 私聊消息。
- 官方机器人访问控制使用 **私聊白名单**（`c2cMode: "allowlist"`），且 `c2cAllow` 至少包含一个用户。
- 本插件读取的是同一 DSH 配置中官方 QQ 机器人的 `appId` / `appSecret`；也兼容 `QQBOT_APPID` / `QQBOT_SECRET` 环境变量。凭据由官方插件配置管理，本插件不会把它们写入自己的日志或状态文件。

没有启用白名单或白名单为空时，本插件透明放行，不接管任何审批请求。

## 行为

1. 仅处理**非 QQ 会话**发起的审批请求；已经有 QQ 会话自己处理能力的请求不会被重复转发。
2. 通过官方 QQ Bot SDK 向白名单**第一位**用户发送私聊 Markdown 消息，包含工具名、命令摘要、原因摘要和两个按钮：「允许一次」「拒绝」。
3. 只有来自该白名单用户的私聊按钮点击才被接受，并在点击时重新检查其仍具授权。群聊点击、其他用户点击或过期点击不会改变审批结果。
4. 点击「允许一次」返回一次性 `allowed-once`，仅对应当前这一条请求；点击「拒绝」返回 `rejected`。不会生成长期允许规则。
5. 超时、发送失败或无法得到有效决定时返回 `unavailable`，由 DSH 按原有失败/拒绝路径处理；请求取消时返回 `cancelled`。**不会因为通知失败而默认允许。**

## 配置

在 DSH 中启用官方 QQ 机器人插件后，正常配置其私聊白名单即可，本插件默认无需额外配置。

可选设置：

- `timeoutMs`：在插件配置中覆盖等待决定的时间（毫秒），默认 `300000`（5 分钟），有效范围 `20000`–`1800000`（20 秒–30 分钟）。

安装方式与 `dsh-keep-awake` 相同：在 DSH 插件管理界面从 Git 地址安装

```text
git+https://github.com/joshfeng/dsh-qq-approval.git
```

本仓库最初的本地包标识为 `@local/dsh-qq-approval`，不依赖 npm registry 即可从 Git 安装。要求 DSH `^0.3.0-rc.4`。

## 实现与兼容性

官方 QQ 机器人插件已经具备自己的审批功能，但只处理与其绑定的 QQ 会话。本插件补充的是**桌面会话 → QQ 用户**的桥接。

为复用官方插件已经建立的机器人凭据和私聊发送能力，本插件在当前 DSH profile 的已安装 SDK 上挂接：

- `@tencent-connect/qqbot-nodejs` 的 `QQBot.prototype.emit`，用于观察审批交互事件并回复按钮 acknowledgement；
- `@tencent-connect/dsh-qqbot` 的 `SessionManager.prototype.getOrCreate` / `rebuildSession`，用于识别官方机器人自己管理的 QQ 会话并在卸载时恢复原实现。

这些 hook 会在插件卸载或 DSH 退出时恢复。上述 SDK 接口属于官方插件的内部实现，**不是稳定的公共 ABI**；升级 DSH 或 QQ 插件后如本插件失效，请先查看运行时诊断和兼容性。本仓库的测试覆盖模拟 SDK 和本机已安装真实 SDK 的离线接口探测，不代替完整 QQ 端到端回归。

### 运行时诊断

安装目录的 `runtime-status.json` 记录：

- 配置是否可见、凭据是否存在、白名单是否生效及人数；
- 审批 hook 是否注册、外发尝试次数、点击处理数；
- acknowledgement 次数/失败数及最近错误摘要。

状态文件用于排障，含本机进程号和白名单计数，但**不包含** `appSecret`、access token 或其他凭据。它已通过 `.gitignore` 排除，也不会进入 npm 发布包。`lastAcknowledgementError` 帮助诊断手机点击按钮后的回执失败，例如 QQ API 第三方请求错误或过期交互。

## 隐私与安全

- 启用本插件意味着：**被授权任务的工具名、命令参数/摘要、审批原因以及白名单用户的 QQ openid 会经腾讯 QQ Bot API 传输给白名单首位用户。** 这些内容可能包含路径、URL、密钥或其他敏感信息；请自行脱敏命令，或不要启用本插件。
- 机器人凭据只交给官方 SDK 使用；本插件不把 token 写入状态、仓库或测试 fixture。请勿提交真实 `appSecret`、token、openid、运行时状态或 profile 配置文件。
- 本插件不改变 DSH 的权限规则，不绕过审批，也不为未授权用户提供入口；它只是把已有审批请求转交给你，并且只接受白名单首位用户的私聊选择。
- 「允许一次」只授权当前请求一次。超时/异常默认拒绝（`unavailable`）。如果发送按钮 acknowledgement 失败，诊断会计数并记录错误，但不会把审批结果改成允许。

## 开发与测试

要求 Windows、Node.js，以及开发机 DSH profile 中已安装官方 QQ 插件。仓库本身不捆绑官方 SDK，也没有第三方运行时依赖。

```powershell
# 模拟 SDK 的审批、按钮、白名单、超时和回执测试
npm.cmd test

# 仅检查本机已安装真实 SDK 的 hook 可安装性，不发送网络消息
npm.cmd run test:real-sdk
```

`runtime-status.json` 会在测试中被写入模拟诊断，运行这些测试后如正在使用已安装插件，建议从 DSH 插件界面重载一次。

## 已知限制

- 仅面向 Windows 上的 DSH 桌面版和官方 QQ 机器人插件；不保证其他 DSH 部署形态。
- 白名单有多位用户时只发送给第一位；不发送群聊卡片，也不接受群聊按钮。
- 每次请求单独等待决定；不支持跨设备账户同步、离线队列、Webhook 或非 QQ 渠道。
- 官方 QQ 插件/SDK 升级可能改变内部方法；届时需要更新适配。
- 交互按钮和消息格式最终受 QQ 机器人平台权限、模板和审核规则约束；不能发送时请查看运行时诊断及官方 QQ 插件日志。

## 许可

[MIT](./LICENSE) © 2026 Josh Feng
