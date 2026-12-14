import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assertCwdMatches, parseAllowedRoots, validateSessionCwd } from '../../lib/cwd-guard.js'

test('validateSessionCwd rejects relative, missing, file, outside-root, and symlink-escape paths', () => {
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

  assert.equal(validateSessionCwd(inside, [allowed]), inside)
  assert.throws(() => validateSessionCwd('relative/dir', [allowed]), /absolute cwd/)
  assert.throws(() => validateSessionCwd(join(allowed, 'missing'), [allowed]), /does not exist/)
  assert.throws(() => validateSessionCwd(filePath, [allowed]), /not a directory/)
  assert.throws(() => validateSessionCwd(outside, [allowed]), /outside allowed workspace roots/)
  assert.throws(() => validateSessionCwd(escapeLink, [allowed]), /outside allowed workspace roots/)
})

test('assertCwdMatches enforces canonical cwd equality on resume/load', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-cwd-match-'))
  const dirA = join(base, 'a')
  const dirB = join(base, 'b')
  const linkToA = join(base, 'link-a')
  mkdirSync(dirA)
  mkdirSync(dirB)
  symlinkSync(dirA, linkToA)

  assert.doesNotThrow(() => assertCwdMatches(dirA, linkToA))
  assert.throws(() => assertCwdMatches(dirA, dirB), /session cwd does not match/)
})

test('parseAllowedRoots splits colon-separated roots', () => {
  assert.deepEqual(parseAllowedRoots(undefined), [])
  assert.deepEqual(parseAllowedRoots('/workspace:/tmp/dev'), ['/workspace', '/tmp/dev'])
})

test('bin/dsh-acp-t3 rejects extra args and fails fast when profile is missing', () => {
  const launcher = join(fileURLToPath(new URL('../../bin/dsh-acp-t3', import.meta.url)))
  const extraArg = spawnSync(launcher, ['serve', '--port', '7800'], { encoding: 'utf8' })
  assert.equal(extraArg.status, 2)
  assert.match(extraArg.stderr, /extra arguments are not permitted/)

  const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-empty-home-'))
  const missingProfile = spawnSync(launcher, [], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      DSH_T3_BIN: '/bin/true',
      DSH_T3_DEV_HOME: emptyHome,
    },
  })
  assert.equal(missingProfile.status, 1)
  assert.match(missingProfile.stderr, /pre-installed acp profile missing/)
})
