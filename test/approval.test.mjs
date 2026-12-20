import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  accessOf,
  buildApprovalKeyboard,
  buildApprovalText,
  buildCompletionReport,
  clipText,
  commandOf,
  formatDuration,
  messageText,
  parseOurButtonData,
  splitReport,
  unwrapConfig,
} from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, `.tmp-${process.pid}`)
process.env.DSH_QQ_APPROVAL_STATUS_FILE = path.join(fixture, 'runtime-status.json')
const sdkEntry = path.join(fixture, 'node_modules', '@tencent-connect', 'qqbot-nodejs', 'dist', 'index.js')
const managerEntry = path.join(fixture, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'session', 'session-manager.js')

const fakeSdkSource = [
  'export class FakeQQBot {',
  '  static instances = []',
  '  static failNextSend = false',
  '  originalEmits = []',
  '  sent = []',
  '  acks = []',
  '  constructor(options) { this.options = options; FakeQQBot.instances.push(this) }',
  '  async sendMarkdown(target, content, options) {',
  '    this.sent.push({ target, content, options })',
  '    if (FakeQQBot.failNextSend) { FakeQQBot.failNextSend = false; throw new Error("simulated send failure") }',
  '    return { id: "sent-" + this.sent.length }',
  '  }',
  '  async acknowledgeInteraction(...args) { this.acks.push(args); return {} }',
  '  emit(event, ...args) { this.originalEmits.push([event, ...args]); return "original" }',
  '}',
  'export { FakeQQBot as QQBot }',
].join('\n')

const fakeManagerSource = [
  'export class FakeSessionManager {',
  '  async getOrCreate() { return { sessionId: "qq-session-1" } }',
  '  async rebuildSession() { return { record: { sessionId: "qq-session-2" } } }',
  '}',
  'export { FakeSessionManager as SessionManager }',
].join('\n')

let FakeQQBot
let FakeSessionManager
const originalEmit = () => FakeQQBot.prototype.emit
const originalGetOrCreate = () => FakeSessionManager.prototype.getOrCreate
const originalRebuild = () => FakeSessionManager.prototype.rebuildSession

function setupContext(config, { configEditor = false } = {}) {
  const listeners = []
  const logs = []
  let disposer
  return {
    listeners,
    logs,
    ctx: {
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      get(service) {
        if (service === 'config' && !configEditor) return { resolveConfigByPackage: () => config }
        if (service === 'configEditor' && configEditor) {
          return {
            configuration: () => [{
              entry: { options: { id: 'im-qqbot', name: '@tencent-connect/dsh-qqbot', config } },
              inherited: {},
              override: config,
            }],
          }
        }
        return undefined
      },
      on(event, handler, options) { listeners.push({ event, handler, options }) },
      effect(fn) { disposer = fn() },
    },
    dispose() { disposer?.() },
  }
}

function request(id, overrides = {}) {
  const controller = new AbortController()
  return {
    controller,
    req: {
      agent: {
        id,
        session: {
          snapshotEvents: () => [{
            type: 'tool/call',
            data: { callId: 'call-1', arguments: JSON.stringify({ command: 'Write-Output hello' }) },
          }],
        },
      },
      callId: 'call-1',
      toolName: 'powershell',
      reason: 'run a harmless test command',
      signal: controller.signal,
      ...overrides,
    },
  }
}

async function settleBubbles() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function click(bot, data, fields = {}) {
  const interactionId = fields.id ?? 'event-1'
  // Mirror the real SDK: the context's eventId is the passive-reply event id,
  // while the raw interaction event's own id is what the ACK endpoint takes.
  return bot.emit('interaction', { eventId: `INTERACTION_CREATE:${interactionId}` }, {
    id: interactionId,
    user_openid: fields.user ?? 'allowed-user',
    data: { resolved: { button_data: data } },
    ...fields.extra,
  })
}

