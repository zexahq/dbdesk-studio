import type {
  ColumnDefinition,
  ConnectionProfile,
  DashboardConfig,
  DatabaseType,
  DBConnectionOptions,
  DeleteTableRowsOptions,
  ExportTableOptions,
  RunQueryOptions,
  QueryResultRow,
  TableDataOptions,
  TableFilterCondition,
  TableSortRule,
  UpdateTableCellOptions
} from '@common/types'
import cors from 'cors'
import express, { type Application, type NextFunction, type Request, type Response } from 'express'
import { adapterRegistry, listRegisteredAdapters } from './adapters'
import { env } from '@dbdesk-studio/env/server'
import { ConnectionManager, connectionManager } from './connectionManager'
import {
  deleteDashboard,
  exportDashboards,
  getDashboard,
  loadDashboards,
  saveDashboard
} from './dashboard-storage'
import { deleteQuery, loadQueries, saveQuery, updateQuery } from './saved-queries-storage'
import {
  deleteProfile,
  getProfile,
  isPasswordRequired,
  loadProfiles,
  saveProfile,
  scrubPersistedPasswords
} from './storage'
import { createAuthMiddleware, mergeSecrets, redactProfile } from './security'
import { getProjectId } from './project-scope'
import { translatePsqlMetaCommand } from './lib/psql-meta'
import { BaseAppError, ValidationError } from './utils/errors'
import { getRouteParam, validateConnectionUri } from './utils/validation'
import { deleteWorkspace, loadWorkspace, saveWorkspace } from './workspace-storage'

function generateUUID(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/**
 * Raised when DBDESK_PERSIST_PASSWORDS=false dropped a profile's password (for
 * example after a server restart). Clients should ask for the password and
 * retry `POST /api/connections/:id/connect` with `{ "password": "..." }`.
 */
class PasswordRequiredError extends BaseAppError {
  readonly status = 409
  readonly code = 'PASSWORD_REQUIRED'
  constructor() {
    super(
      'Password required: this connection\'s password is not stored on the server. Provide the password and connect again.'
    )
  }
}

async function connectProfile(profile: ConnectionProfile, projectId?: string): Promise<void> {
  if (isPasswordRequired(profile) && !connectionManager.isConnected(profile.id)) {
    throw new PasswordRequiredError()
  }
  await connectionManager.createConnection(profile.id, profile.type, profile.options)
  profile.lastConnectedAt = new Date()
  await saveProfile(profile, projectId)
}

const app: Application = express()

// Get port from environment or default to 6789
const PORT = parseInt(process.env.PORT || '6789', 10)

// Interface to bind. Unset keeps the historical behaviour (all interfaces) for
// Docker users; set HOST=127.0.0.1 when a reverse proxy on the same machine
// fronts Studio so the API is not reachable from other hosts.
const HOST = env.HOST

// Get frontend URL from environment for CORS
const CORS_ORIGIN = process.env.CORS_ORIGIN || [
  'http://localhost:9876',
  'http://localhost:3001',
  'http://127.0.0.1:9876',
  'http://127.0.0.1:3001'
]

// Middleware
app.use(cors({
  origin: CORS_ORIGIN,
  credentials: true
}))

// Optional shared-secret auth (DBDESK_AUTH_TOKEN). Runs after CORS so
// preflight requests still succeed; GET /health stays public for probes.
app.use(createAuthMiddleware(env.DBDESK_AUTH_TOKEN))

app.use(express.json())

// Health check
app.get('/health', (_req: Request, res: Response) => {
  res.json({ ok: true })
})

// ============================================================================
// Config API
// ============================================================================

app.get('/api/config', (_req: Request, res: Response) => {
  const defaultSslMode = process.env.DEFAULT_SSL_MODE || ''

  res.json({ defaultSslMode })
})

// ============================================================================
// Adapters API
// ============================================================================

app.get('/api/adapters', (_req: Request, res: Response) => {
  const adapters = listRegisteredAdapters()
  res.json(adapters)
})

// ============================================================================
// Connections API
// ============================================================================

// Enforce the same project boundary for every connection-scoped endpoint,
// including queries and schema operations. Listing alone is not sufficient:
// a host must not be able to reuse an id belonging to another project.
app.use('/api/connections/:connectionId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    // `/from-uri` is a sibling collection route, not a connection id.
    // Inside this mount `req.path` is relative to `:connectionId`, so check the
    // parameter itself.
    if (req.params.connectionId === 'from-uri' && req.method === 'POST') {
      next()
      return
    }
    const projectId = getProjectId(req)
    const profile = await getProfile(String(req.params.connectionId), projectId)
    if (!profile) {
      res.status(404).json({ error: 'Connection not found' })
      return
    }
    next()
  } catch (error) {
    next(error)
  }
})

