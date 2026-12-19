import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  accessOf,
  buildApprovalKeyboard,
  buildApprovalText,
  clipText,
  commandOf,
  parseOurButtonData,
  unwrapConfig,
} from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, `.tmp-${process.pid}`)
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
  assert.equal(listeners[0].options.prepend, true)
  assert.equal(listeners[0].options.global, true)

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
  assert.equal(listeners[0].options.global, true)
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