test('text and button encoding keep command context and a private nonce', () => {
  const snapshot = {
    type: 'tool/call',
    data: { callId: '9', arguments: JSON.stringify({ command: 'echo ok' }) },
  }
  const req = { callId: '9', toolName: 'shell', reason: 'test', agent: { session: { snapshotEvents: () => [snapshot] } } }
  assert.equal(commandOf(req), 'echo ok')
  assert.equal(commandOf({ ...req, callId: 'other' }), undefined)
  const text = buildApprovalText(req)
  assert.match(text, /执行审批/)
  assert.match(text, /shell/)
  assert.match(text, /echo ok/)
  assert.match(text, /test/)
  const keyboard = buildApprovalKeyboard('nonce-1')
  const [allow, deny] = keyboard.content.rows[0].buttons
  assert.equal(allow.group_id, deny.group_id)
  assert.equal(allow.group_id, 'approval')
  assert.equal(allow.id, 'approval-allow')
  assert.equal(deny.id, 'approval-deny')
  assert.equal(parseOurButtonData(allow.action.data).decision, 'allow')
  assert.equal(parseOurButtonData(allow.action.data).nonce, 'nonce-1')
  assert.equal(parseOurButtonData(deny.action.data).decision, 'deny')
  assert.equal(parseOurButtonData(JSON.stringify({ t: 'approval', d: 'allow', n: 'x' })), null)
  assert.equal(parseOurButtonData('{bad json'), null)
  assert.equal(parseOurButtonData('{"t":"dsh-desktop-approval-v1","d":"other","n":"x"}').decision, null)
})

test('config unwrapping and allowlist safety', () => {
  const raw = { appId: 'a', appSecret: 'b', access: { c2cMode: 'allowlist', c2cAllow: ['u1', '', 3] } }
  assert.equal(unwrapConfig(raw), raw)
  assert.equal(unwrapConfig({ value: raw }), raw)
  assert.equal(unwrapConfig({ toJSON: () => raw }), raw)
  assert.deepEqual(accessOf(raw), { allowlist: true, allow: ['u1'] })
  assert.equal(accessOf({ access: { c2cMode: 'open', c2cAllow: ['u1'] } }).allowlist, false)
  assert.equal(clipText('abcdef', 4), 'abcd…')
})