app.get('/api/connections', async (req: Request, res: Response) => {
  const profiles = await loadProfiles(getProjectId(req))
  res.json(profiles.map(redactProfile))
})

app.post('/api/connections', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const projectId = getProjectId(req)
    const { name, type, options } = req.body as {
      name: string
      type: DatabaseType
      options: DBConnectionOptions
    }

    if (!name || !type || !options) {
      res.status(400).json({ error: 'Missing required fields: name, type, options' })
      return
    }

    if (!adapterRegistry.getFactory(type)) {
      res.status(400).json({ error: `Adapter "${type}" is not available` })
      return
    }

    const now = new Date()
    const profile = {
      id: generateUUID(),
      name,
      type,
      options,
      createdAt: now,
      updatedAt: now,
      projectId
    } as ConnectionProfile

    await saveProfile(profile, projectId)
    res.status(201).json(redactProfile(profile))
  } catch (err) {
    next(err)
  }
})

// Create connection from URI (connection string)
app.post('/api/connections/from-uri', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const projectId = getProjectId(req)
    const { uri } = req.body as { uri: string }

    // Validate and parse the connection URI
    const { type, options, name } = validateConnectionUri(uri)

    // Check if adapter is available
    if (!adapterRegistry.getFactory(type)) {
      res.status(400).json({ error: `Adapter "${type}" is not available` })
      return
    }

    // Check for an existing profile with matching connection details
    const existingProfiles = await loadProfiles(projectId)
    const existingProfile = existingProfiles.find((p) => {
      if (p.type !== type) return false
      const opts = p.options as typeof options
      return (
        opts.host === options.host &&
        opts.port === options.port &&
        opts.database === options.database &&
        opts.user === options.user
      )
    })

    if (existingProfile) {
      // Update password if it changed, and refresh updatedAt
      const existingOpts = existingProfile.options as typeof options
      if (existingOpts.password !== options.password) {
        existingOpts.password = options.password
        existingProfile.updatedAt = new Date()
        await saveProfile(existingProfile, projectId)
      }

      // Re-establish the connection
      try {
        await connectProfile(existingProfile, projectId)
      } catch {
        // Connection failed, but profile is valid — still return it
      }

      res.status(200).json(redactProfile(existingProfile))
      return
    }

    const now = new Date()
    const profile = {
      id: generateUUID(),
      name,
      type,
      options,
      createdAt: now,
      updatedAt: now,
      projectId
    } as ConnectionProfile

    // Save the profile
    await saveProfile(profile, projectId)

    // Immediately establish the connection
    try {
      await connectProfile(profile, projectId)
    } catch (connectionError) {
      // Roll back the saved profile if connection creation fails
      await deleteProfile(profile.id, projectId)
      throw connectionError
    }

    res.status(201).json(redactProfile(profile))
  } catch (err) {
    next(err)
  }
})

app.get(
  '/api/connections/:connectionId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const profile = await getProfile(connectionId, getProjectId(req))

      if (!profile) {
        res.status(404).json({ error: 'Connection not found' })
        return
      }

      res.json(redactProfile(profile))
    } catch (err) {
      next(err)
    }
  }
)

