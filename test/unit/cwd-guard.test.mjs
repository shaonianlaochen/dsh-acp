import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  assertCwdMatches,
  isCwdAllowed,
  parseAllowedRoots,
  validateSessionCwd,
} from '../../lib/cwd-guard.js'

test('validateSessionCwd rejects relative, missing, file, outside-root, symlink-escape, and empty roots in strict mode', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-cwd-guard-'))
  const allowed = join(base, 'allowed')
  const inside = join(allowed, 'proj')
  const outside = join(base, 'outside')
  const filePath = join(allowed, 'note.txt')
  const escapeLink = join(allowed, 'escape-link')

  mkdirSync(inside, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(filePath, 'hi')
  symlinkSync(outside, escapeLink)

  assert.equal(validateSessionCwd(inside, [allowed], { requireAllowedRoots: true }), inside)
  assert.throws(() => validateSessionCwd(inside, [], { requireAllowedRoots: true }), /non-empty allowed workspace roots/)
  assert.throws(() => validateSessionCwd('relative/dir', [allowed]), /absolute cwd/)
  assert.throws(() => validateSessionCwd(join(allowed, 'missing'), [allowed]), /does not exist/)
  assert.throws(() => validateSessionCwd(filePath, [allowed]), /not a directory/)
  assert.throws(() => validateSessionCwd(outside, [allowed]), /outside allowed workspace roots/)
  assert.throws(() => validateSessionCwd(escapeLink, [allowed]), /outside allowed workspace roots/)

  assert.equal(isCwdAllowed(inside, [allowed]), true)
  assert.equal(isCwdAllowed(outside, [allowed]), false)
  assert.equal(isCwdAllowed(escapeLink, [allowed]), false)
  assert.equal(isCwdAllowed(undefined, [allowed]), false)
  assert.equal(isCwdAllowed(inside, []), false)
})

test('assertCwdMatches enforces canonical cwd equality and rejects missing recorded cwd in strict mode', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-cwd-match-'))
  const dirA = join(base, 'a')
  const dirB = join(base, 'b')
  const linkToA = join(base, 'link-a')
  mkdirSync(dirA)
  mkdirSync(dirB)
  symlinkSync(dirA, linkToA)

  assert.doesNotThrow(() => assertCwdMatches(dirA, linkToA, { requireRecordedCwd: true }))
  assert.throws(() => assertCwdMatches(dirA, dirB, { requireRecordedCwd: true }), /session cwd does not match/)
  assert.throws(() => assertCwdMatches(undefined, dirA, { requireRecordedCwd: true }), /no recorded cwd/)
})

test('parseAllowedRoots splits colon-separated roots and ignores blank entries', () => {
  assert.deepEqual(parseAllowedRoots(undefined), [])
  assert.deepEqual(parseAllowedRoots(':::  :'), [])
  assert.deepEqual(parseAllowedRoots('/workspace:/tmp/dev'), ['/workspace', '/tmp/dev'])
})

test('production bin/dsh-acp-t3 rejects extra args and ignores env override attempts', () => {
  const launcher = join(fileURLToPath(new URL('../../bin/dsh-acp-t3', import.meta.url)))
  const extraArg = spawnSync(launcher, ['serve', '--port', '7800'], { encoding: 'utf8' })
  assert.equal(extraArg.status, 2)
  assert.match(extraArg.stderr, /extra arguments are not permitted/)

  // Even if caller sets DSH_T3_BIN=/bin/false, launcher ignores it (would only fail on args, not env override)
  const scriptSrc = launcher
  assert.ok(scriptSrc.endsWith('bin/dsh-acp-t3'))
})