test('bridge mirrors approvals to desktop and QQ, with either side able to decide', async (t) => {
  await mkdir(path.dirname(sdkEntry), { recursive: true })
  await mkdir(path.dirname(managerEntry), { recursive: true })
  await writeFile(sdkEntry, fakeSdkSource)
  await writeFile(managerEntry, fakeManagerSource)
  const savedProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = fixture
  FakeQQBot = (await import(pathToFileURL(sdkEntry).href)).FakeQQBot
  FakeSessionManager = (await import(pathToFileURL(managerEntry).href)).FakeSessionManager
  const baseEmit = FakeQQBot.prototype.emit
  const baseGetOrCreate = FakeSessionManager.prototype.getOrCreate
  const baseRebuild = FakeSessionManager.prototype.rebuildSession

  const config = { appId: 'test-app', appSecret: 'test-secret', access: { c2cMode: 'allowlist', c2cAllow: ['allowed-user'] } }
  const { ctx, listeners, logs, dispose } = setupContext(config)
  const { apply } = await import('../index.js')
  await apply(ctx, { timeoutMs: 700 })
  const handler = listeners.find((item) => item.event === 'approval/request')?.handler
  if (!handler) assert.fail(`bridge did not install: ${logs.join(' | ')}`)
  assert.equal(typeof handler, 'function')
  const approvalRegistration = listeners.find((item) => item.event === 'approval/request')
  assert.equal(approvalRegistration.options.prepend, true)
  assert.equal(approvalRegistration.options.global, true)
  assert.ok(listeners.some((item) => item.event === 'agent/status' && item.options.global))
  assert.ok(listeners.some((item) => item.event === 'session/event' && item.options.global))

  t.after(async () => {
    dispose()
    if (savedProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = savedProfile
    await rm(fixture, { recursive: true, force: true })
  })

  // The official channel owns sessions opened by the official manager.
  const manager = new FakeSessionManager()
  assert.equal((await manager.getOrCreate()).sessionId, 'qq-session-1')
  assert.equal((await manager.rebuildSession()).record.sessionId, 'qq-session-2')
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return 'native-handler' }
  const qq = await handler(request('qq-session-1').req, next)
  assert.equal(qq, 'native-handler')
  assert.equal(nextCalls, 1)
  assert.equal(FakeQQBot.instances.length, 0)

  // A desktop request is sent as a proactive C2C card, with no network start.
  const first = request('desktop-1')
  const firstDecision = handler(first.req, next)
  await settleBubbles()
  assert.equal(FakeQQBot.instances.length, 1)
  const bot = FakeQQBot.instances[0]
  assert.equal(bot.options.appId, 'test-app')
  assert.equal(bot.options.appSecret, 'test-secret')
  assert.equal(bot.options.transport, 'websocket')
  assert.equal(bot.sent.length, 1)
  assert.deepEqual(bot.sent[0].target, { scope: 'c2c', targetId: 'allowed-user' })
  assert.match(bot.sent[0].content, /Write-Output hello/)
  const firstData = bot.sent[0].options.keyboard.content.rows[0].buttons.map((button) => button.action.data)

  // The official channel's buttons are not consumed and still reach its emit.
  const officialRaw = { id: 'official-1', user_openid: 'allowed-user', data: { resolved: { button_data: JSON.stringify({ t: 'approval', d: 'allow', n: 'native' }) } } }
  assert.equal(await click(bot, JSON.parse(officialRaw.data.resolved.button_data), { id: 'official-1' }), 'original')
  assert.equal(bot.originalEmits.length, 1)
  assert.equal(bot.originalEmits[0][0], 'interaction')

  // Wrong user and group events are acknowledged but never decide the request.
  await click(bot, firstData[0], { user: 'intruder', id: 'wrong-user' })
  await click(bot, firstData[0], { id: 'group-click', extra: { group_openid: 'group-1', group_member_openid: 'allowed-user' } })
  await settleBubbles()
  assert.ok(bot.acks.some((args) => args[0] === 'wrong-user'))
  assert.ok(bot.acks.some((args) => args[0] === 'group-click'))
  let settled = false
  void firstDecision.then(() => { settled = true })
  await settleBubbles()
  assert.equal(settled, false)

  // The allowlisted user's private allow click permits exactly that request.
  await click(bot, firstData[0], { id: 'allow-click' })
  assert.equal(await firstDecision, 'allowed-once')
  assert.ok(bot.acks.some((args) => args[0] === 'allow-click' && args[1] === 0))
  assert.equal(bot.originalEmits.length, 1)
  // Replaying the same click after settlement has no extra effect.
  await click(bot, firstData[0], { id: 'replay-click' })
  await settleBubbles()
  assert.equal(bot.sent.length, 1)

  // Deny maps to the harness's rejected outcome.
  const second = request('desktop-1')
  const secondDecision = handler(second.req, next)
  await settleBubbles()
  assert.equal(bot.sent.length, 2)
  const secondData = bot.sent[1].options.keyboard.content.rows[0].buttons.map((button) => button.action.data)
  await click(bot, secondData[1], { id: 'deny-click' })
  assert.equal(await secondDecision, 'rejected')

  // QQ permits while the desktop prompt is still pending. The desktop gets a
  // linked signal that is withdrawn, while the tool's original signal lives on.
  const qqWin = request('desktop-race-qq')
  let finishDesktopFromQqWin
  let qqWinDesktopSignal
  let qqWinDesktopSettles = 0
  const qqWinDecision = handler(qqWin.req, () => {
    qqWinDesktopSignal = qqWin.req.signal
    return new Promise((resolve) => {
      finishDesktopFromQqWin = (outcome) => { qqWinDesktopSettles += 1; resolve(outcome) }
    })
  })
  await settleBubbles()
  assert.equal(qqWinDesktopSettles, 0)
  assert.notEqual(qqWinDesktopSignal, qqWin.controller.signal)
  assert.equal(qqWinDesktopSignal.aborted, false)
  assert.equal(qqWin.controller.signal.aborted, false)
  const qqWinData = bot.sent.at(-1).options.keyboard.content.rows[0].buttons.map((button) => button.action.data)
  await click(bot, qqWinData[0], { id: 'qq-win-click' })
  assert.equal(await qqWinDecision, 'allowed-once')
  assert.equal(qqWinDesktopSignal.aborted, true)
  assert.equal(qqWin.controller.signal.aborted, false)
  finishDesktopFromQqWin('cancelled')
  await settleBubbles()

  // A desktop decision wins even if nobody ever clicks the QQ card. A late
  // bridge button is acknowledged for QQ UX but cannot mutate the decision or
  // leak into the official QQ bot's own approval handling.
  const desktopWin = request('desktop-race-native')
  let finishDesktopWin
  let desktopWinSignal
  const desktopWinDecision = handler(desktopWin.req, () => {
    desktopWinSignal = desktopWin.req.signal
    return new Promise((resolve) => { finishDesktopWin = resolve })
  })
  await settleBubbles()
  assert.equal(desktopWinSignal.aborted, false)
  assert.equal(desktopWin.controller.signal.aborted, false)
  const desktopWinData = bot.sent.at(-1).options.keyboard.content.rows[0].buttons.map((button) => button.action.data)
  const acksBeforeLateClick = bot.acks.length
  finishDesktopWin('rejected')
  assert.equal(await desktopWinDecision, 'rejected')
  await settleBubbles()
  assert.equal(desktopWin.controller.signal.aborted, false)
  await click(bot, desktopWinData[0], { id: 'late-desktop-click' })
  await settleBubbles()
  assert.equal(await desktopWinDecision, 'rejected')
  assert.equal(bot.acks.length, acksBeforeLateClick + 1)
  assert.equal(bot.acks.at(-1)[0], 'late-desktop-click')
  assert.equal(bot.originalEmits.length, 1)

  // QQ timing out must not dismiss a desktop prompt that is still answerable.
  const slowQq = request('desktop-slow-qq')
  let finishSlowDesktop
  const slowQqDecision = handler(slowQq.req, () => new Promise((resolve) => { finishSlowDesktop = resolve }))
  await settleBubbles()
  let slowSettled = false
  void slowQqDecision.then(() => { slowSettled = true })
  await new Promise((resolve) => setTimeout(resolve, 800))
  await settleBubbles()
  assert.equal(slowQq.req.signal.aborted, false)
  assert.equal(slowSettled, false)
  finishSlowDesktop('allowed-once')
  assert.equal(await slowQqDecision, 'allowed-once')

  // A QQ transport failure is fail-closed there, but desktop can still decide.
  FakeQQBot.failNextSend = true
  const sendFailed = request('desktop-send-failed')
  let finishFailedDesktop
  const sendFailedDecision = handler(sendFailed.req, () => new Promise((resolve) => { finishFailedDesktop = resolve }))
  await settleBubbles()
  let sendFailedSettled = false
  void sendFailedDecision.then(() => { sendFailedSettled = true })
  await settleBubbles()
  assert.equal(sendFailed.req.signal.aborted, false)
  assert.equal(sendFailedSettled, false)
  finishFailedDesktop('rejected')
  assert.equal(await sendFailedDecision, 'rejected')

  // Cancellation from the harness settles as cancelled.
  const third = request('desktop-2')
  const thirdDecision = handler(third.req, next)
  await settleBubbles()
  third.controller.abort()
  assert.equal(await thirdDecision, 'cancelled')
  assert.equal(third.req.signal.aborted, true)

  // The timeout is fail-closed, never an approval.
  const fourth = request('desktop-3')
  assert.equal(await handler(fourth.req, next), 'unavailable')

  // A transport error is fail-closed too.
  FakeQQBot.failNextSend = true
  const fifth = request('desktop-4')
  assert.equal(await handler(fifth.req, next), 'unavailable')

  // Disabling the allowlist hands requests back to the normal answerers.
  config.access.c2cMode = 'open'
  const before = nextCalls
  assert.equal(await handler(request('desktop-5').req, next), 'native-handler')
  assert.equal(nextCalls, before + 1)
  config.access.c2cMode = 'allowlist'

  // Removing the plugin withdraws QQ without cancelling an open desktop
  // prompt, ignores its late buttons and restores both patched SDK classes.
  const sixth = request('desktop-6')
  let finishSixthDesktop
  const sixthDecision = handler(sixth.req, () => new Promise((resolve) => { finishSixthDesktop = resolve }))
  await settleBubbles()
  const sixthData = bot.sent.at(-1).options.keyboard.content.rows[0].buttons.map((button) => button.action.data)
  dispose()
  assert.equal(sixth.req.signal.aborted, false)
  const acksAfterDispose = bot.acks.length
  await click(bot, sixthData[0], { id: 'click-after-dispose' })
  assert.equal(bot.acks.length, acksAfterDispose)
  assert.equal(FakeQQBot.prototype.emit, baseEmit)
  assert.equal(FakeSessionManager.prototype.getOrCreate, baseGetOrCreate)
  assert.equal(FakeSessionManager.prototype.rebuildSession, baseRebuild)
  finishSixthDesktop('allowed-once')
  assert.equal(await sixthDecision, 'allowed-once')
  assert.ok(logs.some((line) => line.includes('installed')))
  assert.ok(logs.some((line) => line.includes('simulated send failure')))

  // Some host compositions do not provide the optional `config` service.
  // The active loader entry read through configEditor is an equivalent source
  // for the allowlist and bot credentials.
  const editorSetup = setupContext(config, { configEditor: true })
  await apply(editorSetup.ctx, { timeoutMs: 700 })
  const editorHandler = editorSetup.listeners.find((item) => item.event === 'approval/request')?.handler
  if (!editorHandler) assert.fail(`fallback bridge did not install: ${editorSetup.logs.join(' | ')}`)
  assert.equal(editorSetup.listeners.find((item) => item.event === 'approval/request').options.global, true)
  const beforeEditor = FakeQQBot.instances.length
  const seventh = request('desktop-editor')
  const seventhDecision = editorHandler(seventh.req, next)
  await settleBubbles()
  assert.equal(FakeQQBot.instances.length, beforeEditor + 1)
  const editorBot = FakeQQBot.instances.at(-1)
  assert.equal(editorBot.options.appId, 'test-app')
  assert.deepEqual(editorBot.sent[0].target, { scope: 'c2c', targetId: 'allowed-user' })
  const editorAllow = editorBot.sent[0].options.keyboard.content.rows[0].buttons[0].action.data
  await click(editorBot, editorAllow, { id: 'editor-allow' })
  assert.equal(await seventhDecision, 'allowed-once')
  editorSetup.dispose()
  assert.equal(FakeQQBot.prototype.emit, baseEmit)
  assert.equal(FakeSessionManager.prototype.getOrCreate, baseGetOrCreate)
  assert.equal(FakeSessionManager.prototype.rebuildSession, baseRebuild)
})

