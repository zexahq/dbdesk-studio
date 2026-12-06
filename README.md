# dbdesk-studio

A modern database management studio with a beautiful web interface. Manage PostgreSQL, MySQL, and other databases with ease.

## Installation

### Via NPM (recommended)

```bash
npm install -g dbdesk-studio
dbdesk-studio
```

Or run directly without installation:

```bash
npx dbdesk-studio
```

### Via PNPM (local development)

```bash
git clone https://github.com/zexahq/dbdesk-studio.git
cd dbdesk-studio
pnpm install
pnpm build
pnpm start
```

## Features

- 🎨 **Modern Web Interface** - Built with React and TanStack Router
- 🗄️ **Multi-Database Support** - PostgreSQL, MySQL, and more
- 📝 **Query Editor** - Full-featured SQL editor with syntax highlighting
- 📊 **Table Browser** - Browse and edit data directly
- 💾 **Saved Queries** - Save and organize your queries
- 📈 **Export Data** - Export tables as CSV or SQL
- 🎯 **Type-Safe** - Built entirely in TypeScript
- 🚀 **Fast** - Powered by Vite and Express

## Quick Start

### Default Configuration

```bash
dbdesk-studio
```

- Frontend: http://localhost:9876
- Backend: http://localhost:6789

### Custom Ports

```bash
dbdesk-studio --backend-port 4000 --frontend-port 8080
```

### External Backend

```bash
dbdesk-studio --backend-url http://api.example.com:6789
```

## Options

```
Usage: dbdesk-studio [options]

Options:
  --uri <connection-string> Database connection URI (opens directly to connection)
  --backend-host <host>     Interface the backend binds to (default: 127.0.0.1, or $HOST)
  --backend-port <port>     Backend server port (default: 6789)
  --frontend-port <port>    Frontend server port (default: 9876)
  --backend-url <url>       Backend URL for frontend (default: http://<backend-host>:<backend-port>)
  --help, -h               Show this help message
```

The CLI's frontend proxies `/api` to the backend, so the backend binds to
`127.0.0.1` by default. Pass `--backend-host 0.0.0.0` only if something else
must reach the API directly.

## Server environment variables

These apply to the API server (`apps/server`, the Docker image, and the
backend started by the CLI). Every security option defaults to the previous
behaviour, so existing deployments keep working unchanged.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `6789` | API server port. |
| `HOST` | all interfaces | Interface to bind. **Recommended: `127.0.0.1`** whenever a reverse proxy on the same machine fronts Studio, so the API is not reachable from other hosts or containers. The Docker image leaves it unset so published ports keep working. |
| `DBDESK_AUTH_TOKEN` | unset (no auth) | Shared secret. When set, every request except `GET /health` must send `Authorization: Bearer <token>` or `X-DBDesk-Token: <token>`; otherwise the server answers `401 {"error":"Unauthorized"}`. Meant to be injected by a reverse proxy or host app, never shipped to browsers. The CLI frontend proxy adds it automatically; the bundled Docker nginx does not. |
| `DBDESK_PERSIST_PASSWORDS` | `true` | Set to `false` to keep connection passwords in memory only. Profiles are still saved (without the password); after a restart, connecting returns `409 {"code":"PASSWORD_REQUIRED"}` until the password is supplied again. Passwords left on disk by an earlier run are scrubbed at startup. |
| `STORAGE_PATH` | `~/.config/dbdesk-studio` | Directory for saved connections, workspaces, queries and dashboards. |
| `CORS_ORIGIN` | localhost dev origins | Allowed browser origin(s) for direct API calls. |
| `DEFAULT_SSL_MODE` | unset | Default PostgreSQL SSL mode offered by the connection form. |

Saved passwords are never returned by the API: profile responses omit
`options.password` (and the password inside any stored connection string) and
include `hasPassword: true` instead. When editing a connection, leave the
password field empty to keep the saved password.

## Development

### Prerequisites

- Node.js >=20
- pnpm >=10.13.1

### Setup

```bash
git clone https://github.com/zexahq/dbdesk-studio.git
cd dbdesk-studio
pnpm install
```

### Development Mode

```bash
pnpm run dev
```

This starts:
- Frontend: http://localhost:3001
- Backend: http://localhost:6789

UI changes are applied by Vite hot-module replacement; a production build is
not required. Server source changes restart automatically through `tsx watch`.

### Development in Docker or Podman

Use the development Compose configuration instead of the production Dockerfile:

```bash
docker compose -f compose.dev.yaml up --build
# or: podman compose -f compose.dev.yaml up --build
```

Open http://localhost:3001. The checkout is mounted into the container, so UI
edits hot-reload without rebuilding the image. Rebuild only after changing
dependencies, the Dockerfile, or the lockfile:

```bash
docker compose -f compose.dev.yaml up --build
```

### Build

```bash
pnpm run build
```

### Type Checking

```bash
pnpm run typecheck
```

## Project Structure

```
dbdesk-studio/
├── apps/
│   ├── web/              # Frontend (React + TanStack Router + Vite)
│   └── server/           # Backend API (Express)
├── packages/
│   ├── common/           # Shared types and utilities
│   ├── config/           # Shared configuration
│   ├── env/              # Environment variables
│   └── cli/              # CLI entry point
└── turbo.json            # Monorepo configuration
```

## Features in Detail

### Connections
- Save and manage multiple database connections
- Support for PostgreSQL and MySQL
- Connection profiles with credentials

### Query Editor
- Full-featured SQL editor with Monaco Editor
- Syntax highlighting for SQL
- Query history and saved queries
- Execute queries and view results

### Data Browser
- Browse tables and schemas
- View and edit table data inline
- Filter and sort data
- Delete rows and export data

### Workspace
- Save your workspace configuration
- Auto-save workspace state
- Quick access to saved queries

## Troubleshooting

### Port Already in Use
Use different ports:
```bash
dbdesk-studio --backend-port 4000 --frontend-port 8080
```

### CORS Errors
If frontend can't connect to backend, ensure the backend URL is correct:
```bash
dbdesk-studio --backend-url http://localhost:6789
```

### Build Issues
Clean and rebuild:
```bash
pnpm clean
pnpm install
pnpm build
```
## License

MIT
