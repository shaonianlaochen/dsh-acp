/**
 * Workspace cwd boundary and symlink validation for ACP sessions.
 * Enforces absolute real directories, allowed-root confinement, and
 * strict canonical cwd equality on session resume/load/list/delete.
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

export function isWithinRoot(target: string, root: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

export function canonicalizePathBestEffort(rawPath: string): string {
  try {
    return realpathSync(rawPath)
  } catch {
    return resolve(rawPath)
  }
}

export function isCwdAllowed(rawCwd: string | undefined, allowedRoots: readonly string[]): boolean {
  if (!rawCwd || !isAbsolute(rawCwd)) return false
  if (allowedRoots.length === 0) return false
  try {
    const realCwd = canonicalExistingDir(rawCwd)
    const canonicalRoots = allowedRoots.map((root) => {
      if (!isAbsolute(root)) throw new Error('non-absolute root')
      return canonicalExistingDir(root)
    })
    return canonicalRoots.some((root) => isWithinRoot(realCwd, root))
  } catch {
    return false
  }
}

export function validateSessionCwd(
  rawCwd: unknown,
  allowedRoots: readonly string[] = [],
  options: { requireAllowedRoots?: boolean } = {},
): string {
  if (typeof rawCwd !== 'string' || rawCwd.length === 0 || !isAbsolute(rawCwd)) {
    throw new RequestError(-32602, 'session requires an absolute cwd')
  }
  if (options.requireAllowedRoots && allowedRoots.length === 0) {
    throw new RequestError(-32603, 'strictStandardAcp requires non-empty allowed workspace roots')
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

export function assertCwdMatches(
  recordedCwd: string | undefined,
  requestedCwd: string,
  options: { requireRecordedCwd?: boolean } = {},
): void {
  if (!recordedCwd) {
    if (options.requireRecordedCwd) {
      throw new RequestError(-32602, 'session has no recorded cwd')
    }
    return
  }
  const canonicalRecorded = canonicalizePathBestEffort(recordedCwd)
  const canonicalRequested = canonicalizePathBestEffort(requestedCwd)
  if (canonicalRecorded !== canonicalRequested) {
    throw new RequestError(-32602, 'session cwd does not match')
  }
}