test('completion report extracts visible prose and builds a concise summary', () => {
  const message = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: '不发送的推理' },
      { type: 'text', text: '第一段' },
      { type: 'tool-call', name: 'shell' },
      { type: 'text', text: ' 第二段 ' },
    ],
  }
  assert.equal(messageText(message), '第一段\n第二段')
  assert.equal(messageText({ content: [{ type: 'reasoning', text: 'only thinking' }] }), '')
  assert.equal(messageText(undefined), '')
  assert.equal(formatDuration(0), '0 秒')
  assert.equal(formatDuration(42_400), '42 秒')
  assert.equal(formatDuration(60_000), '1 分钟')
  assert.equal(formatDuration(72_000), '1 分 12 秒')
  assert.equal(formatDuration(3_725_000), '1 小时 2 分')

  const report = buildCompletionReport({
    task: '  修复配置\n并重新测试  ',
    finalText: '  **已完成**\r\n\r\n- 配置正常\r\n- 测试通过  ',
    durationMs: 72_000,
    steps: 2,
    tools: 1,
  })
  assert.match(report, /^✅ \*\*DSH 任务完成\*\*/)
  assert.match(report, /📝 \*\*任务\*\*：修复配置 并重新测试/)
  assert.match(report, /⏱️ 用时 1 分 12 秒 · 2 步 · 1 次工具调用/)
  assert.match(report, /💬 \*\*最终答复\*\*\n\n\*\*已完成\*\*\n\n- 配置正常\n- 测试通过$/)
  assert.doesNotMatch(report, /\r/)

  const silent = buildCompletionReport({ task: '无文字答复', finalText: '   ', durationMs: 0 })
  assert.match(silent, /任务已完成，没有文字答复。/)
  assert.doesNotMatch(silent, / 步|工具调用/)
  const long = buildCompletionReport({ task: 't', finalText: '答'.repeat(12_100), durationMs: 1 })
  assert.match(long, /答复过长，已截断；完整内容请在 DSH 中查看/)
  assert.ok(long.length < 12_100)
})

