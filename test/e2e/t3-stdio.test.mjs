/**
 * Stage 2B E2E test for T3 Code stdio integration:
 *  - Verifies real ACP v2 -> v1 version negotiation (no faked version/capabilities)
 *  - Verifies strictStandardAcp (no _meta['dsh/extensions'], vendor RPCs return -32601)
 *  - Verifies bin/dsh-acp-t3 env isolation (parent canary secrets stripped, isolated HOME/DSH_HOME)
 *  - Verifies cwd boundary & symlink-escape rejection on session/new
 *  - Verifies model & reasoning_effort configOptions switching
 *  - Verifies tool permission prompt (no allow-always offered, reject-once & allow-once)
 *  - Verifies session/cancel & subsequent turn recovery
 *  - Verifies cross-cwd session/load rejection and matching-cwd session/load history replay
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, symlinkSync, readFileSync, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const dshBin = process.env.DSH_T3_BIN ?? '/home/t3/.local/dsh-dev/node_modules/.bin/dsh'
const launcher = join(repoRoot, 'bin', 'dsh-acp-t3')
const overlay = join(repoRoot, 'test', 'e2e', 't3-mock.overlay.yml')

const PASS = (msg) => process.stdout.write(`  ok - ${msg}\n`)

const tmp = mkdtempSync(join(tmpdir(), 'dsh-t3-e2e-'))
const devHome = join(tmp, 'dsh-dev-home')
const allowedRoot = join(tmp, 'allowed')
const projectA = join(allowedRoot, 'proj-a')
const projectB = join(allowedRoot, 'proj-b')
const outsideDir = join(tmp, 'outside')
const symlinkEscape = join(allowedRoot, 'escape-link')

mkdirSync(devHome, { recursive: true, mode: 0o700 })
mkdirSync(projectA, { recursive: true })
mkdirSync(projectB, { recursive: true })
mkdirSync(outsideDir, { recursive: true })
symlinkSync(outsideDir, symlinkEscape)

// 1. Pre-install acp profile offline into isolated devHome
const install = spawnSync(dshBin, ['plugin', '--profile', 'acp', 'add', repoRoot], {
  encoding: 'utf8',
  env: { ...process.env, HOME: devHome, DSH_HOME: devHome },
  timeout: 240_000,
})
assert.equal(install.status, 0, `dsh plugin add failed:\n${install.stdout}\n${install.stderr}`)
PASS('offline profile install into isolated DEV_HOME')

function startLauncher(extraEnv = {}) {
  const stderrPath = join(tmp, `stderr-${Date.now()}-${Math.random().toString(16).slice(2)}.log`)
  const stderrFd = openSync(stderrPath, 'a')
  const child = spawn(launcher, [], {
    cwd: projectA,
    env: {
      PATH: process.env.PATH,
      HOME: '/should-not-leak',
      OPENAI_API_KEY: 'CANARY_OPENAI_SECRET',
      ANTHROPIC_API_KEY: 'CANARY_ANTHROPIC_SECRET',
      GH_TOKEN: 'CANARY_GH_TOKEN',
      DSH_T3_BIN: dshBin,
      DSH_T3_DEV_HOME: devHome,
      DSH_T3_PATCH: overlay,
      DSH_T3_ALLOWED_ROOTS: allowedRoot,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', stderrFd],
  })

  let nextId = 1
  const pending = new Map()
  const notifications = []
  const permissionRequests = []
  let permissionDecision = 'allow-once'

  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim() === '') continue
      const msg = JSON.parse(line) // throws if stdout is ever polluted with non-JSON
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        permissionRequests.push(msg.params)
        const optIds = (msg.params.options ?? []).map((o) => o.optionId)
        assert.ok(!optIds.includes('allow-always'), `allow-always must not be offered: ${optIds}`)
        assert.ok(!optIds.includes('reject-always'), `reject-always must not be offered: ${optIds}`)
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { outcome: { outcome: 'selected', optionId: permissionDecision } },
          })}\n`,
        )
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error !== undefined) {
          const err = new Error(`JSON-RPC ${msg.error.code}: ${msg.error.message}`)
          err.code = msg.error.code
          reject(err)
        } else {
          resolve(msg.result)
        }
      } else if (msg.method !== undefined) {
        notifications.push(msg)
      }
    }
  })

  const send = (method, params, timeoutMs = 45_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`timeout after ${timeoutMs}ms waiting for ${method}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  return {
    child,
    stderrPath,
    send,
    notify,
    notifications,
    permissionRequests,
    setPermissionDecision: (d) => { permissionDecision = d },
    close: async () => {
      child.stdin.end()
      await new Promise((resolve) => child.once('exit', resolve))
    },
  }
}

// 2. Session 1: protocolVersion 2 negotiation, strictStandardAcp, cwd boundary, prompt, permissions, cancel
const c1 = startLauncher()
try {
  // Real T3-style initialize with protocolVersion: 2
  const init2 = await c1.send('initialize', {
    protocolVersion: 2,
    clientCapabilities: {},
    clientInfo: { name: 't3-stage2b-test', version: '0.1.0' },
  }, 60_000)
  assert.equal(init2.protocolVersion, 1, 'server must honestly negotiate its real protocolVersion (1)')
  assert.equal(init2.agentInfo.name, 'dsh-t3')
  assert.equal(init2.agentCapabilities._meta, undefined, 'strictStandardAcp must omit _meta vendor advertisement')
  PASS(`real ACP initialize(v2 -> negotiated v${init2.protocolVersion}) + strictStandardAcp`)

  // Vendor method must be disabled (-32601)
  await assert.rejects(() => c1.send('dsh/sessions/list', {}), (err) => err.code === -32601)
  PASS('dsh/* vendor methods disabled (-32601)')

  // CWD boundary & symlink escape checks
  await assert.rejects(() => c1.send('session/new', { cwd: outsideDir, mcpServers: [] }), /outside allowed workspace roots/)
  await assert.rejects(() => c1.send('session/new', { cwd: symlinkEscape, mcpServers: [] }), /outside allowed workspace roots/)
  PASS('cwd outside-root and symlink-escape rejected (-32602)')

  // Create valid session inside allowedRoot
  const created = await c1.send('session/new', { cwd: projectA, mcpServers: [] })
  const sessionId = created.sessionId
  assert.ok(sessionId)
  const modelOpt = created.configOptions.find((o) => o.id === 'model')
  assert.ok(modelOpt && modelOpt.currentValue === 'mock/mock-1')
  PASS(`session/new created (${sessionId}) with model=${modelOpt.currentValue}`)

  // Model + reasoning_effort switching
  const switched = await c1.send('session/set_config_option', {
    sessionId,
    configId: 'model',
    value: 'mock/mock-2',
  })
  assert.ok(switched.configOptions.some((o) => o.id === 'reasoning_effort'))
  await c1.send('session/set_config_option', {
    sessionId,
    configId: 'reasoning_effort',
    value: 'high',
  })
  PASS('model switch (mock/mock-2) + reasoning_effort switch (high)')

  // Streaming text turn
  const t1 = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'hello-t3-stage2b' }],
  })
  assert.equal(t1.stopReason, 'end_turn')
  const t1Chunks = c1.notifications
    .filter((n) => n.method === 'session/update' && n.params.sessionId === sessionId)
    .map((n) => n.params.update)
  assert.ok(t1Chunks.some((u) => u.sessionUpdate === 'agent_message_chunk'))
  PASS('streaming prompt turn completed (end_turn)')

  // Tool permission: reject-once then allow-once (and verify allow-always is NOT offered)
  c1.setPermissionDecision('reject-once')
  const tReject = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'CALL_ESCALATED_TOOL please' }],
  })
  assert.ok(c1.permissionRequests.length >= 1, 'permission prompt must fire for escalated tool call')
  assert.equal(tReject.stopReason, 'end_turn')
  PASS('tool permission reject-once verified (no allow-always offered)')

  const prevPermCount = c1.permissionRequests.length
  c1.setPermissionDecision('allow-once')
  const tAllow = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'CALL_ESCALATED_TOOL please' }],
  })
  assert.ok(c1.permissionRequests.length > prevPermCount, 'second escalated tool call must prompt again (no sticky allow-always)')
  assert.equal(tAllow.stopReason, 'end_turn')
  PASS('tool permission allow-once verified')

  // Verify parent canary secrets did NOT enter the child process environment via /proc/<pid>/environ
  const childEnviron = readFileSync(`/proc/${c1.child.pid}/environ`, 'utf8')
  assert.ok(!childEnviron.includes('CANARY_OPENAI_SECRET'), 'OPENAI_API_KEY leaked into dsh!')
  assert.ok(!childEnviron.includes('CANARY_ANTHROPIC_SECRET'), 'ANTHROPIC_API_KEY leaked into dsh!')
  assert.ok(!childEnviron.includes('CANARY_GH_TOKEN'), 'GH_TOKEN leaked into dsh!')
  assert.ok(childEnviron.includes(`HOME=${devHome}`), 'isolated HOME not applied!')
  assert.ok(childEnviron.includes(`DSH_HOME=${devHome}`), 'isolated DSH_HOME not applied!')
  PASS('parent canary secrets stripped & isolated HOME/DSH_HOME verified in /proc/<pid>/environ')

  // Deterministic session/cancel using mock-llm SLOW trigger + post-cancel recovery
  const cancelPrompt = c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'SLOW cancel-me' }],
  })
  await new Promise((r) => setTimeout(r, 400))
  c1.notify('session/cancel', { sessionId })
  const cancelRes = await cancelPrompt
  assert.equal(cancelRes.stopReason, 'cancelled', `expected cancelled, got ${cancelRes.stopReason}`)
  const afterCancel = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'post-cancel-turn' }],
  })
  assert.equal(afterCancel.stopReason, 'end_turn')
  PASS('deterministic session/cancel (cancelled) + post-cancel turn succeeded')

  await c1.send('session/close', { sessionId })
  await c1.close()

  // 3. Process 2: fresh process, test protocolVersion: 1, cross-cwd rejection, and session/load history replay
  const c2 = startLauncher()
  try {
    const init1 = await c2.send('initialize', { protocolVersion: 1, clientCapabilities: {} }, 60_000)
    assert.equal(init1.protocolVersion, 1)
    PASS('second process initialize(v1 -> v1) succeeded')

    await assert.rejects(
      () => c2.send('session/load', { sessionId, cwd: projectB, mcpServers: [] }),
      /session cwd does not match/,
    )
    PASS('cross-cwd session/load rejected (-32602)')

    const loaded = await c2.send('session/load', { sessionId, cwd: projectA, mcpServers: [] })
    assert.ok(loaded.configOptions.length > 0)
    const replayed = c2.notifications
      .filter((n) => n.method === 'session/update' && n.params.sessionId === sessionId)
      .map((n) => n.params.update)
    const replayedUsers = replayed.filter((u) => u.sessionUpdate === 'user_message_chunk')
    const replayedAgents = replayed.filter((u) => u.sessionUpdate === 'agent_message_chunk')
    assert.ok(replayedUsers.length >= 1, 'session/load must replay user_message_chunk')
    assert.ok(replayedAgents.length >= 1, 'session/load must replay agent_message_chunk')
    PASS(`session/load replayed history (${replayedUsers.length} user, ${replayedAgents.length} agent chunks)`)

    await c2.send('session/close', { sessionId })
    await c2.close()
  } catch (err) {
    if (existsSync(c2.stderrPath)) process.stderr.write(readFileSync(c2.stderrPath, 'utf8').slice(-3000))
    throw err
  }
} catch (err) {
  if (existsSync(c1.stderrPath)) process.stderr.write(readFileSync(c1.stderrPath, 'utf8').slice(-3000))
  throw err
}

process.stdout.write('ALL STAGE 2B T3-STDIO E2E CHECKS PASSED\n')
