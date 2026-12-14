/**
 * Stage 2B E2E test for T3 Code stdio integration:
 *  - Verifies real ACP v2 -> v1 and v1 -> v1 negotiation (no faked version/capabilities)
 *  - Verifies strictStandardAcp (no _meta['dsh/extensions'], vendor RPCs return -32601)
 *  - Verifies duplicate/unknown JSON-RPC response IDs are rejected
 *  - Verifies env isolation (parent canary secrets stripped, isolated HOME/DSH_HOME)
 *  - Verifies cwd boundary & symlink-escape rejection on session/new, session/list, session/delete
 *  - Verifies model & reasoning_effort configOptions switching
 *  - Verifies tool permission prompt (no allow-always offered, reject-once skips tool execution,
 *    allow-once executes tool)
 *  - Verifies deterministic session/cancel on first streaming chunk + post-cancel recovery
 *  - Verifies cross-cwd session/load rejection with ZERO side effects and matching-cwd session/load
 *    history replay (unique messageIds, ordered content)
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, symlinkSync, readFileSync, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const dshBin = process.env.DSH_T3_BIN ?? '/home/t3/.local/dsh-dev/node_modules/.bin/dsh'
const testLauncher = join(repoRoot, 'test', 'e2e', 'dsh-acp-t3-test-launcher.sh')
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

// 1. Pre-install acp profile into isolated devHome
const install = spawnSync(dshBin, ['plugin', '--profile', 'acp', 'add', repoRoot], {
  encoding: 'utf8',
  env: { ...process.env, HOME: devHome, DSH_HOME: devHome },
  timeout: 240_000,
})
assert.equal(install.status, 0, `dsh plugin add failed:\n${install.stdout}\n${install.stderr}`)
PASS('isolated DEV_HOME profile pre-install succeeded')

function startLauncher(allowedRootsOverride = allowedRoot) {
  const stderrPath = join(tmp, `stderr-${Date.now()}-${Math.random().toString(16).slice(2)}.log`)
  const stderrFd = openSync(stderrPath, 'a')
  const child = spawn(testLauncher, [], {
    cwd: projectA,
    env: {
      PATH: process.env.PATH,
      HOME: '/should-not-leak',
      OPENAI_API_KEY: 'CANARY_OPENAI_SECRET',
      ANTHROPIC_API_KEY: 'CANARY_ANTHROPIC_SECRET',
      GH_TOKEN: 'CANARY_GH_TOKEN',
      DSH_TEST_BIN: dshBin,
      DSH_TEST_DEV_HOME: devHome,
      DSH_TEST_PATCH: overlay,
      DSH_TEST_ALLOWED_ROOTS: allowedRootsOverride,
    },
    stdio: ['pipe', 'pipe', stderrFd],
  })

  let nextId = 1
  const pending = new Map()
  const completedIds = new Set()
  const notifications = []
  const permissionRequests = []
  let permissionDecision = 'allow-once'
  let onSessionUpdate = null

  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim() === '') continue
      const msg = JSON.parse(line) // throws on any non-JSON stdout pollution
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
      } else if (msg.id !== undefined) {
        assert.ok(!completedIds.has(msg.id), `duplicate JSON-RPC response for id=${msg.id}`)
        assert.ok(pending.has(msg.id), `unexpected JSON-RPC response for unknown id=${msg.id}`)
        completedIds.add(msg.id)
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
        if (msg.method === 'session/update' && onSessionUpdate) {
          onSessionUpdate(msg.params)
        }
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
    setOnSessionUpdate: (fn) => { onSessionUpdate = fn },
    close: async () => {
      child.stdin.end()
      await new Promise((resolve) => child.once('exit', resolve))
    },
  }
}

// Seed an outside-root persisted session first (with temporary wider root) so we can verify
// session/list and session/delete refuse to expose or delete it under restricted allowedRoot!
let outsideSessionId
const seeder = startLauncher(`${allowedRoot}:${outsideDir}`)
try {
  await seeder.send('initialize', { protocolVersion: 1, clientCapabilities: {} }, 60_000)
  const createdOut = await seeder.send('session/new', { cwd: outsideDir, mcpServers: [] })
  outsideSessionId = createdOut.sessionId
  await seeder.send('session/prompt', {
    sessionId: outsideSessionId,
    prompt: [{ type: 'text', text: 'seed-outside-session' }],
  })
  await seeder.send('session/close', { sessionId: outsideSessionId })
  await seeder.close()
} catch (err) {
  if (existsSync(seeder.stderrPath)) process.stderr.write(readFileSync(seeder.stderrPath, 'utf8').slice(-3000))
  throw err
}

// 2. Main process under restricted allowedRoot
const c1 = startLauncher(allowedRoot)
try {
  const init2 = await c1.send('initialize', {
    protocolVersion: 2,
    clientCapabilities: {},
    clientInfo: { name: 't3-stage2b-test', version: '0.1.0' },
  }, 60_000)
  assert.equal(init2.protocolVersion, 1, 'server must honestly negotiate its real protocolVersion (1)')
  assert.equal(init2.agentInfo.name, 'dsh-t3')
  assert.equal(init2.agentCapabilities._meta, undefined, 'strictStandardAcp must omit _meta vendor advertisement')
  PASS(`real ACP initialize(v2 -> negotiated v${init2.protocolVersion}) + strictStandardAcp`)

  await assert.rejects(() => c1.send('dsh/sessions/list', {}), (err) => err.code === -32601)
  PASS('dsh/* vendor methods disabled (-32601)')

  // CWD boundary on session/new, session/list, session/delete
  await assert.rejects(() => c1.send('session/new', { cwd: outsideDir, mcpServers: [] }), /outside allowed workspace roots/)
  await assert.rejects(() => c1.send('session/new', { cwd: symlinkEscape, mcpServers: [] }), /outside allowed workspace roots/)
  const listed = await c1.send('session/list', {})
  assert.ok(!listed.sessions.some((s) => s.sessionId === outsideSessionId), 'outside-root session must not appear in session/list')
  await assert.rejects(() => c1.send('session/delete', { sessionId: outsideSessionId }), /outside allowed workspace roots/)
  PASS('cwd boundary enforced on session/new, session/list, and session/delete (-32602)')

  // Create valid session inside allowedRoot
  const created = await c1.send('session/new', { cwd: projectA, mcpServers: [] })
  const sessionId = created.sessionId
  assert.ok(sessionId)
  const modelOpt = created.configOptions.find((o) => o.id === 'model')
  assert.equal(modelOpt.currentValue, 'mock/mock-1')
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
  PASS('streaming prompt turn completed (end_turn)')

  // Tool permission: reject-once must NOT execute tool; allow-once MUST execute tool
  const beforeRejectLen = c1.notifications.length
  c1.setPermissionDecision('reject-once')
  const tReject = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'CALL_ESCALATED_TOOL please' }],
  })
  assert.ok(c1.permissionRequests.length >= 1)
  assert.equal(tReject.stopReason, 'end_turn')
  const rejectText = c1.notifications
    .slice(beforeRejectLen)
    .filter((n) => n.method === 'session/update' && n.params.update?.sessionUpdate === 'agent_message_chunk')
    .map((n) => n.params.update.content?.text ?? '')
    .join('')
  assert.ok(!rejectText.includes('acp-escalated-ok'), `rejected tool must not execute, got: ${rejectText}`)
  PASS('tool permission reject-once prevented tool execution (no allow-always offered)')

  const beforeAllowLen = c1.notifications.length
  const prevPermCount = c1.permissionRequests.length
  c1.setPermissionDecision('allow-once')
  const tAllow = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'CALL_ESCALATED_TOOL please' }],
  })
  assert.ok(c1.permissionRequests.length > prevPermCount)
  assert.equal(tAllow.stopReason, 'end_turn')
  const allowText = c1.notifications
    .slice(beforeAllowLen)
    .filter((n) => n.method === 'session/update' && n.params.update?.sessionUpdate === 'agent_message_chunk')
    .map((n) => n.params.update.content?.text ?? '')
    .join('')
  assert.ok(allowText.includes('acp-escalated-ok'), `allowed tool must execute and output acp-escalated-ok, got: ${allowText}`)
  PASS('tool permission allow-once executed tool (acp-escalated-ok observed)')

  // Verify parent canary secrets did NOT enter the child process environment via /proc/<pid>/environ
  const childEnviron = readFileSync(`/proc/${c1.child.pid}/environ`, 'utf8')
  assert.ok(!childEnviron.includes('CANARY_OPENAI_SECRET'))
  assert.ok(!childEnviron.includes('CANARY_ANTHROPIC_SECRET'))
  assert.ok(!childEnviron.includes('CANARY_GH_TOKEN'))
  assert.ok(childEnviron.includes(`HOME=${devHome}`))
  assert.ok(childEnviron.includes(`DSH_HOME=${devHome}`))
  PASS('parent canary secrets stripped & isolated HOME/DSH_HOME verified in /proc/<pid>/environ')

  // Deterministic session/cancel triggered upon observing first streaming chunk
  let sentCancel = false
  c1.setOnSessionUpdate((params) => {
    if (!sentCancel && params.sessionId === sessionId && params.update?.sessionUpdate === 'agent_message_chunk') {
      sentCancel = true
      c1.notify('session/cancel', { sessionId })
    }
  })
  const cancelRes = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'SLOW cancel-me' }],
  })
  c1.setOnSessionUpdate(null)
  assert.equal(sentCancel, true, 'cancel must have been triggered on first streaming chunk')
  assert.equal(cancelRes.stopReason, 'cancelled')
  const afterCancel = await c1.send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'post-cancel-turn' }],
  })
  assert.equal(afterCancel.stopReason, 'end_turn')
  PASS('deterministic session/cancel on first chunk (cancelled) + post-cancel turn succeeded')

  await c1.send('session/close', { sessionId })
  await c1.close()

  // 3. Process 2: v1 negotiation, cross-cwd load rejection with ZERO side effects, and deduplicated replay
  const c2 = startLauncher(allowedRoot)
  try {
    const init1 = await c2.send('initialize', { protocolVersion: 1, clientCapabilities: {} }, 60_000)
    assert.equal(init1.protocolVersion, 1)
    PASS('second process initialize(v1 -> v1) succeeded')

    const notifCountBeforeBadLoad = c2.notifications.length
    await assert.rejects(
      () => c2.send('session/load', { sessionId, cwd: projectB, mcpServers: [] }),
      /session cwd does not match/,
    )
    assert.equal(c2.notifications.length, notifCountBeforeBadLoad, 'rejected cross-cwd load must emit zero notifications')
    // Confirm session was NOT registered in table (session/close must still say unknown session)
    await assert.rejects(() => c2.send('session/close', { sessionId }), /unknown session/)
    PASS('cross-cwd session/load rejected before resume with zero side effects')

    const loaded = await c2.send('session/load', { sessionId, cwd: projectA, mcpServers: [] })
    assert.ok(loaded.configOptions.length > 0)
    const replayed = c2.notifications
      .filter((n) => n.method === 'session/update' && n.params.sessionId === sessionId)
      .map((n) => n.params.update)
    const msgUpdates = replayed.filter((u) => u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk')
    const msgIds = msgUpdates.map((u) => u.messageId)
    assert.equal(new Set(msgIds).size, msgIds.length, 'replayed messageIds must be unique (no duplicates)')
    const fullReplayText = msgUpdates.map((u) => u.content?.text ?? '').join('\n')
    assert.ok(fullReplayText.includes('hello-t3-stage2b'), 'replay missing turn 1 user prompt')
    assert.ok(fullReplayText.includes('post-cancel-turn'), 'replay missing post-cancel user prompt')
    assert.ok(
      fullReplayText.indexOf('hello-t3-stage2b') < fullReplayText.indexOf('post-cancel-turn'),
      'replay order must preserve chronological turn order',
    )
    PASS(`session/load replayed ordered unique history (${msgIds.length} unique message chunks)`)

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