test('completion reports split safely by lines, code fences, and supplementary characters', () => {
  const limit = 240
  assert.deepEqual(splitReport('短报告', limit), ['短报告'])
  const prose = Array.from({ length: 45 }, (_, i) => `第 ${i + 1} 行：${'内容'.repeat(8)}`).join('\n')
  const pieces = splitReport(prose, limit)
  assert.ok(pieces.length > 1)
  for (const [index, piece] of pieces.entries()) {
    assert.ok(piece.length <= limit)
    assert.match(piece, new RegExp(`—— DSH 报告 ${index + 1}/${pieces.length} ——$`))
  }
  assert.equal(pieces.map((p) => p.replace(/\n\n—— DSH 报告 \d+\/\d+ ——$/, '')).join('\n'), prose)

  // Hard-wrap one enormous line without splitting an emoji surrogate pair.
  const emoji = '😀'.repeat(400)
  const wrapped = splitReport(emoji, limit)
  assert.ok(wrapped.length > 1)
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (const piece of wrapped) {
    assert.ok(piece.length <= limit)
    assert.doesNotMatch(piece, loneSurrogate)
  }
  assert.equal(wrapped.map((p) => p.replace(/\n\n—— DSH 报告 \d+\/\d+ ——$/, '')).join(''), emoji)

  // Every chunk remains valid Markdown when a long code block crosses the limit.
  const codeLines = Array.from({ length: 30 }, (_, i) => `const value${i} = "${'x'.repeat(i === 7 ? 520 : 12)}"`)
  const fenced = ['运行说明：', '```js', ...codeLines, '```', '结束。'].join('\n')
  const codeChunks = splitReport(fenced, limit)
  assert.ok(codeChunks.length > 2)
  let fences = 0
  for (const piece of codeChunks) {
    assert.ok(piece.length <= limit)
    const body = piece.replace(/\n\n—— DSH 报告 \d+\/\d+ ——$/, '')
    const count = (body.match(/^```/gm) ?? []).length
    assert.equal(count % 2, 0, `unbalanced fence in: ${body.slice(0, 50)}`)
    fences += count
  }
  assert.ok(fences >= codeChunks.length)
  const reopened = codeChunks.filter((p) => /^```js\n/.test(p))
  assert.ok(reopened.length > 0, 'code continuation should retain its language')
  const visibleCode = codeChunks
    .map((p) => p.replace(/\n\n—— DSH 报告 \d+\/\d+ ——$/, '').replace(/^```[^\n]*$/gm, ''))
    .join('\n')
    .replace(/\s+/g, '')
  assert.equal(visibleCode, ['运行说明：', ...codeLines, '结束。'].join('').replace(/\s+/g, ''))

  // A pathological delimiter longer than one message still terminates.
  const hugeFence = '`'.repeat(700)
  const odd = splitReport(hugeFence, limit)
  assert.ok(odd.length > 1)
  assert.ok(odd.every((piece) => piece.length <= limit))
  assert.equal(odd.map((p) => p.replace(/\n\n—— DSH 报告 \d+\/\d+ ——$/, '')).join(''), hugeFence)
})

test('completion reports are debounced, isolated from QQ/subagents, and update live diagnostics', async (t) => {
  await mkdir(path.dirname(sdkEntry), { recursive: true })
  await mkdir(path.dirname(managerEntry), { recursive: true })
  await writeFile(sdkEntry, fakeSdkSource)
  await writeFile(managerEntry, fakeManagerSource)
  const savedProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = fixture
  FakeQQBot ??= (await import(pathToFileURL(sdkEntry).href)).FakeQQBot
  FakeSessionManager ??= (await import(pathToFileURL(managerEntry).href)).FakeSessionManager
  FakeQQBot.instances.length = 0
  FakeQQBot.failNextSend = false
  const config = {
    appId: 'report-app',
    appSecret: 'report-secret',
    access: { c2cMode: 'allowlist', c2cAllow: ['allowed-user'] },
  }
  const setup = setupContext(config)
  const { apply } = await import('../index.js')
  const delayMs = 80
  await apply(setup.ctx, { timeoutMs: 700, reportDelayMs: delayMs })
  const emit = (event, ...args) => {
    for (const item of setup.listeners) if (item.event === event) item.handler(...args)
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const statusPath = process.env.DSH_QQ_APPROVAL_STATUS_FILE
  const readStatus = async () => JSON.parse(await readFile(statusPath, 'utf8'))
  const session = { id: 'desktop-report', header: { origin: 'side' }, snapshotEvents: () => [] }
  const agent = { id: 'agent-report', session, status: 'idle' }
  const t0 = Date.now()
  const event = (type, data, time) => emit('session/event', session, { type, data, time })
  let disposed = false
  t.after(async () => {
    if (!disposed) setup.dispose()
    if (savedProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = savedProfile
    await rm(fixture, { recursive: true, force: true })
  })

  // Initial idle and empty running->idle transitions do not report.
  emit('agent/status', { agent, status: 'idle' })
  emit('agent/status', { agent, status: 'running' })
  emit('agent/status', { agent, status: 'idle' })
  await wait(delayMs + 60)
  assert.equal(FakeQQBot.instances.length, 0)
  assert.equal((await readStatus()).completionReportAttempts, 0)

  // First turn: only user prose names the task; reasoning and tool-call blocks stay private.
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  event('turn/start', { turn: 1 }, t0)
  event('user/message', {
    id: 'human-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '  修复配置\n并重新测试  ' }],
  }, t0 + 100)
  event('step/start', { turn: 1, step: 1 }, t0 + 1_000)
  event('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'reasoning', text: '绝不应外发的推理' }, { type: 'text', text: '我先检查一下。' }] },
  }, t0 + 2_000)
  event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'shell', arguments: '{}' }, t0 + 3_000)
  event('step/start', { turn: 1, step: 2 }, t0 + 40_000)
  event('assistant/message', {
    turn: 1,
    step: 2,
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '不要发送的隐藏思考' },
        { type: 'text', text: '  **已完成**\n\n- 配置正常\n- 测试通过  ' },
        { type: 'tool-call', name: 'unused' },
      ],
    },
  }, t0 + 70_000)
  event('turn/end', { turn: 1, reason: { kind: 'completed' } }, t0 + 72_000)
  agent.status = 'idle'
  emit('agent/status', { agent, status: 'idle' })
  await wait(delayMs + 120)
  assert.equal(FakeQQBot.instances.length, 1)
  const bot = FakeQQBot.instances[0]
  assert.equal(bot.sent.length, 1)
  assert.deepEqual(bot.sent[0].target, { scope: 'c2c', targetId: 'allowed-user' })
  assert.equal(bot.sent[0].options, undefined)
  assert.match(bot.sent[0].content, /✅ \*\*DSH 任务完成\*\*/)
  assert.match(bot.sent[0].content, /📝 \*\*任务\*\*：修复配置 并重新测试/)
  assert.match(bot.sent[0].content, /⏱️ 用时 1 分 12 秒 · 2 步 · 1 次工具调用/)
  assert.match(bot.sent[0].content, /\*\*已完成\*\*\n\n- 配置正常\n- 测试通过$/)
  assert.doesNotMatch(bot.sent[0].content, /绝不应外发|不要发送|我先检查/)
  let diagnostics = await readStatus()
  assert.equal(diagnostics.completionReportHookRegistered, true)
  assert.equal(diagnostics.completionReportAttempts, 1)
  assert.equal(diagnostics.completionReportsSent, 1)
  assert.equal(diagnostics.completionReportsFailed, 0)
  assert.equal(diagnostics.lastCompletionError, null)
  assert.equal(typeof diagnostics.lastCompletionReportAt, 'string')
  // Repeated idle events must not send the report again.
  emit('agent/status', { agent, status: 'idle' })
  await wait(delayMs + 60)
  assert.equal(bot.sent.length, 1)

  // Goal continuation reuses the same activity; synthetic prompts do not replace the human task.
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  event('turn/start', { turn: 2 }, t0 + 80_000)
  event('user/message', {
    id: 'goal-1', role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: 'GOAL ROUND CONTINUATION PROMPT' }],
  }, t0 + 80_100)
  event('step/start', { turn: 2, step: 1 }, t0 + 81_000)
  event('assistant/message', {
    turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '目标轮结束后的最终报告' }] },
  }, t0 + 84_000)
  event('turn/end', { turn: 2, reason: { kind: 'completed' } }, t0 + 85_000)
  agent.status = 'idle'
  emit('agent/status', { agent, status: 'idle' })
  await wait(delayMs + 120)
  assert.equal(bot.sent.length, 2)
  assert.match(bot.sent[1].content, /目标轮结束后的最终报告/)
  assert.doesNotMatch(bot.sent[1].content, /GOAL ROUND CONTINUATION|第一轮|我先检查/)
  assert.match(bot.sent[1].content, /📝 \*\*任务\*\*：修复配置 并重新测试/)

  // A quick automatic continuation (idle then running before the debounce expires) cancels the report.
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  event('turn/start', { turn: 3 }, t0 + 90_000)
  event('assistant/message', {
    turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '还没结束的中间答复' }] },
  }, t0 + 90_500)
  event('turn/end', { turn: 3, reason: { kind: 'completed' } }, t0 + 91_000)
  agent.status = 'idle'
  emit('agent/status', { agent, status: 'idle' })
  await wait(15)
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  await wait(delayMs + 80)
  assert.equal(bot.sent.length, 2)
  assert.equal((await readStatus()).completionReportAttempts, 2)

  // Aborted, blocked, and error endings are not announced as completed tasks.
  for (const reason of [{ kind: 'aborted', reason: { kind: 'user' } }, { kind: 'blocked' }, { kind: 'error' }]) {
    agent.status = 'running'
    emit('agent/status', { agent, status: 'running' })
    event('turn/start', { turn: 4 }, t0 + 100_000)
    event('assistant/message', {
      turn: 4, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '不应报告的失败轮' }] },
    }, t0 + 100_500)
    event('turn/end', { turn: 4, reason }, t0 + 101_000)
    agent.status = 'idle'
    emit('agent/status', { agent, status: 'idle' })
    await wait(delayMs + 40)
  }
  assert.equal(bot.sent.length, 2)
  assert.equal((await readStatus()).completionReportAttempts, 2)

  // Subagent traffic stays on its own parent channel.
  const childSession = { id: 'child-report', header: { origin: 'subagent' }, snapshotEvents: () => [] }
  const child = { id: 'child-agent', session: childSession, status: 'running' }
  emit('agent/status', { agent: child, status: 'running' })
  emit('session/event', childSession, { type: 'turn/start', data: { turn: 1 }, time: t0 })
  emit('session/event', childSession, {
    type: 'assistant/message', time: t0 + 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent only' }] } },
  })
  emit('session/event', childSession, { type: 'turn/end', time: t0 + 2, data: { turn: 1, reason: { kind: 'completed' } } })
  child.status = 'idle'
  emit('agent/status', { agent: child, status: 'idle' })
  await wait(delayMs + 60)
  assert.equal(bot.sent.length, 2)

  // A real transport error is contained and exposed in diagnostics without breaking later work.
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  event('turn/start', { turn: 5 }, t0 + 110_000)
  event('step/start', { turn: 5, step: 1 }, t0 + 110_100)
  event('assistant/message', {
    turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '这一条发送失败' }] },
  }, t0 + 110_500)
  event('turn/end', { turn: 5, reason: { kind: 'completed' } }, t0 + 111_000)
  FakeQQBot.failNextSend = true
  agent.status = 'idle'
  emit('agent/status', { agent, status: 'idle' })
  await wait(delayMs + 120)
  diagnostics = await readStatus()
  assert.equal(diagnostics.completionReportAttempts, 3)
  assert.equal(diagnostics.completionReportsSent, 2)
  assert.equal(diagnostics.completionReportsFailed, 1)
  assert.match(diagnostics.lastCompletionError, /simulated send failure/)
  assert.ok(setup.logs.some((line) => line.includes('发送任务完成报告失败')))

  // Disabled allowlist is a privacy kill switch for reports too.
  config.access.c2cMode = 'open'
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  event('turn/start', { turn: 6 }, t0 + 120_000)
  event('assistant/message', {
    turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '白名单关闭时不应发送' }] },
  }, t0 + 120_500)
  event('turn/end', { turn: 6, reason: { kind: 'completed' } }, t0 + 121_000)
  agent.status = 'idle'
  emit('agent/status', { agent, status: 'idle' })
  await wait(delayMs + 120)
  assert.equal((await readStatus()).completionReportAttempts, 3)
  config.access.c2cMode = 'allowlist'

  // Unloading clears a queued report before its debounce fires.
  agent.status = 'running'
  emit('agent/status', { agent, status: 'running' })
  event('turn/start', { turn: 7 }, t0 + 130_000)
  event('assistant/message', {
    turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '卸载后不应发送' }] },
  }, t0 + 130_500)
  event('turn/end', { turn: 7, reason: { kind: 'completed' } }, t0 + 131_000)
  agent.status = 'idle'
  emit('agent/status', { agent, status: 'idle' })
  setup.dispose()
  disposed = true
  await wait(delayMs + 100)
  assert.equal((await readStatus()).completionReportAttempts, 3)
})
