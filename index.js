import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const name = 'dsh-qq-approval'
export const inject = ['agents']

const QQ_PACKAGE = '@tencent-connect/dsh-qqbot'
const MARKER = 'dsh-desktop-approval-v1'
const DEFAULT_TIMEOUT_MS = 300000
const MAX_COMMAND_CHARS = 1400
const MAX_REASON_CHARS = 360
const MAX_TOOL_CHARS = 80
const MAX_TASK_CHARS = 220
const MAX_FINAL_CHARS = 12000
const MAX_REPORT_CHARS = 4000
const REPORT_DEBOUNCE_MS = 1500
const PAGE_FOOTER_RESERVE = 32

export function clipText(value, max) {
  const text = String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

export function messageText(message) {
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

export function formatDuration(durationMs) {
  const total = Math.max(0, Math.round(Number(durationMs) / 1000) || 0)
  if (total < 60) return `${total} 秒`
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours} 小时 ${minutes} 分`
  return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function buildCompletionReport({ task, finalText, durationMs, steps = 0, tools = 0 } = {}) {
  const lines = ['✅ **DSH 任务完成**', '']
  const label = oneLine(task)
  if (label) lines.push(`📝 **任务**：${clipText(label, MAX_TASK_CHARS)}`)
  const facts = []
  if (Number.isFinite(durationMs) && durationMs >= 0) facts.push(`⏱️ 用时 ${formatDuration(durationMs)}`)
  if (Number.isFinite(steps) && steps > 0) facts.push(`${Math.trunc(steps)} 步`)
  if (Number.isFinite(tools) && tools > 0) facts.push(`${Math.trunc(tools)} 次工具调用`)
  if (facts.length > 0) lines.push(facts.join(' · '))
  lines.push('', '💬 **最终答复**', '')
  const answer = String(finalText ?? '').replace(/\r\n?/g, '\n').trim()
  if (!answer) {
    lines.push('任务已完成，没有文字答复。')
  } else if (answer.length <= MAX_FINAL_CHARS) {
    lines.push(answer)
  } else {
    lines.push(`${answer.slice(0, MAX_FINAL_CHARS).trimEnd()}\n\n…（答复过长，已截断；完整内容请在 DSH 中查看）`)
  }
  return lines.join('\n')
}

function sliceAtCodePoint(text, max) {
  let end = Math.max(1, Math.min(text.length, max))
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end -= 1
  return text.slice(0, Math.max(1, end))
}

/**
 * Split a report into QQ-sized Markdown messages. Fences are closed and
 * reopened when a long code block crosses a message boundary; long single
 * lines are hard-wrapped without splitting a surrogate pair.
 */
export function splitReport(text, limit = MAX_REPORT_CHARS) {
  const max = Math.min(4500, Math.max(240, Math.trunc(Number(limit)) || MAX_REPORT_CHARS))
  const budget = max - PAGE_FOOTER_RESERVE
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (normalized.length <= budget) return [normalized]

  const chunks = []
  let current = ''
  let inside = false
  let opening = ''
  let closing = ''

  const append = (line) => {
    current = current ? `${current}\n${line}` : line
  }
  const pushPlain = () => {
    if (current) chunks.push(current)
    current = ''
  }
  const pushFenced = () => {
    chunks.push(`${current}\n${closing}`)
    current = opening
  }

  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    if (!inside) {
      const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
      if (fence) {
        // Keep the info string (for example ```js) on every continuation.
        opening = line.trimStart()
        closing = fence[1]
        if (line.length > budget) {
          // A fence delimiter longer than a whole message is still valid text;
          // consume it as an ordinary long line instead of looping forever.
          opening = ''
          closing = ''
        } else {
          if (current && current.length + 1 + line.length > budget) pushPlain()
          append(line)
          inside = true
          continue
        }
      }
      let rest = line
      if (current.length + 1 + rest.length > budget) pushPlain()
      while (rest.length > budget) {
        const piece = sliceAtCodePoint(rest, budget)
        chunks.push(piece)
        rest = rest.slice(piece.length)
      }
      if (rest) append(rest)
      continue
    }

    const marker = closing[0].repeat(closing.length)
    if (line.trim().length >= marker.length && line.trim().split('').every((char) => char === closing[0])) {
      // The real closing fence always fits because pushFenced() reserved it.
      append(closing)
      inside = false
      opening = ''
      closing = ''
      continue
    }
    let rest = rawLine
    while (rest.length > 0) {
      const reserved = 1 + closing.length
      const newline = current ? 1 : 0
      const available = budget - current.length - newline - reserved
      if (available < 1) {
        pushFenced()
        continue
      }
      if (rest.length <= available) {
        append(rest)
        break
      }
      const piece = sliceAtCodePoint(rest, available)
      append(piece)
      rest = rest.slice(piece.length)
      pushFenced()
    }
  }

  if (current) {
    if (inside) chunks.push(`${current}\n${closing}`)
    else chunks.push(current)
  }
  const nonempty = chunks.filter((chunk) => chunk.length > 0)
  if (nonempty.length <= 1) return nonempty.length > 0 ? nonempty : ['']
  return nonempty.map((chunk, index) => `${chunk}\n\n—— DSH 报告 ${index + 1}/${nonempty.length} ——`)
}