app.put(
  '/api/connections/:connectionId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { name, type, options } = req.body as {
        name: string
        type: DatabaseType
        options: DBConnectionOptions
      }

      const connectionId = getRouteParam(req.params, 'connectionId')
      const projectId = getProjectId(req)
      if (!name || typeof name !== 'string' || name.trim() === '') {
        res.status(400).json({ error: 'Missing required fields: name' })
        return
      }
      if (!type || typeof type !== 'string') {
        res.status(400).json({ error: 'Missing required fields: type' })
        return
      }
      if (!options || typeof options !== 'object') {
        res.status(400).json({ error: 'Missing required fields: options' })
        return
      }

      const profiles = await loadProfiles(projectId)
      const existingProfile = profiles.find((item) => item.id === connectionId)

      if (!existingProfile) {
        throw new ValidationError(`Connection profile "${connectionId}" not found`)
      }

      if (!adapterRegistry.getFactory(type)) {
        throw new ValidationError(`Adapter "${type}" is not available`)
      }

      // Responses never contain secrets, so an empty/missing password means
      // "keep the stored one" rather than "clear it".
      const mergedOptions = mergeSecrets(options, existingProfile.options)

      // If connection is active and options changed, we should reconnect
      const isConnected = connectionManager.isConnected(connectionId)
      const optionsChanged =
        JSON.stringify(existingProfile.options) !== JSON.stringify(mergedOptions) ||
        existingProfile.type !== type

      if (isConnected && optionsChanged) {
        await connectionManager.closeConnection(connectionId).catch(() => {})
      }

      const profile = {
        ...existingProfile,
        name: name.trim(),
        type,
        options: mergedOptions as ConnectionProfile['options'],
        updatedAt: new Date()
      } as ConnectionProfile

      await saveProfile(profile, projectId)
      res.json(redactProfile(profile))
    } catch (err) {
      next(err)
    }
  }
)

app.delete('/api/connections/:connectionId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const connectionId = getRouteParam(req.params, 'connectionId')
    await deleteProfile(connectionId, getProjectId(req))
    res.json({ success: true })
  } catch (err) {
    next(err)
  }
})

app.post(
  '/api/connections/:connectionId/connect',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const projectId = getProjectId(req)
      const profile = await getProfile(connectionId, projectId)

      if (!profile) {
        res.status(404).json({ error: 'Connection not found' })
        return
      }

      // Optional: supply the password at connect time (required when
      // DBDESK_PERSIST_PASSWORDS=false and the server has restarted). It is
      // persisted or kept in memory according to that setting.
      const { password } = (req.body ?? {}) as { password?: unknown }
      if (typeof password === 'string' && password !== '') {
        ;(profile.options as { password?: string }).password = password
        delete (profile as { passwordRequired?: boolean }).passwordRequired
      }

      await connectProfile(profile, projectId)
      res.json({ success: true, connectionId })
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/disconnect',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const manager = ConnectionManager.getInstance()
      await manager.closeConnection(connectionId)
      res.json({ success: true })
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Query API
// ============================================================================

app.post(
  '/api/connections/:connectionId/query',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const { query, options } = req.body as { query: string; options?: RunQueryOptions }

      if (!query) {
        res.status(400).json({ error: 'Missing required field: query' })
        return
      }

      const manager = ConnectionManager.getInstance()
      const adapter = manager.getConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not connected' })
        return
      }

      const result = await adapter.runQuery(translatePsqlMetaCommand(query), options)
      res.json(result)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/query/batch',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const { queries, options } = req.body as { queries: string[]; options?: RunQueryOptions }
      if (!Array.isArray(queries) || queries.length === 0) {
        res.status(400).json({ error: 'Missing required field: queries' })
        return
      }

      const adapter = ConnectionManager.getInstance().getConnection(connectionId)
      if (!adapter?.runManyQueries) {
        res.status(404).json({ error: 'Connection not found or batch queries are not supported' })
        return
      }

      res.json(await adapter.runManyQueries(queries.map(translatePsqlMetaCommand), options))
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/query/cancel',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const { queryId } = req.body as { queryId: string }
      if (!queryId) {
        res.status(400).json({ error: 'Missing required field: queryId' })
        return
      }

      const adapter = ConnectionManager.getInstance().getConnection(connectionId)
      if (!adapter?.cancelQuery) {
        res.json({ cancelled: false })
        return
      }

      res.json({ cancelled: await adapter.cancelQuery(queryId) })
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Schema/Tables API
// ============================================================================

app.get(
  '/api/connections/:connectionId/schemas',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const schemas = await adapter.listSchemas()
      res.json(schemas)
    } catch (err) {
      next(err)
    }
  }
)

