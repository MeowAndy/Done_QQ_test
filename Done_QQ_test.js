// Done_QQ_test.js
// Yunzai 插件：订阅 QQ 掉线通知，触发掉线时发送邮件 + 群通知
//
// 指令（订阅/取消仅主人可用）：
//   #订阅掉线帮助
//   #订阅掉线 QQ [QQ邮箱]
//   #取消订阅掉线 QQ
//   #订阅掉线列表
//   #订阅掉线测试
//
// 行为：
// - 在群里执行 #订阅掉线，会把"当前群"加入该 QQ 的掉线通知群。
// - 私聊执行 #订阅掉线，只订阅邮件，不绑定群。
// - 邮箱不写时默认 QQ@qq.com。
// - 掉线触发链路（按可靠性排序，均不经过逐条消息的插件分发）：
//   1) global.DoneQQOfflineNotify(payload) 钩子 —— micro-plugin 的 OneBotv11 适配器
//      在 bot close 时已内置调用；也可由其他适配器/脚本主动调用。
//   2) Bot 事件总线直挂 —— TRSS 的 bot_offline 会被适配器改写成 system.offline 事件，
//      micro 适配器则发 notice.offline；直接 Bot.on('system'/'notice') 监听，
//      普通聊天消息不经过这里，零额外开销。
//   3) 文本匹配 —— 匹配"下线通知：你的帐号当前登录已失效"这类聊天消息（消息插件内，
//      正则锚定，仅命中特定文本）。
// - 同一 QQ 掉线 3 分钟内只通知一次（防止反复掉线轰炸）。
//
// 邮件依赖：pnpm i nodemailer（Yunzai 根目录执行）
// SMTP 环境变量：
//   YZ_OFFLINE_MAIL_HOST=smtp.qq.com
//   YZ_OFFLINE_MAIL_PORT=465
//   YZ_OFFLINE_MAIL_SECURE=true
//   YZ_OFFLINE_MAIL_USER=发件QQ邮箱@qq.com
//   YZ_OFFLINE_MAIL_PASS=QQ邮箱SMTP授权码
//   YZ_OFFLINE_MAIL_FROM=掉线通知 <发件QQ邮箱@qq.com>
//   YZ_OFFLINE_MAIL_TLS_INSECURE=true   # 仅自签名 SMTP 需要，默认校验证书

import fs from 'fs'
import path from 'path'

// ============ SMTP 邮件配置（改这里，环境变量可覆盖） ============
const SMTP_CONFIG = {
  // 发件邮箱（QQ 邮箱需在设置里开启 SMTP 并生成授权码）
  user: '你的发件邮箱@qq.com',
  // SMTP 授权码（不是 QQ 密码）
  pass: '你的SMTP授权码',
  // SMTP 服务器与端口
  host: 'smtp.qq.com',
  port: 465,
  secure: true
}
// ==================================================

const PLUGIN_NAME = 'QQ掉线邮件群通知'
const DATA_DIR = path.join(process.cwd(), 'plugins', 'data')
const DATA_FILE = path.join(DATA_DIR, 'done_qq_offline_subscriptions.json')

function ensureDataFile () {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({ subscriptions: {} }, null, 2))
}

function loadData () {
  ensureDataFile()
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
    if (!data.subscriptions || typeof data.subscriptions !== 'object') data.subscriptions = {}
    return data
  } catch (err) {
    // 订阅文件损坏时先留档，避免下次保存把原数据彻底覆盖丢失。
    try { fs.copyFileSync(DATA_FILE, `${DATA_FILE}.corrupt-${Date.now()}`) } catch {}
    logger?.error?.(`[${PLUGIN_NAME}] 读取订阅配置失败（已留档 .corrupt-*）：${err.message}`)
    return { subscriptions: {} }
  }
}

function saveData (data) {
  ensureDataFile()
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2))
}

function normalizeQQ (value) {
  const qq = String(value || '').trim()
  return /^\d{5,12}$/.test(qq) ? qq : ''
}

