import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { apply } from '../index.js'

test('hooks the installed QQ SDK without starting its gateway', async () => {
  const profile = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
  // Never overwrite the running desktop profile's diagnostic file from a probe.
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'dsh-qq-approval-real-'))
  const previousStatusFile = process.env.DSH_QQ_APPROVAL_STATUS_FILE
  process.env.DSH_QQ_APPROVAL_STATUS_FILE = path.join(scratch, 'runtime-status.json')
  const sdk = await import(pathToFileURL(path.join(profile, 'node_modules', '@tencent-connect', 'qqbot-nodejs', 'dist', 'index.js')).href)
  const managerModule = await import(pathToFileURL(path.join(profile, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'session', 'session-manager.js')).href)
  const QQBot = sdk.QQBot
  const SessionManager = managerModule.SessionManager
  assert.equal(typeof QQBot.prototype.emit, 'function')
  assert.equal(typeof SessionManager.prototype.getOrCreate, 'function')
  assert.equal(typeof SessionManager.prototype.rebuildSession, 'function')
  const originalEmit = QQBot.prototype.emit
  const originalGet = SessionManager.prototype.getOrCreate
  const originalRebuild = SessionManager.prototype.rebuildSession
  const listeners = []
  const logs = []
  let disposer
  const ctx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    get(service) {
      if (service !== 'config') return undefined
      return { resolveConfigByPackage: () => ({ appId: 'offline-smoke', appSecret: 'offline-smoke', access: { c2cMode: 'allowlist', c2cAllow: [] } }) }
    },
    on: (event, handler, options) => {
      listeners.push({ event, handler, options })
      return () => {
        const index = listeners.findIndex((listener) => listener.handler === handler)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    effect: (fn) => { disposer = fn() },
  }
  try {
    await apply(ctx)
    assert.ok(logs.some((line) => line.includes('installed')), logs.join('\n'))
    assert.ok(!logs.some((line) => line.includes('未启用')), logs.join('\n'))
    assert.deepEqual(listeners.map((listener) => listener.event).sort(), ['agent/status', 'approval/request', 'session/event'])
    assert.ok(listeners.every((listener) => listener.options?.global === true))
    assert.notEqual(QQBot.prototype.emit, originalEmit)
    disposer()
    // The plugin owns and removes its session/status listeners here. The
    // approval waterfall registration belongs to the host context, which
    // disposes it at the same lifecycle boundary in a real DSH run.
    assert.deepEqual(listeners.map((listener) => listener.event), ['approval/request'])
  } finally {
    listeners.length = 0
    if (QQBot.prototype.emit !== originalEmit) QQBot.prototype.emit = originalEmit
    if (SessionManager.prototype.getOrCreate !== originalGet) SessionManager.prototype.getOrCreate = originalGet
    if (SessionManager.prototype.rebuildSession !== originalRebuild) SessionManager.prototype.rebuildSession = originalRebuild
    if (previousStatusFile === undefined) delete process.env.DSH_QQ_APPROVAL_STATUS_FILE
    else process.env.DSH_QQ_APPROVAL_STATUS_FILE = previousStatusFile
    await rm(scratch, { recursive: true, force: true })
  }
  assert.equal(QQBot.prototype.emit, originalEmit)
  assert.equal(SessionManager.prototype.getOrCreate, originalGet)
  assert.equal(SessionManager.prototype.rebuildSession, originalRebuild)
})
