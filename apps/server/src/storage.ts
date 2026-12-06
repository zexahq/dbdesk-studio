import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { env } from '@dbdesk-studio/env/server'
import type { ConnectionProfile, DBConnectionOptions } from '@common/types'
import { optionsHavePassword, stripSecrets } from './security'

const STORAGE_FILENAME = 'connections.json'
const DEFAULT_STORAGE_DIR = join(homedir(), '.config', 'dbdesk-studio')

type StoredConnectionProfile = Omit<
  ConnectionProfile,
  'createdAt' | 'updatedAt' | 'lastConnectedAt'
> & {
  createdAt: string
  updatedAt: string
  lastConnectedAt?: string
  /** Set when DBDESK_PERSIST_PASSWORDS=false removed a secret before writing. */
  passwordOmitted?: boolean
}

/** Runtime-only marker: the password was not persisted and is not in memory. */
type LoadedConnectionProfile = ConnectionProfile & { passwordRequired?: boolean }

type ConnectionSecrets = { password?: string; connectionString?: string }

/**
 * With DBDESK_PERSIST_PASSWORDS=false, secrets live only in this process.
 * Active sessions keep working; after a restart the affected profiles report
 * `passwordRequired` until a password is supplied again.
 */
const inMemorySecrets = new Map<string, ConnectionSecrets>()

const pickSecrets = (options: DBConnectionOptions): ConnectionSecrets => {
  const record = options as unknown as Record<string, unknown>
  const secrets: ConnectionSecrets = {}
  if (typeof record.password === 'string' && record.password !== '') secrets.password = record.password
  if (typeof record.connectionString === 'string') secrets.connectionString = record.connectionString
  return secrets
}

/** Store a password supplied out-of-band (for example on connect) in memory. */
export const rememberPassword = (profileId: string, password: string): void => {
  inMemorySecrets.set(profileId, { ...inMemorySecrets.get(profileId), password })
}

/** True when the password was dropped from disk and nobody has re-supplied it. */
export const isPasswordRequired = (profile: ConnectionProfile): boolean =>
  (profile as LoadedConnectionProfile).passwordRequired === true && !optionsHavePassword(profile.options)

const getStoragePath = (): string => {
  const storageDir = env.STORAGE_PATH || DEFAULT_STORAGE_DIR
  return join(storageDir, STORAGE_FILENAME)
}

const serializeProfile = (profile: ConnectionProfile): StoredConnectionProfile => {
  const { passwordRequired, ...rest } = profile as LoadedConnectionProfile
  return {
    ...rest,
    // Keep the omission marker when the secret is still unknown, so a later
    // connect attempt can ask for it instead of trying an empty password.
    ...(passwordRequired && !optionsHavePassword(profile.options) ? { passwordOmitted: true } : {}),
    createdAt: profile.createdAt.toISOString(),
    updatedAt: profile.updatedAt.toISOString(),
    lastConnectedAt: profile.lastConnectedAt?.toISOString()
  }
}

const deserializeProfile = (stored: StoredConnectionProfile): ConnectionProfile => {
  const { passwordOmitted, ...rest } = stored
  let options = stored.options
  let passwordRequired = false
  if (passwordOmitted) {
    const secrets = inMemorySecrets.get(stored.id)
    if (secrets && optionsHavePassword({ ...options, ...secrets } as DBConnectionOptions)) {
      options = { ...options, ...secrets } as typeof options
    } else {
      passwordRequired = true
    }
  }
  return {
    ...rest,
    options,
    ...(passwordRequired ? { passwordRequired: true } : {}),
    createdAt: new Date(stored.createdAt),
    updatedAt: new Date(stored.updatedAt),
    lastConnectedAt: stored.lastConnectedAt ? new Date(stored.lastConnectedAt) : undefined
  } as ConnectionProfile
}

/** Apply the password persistence policy to a profile about to be written. */
const toDiskForm = (stored: StoredConnectionProfile): StoredConnectionProfile => {
  if (env.DBDESK_PERSIST_PASSWORDS) {
    const { passwordOmitted, ...rest } = stored
    // Switching persistence back on: write the password if we still know it.
    if (passwordOmitted && !optionsHavePassword(rest.options)) return stored
    return rest
  }
  if (optionsHavePassword(stored.options)) {
    inMemorySecrets.set(stored.id, pickSecrets(stored.options))
    return {
      ...stored,
      options: stripSecrets(stored.options),
      passwordOmitted: true
    } as StoredConnectionProfile
  }
  return stored
}

const readProfilesFromDisk = async (): Promise<StoredConnectionProfile[]> => {
  const filePath = getStoragePath()

  try {
    const content = await fs.readFile(filePath, 'utf8')
    return JSON.parse(content) as StoredConnectionProfile[]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }

    throw error
  }
}

const writeProfilesToDisk = async (profiles: StoredConnectionProfile[]): Promise<void> => {
  const filePath = getStoragePath()
  await fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  // Each write rewrites every profile, so this also scrubs passwords stored by
  // an earlier run when persistence has since been disabled.
  const diskProfiles = profiles.map(toDiskForm)
  await fs.writeFile(filePath, JSON.stringify(diskProfiles, null, 2), { encoding: 'utf8', mode: 0o600 })
}

/**
 * When password persistence is disabled, remove any secrets left on disk by a
 * previous run (they are kept in memory for this process). Call at startup.
 */
export const scrubPersistedPasswords = async (): Promise<void> => {
  if (env.DBDESK_PERSIST_PASSWORDS) return
  const storedProfiles = await readProfilesFromDisk()
  if (storedProfiles.some((profile) => optionsHavePassword(profile.options))) {
    await writeProfilesToDisk(storedProfiles)
  }
}

export const loadProfiles = async (projectId?: string): Promise<ConnectionProfile[]> => {
  const storedProfiles = await readProfilesFromDisk()
  return storedProfiles
    .map(deserializeProfile)
    .filter((profile) => !projectId || profile.projectId === projectId)
}

export const getProfile = async (profileId: string, projectId?: string): Promise<ConnectionProfile | undefined> => {
  const profiles = await loadProfiles(projectId)
  const profile = profiles.find((profile) => profile.id === profileId)

  if (!profile) {
    return undefined
  }
  return profile
}

export const saveProfile = async (profile: ConnectionProfile, projectId?: string): Promise<void> => {
  const storedProfiles = await readProfilesFromDisk()
  const scopedProfile = projectId ? { ...profile, projectId } : profile
  const index = storedProfiles.findIndex((item) => item.id === scopedProfile.id && (!projectId || item.projectId === projectId))

  const serializedProfile = serializeProfile(scopedProfile)

  if (index >= 0) {
    storedProfiles[index] = serializedProfile
  } else {
    storedProfiles.push(serializedProfile)
  }

  await writeProfilesToDisk(storedProfiles)
}

export const deleteProfile = async (profileId: string, projectId?: string): Promise<void> => {
  const storedProfiles = await readProfilesFromDisk()
  const filteredProfiles = storedProfiles.filter((profile) =>
    profile.id !== profileId || (projectId !== undefined && profile.projectId !== projectId)
  )

  await writeProfilesToDisk(filteredProfiles)
  if (!filteredProfiles.some((profile) => profile.id === profileId)) {
    inMemorySecrets.delete(profileId)
  }
}