app.get(
  '/api/connections/:connectionId/schemas/:schema/tables',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const tables = await adapter.listTables(schema)
      res.json(tables)
    } catch (err) {
      next(err)
    }
  }
)

app.get(
  '/api/connections/:connectionId/schemas-with-tables',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const schemas = await adapter.listSchemaWithTables()
      res.json(schemas)
    } catch (err) {
      next(err)
    }
  }
)

app.get(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/introspect',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const info = await adapter.introspectTable(schema, table)
      res.json(info)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/data',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')

      const options = { ...(req.body || {}), schema, table } as TableDataOptions
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const data = await adapter.fetchTableData(options)
      res.json(data)
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Delete Table API
// ============================================================================

app.delete(
  '/api/connections/:connectionId/schemas/:schema/tables/:table',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)
      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }
      const result = await adapter.deleteTable({ schema, table })
      res.json(result)
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Data Modification API
// ============================================================================

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/rows/delete',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const { rows } = req.body as { rows: unknown[] }

      if (!rows) {
        res.status(400).json({ error: 'Missing required field: rows' })
        return
      }

      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const options: DeleteTableRowsOptions = { schema, table, rows: rows as QueryResultRow[] }
      const result = await adapter.deleteTableRows(options)
      res.json(result)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/cell',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const { columnToUpdate, newValue, row } = req.body as {
        columnToUpdate: string
        newValue: unknown
        row: unknown
      }

      if (!columnToUpdate || newValue === undefined || !row) {
        res.status(400).json({ error: 'Missing required fields: columnToUpdate, newValue, row' })
        return
      }

      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)

      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      const options: UpdateTableCellOptions = { schema, table, columnToUpdate, newValue, row }
      const result = await adapter.updateTableCell(options)
      res.json(result)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/rows',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const adapter = ConnectionManager.getInstance().getSQLConnection(connectionId)
      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      res.json(await adapter.insertTableRow({ schema, table, values: req.body?.values ?? req.body ?? {} }))
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const { table, columns } = req.body as { table: string; columns: unknown[] }
      if (!table || !Array.isArray(columns)) {
        res.status(400).json({ error: 'Missing required fields: table, columns' })
        return
      }

      const adapter = ConnectionManager.getInstance().getSQLConnection(connectionId)
      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }

      res.status(201).json(await adapter.createTable({ schema, table, columns: columns as ColumnDefinition[] }))
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Workspace API
// ============================================================================

app.get(
  '/api/connections/:connectionId/workspace',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const workspace = await loadWorkspace(connectionId)
      res.json(workspace)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/workspace',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = req.body
      await saveWorkspace(workspace)
      res.json({ success: true })
    } catch (err) {
      next(err)
    }
  }
)

app.delete(
  '/api/connections/:connectionId/workspace',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      await deleteWorkspace(connectionId)
      res.json({ success: true })
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Dashboard API
// ============================================================================

app.get(
  '/api/connections/:connectionId/dashboards',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      res.json(await loadDashboards(connectionId))
    } catch (err) {
      next(err)
    }
  }
)

app.get(
  '/api/connections/:connectionId/dashboards/:dashboardId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const dashboardId = getRouteParam(req.params, 'dashboardId')
      const dashboard = await getDashboard(connectionId, dashboardId)
      if (!dashboard) {
        res.status(404).json({ error: 'Dashboard not found' })
        return
      }
      res.json(dashboard)
    } catch (err) {
      next(err)
    }
  }
)

app.put(
  '/api/connections/:connectionId/dashboards/:dashboardId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const dashboardId = getRouteParam(req.params, 'dashboardId')
      const dashboard = req.body as Record<string, unknown>
      if (dashboard.connectionId !== connectionId || dashboard.dashboardId !== dashboardId) {
        res.status(400).json({ error: 'Dashboard identity does not match the URL' })
        return
      }
      if (typeof dashboard.name !== 'string' || !dashboard.name.trim() || !Array.isArray(dashboard.widgets)) {
        res.status(400).json({ error: 'Dashboard requires a name and widgets array' })
        return
      }
      res.json(await saveDashboard(dashboard as unknown as DashboardConfig))
    } catch (err) {
      next(err)
    }
  }
)