export function commandOf(request) {
  if (request?.callId === undefined) return undefined
  let events
  try {
    events = request.agent?.session?.snapshotEvents?.()
  } catch {
    return undefined
  }
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== 'tool/call') continue
    const data = event.data
    if (String(data?.callId) !== String(request.callId)) continue
    const raw = data?.arguments
    if (typeof raw !== 'string') return undefined
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.command === 'string') {
        return clipText(parsed.command, MAX_COMMAND_CHARS)
      }
    } catch {
      // Some tools use non-JSON arguments; show a clipped raw excerpt.
    }
    return clipText(raw, 500)
  }
  return undefined
}

export function buildApprovalText(request) {
  const toolName = clipText(request?.toolName ?? '未知工具', MAX_TOOL_CHARS).replace(/[\r\n]+/g, ' ')
  const command = commandOf(request)
  const reason = request?.reason ?? request?.displayReason
  const lines = ['🔐 **执行审批**', '', `🔧 工具：${toolName}`]
  if (command) {
    lines.push('', '```', command.replace(/`{3,}/g, (run) => 'ˋ'.repeat(run.length)), '```')
  }
  if (reason !== undefined && reason !== null && String(reason).trim() !== '') {
    lines.push('', `📝 ${clipText(reason, MAX_REASON_CHARS)}`)
  }
  lines.push('', '> 👇 点击下方按钮确认是否允许本次执行')
  return lines.join('\n')
}

export function buildApprovalKeyboard(nonce) {
  const button = (id, decision, label, visited, style) => ({
    id: `approval-${id}`,
    render_data: { label, visited_label: visited, style },
    action: {
      type: 1,
      permission: { type: 2 },
      click_limit: 1,
      data: JSON.stringify({ t: MARKER, d: decision, n: nonce }),
    },
    // QQ Pod limits this radio-group identifier to short alphanumeric values.
    // The official renderer uses exactly `approval`; a longer custom value is
    // rejected by /v2/users/.../messages with "rows.buttons.group_id 无效".
    group_id: 'approval',
  })
  return {
    content: {
      rows: [{
        buttons: [
          button('allow', 'allow', '✅ 允许一次', '✓ 已允许', 1),
          button('deny', 'deny', '❌ 拒绝', '✓ 已拒绝', 0),
        ],
      }],
    },
  }
}

// Returns null for someone else's button (including the official bot's
// approval cards). A non-null result means this card belongs to this bridge.
export function parseOurButtonData(data) {
  if (typeof data !== 'string' || data.length === 0) return null
  let value
  try {
    value = JSON.parse(data)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object' || value.t !== MARKER) return null
  return {
    decision: value.d === 'allow' ? 'allow' : value.d === 'deny' ? 'deny' : null,
    nonce: typeof value.n === 'string' ? value.n : '',
  }
}

export function unwrapConfig(value) {
  let current = value
  for (let depth = 0; depth < 6 && current !== null && (typeof current === 'object' || typeof current === 'function'); depth += 1) {
    if (current.appId !== undefined || current.appSecret !== undefined || current.access !== undefined) break
    let next
    try {
      if (typeof current.toJSON === 'function') next = current.toJSON()
      else if (typeof current.get === 'function') next = current.get()
      else if (current.value !== undefined) next = current.value
      else if (current.config !== undefined) next = current.config
    } catch {
      return undefined
    }
    if (next === undefined || next === current) break
    current = next
  }
  return current !== null && typeof current === 'object' ? current : undefined
}

export function accessOf(config) {
  const access = config?.access
  const allow = Array.isArray(access?.c2cAllow)
    ? access.c2cAllow.filter((value) => typeof value === 'string' && value.length > 0)
    : []
  return { allowlist: access?.c2cMode === 'allowlist', allow }
}

function errorText(error) {
  return clipText(error instanceof Error ? error.message : String(error), 240).replace(/[\r\n]+/g, ' ')
}

function timeoutOf(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_TIMEOUT_MS
  return Math.min(1800000, Math.max(20, Math.trunc(parsed)))
}

function reportDelayOf(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return REPORT_DEBOUNCE_MS
  return Math.min(10000, Math.max(0, Math.trunc(parsed)))
}

function profileDirectory() {
  return process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
}

function statusFile() {
  return process.env.DSH_QQ_APPROVAL_STATUS_FILE || fileURLToPath(new URL('./runtime-status.json', import.meta.url))
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const warn = (message) => logger.warn?.(`[dsh-qq-approval] ${message}`)
  const info = (message) => logger.info?.(`[dsh-qq-approval] ${message}`)
  const timeoutMs = timeoutOf(config?.timeoutMs)
  const reportDelayMs = reportDelayOf(config?.reportDelayMs)
  const status = {
    hostPid: process.pid,
    pluginStartedAt: new Date().toISOString(),
    phase: 'applying',
    officialConfigVisible: false,
    credentialsPresent: false,
    c2cAllowlistActive: false,
    allowlistCount: 0,
    qqSessionsTracked: 0,
    approvalHookRegistered: false,
    outgoingAttempts: 0,
    outgoingSent: 0,
    clicksHandled: 0,
    acknowledgements: 0,
    acknowledgementFailures: 0,
    completionReportHookRegistered: false,
    completionReportAttempts: 0,
    completionReportsSent: 0,
    completionReportsFailed: 0,
    lastError: null,
    lastAcknowledgementError: null,
    lastCompletionError: null,
    lastCompletionReportAt: null,
  }
  const report = (patch) => {
    Object.assign(status, patch, { updatedAt: new Date().toISOString() })
    try {
      writeFileSync(statusFile(), `${JSON.stringify(status, null, 2)}\n`)
    } catch {
      // Diagnostics are optional and must never interfere with approvals.
    }
  }
  report({})

  // These contain the harness's private QQ session ids only in memory; never
  // log them. They let the official QQ channel keep handling its own sessions.
  const trackedQqSessions = new Set()
  const pending = new Map()
  const activities = new Map()
  const eventStops = []
  let disposed = false
  let QQBotClass
  let sender
  let senderFingerprint
  let restores = []
  const configTimers = []

  const readConfig = () => {
    try {
      let current
      let configSource = null
      const service = ctx.get('config')
      if (typeof service?.resolveConfigByPackage === 'function') {
        current = unwrapConfig(service.resolveConfigByPackage(QQ_PACKAGE))
        if (current) configSource = 'config'
      }
      if (!current) {
        // `config` is optional and is not provided in every host composition.
        // In that case read the active loader entry through the read-only
        // config editor. Its raw config stays in memory and is never logged.
        const editor = ctx.get('configEditor')
        if (typeof editor?.configuration === 'function') {
          const rows = editor.configuration()
          const row = Array.isArray(rows)
            ? rows.find(({ entry }) => entry?.options?.name === QQ_PACKAGE)
            : undefined
          if (row) {
            current = unwrapConfig(row.entry?.options?.config)
            if (current) configSource = 'configEditor'
          }
        }
      }
      const access = accessOf(current)
      report({
        resolveApiAvailable: Boolean(current),
        configSource,
        officialConfigVisible: Boolean(current),
        credentialsPresent: Boolean(credentialsOf(current)),
        c2cAllowlistActive: Boolean(current) && access.allowlist,
        allowlistCount: access.allow.length,
      })
      return current
    } catch (error) {
      report({ resolveApiAvailable: false, configSource: null, lastError: errorText(error) })
      return undefined
    }
  }

  const credentialsOf = (current) => {
    const appId = current?.appId ?? process.env.QQBOT_APPID
    const appSecret = current?.appSecret ?? process.env.QQBOT_SECRET
    return typeof appId === 'string' && appId && typeof appSecret === 'string' && appSecret
      ? { appId, appSecret }
      : undefined
  }

  const senderFor = (current) => {
    const credentials = credentialsOf(current)
    if (!credentials) return undefined
    const fingerprint = `${credentials.appId}\u0000${credentials.appSecret}`
    if (sender && senderFingerprint === fingerprint) return sender
    if (!QQBotClass) return undefined
    const trimUrl = (value) => typeof value === 'string' ? value.replace(/\/+$/, '') : undefined
    sender = new QQBotClass({
      ...credentials,
      transport: 'websocket',
      baseUrl: trimUrl(process.env.QQBOT_BASE_URL) || 'https://api.bot.qq.com',
      tokenBaseUrl: trimUrl(process.env.QQBOT_TOKEN_BASE_URL) || 'https://api.bot.qq.com',
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
    senderFingerprint = fingerprint
    return sender
  }

  const stillAuthorized = (openid) => {
    const current = readConfig()
    const access = accessOf(current)
    return Boolean(current && credentialsOf(current) && access.allowlist && access.allow.includes(openid))
  }

  const acknowledge = async (bot, interactionId) => {
    if (!bot || typeof bot.acknowledgeInteraction !== 'function') return
    try {
      if (typeof interactionId !== 'string' || interactionId.length === 0) {
        throw new Error('按钮事件缺少原始 interaction id')
      }
      // SDK's InteractionEvent.id is the id accepted by PUT /interactions/{id}.
      // The context.eventId may instead be the outer INTERACTION_CREATE:… id
      // used for passive replies; acknowledging with that value makes mobile
      // QQ show “请求第三方失败” even though the decision was applied locally.
      await bot.acknowledgeInteraction(interactionId, 0)
      report({
        acknowledgements: status.acknowledgements + 1,
        lastAcknowledgementError: null,
      })
    } catch (error) {
      const message = errorText(error)
      report({
        acknowledgementFailures: status.acknowledgementFailures + 1,
        lastAcknowledgementError: message,
      })
      warn(`无法回执 QQ 按钮点击：${message}`)
    }
  }

  const onInteraction = async (raw, parsed, sourceBot, interactionId) => {
    const entry = pending.get(parsed.nonce)
    let bot = entry?.bot ?? sender ?? sourceBot
    try {
      if (entry && parsed.decision) {
        // A card sent to a private chat must only be decided by that same
        // allowlisted user, and must not have become a group interaction.
        const isGroup = Boolean(raw?.group_openid || raw?.group_member_openid || raw?.group_id || raw?.guild_id || raw?.channel_id)
        if (!isGroup && typeof raw?.user_openid === 'string' && raw.user_openid === entry.openid && stillAuthorized(entry.openid)) {
          report({ clicksHandled: status.clicksHandled + 1 })
          entry.finish(parsed.decision === 'allow' ? 'allowed-once' : 'rejected')
        }
      }
    } catch (error) {
      warn(`处理审批按钮失败：${errorText(error)}`)
    } finally {
      await acknowledge(bot, interactionId ?? raw?.id ?? raw?.event_id)
    }
  }

  const tapInteraction = (QQBot) => {
    const proto = QQBot.prototype
    const original = proto.emit
    if (typeof original !== 'function') throw new Error('QQBot.prototype.emit 不可用')
    const wrapper = function (event, ...args) {
      if (event === 'interaction') {
        const first = args[0]
        const raw = args[1] ?? first
        const parsed = parseOurButtonData(raw?.data?.resolved?.button_data)
        if (parsed) {
          // The SDK emits (interactionContext, InteractionEvent). Use the raw
          // event id for the HTTP callback acknowledgement; context.eventId
          // is the passive-reply event id and can carry an extra prefix.
          const interactionId = raw?.id ?? raw?.event_id ?? first?.event?.id
          try {
            void Promise.resolve(onInteraction(raw, parsed, this, interactionId)).catch((error) => warn(`按钮事件处理异常：${errorText(error)}`))
          } catch (error) {
            warn(`按钮事件处理异常：${errorText(error)}`)
          }
          // Consume our card completely. In particular, do not pass it to the
          // official interaction handler, which owns only its own cards.
          return false
        }
      }
      return Reflect.apply(original, this, [event, ...args])
    }
    proto.emit = wrapper
    return () => {
      if (proto.emit === wrapper) proto.emit = original
    }
  }

  const trackSessions = (SessionManager) => {
    const proto = SessionManager.prototype
    const done = []
    try {
      for (const method of ['getOrCreate', 'rebuildSession']) {
        const original = proto[method]
        if (typeof original !== 'function') throw new Error(`SessionManager.prototype.${method} 不可用`)
        const wrapper = async function (...args) {
          const result = await Reflect.apply(original, this, args)
          try {
            const id = result?.sessionId ?? result?.record?.sessionId ?? result?.sessionRecord?.sessionId
            if (typeof id === 'string' && id) {
              trackedQqSessions.add(id)
              report({ qqSessionsTracked: trackedQqSessions.size })
            }
          } catch {
            // Never interfere with the official session manager.
          }
          return result
        }
        proto[method] = wrapper
        done.push(() => {
          if (proto[method] === wrapper) proto[method] = original
        })
      }
    } catch (error) {
      for (const restore of done.reverse()) restore()
      throw error
    }
    return () => {
      for (const restore of done.reverse()) restore()
    }
  }

  try {
    report({ phase: 'loading-sdk' })
    const modulesDir = path.join(profileDirectory(), 'node_modules')
    const sdkEntry = path.join(modulesDir, '@tencent-connect', 'qqbot-nodejs', 'dist', 'index.js')
    const managerEntry = path.join(modulesDir, '@tencent-connect', 'dsh-qqbot', 'lib', 'session', 'session-manager.js')
    const loaded = Promise.all([
      import(pathToFileURL(sdkEntry).href),
      import(pathToFileURL(managerEntry).href),
    ])
    // Cordis apply is allowed to be asynchronous; awaiting here ensures the
    // hooks are in place before the first inbound QQ message is processed.
    return loaded.then(([sdk, sessionModule]) => {
      if (disposed) return
      if (typeof sdk.QQBot !== 'function' || typeof sessionModule.SessionManager !== 'function') {
        throw new Error(`QQ SDK 或官方会话管理器导出不符合预期（QQBot=${typeof sdk.QQBot}，SessionManager=${typeof sessionModule.SessionManager}）`)
      }
      report({ phase: 'sdk-loaded' })
      QQBotClass = sdk.QQBot
      const restoreEmit = tapInteraction(QQBotClass)
      restores.push(restoreEmit)
      try {
        restores.push(trackSessions(sessionModule.SessionManager))
      } catch (error) {
        restoreEmit()
        restores = []
        throw error
      }

      const isSubagentSession = (session) => session?.header?.origin === 'subagent'
      const sessionKey = (session, agent) => {
        const value = session?.id ?? session?.header?.id ?? agent?.session?.id ?? agent?.id
        return value === undefined || value === null ? '' : String(value)
      }
      const emptyActivity = (session, at, agent) => ({
        active: true,
        startedAt: Number.isFinite(at) ? at : Date.now(),
        endedAt: null,
        session,
        agent,
        currentTurn: null,
        task: '',
        turnText: '',
        finalText: '',
        reason: null,
        steps: 0,
        tools: 0,
        timer: null,
      })
      const clearActivityTimer = (activity) => {
        if (activity?.timer) clearTimeout(activity.timer)
        if (activity) activity.timer = null
      }
      const ensureActivity = (session, at, agent) => {
        const id = sessionKey(session, agent)
        let activity = activities.get(id)
        if (!activity || !activity.active || activity.timer) {
          clearActivityTimer(activity)
          const previousTask = activity?.task ?? ''
          activity = emptyActivity(session, at, agent)
          // A goal round or other automatic continuation keeps the task label
          // captured from the last direct human prompt; a new human prompt
          // replaces it when its user/message arrives.
          activity.task = previousTask
          activities.set(id, activity)
        }
        if (session) activity.session = session
        if (agent) activity.agent = agent
        return activity
      }

      const onSessionEvent = (session, event) => {
        if (disposed || !session || !event) return
        const id = sessionKey(session)
        if (!id || trackedQqSessions.has(id) || isSubagentSession(session)) return
        const type = event?.type
        if (!['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'turn/end'].includes(type)) return
        if (type === 'user/message' && event.data?.source?.kind !== 'user') return
        if (type === 'turn/end' && !activities.has(id)) return
        const activity = ensureActivity(session, Number(event.time), undefined)
        const data = event.data ?? {}
        if (type === 'turn/start') {
          activity.currentTurn = data.turn
          activity.turnText = ''
          activity.finalText = ''
          activity.reason = null
          activity.endedAt = null
        } else if (type === 'step/start') {
          if (Number.isFinite(data.step)) activity.steps = Math.max(activity.steps, Math.trunc(data.step))
        } else if (type === 'user/message') {
          const text = oneLine(messageText(data))
          if (text) activity.task = text
        } else if (type === 'assistant/message') {
          if (Number.isFinite(data.step)) activity.steps = Math.max(activity.steps, Math.trunc(data.step))
          const text = messageText(data.message ?? data)
          // Keep the last committed assistant message of the turn, even when it
          // has no prose (a tool-only step must not leak an earlier interim note).
          if (activity.currentTurn === null || data.turn === undefined || data.turn === activity.currentTurn) {
            activity.turnText = text
          }
        } else if (type === 'tool/call') {
          activity.tools += 1
        } else if (type === 'turn/end') {
          activity.endedAt = Number.isFinite(Number(event.time)) ? Number(event.time) : Date.now()
          activity.reason = data.reason?.kind ?? null
          if (activity.reason === 'completed') activity.finalText = activity.turnText
        }
      }

      const sendCompletionReport = async (activity) => {
        try {
          if (disposed) return
          const current = readConfig()
          const access = accessOf(current)
          if (!current || !credentialsOf(current) || !access.allowlist || access.allow.length === 0) return
          const bot = senderFor(current)
          if (!bot) return
          let task = activity.task
          if (!task) {
            try {
              const snapshot = ctx.get('sessionTitle')?.get?.(activity.session)
              if (typeof snapshot?.title === 'string') task = snapshot.title
            } catch {
              // The title service is optional and may be unavailable during shutdown.
            }
          }
          const reportText = buildCompletionReport({
            task,
            finalText: activity.finalText,
            durationMs: Math.max(0, (activity.endedAt ?? Date.now()) - activity.startedAt),
            steps: activity.steps,
            tools: activity.tools,
          })
          const chunks = splitReport(reportText)
          const targetId = access.allow[0]
          report({ completionReportAttempts: status.completionReportAttempts + 1 })
          for (const chunk of chunks) {
            await bot.sendMarkdown({ scope: 'c2c', targetId }, chunk)
          }
          report({
            completionReportsSent: status.completionReportsSent + 1,
            lastCompletionError: null,
            lastCompletionReportAt: new Date().toISOString(),
          })
        } catch (error) {
          report({
            completionReportsFailed: status.completionReportsFailed + 1,
            lastCompletionError: errorText(error),
          })
          warn(`发送任务完成报告失败：${errorText(error)}`)
        }
      }

      const onAgentStatus = ({ agent, status } = {}) => {
        if (disposed || !agent) return
        const session = agent.session
        const id = sessionKey(session, agent)
        if (!id || trackedQqSessions.has(id) || isSubagentSession(session)) return
        if (status === 'running') {
          const existing = activities.get(id)
          if (existing?.active && !existing.timer) {
            existing.agent = agent
            return
          }
          clearActivityTimer(existing)
          const next = emptyActivity(session, Date.now(), agent)
          next.task = existing?.task ?? ''
          activities.set(id, next)
          return
        }
        if (status !== 'idle') return
        const activity = activities.get(id)
        if (!activity?.active || activity.timer) return
        if (activity.reason !== 'completed') {
          activity.active = false
          return
        }
        activity.agent = agent
        const timer = setTimeout(() => {
          activity.timer = null
          if (disposed || activities.get(id) !== activity || activity.agent?.status !== 'idle') return
          if (trackedQqSessions.has(id) || isSubagentSession(activity.agent?.session ?? activity.session)) return
          activity.active = false
          void sendCompletionReport(activity)
        }, reportDelayMs)
        timer.unref?.()
        activity.timer = timer
      }

      const stopSessionEvents = ctx.on('session/event', onSessionEvent, { global: true })
      const stopAgentStatus = ctx.on('agent/status', onAgentStatus, { global: true })
      if (typeof stopSessionEvents === 'function') eventStops.push(stopSessionEvents)
      if (typeof stopAgentStatus === 'function') eventStops.push(stopAgentStatus)
      report({ completionReportHookRegistered: true })

      ctx.on('approval/request', async (request, next) => {
        if (disposed) return next()
        const current = readConfig()
        const access = accessOf(current)
        if (!access.allowlist || access.allow.length === 0) return next()
        if (!credentialsOf(current)) return next()
        // The official QQ plugin still renders and resolves buttons for QQ
        // sessions. Only sessions it opened are passed through to it.
        if (trackedQqSessions.has(String(request?.agent?.id))) return next()

        const openid = access.allow[0]
        const nonce = randomBytes(18).toString('hex')
        const signal = request?.signal
        if (signal?.aborted) return 'cancelled'
        let bot
        try {
          bot = senderFor(current)
        } catch (error) {
          report({ lastError: errorText(error) })
          warn(`无法初始化 QQ 审批发送器：${errorText(error)}`)
          // A QQ-side failure must not suppress the desktop prompt.
          return next()
        }
        if (!bot) return next()

        // Keep the normal desktop answerers in the waterfall. They receive a
        // linked signal we own: aborting it makes the client withdraw its
        // pending approval card without cancelling the underlying tool call.
        // The original signal still drives this bridge and the tool call.
        const desktopAbort = new AbortController()
        try {
          request.signal = desktopAbort.signal
        } catch {
          // A frozen request cannot carry the linked signal; leave this one to
          // the normal desktop answerers rather than risk a stuck popup.
        }
        if (request.signal !== desktopAbort.signal) return next()

        report({ approvalHookRegistered: true, clicksHandled: status.clicksHandled })
        let settle
        const result = new Promise((resolve) => { settle = resolve })
        let timer
        let settled = false
        let qqAvailable = true
        let desktopAvailable = true
        function cleanupQq() {
          qqAvailable = false
          clearTimeout(timer)
          if (pending.get(nonce) === entry) pending.delete(nonce)
        }
        function finish(outcome) {
          if (settled) return
          settled = true
          cleanupQq()
          signal?.removeEventListener?.('abort', onAbort)
          // Settling (or cancelling) this linked signal makes the gateway send
          // a Remote Event cancel frame to the desktop UI. When the desktop
          // itself won, the request is already finished and this is a no-op.
          if (!desktopAbort.signal.aborted) {
            desktopAbort.abort(new Error(`approval request settled: ${outcome}`))
          }
          settle(outcome)
        }
        function stopQq(fallback) {
          if (!qqAvailable) return
          cleanupQq()
          // QQ timing out or failing to send must not dismiss a desktop prompt
          // that a person can still answer.
          if (!desktopAvailable) finish(fallback)
        }
        function onAbort() {
          desktopAbort.abort(signal?.reason instanceof Error
            ? signal.reason
            : new Error('approval request was cancelled', { cause: signal?.reason }))
          finish('cancelled')
        }
        function onDesktopOutcome(outcome) {
          if (settled) return
          if (outcome === 'allowed-once' || outcome === 'rejected' || outcome === 'cancelled') {
            finish(outcome)
            return
          }
          desktopAvailable = false
          if (!qqAvailable) finish('unavailable')
        }
        function onDesktopError(error) {
          if (settled) return
          if (signal?.aborted) {
            finish('cancelled')
            return
          }
          report({ lastError: `桌面审批失败：${errorText(error)}` })
          warn(`桌面审批失败：${errorText(error)}`)
          desktopAvailable = false
          if (!qqAvailable) finish('unavailable')
        }
        function qqSendFailed(error) {
          if (settled) return
          report({ lastError: errorText(error) })
          warn(`发送审批到 QQ 失败：${errorText(error)}`)
          stopQq('unavailable')
        }
        const entry = {
          bot,
          openid,
          finish,
          withdraw: () => stopQq('cancelled'),
        }
        pending.set(nonce, entry)
        timer = setTimeout(() => stopQq('unavailable'), timeoutMs)
        timer.unref?.()
        signal?.addEventListener?.('abort', onAbort, { once: true })

        // Continue the waterfall so the normal desktop prompt appears too.
        // Resolve our own promise only after one side decides; an unavailable
        // desktop channel does not pre-empt a still-pending QQ approval.
        let downstream
        try {
          downstream = Promise.resolve(next())
        } catch (error) {
          downstream = Promise.reject(error)
        }
        void downstream.then(onDesktopOutcome, onDesktopError)

        // Do not await the HTTP send before returning `result`: a fast desktop
        // decision must settle the request even if QQ's API is slow.
        report({ outgoingAttempts: status.outgoingAttempts + 1 })
        try {
          const sending = bot.sendMarkdown({ scope: 'c2c', targetId: openid }, buildApprovalText(request), {
            keyboard: buildApprovalKeyboard(nonce),
          })
          void Promise.resolve(sending).then(
            () => report({ outgoingSent: status.outgoingSent + 1 }),
            qqSendFailed,
          )
        } catch (error) {
          qqSendFailed(error)
        }
        return result
      }, { global: true, prepend: true })

      ctx.effect(() => () => {
        disposed = true
        for (const timer of configTimers) clearTimeout(timer)
        for (const activity of activities.values()) clearActivityTimer(activity)
        activities.clear()
        for (const stop of eventStops.splice(0).reverse()) {
          try { stop() } catch { /* Owned event listener was already removed. */ }
        }
        // Only withdraw the QQ sidecar. An already-shown desktop prompt keeps
        // its own answer path across reload/disable and cancels with the tool.
        for (const entry of [...pending.values()]) entry.withdraw()
        for (const restore of restores.reverse()) {
          try { restore() } catch { /* Owned hook was already removed. */ }
        }
        restores = []
        trackedQqSessions.clear()
      })
      readConfig()
      // This optional reader can be unavailable during apply if the config
      // provider activates later in host startup. Re-read on each approval.
      for (const delay of [250, 1000, 3000]) {
        const timer = setTimeout(() => { if (!disposed) readConfig() }, delay)
        timer.unref?.()
        configTimers.push(timer)
      }
      info('QQ approval bridge installed')
      report({ phase: 'ready', approvalHookRegistered: true, completionReportHookRegistered: true })
    }).catch((error) => {
      report({ phase: 'error', lastError: errorText(error) })
      warn(`未启用：无法接入官方 QQ 插件（${errorText(error)}）`)
    })
  } catch (error) {
    report({ phase: 'error', lastError: errorText(error) })
    warn(`未启用：无法加载官方 QQ 插件（${errorText(error)}）`)
    return undefined
  }
}
