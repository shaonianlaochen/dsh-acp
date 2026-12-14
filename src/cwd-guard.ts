/**
 * Workspace cwd boundary and symlink validation for ACP sessions.
 * Enforces absolute real directories, optional allowed-root confinement
 * (via DSH_T3_ALLOWED_ROOTS), and strict cwd equality on session resume/load.
 */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import { RequestError } from '@agentclientprotocol/sdk'

export function parseAllowedRoots(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function canonicalExistingDir(dirPath: string): string {
  let real: string
  try {
    real = realpathSync(dirPath)
  } catch {
    throw new RequestError(-32602, `cwd does not exist: ${dirPath}`)
  }
  let stat
  try {
    stat = statSync(real)
  } catch {
    throw new RequestError(-32602, `cwd is not accessible: ${dirPath}`)
  }
  if (!stat.isDirectory()) {
    throw new RequestError(-32602, `cwd is not a directory: ${dirPath}`)
  }
  return real
}

function isWithinRoot(target: string, root: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

export function validateSessionCwd(rawCwd: unknown, allowedRoots: readonly string[] = []): string {
  if (typeof rawCwd !== 'string' || rawCwd.length === 0 || !isAbsolute(rawCwd)) {
    throw new RequestError(-32602, 'session requires an absolute cwd')
  }
  const realCwd = canonicalExistingDir(rawCwd)
  if (allowedRoots.length > 0) {
    const canonicalRoots = allowedRoots.map((root) => {
      if (!isAbsolute(root)) {
        throw new RequestError(-32603, 'allowed workspace root must be absolute')
      }
      return canonicalExistingDir(root)
    })
    if (!canonicalRoots.some((root) => isWithinRoot(realCwd, root))) {
      throw new RequestError(-32602, `cwd is outside allowed workspace roots: ${rawCwd}`)
    }
  }
  return realCwd
}

export function assertCwdMatches(recordedCwd: string | undefined, requestedCwd: string): void {
  if (!recordedCwd) return
  let canonicalRecorded: string
  try {
    canonicalRecorded = realpathSync(recordedCwd)
  } catch {
    canonicalRecorded = resolve(recordedCwd)
  }
  let canonicalRequested: string
  try {
    canonicalRequested = realpathSync(requestedCwd)
  } catch {
    canonicalRequested = resolve(requestedCwd)
  }
  if (canonicalRecorded !== canonicalRequested) {
    throw new RequestError(-32602, 'session cwd does not match')
  }
}
