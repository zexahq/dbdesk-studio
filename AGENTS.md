# DBDesk Studio integration guidance

## Third-party embedding registry

[`config/runtime.yaml`](./config/runtime.yaml) is the neutral runtime registry
used by `main`. Autobase-specific controls live in
[`config/third-party/autobase.yaml`](./config/third-party/autobase.yaml) on the
`autobase` branch only.

The browser loads the registry before rendering. The Vite build also publishes
it as `dist/runtime.yaml`, and the Docker image copies the source registry into
the deployment image. If the host serves Studio below a path such as
`/dbdesk/`, it must inject `window.__DBDESK_BASE_PATH__` in the bootstrap HTML so
the registry and API requests resolve from that prefix.

### What belongs in the branch-specific runtime registry

- optional surface exclusions under `features.excluded` (for example
  `dashboard` or `schema-visualizer`);
- UI policy such as `embedding.ui.hideSidebar` when the host supplies its own
  navigation;
- project-scoped profile isolation through `embedding.projects`; hosts can set
  `window.__DBDESK_PROJECT_ID__` before boot or send `projectId` with
  `dbdesk-connect`;
- iframe/embedded-mode policy;
- parent-origin allowlists and `postMessage` target origin;
- names of the ready, connect, connected, error, and theme events;
- parent-controlled UI visibility and theme synchronization;
- connection defaults, matching-profile reuse, and reload restoration;
- router/API prefixes and the post-connect route.

Do not add host-specific conditionals to individual components when a behavior
can be expressed through this registry. Read configuration through
`@common/config` or the runtime loader instead.

Use [`config/third-party/autobase.yaml.template`](./config/third-party/autobase.yaml.template) as the starting point
for a new host integration. The template documents the supported keys without
requiring collaborators to copy an environment-specific registry blindly.

### Host messaging contract

The parent should wait for the configured `messages.ready` event before sending
the configured `messages.connect` event. The connection payload currently has:

```ts
{
  host: string
  port?: number
  database?: string
  user?: string
  password?: string
  type?: string
  name?: string
  projectId?: string
}
```

Studio responds with the configured connected/error event and includes the
connection id on success. Message origins are checked against
`embedding.allowedOrigins`; production hosts should replace `"*"` with their
exact origin and set a matching `targetOrigin`.

### Server-side provisioning (alternative to `dbdesk-connect`)

A host that already holds the database credentials can create and open the
connection from its own backend, so the browser never sees them. Studio's API
must be reachable only by the host (see "Running Studio behind a host" below).

1. Create the profile (send the auth token and, if projects are used, the
   project header on every call):

   ```http
   POST /api/connections
   Authorization: Bearer <DBDESK_AUTH_TOKEN>
   X-DBDesk-Project-ID: <projectId>        (optional)
   Content-Type: application/json

   {"name": "app-db", "type": "postgres",
    "options": {"host": "127.0.0.1", "port": 5432, "database": "app",
                "user": "app", "password": "...", "sslMode": "disable"}}
   ```

   The `201` response is the profile with secrets removed (`hasPassword: true`);
   keep its `id`. Creating a profile does **not** open a connection.

2. Connect it:

   ```http
   POST /api/connections/<id>/connect
   Authorization: Bearer <DBDESK_AUTH_TOKEN>
   X-DBDesk-Project-ID: <projectId>        (same value as above)
   Content-Type: application/json

   {}                                       (or {"password": "..."}; see below)
   ```

   `200 {"success": true, "connectionId": "<id>"}` means the pool is open in the
   Studio server process.

3. Point the iframe at `routing.postConnectPath` below the mount prefix, for
   example `/studio/connections/<id>`. The page calls `/connect` again, which
   is idempotent while the pool is open.

To reuse a profile, `GET /api/connections` (same headers) and match on
`options.host/port/database/user`; update it with `PUT /api/connections/<id>`
(an empty or missing `password` keeps the stored one).

With `DBDESK_PERSIST_PASSWORDS=false`, passwords exist only in the Studio
process. After a Studio restart, `/connect` answers
`409 {"error": "...", "code": "PASSWORD_REQUIRED"}` and profiles list
`passwordRequired: true`; the host should repeat step 2 with
`{"password": "..."}` before (re)loading the iframe. The UI shows the same error
if a user opens such a connection without the host re-provisioning it.

Project scoping: every connection-scoped endpoint checks the
`X-DBDesk-Project-ID` header against the profile. The browser sends it from
`window.__DBDESK_PROJECT_ID__` when `embedding.projects.enabled` is true. A
host proxy can instead set (overwrite) the header itself, which also stops a
user from switching to another project's profiles.

### Running Studio behind a host

Recommended settings when another application embeds Studio on a shared
server (for example under `/studio/`):

| Setting | Value | Why |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind to loopback only; the host's reverse proxy is the only client. Unset means all interfaces (the old default, kept for Docker). |
| `PORT` | a free local port | API port. |
| `DBDESK_AUTH_TOKEN` | a long random secret | Other local processes (for example other user apps on the same VPS) cannot use the API without it. The proxy adds `Authorization: Bearer <token>` (or `X-DBDesk-Token`) to every request it forwards to `/api/*`; never expose the token to the browser. `GET /health` stays public. |
| `DBDESK_PERSIST_PASSWORDS` | `false` | Keep passwords out of `connections.json`; re-supply them through `/connect` after a restart. |
| `STORAGE_PATH` | a private directory | Profiles, workspaces, saved queries and dashboards. Files are created with mode `0600`. |

The API server serves only `/api/*` and `/health`. The host serves the built
web assets (`apps/web/dist`, including `runtime.yaml`) itself and must inject
the mount prefix into the bootstrap HTML before Studio's scripts run:

```html
<script>window.__DBDESK_BASE_PATH__ = '/studio/'</script>
```

With that prefix the router uses `/studio/` as its base path, the registry is
fetched from `/studio/runtime.yaml`, and API calls go to `/studio/api/*`. The
proxy should strip `/studio` before forwarding to Studio's API. The host must
authenticate its own users before proxying anything under `/studio/`.

API responses never include saved passwords (profiles carry `hasPassword`
instead), so neither the iframe nor browser devtools can read stored
credentials.

### Change checklist for integration work

1. Update the active branch registry (`config/runtime.yaml` on `main`, or
   `config/third-party/autobase.yaml` on `autobase`) and its comments first.
2. Update the shared `RuntimeConfig` type/parser when adding a key.
3. For optional surfaces, add a stable feature identifier and gate both the
   entry point and the rendered surface with `isFeatureEnabled`.
4. Keep host messaging inside `apps/web/src/lib/embedded.ts`.
5. Keep route/API prefix logic in `runtime-config.ts`, `main.tsx`, and
   `api/http-client.ts`.
6. Preserve standalone behavior when the registry is missing; defaults must
   allow the application to boot.
7. Document any new event or payload field for third-party collaborators.
8. Verify that `pnpm --filter web build` emits the branch registry (`dist/runtime.yaml`
   on `main`, or `dist/autobase.yaml` on `autobase`).

Avoid putting secrets in either runtime registry; credentials are supplied at
runtime through the host message or server-side provisioning and should not be
committed to the repository.
