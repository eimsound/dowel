# Dowel

English | [简体中文](README.zh.md)

> [!WARNING]
> **This project is deprecated and no longer actively maintained.**
> If you are interested in Dowel—whether to use it, fork it, or take over maintenance—please [open an issue](https://github.com/eimsound/dowel/issues) to get in touch.

Dowel is an open-source, self-hosted database schema modeling and migration platform with real-time collaboration. It targets PostgreSQL (15–19), SQLite, MySQL (8.4 / 9.7), and SQL Server (2019 / 2022 / 2025).

## Why Dowel

- **Migrations driven by stable object IDs.** Every table, column, constraint, and index carries its own ID. Renaming a table or column emits `RENAME` (`sp_rename` on SQL Server) and updates derived constraint names, index names, and expression references.
- **Closed-loop shadow verification with measured risks.** Publishing freezes `up` and `down` scripts, runs `up` in a shadow database to confirm parity with the target version, then runs `down` to confirm it returns to the starting state. Each run also measures lock modes, table rewrites, sequential scans, and MySQL DDL algorithms (`INSTANT`, `INPLACE`, `COPY`).
- **Multi-dialect and version-aware checks.** Projects validate statically against the lowest major version across their environments. When environments run mixed patch or major versions, verification and execution are tracked and gated by exact full engine version.
- **Managed execution, drift detection, and recoverable history.** Target databases store the full model and frozen scripts in a `dowel` schema (or `dowel_` prefixed tables on SQLite and MySQL). Executions support dry runs, checkpoint resume for non-transactional or auto-commit DDL, drift repair scripts, and mark-as-applied. If the platform database is lost, Dowel can recover the full version chain from the target database.
- **Governance and automation.** Four-layer execution policies (instance → group → project → environment, tighten-only), multi-stage approvals, emergency execution, group webhooks (generic JSON, DingTalk, Feishu, WeCom, Slack), a forward-only CI HTTP API with [`actions/execute`](actions/execute/README.md), and a stateless MCP server (`POST /api/mcp`) for AI coding assistants.
- **Single container or Redis-free HA.** Runs on an embedded SQLite platform database by default. Point `DOWEL_DB` at an external PostgreSQL instance to run multiple stateless replicas in active-active mode without Redis.

## How it works

```mermaid
flowchart LR
  A["Model on canvas<br/>(stable IDs + live sync)"] --> B["Publish version<br/>(freeze up / down SQL)"]
  B --> C["Verify in shadow DB<br/>(parity + lock/rewrite risks)"]
  C --> D["Approve or CI token<br/>(four-layer policy)"]
  D --> E["Execute & check drift<br/>(dowel history + takeover)"]
```

## Supported databases

| Dialect    | Versions              | Shadow database                                          | History storage             | Atomic DDL by default                   |
| ---------- | --------------------- | -------------------------------------------------------- | --------------------------- | --------------------------------------- |
| PostgreSQL | 15, 16, 17, 18, 19    | Dedicated URL or `{database}_dowel` on the same instance | `dowel` schema (5 tables)   | Yes (except `CONCURRENTLY` and similar) |
| SQLite     | Node 26 `node:sqlite` | Built-in in-process `:memory:`                           | `dowel_` prefix (5 tables)  | Yes (except FK pragma and `VACUUM`)     |
| MySQL      | 8.4 (LTS), 9.7        | Dedicated URL or `{database}_dowel` on the same instance | `dowel_` prefix (5 tables)  | No (implicit commit)                    |
| SQL Server | 2019, 2022, 2025      | Dedicated URL or `{database}_dowel` on the same instance | `[dowel]` schema (5 tables) | Yes (`SET XACT_ABORT ON`)               |

Additional dialect features include PostgreSQL partitioned table editing (`RANGE`, `LIST`, `HASH`), `serial` shorthand expansion, and SQLite 12-step table rebuilds. See [Dialects and version support](docs/en/dialects.md) for the full matrix and known limits.

## Quick start

1. Edit [docker-compose.yml](docker-compose.yml) and set `DOWEL_SECRET` to a random string of at least 16 characters. It encrypts stored database URLs, OIDC secrets, and webhook credentials—do not change it after saving environments or secrets.

2. Start the server:

   ```sh
   docker compose up -d
   ```

3. Open <http://localhost:4600> and sign in as `admin` (override with `DOWEL_ADMIN_USERNAME`).
   - On first startup with no preset password, Dowel writes a random one-time password (`0600`) to `initial-admin-password` inside the `dowel-data` volume (`/data/initial-admin-password`; the path is printed in startup logs) and forces a password change on login, then deletes the file.
   - To supply your own initial password instead, set `DOWEL_ADMIN_PASSWORD_FILE` or `DOWEL_ADMIN_PASSWORD` before starting (mutually exclusive).

See [Getting started](docs/en/getting-started.md) for creating your first project, verifying a migration, and executing it against a target database.

## Scope and limitations

- **No standalone CLI.** CI pipelines call the HTTP API directly or use the bundled [`actions/execute`](actions/execute/README.md) script/composite Action.
- **No model branching or semantic merge.** Use tail-version retirement and canvas copy/paste instead.
- **No offline IndexedDB mode.** Modeling requires a live server connection.
- **No built-in LLM.** External coding assistants (Claude Code, Cursor, VS Code) connect through the built-in [MCP server](docs/en/mcp.md). Publishing, executing, and restoring canvas history always remain human actions in the UI or governed CI flows.

## Documentation

Online docs: [English](https://eimsound.github.io/dowel/) | [简体中文](https://eimsound.github.io/dowel/zh/)

| Guide                                                         | Summary                                                                    |
| ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [Home](docs/en/index.md)                                      | Overview, core workflow, and entry points                                  |
| [Getting started](docs/en/getting-started.md)                 | First run, wizard, publish, verify, and execute                            |
| [Deployment and configuration](docs/en/deployment.md)         | Docker Compose, source builds, env vars, external PG HA, and reverse proxy |
| [Accounts, OIDC, and access](docs/en/accounts-and-access.md)  | Users, invites, Google/GitLab/generic OIDC, groups, audit logs             |
| [Modeling, versions, and canvas history](docs/en/modeling.md) | Stable IDs, imports, shadow DB boundaries, live sync, partitions, risks    |
| [Dialects and version support](docs/en/dialects.md)           | Compatibility matrix, capability checks, and dialect limits                |
| [Takeover and disaster recovery](docs/en/takeover.md)         | Restoring version chains from target history and multi-env merges          |
| [Execution, rollback, and drift](docs/en/execution.md)        | Dry runs, claims, `dowel` tables, checkpoint resume, drift repair          |
| [Execution policy and executors](docs/en/execution-policy.md) | Four-layer policy merging, privileged ops, timeouts, executor grants       |
| [Execution requests and approvals](docs/en/approvals.md)      | Approval stages, four-eyes rule, invalidation, emergency execution         |
| [Group webhooks](docs/en/webhooks.md)                         | Payload formats, HMAC signatures, SSRF rules, retry queue                  |
| [CI HTTP API](docs/en/api.md)                                 | Token boundaries, read/execute endpoints, error codes                      |
| [CI pipeline integration](docs/en/ci-action.md)               | GitHub / Gitea / Forgejo / GHES Action and `run.sh`                        |
| [AI assistants (MCP)](docs/en/mcp.md)                         | Personal MCP tokens, permissions, client configs, tool list                |
| [Glossary](docs/en/glossary.md)                               | Canonical platform terms (aligned with [GLOSSARY.md](GLOSSARY.md))         |

## Development

Runtime versions are pinned in `.tool-versions`: `node 26.13.0` and `pnpm 12.21.0`.

```sh
pnpm install      # Install workspace dependencies
pnpm dev          # Start server (4600, via @dowel/source) and web dev server (5173)
pnpm check        # Run Oxlint, Oxfmt check, tsc --noEmit, and Vitest
pnpm build        # Build internal packages/server (tsdown) and web app (Vite)
pnpm start        # Run the compiled server on http://localhost:4600
pnpm e2e          # Run Playwright end-to-end tests
pnpm docs:dev     # Preview English docs on http://localhost:8000
pnpm docs:dev:zh  # Preview Chinese docs on http://localhost:8000
pnpm docs:build   # Strictly build bilingual docs into docs/site/
```

Local docs commands require [`uv`](https://docs.astral.sh/uv/) (they run `uvx zensical==0.1.3` with no virtualenv setup).

### Repository layout

```text
apps/
  server/      HTTP API, WebSocket sync, MCP endpoint, scheduling, platform DB
  web/         Frontend canvas, version views, approvals, admin UI
packages/
  api/         Shared API contracts and schemas
  core/        Schema model, stable object IDs, edits, clipboard, diagnostics
  engines/     PostgreSQL, SQLite, MySQL, and SQL Server planners/introspectors
  executor/    Dry runs, claiming, execution, checkpoints, drift comparison
  sync/        Real-time collaboration protocol and room state
  verifier/    Shadow database round-trip verification and risk measurement
actions/
  execute/     Zero-dependency bash/curl CI Action and standalone run.sh
docs/          English and Simplified Chinese documentation sources
```

## License

[MIT](LICENSE)
