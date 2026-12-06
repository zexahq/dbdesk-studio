import { createHash, timingSafeEqual } from 'node:crypto'
import type { ConnectionProfile, DBConnectionOptions } from '@common/types'
import type { NextFunction, Request, RequestHandler, Response } from 'express'

/**
 * Shared-secret authentication for deployments where Studio runs behind a host
 * application (for example a reverse proxy on a shared server). The host
 * injects the token server-side; browsers never need to see it.
 *
 * Accepted forms:
 *   Authorization: Bearer <token>
 *   X-DBDesk-Token: <token>
 */
export const AUTH_TOKEN_HEADER = 'x-dbdesk-token'

function digest(value: string): Buffer {
  // Hashing first gives equal-length buffers, so timingSafeEqual never throws
  // and the comparison does not leak the token length.
  return createHash('sha256').update(value, 'utf8').digest()
}

function extractToken(req: Request): string | undefined {
  const authorization = req.header('authorization')
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match?.[1]) return match[1].trim()
  }
  const headerToken = req.header(AUTH_TOKEN_HEADER)
  return headerToken ? headerToken.trim() : undefined
}

export function createAuthMiddleware(token: string | undefined): RequestHandler {
  if (!token) {
    return (_req: Request, _res: Response, next: NextFunction) => next()
  }

  const expected = digest(token)

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' && req.path === '/health') {
      next()
      return
    }

    const provided = extractToken(req)
    if (provided && timingSafeEqual(digest(provided), expected)) {
      next()
      return
    }

    res.setHeader('WWW-Authenticate', 'Bearer realm="dbdesk-studio"')
    res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
  }
}

// ---------------------------------------------------------------------------
// Credential redaction
// ---------------------------------------------------------------------------

/**
 * Profile shape returned to API clients. Secrets are removed and replaced by
 * a boolean so the UI can show "password saved" without receiving it.
 */
export type PublicConnectionProfile = ConnectionProfile & {
  hasPassword: boolean
  /** True when the password was not persisted and must be supplied again. */
  passwordRequired?: boolean
}

/** Remove the password component of a URI-style connection string. */
export function stripUriPassword(uri: string): string {
  try {
    const parsed = new URL(uri)
    if (!parsed.password) return uri
    parsed.password = ''
    return parsed.toString()
  } catch {
    return uri
  }
}

function uriHasPassword(uri: unknown): boolean {
  if (typeof uri !== 'string') return false
  try {
    return new URL(uri).password !== ''
  } catch {
    return false
  }
}

/** Remove every secret from connection options (password, URI password). */
export function stripSecrets(options: DBConnectionOptions): DBConnectionOptions {
  const copy = { ...options } as Record<string, unknown>
  delete copy.password
  if (typeof copy.connectionString === 'string') {
    copy.connectionString = stripUriPassword(copy.connectionString)
  }
  return copy as unknown as DBConnectionOptions
}

export function optionsHavePassword(options: DBConnectionOptions): boolean {
  const record = options as unknown as Record<string, unknown>
  return (
    (typeof record.password === 'string' && record.password !== '') ||
    uriHasPassword(record.connectionString)
  )
}

export function redactProfile(
  profile: ConnectionProfile & { passwordRequired?: boolean }
): PublicConnectionProfile {
  const { passwordRequired, ...rest } = profile
  const redacted = {
    ...rest,
    options: stripSecrets(profile.options),
    hasPassword: optionsHavePassword(profile.options)
  } as PublicConnectionProfile
  if (passwordRequired && !redacted.hasPassword) redacted.passwordRequired = true
  return redacted
}

/**
 * Merge client-supplied options with the stored ones when updating a profile.
 * Because responses never include secrets, an empty/missing password (or a
 * connection string whose password was redacted) means "keep the existing one".
 */
export function mergeSecrets(
  incoming: DBConnectionOptions,
  existing: DBConnectionOptions
): DBConnectionOptions {
  const next = { ...incoming } as Record<string, unknown>
  const previous = existing as unknown as Record<string, unknown>

  if ((next.password === undefined || next.password === '') && typeof previous.password === 'string') {
    next.password = previous.password
  }

  if (
    typeof next.connectionString === 'string' &&
    typeof previous.connectionString === 'string' &&
    !uriHasPassword(next.connectionString) &&
    next.connectionString === stripUriPassword(previous.connectionString)
  ) {
    next.connectionString = previous.connectionString
  }

  return next as unknown as DBConnectionOptions
}