app.delete(
  '/api/connections/:connectionId/dashboards/:dashboardId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await deleteDashboard(
        getRouteParam(req.params, 'connectionId'),
        getRouteParam(req.params, 'dashboardId')
      )
      res.json({ success: true })
    } catch (err) {
      next(err)
    }
  }
)

app.get('/api/dashboards/export', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const connectionId = typeof req.query.connectionId === 'string' ? req.query.connectionId : undefined
    res.json(await exportDashboards(connectionId))
  } catch (err) {
    next(err)
  }
})

// ============================================================================
// Saved Queries API
// ============================================================================

app.get(
  '/api/connections/:connectionId/queries',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const queries = await loadQueries(connectionId)
      res.json(queries)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/queries',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const { id, name, content } = req.body as {
        id: string
        name: string
        content: string
      }

      if (!name || !content) {
        res.status(400).json({ error: 'Missing required fields: name, content' })
        return
      }
      console.log('Saving query with id:', connectionId, id, name, content)
      const query = await saveQuery(connectionId, id, name, content)
      res.status(201).json(query)
    } catch (err) {
      next(err)
    }
  }
)

app.put(
  '/api/connections/:connectionId/queries/:queryId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const queryId = getRouteParam(req.params, 'queryId')
      const { name, content } = req.body as { name: string; content: string }

      if (!name || !content) {
        res.status(400).json({ error: 'Missing required fields: name, content' })
        return
      }

      const query = await updateQuery(connectionId, queryId, name, content)
      res.json(query)
    } catch (err) {
      next(err)
    }
  }
)

app.delete(
  '/api/connections/:connectionId/queries/:queryId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const queryId = getRouteParam(req.params, 'queryId')
      await deleteQuery(connectionId, queryId)
      res.json({ success: true })
    } catch (err) {
      next(err)
    }
  }
)

// ============================================================================
// Export Table API
// ============================================================================

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/export/csv',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const { options = {} } = req.body as { options?: { sortRules?: TableSortRule[]; filters?: TableFilterCondition[] } }

      const exportOptions: ExportTableOptions = { schema, table, ...options }

      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)
      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }
      const result = await adapter.exportTableAsCSV(exportOptions)
      res.json(result)
    } catch (err) {
      next(err)
    }
  }
)

app.post(
  '/api/connections/:connectionId/schemas/:schema/tables/:table/export/sql',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const connectionId = getRouteParam(req.params, 'connectionId')
      const schema = getRouteParam(req.params, 'schema')
      const table = getRouteParam(req.params, 'table')
      const { options = {} } = req.body as { options?: { sortRules?: TableSortRule[]; filters?: TableFilterCondition[] } }

      const exportOptions: ExportTableOptions = { schema, table, ...options }
      const manager = ConnectionManager.getInstance()
      const adapter = manager.getSQLConnection(connectionId)
      if (!adapter) {
        res.status(404).json({ error: 'Connection not found or not a SQL adapter' })
        return
      }
      const result = await adapter.exportTableAsSQL(exportOptions)
      res.json(result)
    } catch (err) {
      next(err)
    }
  }
)

// Error handler middleware (placed after routes so it catches errors)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof PasswordRequiredError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  console.error('API Error:', err)
  const message = err instanceof Error ? err.message : 'Internal server error'
  res.status(500).json({ error: message })
})

// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback.
const onListening = (error?: Error) => {
  if (error) {
    console.error(`Failed to listen on ${HOST ?? 'all interfaces'}:${PORT}:`, error.message)
    process.exit(1)
  }
  console.log(`Server is running on ${HOST ?? 'all interfaces'}, port ${PORT}`)
  console.log(`http://${HOST && HOST !== '0.0.0.0' && HOST !== '::' ? HOST : 'localhost'}:${PORT}`)
  if (env.DBDESK_AUTH_TOKEN) console.log('Shared-secret auth enabled (DBDESK_AUTH_TOKEN)')
  if (!env.DBDESK_PERSIST_PASSWORDS) console.log('Connection passwords are kept in memory only')
}

scrubPersistedPasswords()
  .catch((error) => console.error('Failed to scrub persisted passwords:', error))
  .finally(() => {
    if (HOST) app.listen(PORT, HOST, onListening)
    else app.listen(PORT, onListening)
  })
