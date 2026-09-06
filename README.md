# Yunzai QQ 掉线邮件群通知插件

一个 TRSS-Yunzai / Yunzai JS 插件：订阅 QQ 机器人账号掉线通知，当 Yunzai / OneBot / NapCat 检测到账号下线、登录失效等事件时，自动发送邮件，并可在订阅群里提醒。

## 文件

- `Done_QQ_test.js`：插件本体。
- `patch-yunzai-bot-offline-notify.js`：可选补丁脚本，把 TRSS-Yunzai 原生 `bot_offline` 下线通知源头接入本插件（见下文，通常不需要）。

## 安装插件

把插件放到 Yunzai：

```bash
cp Done_QQ_test.js /root/Yunzai/plugins/example/Done_QQ_test.js
cd /root/Yunzai
pnpm add nodemailer
```

然后重启 Yunzai。

## SMTP 配置

编辑插件顶部的 `SMTP_CONFIG`：

```js
const SMTP_CONFIG = {
  user: '你的发件邮箱@qq.com',
  pass: '你的SMTP授权码',   // QQ 邮箱需开启 SMTP 服务并生成授权码，不是 QQ 密码
  host: 'smtp.qq.com',
  port: 465,
  secure: true
}
```

环境变量可覆盖同名配置：`YZ_OFFLINE_MAIL_USER / YZ_OFFLINE_MAIL_PASS / YZ_OFFLINE_MAIL_HOST / YZ_OFFLINE_MAIL_PORT / YZ_OFFLINE_MAIL_SECURE / YZ_OFFLINE_MAIL_FROM / YZ_OFFLINE_MAIL_TLS_INSECURE`。

发信使用连接池模式：进程内只登录一次，所有邮件复用同一条已认证连接。**不要**每次发信都新建 SMTP 登录，短时间高频重新登录会触发 QQ 邮箱的 535 `login frequency limited` 限制。

## 指令

```text
#订阅掉线帮助
#订阅掉线 QQ [邮箱/@QQ]
#取消订阅掉线 QQ
#订阅掉线测试
#订阅掉线列表
```

权限：

- 仅主人可用：`#订阅掉线 QQ [邮箱/@QQ]`、`#取消订阅掉线 QQ`、`#订阅掉线测试`、`#订阅掉线列表`
- 帮助所有人可看：`#订阅掉线帮助`

## 掉线触发链路

插件有三条互相独立的触发链路，普通聊天消息不经过任何一条（零消息开销）：

1. **全局钩子**：适配器掉线时调用 `global.DoneQQOfflineNotify({ qq, reason, raw, bot })`。micro-plugin 的 OneBotv11 适配器已内置该调用。
2. **Bot 事件总线直挂**：插件加载时直接 `Bot.on('system')` / `Bot.on('notice')` 监听。TRSS-Yunzai 的 `bot_offline` 会被适配器改写成 `system.offline` 再分发，注意 `event: 'notice'` 的消息插件收不到它，必须用事件总线直挂。
3. **文本匹配**：消息插件内锚定正则，仅匹配"下线通知：你的帐号当前登录已失效，请重新登录。"这类特定文本。

同一 QQ 掉线 3 分钟内只通知一次，防止掉线抖动反复轰炸。

## 可选：接入 Yunzai 原生下线通知源头

上面的链路 1 / 2 已经覆盖 TRSS-Yunzai 与 micro-plugin 适配器，通常**无需**补丁。如果你希望在自己的适配器源码里更早触发，可以使用补丁脚本，在 `case "bot_offline"` 的 `Bot.sendMasterMsg(...)` 旁边调用：

```js
global.DoneQQOfflineNotify({ qq, reason, raw, bot })
```

在 Yunzai 根目录执行：

```bash
cp patch-yunzai-bot-offline-notify.js /root/Yunzai/patch-yunzai-bot-offline-notify.js
cd /root/Yunzai
node patch-yunzai-bot-offline-notify.js
node --check plugins/adapter/OneBotv11.js
```

然后重启 Yunzai。补丁脚本会自动备份原文件（`plugins/adapter/OneBotv11.js.bak-doneqq-bot-offline-YYYYMMDDHHMMSS`）。

## 多实例前缀区分

如果你有多个 Yunzai 实例，可以本地改前缀做区分，例如：

- 菲比：`#订阅掉线...`
- 凌阳：`%订阅掉线...`

这类前缀差异建议只在目标服务器本地修改，不要提交到仓库主分支。

## 安全提醒

- 不要提交 SMTP 授权码、机器人 token、cookies。
- 仓库内的 `SMTP_CONFIG` 只保留占位符；生产环境建议用环境变量或服务器本地配置保存敏感信息。