function normalizeEmail (value, qq) {
  const email = String(value || '').trim() || `${qq}@qq.com`
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return ''
  return email
}

function getAtQQList (e) {
  const list = []
  const add = (v) => {
    const qq = normalizeQQ(v)
    if (qq && !list.includes(qq)) list.push(qq)
  }

  // 常见 Yunzai 字段
  if (Array.isArray(e?.at_list)) e.at_list.forEach(add)
  if (e?.at) add(e.at)

  // OneBot / segment 结构：[{ type: 'at', qq: '...' }] 或 { data: { qq } }
  const scanSegments = (segments) => {
    if (!segments) return
    const arr = Array.isArray(segments) ? segments : [...segments].filter(Boolean)
    for (const seg of arr) {
      if (!seg) continue
      if (seg.type === 'at') add(seg.qq || seg.data?.qq || seg.data?.user_id)
      if (seg.data?.type === 'at') add(seg.data?.qq || seg.data?.user_id)
      if (seg.qq) add(seg.qq)
    }
  }
  try { scanSegments(e?.message) } catch {}
  try { scanSegments(e?.raw?.message) } catch {}

  // 文本兜底：CQ 码 / @123456789
  const raw = String(e?.msg || e?.raw_message || e?.message || '')
  const cqMatches = raw.match(/\[CQ:at,qq=(\d{5,12})\]/g) || []
  for (const item of cqMatches) {
    const m = item.match(/qq=(\d{5,12})/)
    if (m) add(m[1])
  }
  const plainMatches = raw.match(/@(\d{5,12})/g) || []
  for (const item of plainMatches) {
    const m = item.match(/(\d{5,12})/)
    if (m) add(m[1])
  }
  return list
}

function resolveRecipientEmail (e, qq, explicit) {
  const email = String(explicit || '').trim()
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return email
  if (email && /^\d{5,12}$/.test(email)) return `${email}@qq.com`
  const atQQ = getAtQQList(e)[0]
  if (atQQ) return `${atQQ}@qq.com`
  return `${qq}@qq.com`
}

function getGroupId (e) {
  return String(e?.group_id || e?.group?.group_id || e?.group?.gid || e?.raw?.group_id || '').trim()
}

function getOperatorId (e) {
  return String(e?.user_id || e?.sender?.user_id || e?.raw?.user_id || '')
}

function isMasterUser (e) {
  if (e?.isMaster === true) return true
  if (e?.isMaster === false) return false
  const uid = getOperatorId(e)
  const masters = new Set([
    ...(Array.isArray(global?.Bot?.config?.masterQQ) ? global.Bot.config.masterQQ : []),
    ...(Array.isArray(global?.Bot?.config?.master) ? global.Bot.config.master : []),
    ...(Array.isArray(global?.Config?.masterQQ) ? global.Config.masterQQ : []),
    ...(Array.isArray(global?.Config?.master) ? global.Config.master : [])
  ].map(v => String(v)))
  return uid && masters.has(uid)
}

function requireMaster (e) {
  if (isMasterUser(e)) return true
  e.reply('你不是主人哦~')
  return false
}

function buildOfflineText ({ qq, reason, timeText }) {
  return [
    `⚠️ QQ 掉线通知`,
    `监控账号：${qq}`,
    `掉线时间：${timeText}`,
    `掉线原因：${reason || '检测到账号下线/连接断开'}`,
    ``,
    `请及时检查 NapCat / QQ 登录状态。`
  ].join('\n')
}

function safeJson (obj) {
  try {
    const clone = JSON.parse(JSON.stringify(obj || {}))
    const picked = {}
    for (const key of ['post_type', 'notice_type', 'sub_type', 'self_id', 'user_id', 'bot_id', 'message', 'msg', 'reason', 'status', 'time']) {
      if (clone[key] !== undefined) picked[key] = clone[key]
    }
    return JSON.stringify(picked, null, 2)
  } catch {
    return String(obj || '')
  }
}

function escapeHtml (value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function getMailer () {
  // 全局复用同一个 SMTP 连接：每次发信都新建连接并登录，会触发 QQ 邮箱的
  // 535 "login frequency limited"（短时间高频登录限制）。
  if (global.__doneQQMailer) return global.__doneQQMailer

  let nodemailer
  try {
    nodemailer = (await import('nodemailer')).default
  } catch (err) {
    throw new Error('缺少 nodemailer，请在 Yunzai 目录执行：pnpm i nodemailer')
  }

  const env = (key, fallback) => process.env[key] ?? fallback
  const secureRaw = String(env('YZ_OFFLINE_MAIL_SECURE', SMTP_CONFIG.secure)).toLowerCase()
  const secure = secureRaw === 'true' || secureRaw === '1' || Number(env('YZ_OFFLINE_MAIL_PORT', SMTP_CONFIG.port)) === 465
  const tlsInsecure = String(env('YZ_OFFLINE_MAIL_TLS_INSECURE', '')).toLowerCase()
  const rejectUnauthorized = !(tlsInsecure === 'true' || tlsInsecure === '1')
  const user = env('YZ_OFFLINE_MAIL_USER', SMTP_CONFIG.user)
  const pass = env('YZ_OFFLINE_MAIL_PASS', SMTP_CONFIG.pass)

  if (!user || !pass) {
    throw new Error('SMTP 未配置：请在插件顶部 SMTP_CONFIG 里填写 user / pass')
  }

  const host = env('YZ_OFFLINE_MAIL_HOST', SMTP_CONFIG.host)
  const port = Number(env('YZ_OFFLINE_MAIL_PORT', SMTP_CONFIG.port))
  // pool 模式：进程内只登录一次，所有邮件复用同一条已认证连接，
  // 彻底避免 QQ 邮箱对频繁重新登录的 535 限制。
  global.__doneQQMailer = nodemailer.createTransport({
    host, port, secure, auth: { user, pass },
    pool: true,
    maxConnections: 1,
    maxMessages: 200,
    tls: { rejectUnauthorized }
  })
  return global.__doneQQMailer
}

async function sendOfflineMail ({ qq, email, reason, event }) {
  const mailer = await getMailer()
  const now = new Date().toLocaleString('zh-CN', { hour12: false })
  const fromUser = process.env.YZ_OFFLINE_MAIL_USER || SMTP_CONFIG.user
  const from = process.env.YZ_OFFLINE_MAIL_FROM || process.env.SMTP_FROM || fromUser
  const subject = `QQ 掉线通知：${qq}`
  const text = `${buildOfflineText({ qq, reason, timeText: now })}\n\n原始事件摘要：\n${safeJson(event)}`
  const html = `
  <div style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7">
    <h2>⚠️ QQ 掉线通知</h2>
    <p><b>监控账号：</b>${escapeHtml(qq)}</p>
    <p><b>掉线时间：</b>${escapeHtml(now)}</p>
    <p><b>掉线原因：</b>${escapeHtml(reason || '检测到账号下线/连接断开')}</p>
    <p>请及时检查 NapCat / QQ 登录状态。</p>
    <hr>
    <pre style="white-space:pre-wrap;background:#f6f8fa;padding:12px;border-radius:8px">${escapeHtml(safeJson(event))}</pre>
  </div>`
  await mailer.sendMail({ from, to: email, subject, text, html })
}

async function sendTestMail ({ qq, email }) {
  const mailer = await getMailer()
  const now = new Date().toLocaleString('zh-CN', { hour12: false })
  const fromUser = process.env.YZ_OFFLINE_MAIL_USER || SMTP_CONFIG.user
  const from = process.env.YZ_OFFLINE_MAIL_FROM || process.env.SMTP_FROM || fromUser
  const subject = `QQ 掉线测试邮件：${qq}`
  const text = [
    '这是一封测试邮件。',
    `监控账号：${qq}`,
    `发送时间：${now}`,
    '如果你能收到，说明 SMTP 和订阅邮箱链路正常。'
  ].join('\n')
  const html = `
  <div style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7">
    <h2>🧪 QQ 掉线测试邮件</h2>
    <p><b>监控账号：</b>${escapeHtml(qq)}</p>
    <p><b>发送时间：</b>${escapeHtml(now)}</p>
    <p>如果你能收到，说明 SMTP 和订阅邮箱链路正常。</p>
  </div>`
  await mailer.sendMail({ from, to: email, subject, text, html })
}

async function sendGroupMsgByAnyBot (groupId, msg, preferredBot) {
  const gid = String(groupId || '')
  if (!gid) return false

  const candidates = []
  if (preferredBot) candidates.push(preferredBot)
  if (global.Bot && typeof global.Bot === 'object') {
    for (const key of Object.keys(global.Bot)) {
      const bot = global.Bot[key]
      // TRSS 的 Bot 对象上还挂有 config/adapter 等非 bot 值，只挑真正像 bot 实例的。
      if (bot && (typeof bot.pickGroup === 'function' || typeof bot.sendGroupMsg === 'function')) candidates.push(bot)
    }
  }

  for (const bot of candidates) {
    try {
      if (typeof bot.pickGroup === 'function') {
        await bot.pickGroup(gid).sendMsg(msg)
        return true
      }
      if (typeof bot.sendGroupMsg === 'function') {
        await bot.sendGroupMsg(gid, msg)
        return true
      }
    } catch (err) {
      logger?.debug?.(`[${PLUGIN_NAME}] 尝试群 ${gid} 通知失败：${err.message}`)
    }
  }
  return false
}

function isOfflineEvent (e) {
  const raw = e?.raw || e?.event || e || {}
  const postType = String(raw.post_type || raw.postType || e?.post_type || '').toLowerCase()
  // 普通聊天消息不参与掉线判定，避免"我掉线了"这类文本误报。
  if (postType === 'message' || postType === 'meta') return false

  const text = JSON.stringify(raw).toLowerCase()
  const notice = String(raw.notice_type || raw.noticeType || e?.notice_type || '').toLowerCase()
  const sub = String(raw.sub_type || raw.subType || raw.event_name || raw.eventName || e?.sub_type || '').toLowerCase()
  const msg = String(raw.message || raw.msg || raw.reason || raw.status || e?.message || '').toLowerCase()

  // 精确命中：TRSS bot_offline(system.offline) / micro(notice.offline) 等
  if (notice.includes('offline') || sub.includes('offline')) return true
  // 兜底：仅对 notice/system 事件做关键词判断
  const offlineWords = ['offline', 'disconnect', 'logout', 'login_expired', 'kicked_offline', '掉线', '下线', '登录失效', '连接断开']
  return offlineWords.some(w => notice.includes(w) || sub.includes(w) || msg.includes(w) || text.includes(w))
}

function extractOfflineInfo (e) {
  if (!isOfflineEvent(e)) return null
  const raw = e?.raw || e?.event || e || {}

  // 掉线的是 bot 账号本身，优先取 self_id；没有 self_id 才退回 user_id。
  const selfId = raw.self_id || raw.selfId || raw.bot_id || raw.botId || e?.self_id || e?.selfId || e?.bot?.uin || e?.bot?.self_id
  const userId = raw.user_id || raw.userId || e?.user_id || e?.userId
  const qq = normalizeQQ(selfId || userId)
  if (!qq) return null

  return {
    qq,
    reason: raw.reason || raw.message || raw.msg || raw.status || raw.sub_type || raw.notice_type || '检测到掉线/断开事件',
    raw,
    bot: e?.bot
  }
}

async function sendOfflineNotifications (info) {
  const data = loadData()
  const sub = data.subscriptions[info.qq]
  if (!sub) return false

  // 同一 QQ 3 分钟内只通知一次，防止掉线抖动反复轰炸。
  global.__doneQQOfflineNotifyDedup ||= new Map()
  const last = global.__doneQQOfflineNotifyDedup.get(info.qq) || 0
  const now = Date.now()
  if (now - last < 3 * 60 * 1000) return false
  global.__doneQQOfflineNotifyDedup.set(info.qq, now)

  const timeText = new Date().toLocaleString('zh-CN', { hour12: false })
  const groupText = `⚠️ ${info.qq} 号掉线了\n时间：${timeText}\n原因：${info.reason || '检测到账号下线/连接断开'}`

  if (sub.email) {
    try {
      await sendOfflineMail({ qq: info.qq, email: sub.email, reason: info.reason, event: info.raw })
      logger?.mark?.(`[${PLUGIN_NAME}] 已发送 QQ ${info.qq} 掉线邮件到 ${sub.email}`)
    } catch (err) {
      logger?.error?.(`[${PLUGIN_NAME}] 发送掉线邮件失败：${err.stack || err.message}`)
    }
  }

  const groups = Array.isArray(sub.groups) ? sub.groups : []
  for (const groupId of groups) {
    const ok = await sendGroupMsgByAnyBot(groupId, groupText, info.bot)
    if (ok) logger?.mark?.(`[${PLUGIN_NAME}] 已发送 QQ ${info.qq} 掉线群通知到 ${groupId}`)
    else logger?.warn?.(`[${PLUGIN_NAME}] 群 ${groupId} 通知发送失败：没有可用 Bot`)
  }

  return true
}

export class DoneQQOfflineMail extends plugin {
  constructor () {
    super({
      name: PLUGIN_NAME,
      dsc: '订阅 QQ 掉线通知并发送邮件/群通知',
      event: 'message',
      priority: 500,
      rule: [
        { reg: '^\\[?\\d{5,12}\\]?\\s*下线通知：你的帐号当前登录已失效，请重新登录。?$', fnc: 'handleOfflineTextMessage' },
        { reg: '^#?订阅掉线帮助$', fnc: 'helpOfflineSubscriptions' },
        { reg: '^#?订阅掉线\\s+(\\d{5,12})(?:\\s+.+)?$', fnc: 'subscribeOffline', permission: 'master' },
        { reg: '^#?取消订阅掉线\\s+(\\d{5,12})$', fnc: 'unsubscribeOffline', permission: 'master' },
        { reg: '^#?订阅掉线测试$', fnc: 'testOfflineSubscriptions' },
        { reg: '^#?订阅掉线列表$', fnc: 'listOfflineSubscriptions' }
      ]
    })
  }

  async handleOfflineTextMessage (e) {
    const msg = String(e.msg || e.raw_message || '').trim()
    const match = msg.match(/^\[?(\d{5,12})\]?\s*下线通知：你的帐号当前登录已失效，请重新登录。?$/)
    const qq = normalizeQQ(match?.[1])
    if (!qq) return false
    logger?.mark?.(`[${PLUGIN_NAME}] 捕获文本下线通知：${qq}`)
    await sendOfflineNotifications({
      qq,
      reason: msg,
      raw: {
        post_type: 'message',
        message_type: e?.message_type,
        self_id: e?.self_id,
        user_id: e?.user_id,
        group_id: e?.group_id,
        message: msg
      },
      bot: e?.bot
    })
    return false
  }

  async helpOfflineSubscriptions (e) {
    return e.reply([
      '📮 QQ 掉线通知订阅帮助',
      '',
      '这个插件用于监控 QQ / NapCat / OneBot 掉线，掉线时自动发邮件，并在已订阅的群里提醒。',
      '订阅与取消仅主人可用。',
      '',
      '✅ 订阅当前群 + 邮件：',
      '#订阅掉线 监控QQ 收件邮箱',
      '例：#订阅掉线 123456789 987654321@qq.com',
      '',
      '✅ 订阅当前群 + 默认 QQ 邮箱：',
      '#订阅掉线 监控QQ',
      '例：#订阅掉线 123456789',
      '不写邮箱时默认发送到：监控QQ@qq.com',
      '',
      '✅ 使用 @某人 的 QQ 邮箱作为收件人：',
      '#订阅掉线 监控QQ @某人',
      '例：#订阅掉线 123456789 @7654321',
      '实际收件邮箱会解析为：987654321@qq.com',
      '',
      '🧪 测试邮件链路：',
      '#订阅掉线测试',
      '会给所有已订阅账号发送测试邮件。',
      '',
      '📋 查看订阅：',
      '#订阅掉线列表',
      '',
      '❌ 取消订阅：',
      '#取消订阅掉线 监控QQ',
      '群里执行：优先取消当前群提醒；私聊或非当前群订阅时：取消该 QQ 的全部订阅。',
      '',
      '⚠️ 真实掉线触发：',
      '适配器断开/账号下线事件会自动触发通知；同一 QQ 3 分钟内只通知一次。'
    ].join('\n'))
  }

  async subscribeOffline (e) {
    const match = e.msg?.match(/^#?订阅掉线\s+(\d{5,12})(?:\s+(.+))?$/)
    const qq = normalizeQQ(match?.[1])
    const atQQForMail = getAtQQList(e)[0]
    const email = resolveRecipientEmail(e, qq, match?.[2])
    const groupId = getGroupId(e)

    if (!qq) return e.reply('❌ QQ 号格式不正确')
    if (!email) return e.reply('❌ 邮箱格式不正确')

    const data = loadData()
    const old = data.subscriptions[qq] || {}
    const groups = Array.isArray(old.groups) ? old.groups.map(String) : []
    if (groupId && !groups.includes(groupId)) groups.push(groupId)

    data.subscriptions[qq] = {
      email,
      groups,
      updatedAt: new Date().toISOString(),
      operator: getOperatorId(e)
    }
    saveData(data)

    const emailChanged = old.email && old.email !== email ? `\n⚠️ 收件邮箱已从 ${old.email} 更新为 ${email}` : ''
    const groupLine = groupId ? `\n👥 当前群已订阅：${groupId}` : '\n👥 当前是私聊，未绑定群通知'
    const atLine = atQQForMail ? `\n🎯 收件人来源：@${atQQForMail}` : ''
    return e.reply(`✅ 已订阅 QQ ${qq} 的掉线通知\n📮 收件邮箱：${email}${emailChanged}${atLine}${groupLine}`)
  }

  async testOfflineSubscriptions (e) {
    if (!requireMaster(e)) return true
    const data = loadData()
    const entries = Object.entries(data.subscriptions)
    if (!entries.length) return e.reply('当前没有掉线通知订阅，无法测试。')

    await e.reply(`🧪 已触发掉线测试邮件，准备给 ${entries.length} 个已订阅账号发送测试邮件，请稍等...`)

    const results = []
    for (const [qq, item] of entries) {
      if (!item?.email) {
        results.push(`${qq}: 未设置邮箱，跳过`)
        continue
      }
      try {
        await sendTestMail({ qq, email: item.email })
        results.push(`${qq}: 已发送到 ${item.email}`)
      } catch (err) {
        results.push(`${qq}: 失败 - ${err.message}`)
      }
      // QQ 邮箱反垃圾限制：连续快速发信容易触发 535，每封之间留 3 秒。
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
    return e.reply(`🧪 掉线测试邮件已执行：
${results.join('\n')}`)
  }

  async unsubscribeOffline (e) {
    const match = e.msg?.match(/^#?取消订阅掉线\s+(\d{5,12})$/)
    const qq = normalizeQQ(match?.[1])
    const groupId = getGroupId(e)
    if (!qq) return e.reply('❌ QQ 号格式不正确')

    const data = loadData()
    const sub = data.subscriptions[qq]
    if (!sub) return e.reply(`ℹ️ QQ ${qq} 当前没有订阅`)

    if (groupId && Array.isArray(sub.groups) && sub.groups.includes(groupId)) {
      sub.groups = sub.groups.filter(g => String(g) !== groupId)
      if (!sub.email && !sub.groups.length) delete data.subscriptions[qq]
      else data.subscriptions[qq] = sub
      saveData(data)
      return e.reply(`✅ 已取消 QQ ${qq} 在当前群的掉线通知`)
    }

    delete data.subscriptions[qq]
    saveData(data)
    return e.reply(`✅ 已取消 QQ ${qq} 的全部掉线通知订阅`)
  }

  async listOfflineSubscriptions (e) {
    if (!requireMaster(e)) return true
    const data = loadData()
    const entries = Object.entries(data.subscriptions)
    if (!entries.length) return e.reply('当前没有掉线通知订阅。')
    const lines = entries.map(([qq, item]) => `${qq} -> 邮箱：${item.email || '未设置'}；群：${(item.groups || []).join(', ') || '无'}`)
    return e.reply(`📮 掉线通知订阅列表：\n${lines.join('\n')}`)
  }
}

// ============ 掉线事件监听：直挂 Bot 事件总线 ============
// 不注册为消息插件（否则每条聊天消息都会走一遍插件分发+正则），直接监听
// Bot emitter 的 system/notice 类型（Bot.em 会把 "system.offline." 逐段降级 emit）。
// 模块可能被热重载多次执行，重挂前先移除旧监听，避免重复通知。

function handleOfflineBusEvent (e) {
  try {
    if (!e || typeof e !== 'object') return
    const info = extractOfflineInfo(e)
    if (!info) return
    logger?.mark?.(`[${PLUGIN_NAME}] 捕获掉线事件：${info.qq}`)
    sendOfflineNotifications(info)
      .catch(err => logger?.error?.(`[${PLUGIN_NAME}] 处理掉线事件失败：${err.stack || err.message}`))
  } catch (err) {
    logger?.error?.(`[${PLUGIN_NAME}] 掉线事件处理异常：${err.stack || err.message}`)
  }
}

function mountOfflineEventListeners () {
  // 热重载去重：移除上一次加载时挂的监听
  if (Array.isArray(global.__doneQQOfflineEventHandlers)) {
    for (const [type, fn] of global.__doneQQOfflineEventHandlers) {
      try { global.Bot?.off?.(type, fn) } catch {}
    }
  }
  global.__doneQQOfflineEventHandlers = []
  for (const type of ['system', 'notice']) {
    const fn = (e) => handleOfflineBusEvent(e)
    global.__doneQQOfflineEventHandlers.push([type, fn])
    Bot.on(type, fn)
  }
  logger?.mark?.(`[${PLUGIN_NAME}] 已挂载掉线事件监听（system/notice，共 ${global.__doneQQOfflineEventHandlers.length} 个）`)
}

if (typeof global.Bot?.on === 'function') {
  mountOfflineEventListeners()
} else {
  // Bot 尚未就绪时兜底轮询（正常启动顺序下不会走到这里）
  const mountTimer = setInterval(() => {
    if (typeof global.Bot?.on === 'function') {
      clearInterval(mountTimer)
      mountOfflineEventListeners()
    }
  }, 1000)
  setTimeout(() => clearInterval(mountTimer), 60_000)
}

// 如果后续要接到 Yunzai 已有"发给主人掉线通知"的源码里，可调用：
// await global.DoneQQOfflineNotify({ qq: '123456789', reason: 'NapCat 已断开', raw: event, bot })
global.DoneQQOfflineNotify = async function (payload) {
  const qq = normalizeQQ(payload?.qq || payload?.self_id || payload?.selfId)
  if (!qq) return false
  return sendOfflineNotifications({
    qq,
    reason: payload?.reason || '检测到账号下线/连接断开',
    raw: payload?.raw || payload,
    bot: payload?.bot
  })
}
