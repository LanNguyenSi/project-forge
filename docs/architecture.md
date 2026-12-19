# Architecture: project-forge

## Contents

- [Overview](#overview)
- [Principles](#principles)
- [System Structure](#system-structure)
- [Key Subsystems](#key-subsystems)
  - [1. Routing and API surface](#1-routing-and-api-surface)
  - [2. Generate / preview / publish flow](#2-generate--preview--publish-flow)
  - [3. The planforge boundary](#3-the-planforge-boundary)
  - [4. Config loading](#4-config-loading)
  - [5. Persistence](#5-persistence)
  - [6. Rate limiting](#6-rate-limiting)
  - [7. Secret handling](#7-secret-handling)
  - [8. Authentication surfaces](#8-authentication-surfaces)
- [CI/CD Architecture](#cicd-architecture)
- [Testing Strategy](#testing-strategy)
- [Decisions](#decisions)

## Overview

project-forge is a full-stack web application built with **Next.js 15** (App
Router) and **TypeScript**. Users describe a project in a form, the server asks
the **agent-planforge HTTP service** to plan and scaffold it (planforge runs
both the planforge CLI and scaffoldkit in its own container, see
[ADR-0002](adrs/0002-tool-decoupling-service-boundary.md)), the result is
extracted into a temporary directory, previewed, and on confirmation pushed to a
new GitHub repository.

The same capabilities are exposed as a token-authenticated REST API under
`app/api/v1/` so agents can drive generation programmatically.

The diagram below shows the deployed components: Traefik as the only ingress,
the `app` container with its SQLite database and session volume, the
internal-only planforge service, and the external services `app` calls.

```mermaid
flowchart TD
  U["Browser user<br/>NextAuth session"] --> TR["Traefik router"]
  C["API client<br/>X-API-Key pf_ token"] --> TR
  B["project-pilot broker"] --> TR
  subgraph compose["docker-compose.yml"]
    APP["app: Next.js on port 3000"]
    PF["planforge :8223<br/>docker network only"]
    DB[("SQLite<br/>User, ApiToken, UsageLog")]
    TMP[("FORGE_TEMP_DIR sessions<br/>forge_tmp volume")]
  end
  TR --> APP
  APP -->|"Bearer service token,<br/>SSE and tarball"| PF
  APP --> DB
  APP --> TMP
  subgraph external["External services"]
    GH["GitHub"]
    AI["AI provider<br/>local, Groq or OpenAI"]
  end
  APP -->|"repo create and git push<br/>(user's GitHub token),<br/>broker check GET /user<br/>and GET /user/emails"| GH
  APP -->|"optional: enrichment,<br/>review, magic fill"| AI
```

## Principles

1. **Code is the source of truth**: behaviour lives in the route handlers and
   `lib/` modules; docs track the code, not the other way round.
2. **Thin UI, server-side orchestration**: pages collect input and render
   previews; planning, scaffolding, and GitHub push happen in server route
   handlers.
3. **One toolchain boundary**: project-forge reaches planforge and scaffoldkit
   only through the planforge HTTP service. scaffoldkit is an implementation
   detail behind it and is never invoked from this app.
4. **No secrets in responses or logs**: internal error detail (file paths,
   stderr, PATs) never reaches clients; clients get fixed reason sentences
   or a generic sentence with a reference id, and the publish routes and 500
   error logs are PAT-scrubbed (`lib/scrub-secrets.ts`).
5. **Dark-only UI**: Tailwind, dark-first, no light mode.

## System Structure

```
project-forge/
├── app/                          # Next.js App Router
│   ├── (dashboard)/              # Auth-protected pages (each route has a layout.tsx that sets its title)
│   │   ├── create/page.tsx       # Project creation form
│   │   ├── dashboard/page.tsx    # User dashboard
│   │   ├── login/page.tsx        # Login
│   │   └── settings/page.tsx     # User settings / API tokens
│   ├── api/                      # Route handlers
│   │   ├── v1/                   # Public REST API (X-API-Key auth)
│   │   │   ├── generate/route.ts # Plan + scaffold, return a sessionId
│   │   │   ├── ai-assist/route.ts # Magic fill for API-key callers (X-API-Key auth)
│   │   │   ├── preview/route.ts  # Read a previously generated session
│   │   │   ├── publish/route.ts  # Create GitHub repo from a session
│   │   │   └── projects/route.ts # GET list / DELETE / POST one-shot create
│   │   ├── auth/                 # NextAuth, email/password sign-up (register/), project-pilot broker
│   │   ├── generate/route.ts     # Web UI generation (session auth)
│   │   ├── publish/route.ts      # Web UI publish (session auth)
│   │   ├── ai-assist/route.ts    # AI form enrichment ("magic fill", session auth)
│   │   ├── health/route.ts       # Public liveness probe (compose healthcheck)
│   │   └── dashboard/            # profile (route.ts), API tokens (tokens/), GitHub PAT (pat/), projects (projects/: list + remove, sync/ check, sync/apply/)
│   ├── docs/page.tsx             # Swagger UI over public/openapi.json (layout.tsx sets the title)
│   ├── styleguide/page.tsx       # UI primitives showcase (layout.tsx sets the title)
│   ├── page.tsx                  # Public landing page (sends signed-in users to /dashboard)
│   ├── fonts/                    # Vendored woff2 fonts loaded with next/font/local
│   ├── icon.svg                  # App Router site icon (the ember flame mark)
│   ├── layout.tsx                # Root layout
│   └── globals.css               # Global styles + Swagger dark overrides
│
├── components/                   # React components (ProjectForm, PreviewPanel, modals, AppShell)
├── lib/                          # Server-side business logic (see below)
├── prisma/schema.prisma          # SQLite schema (users, API tokens, usage log)
├── middleware.ts                 # X-API-Key presence check on /api/v1, login redirect for pages
├── instrumentation.ts            # Next.js register() hook: runs the production start-up check
├── public/openapi.json           # OpenAPI spec served at /docs
├── public/favicon.svg            # Static copy of the ember flame mark served at /favicon.svg, not linked by the app (the tab icon is app/icon.svg)
└── tests/                        # Vitest integration + unit tests
```

## Key Subsystems

### 1. Routing and API surface

Route handlers under `app/api/` export HTTP-method functions (`GET`, `POST`,
`DELETE`) and return `NextResponse.json()` with explicit status codes.

- **Public REST API** lives under `app/api/v1/` and authenticates with an
  `X-API-Key` header carrying a dashboard-issued `pf_*` token
  (`validateApiToken` in `lib/db.ts`).
- **Web UI routes** (`app/api/generate`, `app/api/publish`, `app/api/dashboard`,
  `app/api/ai-assist`) use NextAuth session auth (email/password credentials
  plus GitHub OAuth, see `lib/auth.ts`).
- `middleware.ts` gates the protected surfaces. An unauthenticated request for
  `/dashboard`, `/create` or `/settings` gets a 307 to `/login?callbackUrl=<path and query>`;
  after a sign-in the login page goes back to `callbackUrl` when it is a
  same-origin relative path (`lib/safe-callback-url.ts`), else to `/dashboard`.

Error responses follow the shape `{ ok: false, error: string, details?: string }`,
except the project-pilot broker route (`POST /api/auth/register-from-project-pilot`),
which answers `{ ok: false, error: <code>, message }` (see `docs/api.md`).

### 2. Generate / preview / publish flow

The v1 API is session-oriented and the steps share a single `sessionId` (a
UUID):

1. `POST /api/v1/generate` builds a planforge input
   (`lib/planforge-orchestrator.ts`), calls the planforge service over HTTP
   (`lib/planforge-client.ts`), extracts the returned tarball into
   `${FORGE_TEMP_DIR}/<sessionId>`, runs a post-scaffold review
   (`lib/post-scaffold-review.ts`), and returns `{ ok, sessionId, preview }`.
2. `GET /api/v1/preview?sessionId=<uuid>` re-reads the same temp dir and returns
   the preview (`lib/v1-shared.ts`).
3. `POST /api/v1/publish` (body `{ sessionId }`) creates a public GitHub repo
   with the user's stored GitHub credential and pushes the scaffold (see
   [GitHub publishing](api.md#github-publishing)).

A session is valid for one hour after generation (`SESSION_TTL_MS` in
`lib/v1-shared.ts`); the temp dir is the only session state. Expiry is checked
when a session is read; an expired session dir is removed then, and a published
one right after the push. There is no background cleanup, so sessions that are
never previewed or published stay in `FORGE_TEMP_DIR` (the `forge_tmp` volume
under compose), together with any uploaded documents (see
[deployment.md](deployment.md#session-cleanup)). `POST /api/v1/projects` is a
one-shot variant that does generate plus publish in a single call without a
preview step.

The sequence below shows the v1 session lifecycle, including the order of the
checks on the publish route: the bounded request body is read and parsed first
(a too-large or cut-off body answers 413, an invalid body the route's 500), and
only then the quota, session and publish-lock checks behind the 429, 404 and
409 responses run. A quota reservation therefore never spans the body read. The
middleware already buffers every `/api/v1` body before the route runs, so this
order is a second line, not the only one.

```mermaid
sequenceDiagram
  participant C as API client (X-API-Key)
  participant A as project-forge
  participant T as Session dir in FORGE_TEMP_DIR
  participant AI as AI provider (optional)
  participant P as planforge service
  participant G as GitHub
  participant D as SQLite
  C->>A: POST /api/v1/generate
  opt AI provider configured
    A->>AI: intake enrichment
  end
  A->>P: POST /api/generate (Bearer service token)
  P-->>A: SSE done event with outputTarGz
  A->>T: untar scaffold (refuses links, .git, root .forge-meta.json and .forge-published)
  A->>T: write .forge-meta.json (exclusive create)
  opt AI provider configured
    A->>AI: post-scaffold review
  end
  A-->>C: ok, sessionId, preview
  C->>A: GET /api/v1/preview?sessionId=...
  A->>T: owner and 1h TTL check (404, expired dir removed)
  A-->>C: ok, sessionId, preview
  C->>A: POST /api/v1/publish with sessionId
  A->>A: read + parse the bounded body first (413 too large, 500 invalid JSON)
  A->>D: reserveUsage (429 at 10 in 24h)
  A->>T: owner and TTL check (404, expired dir removed)
  A->>T: create .forge-published (409 if present)
  A->>G: POST /user/repos (public), then git push
  A->>D: confirmUsage (releaseUsage on any failure)
  A->>T: remove session dir
  A-->>C: ok, result with repoUrl, cloneUrl, projectName
```

### 3. The planforge boundary

`lib/planforge-client.ts` is the only integration with the planning and
scaffolding toolchain. It POSTs to
`${PLANFORGE_URL}/api/generate` with a `Bearer ${PLANFORGE_SERVICE_TOKEN}`
header, consumes an SSE stream, and untars the base64 gzipped result into the
request temp dir. The planforge container runs scaffoldkit internally; this app
ships no Python and no scaffoldkit venv (see the Dockerfile and ADR-0002).
`lib/planforge-output.ts` then resolves the scaffolded artifacts via the
generated `planforge-index.json` when present, falling back to legacy root
paths for older planforge installations that do not emit one.

The other outbound calls are the GitHub REST API and `git push` (publish
routes, and `lib/github.ts` for the broker check) and the optional AI provider
(`lib/ai-provider.ts`).

### 4. Config loading

Configuration is environment-variable based (no config file). Values are read
directly from `process.env` at the point of use, for example `PLANFORGE_URL`,
`PLANFORGE_SERVICE_TOKEN`, `FORGE_TEMP_DIR`, `DATABASE_URL`, `NEXTAUTH_SECRET`,
the optional AI-provider keys, and the optional `ALLOWED_GITHUB_LOGINS`
allowlist. See [configuration.md](configuration.md) for the full list and which are
required.

### 5. Persistence

Prisma over **SQLite** (`prisma/schema.prisma`, `provider = "sqlite"`). The
client is a cached singleton in `lib/db.ts`. The schema is changed through
committed migrations in `prisma/migrations/`; the container applies them at
start with `prisma migrate deploy` through `scripts/start.sh` (see
[Database migrations](deployment.md#database-migrations)). Core models: `User`,
`ApiToken`, and `UsageLog` (one row per project published through the v1 API,
also the basis for rate limiting). Credentials are not stored in plaintext:
`ApiToken` keeps an HMAC digest (`lib/db.ts`), and `User.githubPat` keeps the
GitHub token as AES-256-GCM ciphertext (`lib/github-pat.ts`, see
[Secret handling](#7-secret-handling)).

### 6. Rate limiting

`reserveUsage(userId, tokenId)` in `lib/db.ts` checks the quota and takes a
slot in one SQL statement (`INSERT ... SELECT ... WHERE count < 10`), so
parallel requests cannot all pass the same count. It counts `UsageLog` rows
for the user in the trailing 24 hours against `RATE_LIMIT_PER_DAY` (10). The
inserted row has no `repoUrl` yet (a reservation, hidden from the project
list). `confirmUsage` sets the `repoUrl` after a successful push;
`releaseUsage` deletes the reservation when the request fails, so a failed
attempt does not count. A reservation also stops counting after
`RESERVATION_TTL_MS` (15 minutes), so a request killed without releasing it
(process crash) cannot burn quota for the whole window; a reservation row still
without a `repoUrl` after `LEAKED_RESERVATION_MAX_AGE_MS` (24 hours, the quota
window, so it already takes part in no count) belongs to a request that died
long ago and is deleted, for every user, by the next `reserveUsage` before its
quota check. The atomicity relies on
SQLite serializing writers. It is consumed only by the publish path
(`app/api/v1/publish`) and the one-shot `POST /api/v1/projects`; `preview`
and the list/delete endpoints are unmetered. The paid generate routes share a
20-calls-per-hour per-user budget and the magic-fill routes (the web form's
`POST /api/ai-assist` and the API-key `POST /api/v1/ai-assist`) share a separate
60-calls-per-hour one, both keyed by the user id and held in process memory
(`lib/generate-rate-limit.ts`).

Failed credentials sign-ins are limited separately by `lib/signin-rate-limit.ts`:
per submitted email and per client address, with counters in process memory (per
process, reset on restart).

Registration attempts (`POST /api/auth/register`) are limited by
`lib/register-rate-limit.ts`: 5 per hour per client address (the last
`X-Forwarded-For` entry, so the same single trusted proxy hop as sign-in:
behind the proxy that entry is the peer address the proxy appended; without a
proxy Next uses the socket address, but a client can set its own
`X-Forwarded-For`, so the limit relies on the proxy. The shared fallback
counter with the same cap applies only when the last entry is not an IP
address).
Every request past the cheap body and format checks counts, successful
registrations included, and the count is taken before the database lookup and
bcrypt, so a caller over the limit costs neither. Counters are in process
memory, per process, reset on restart.

Identity-broker registrations (`POST /api/auth/register-from-project-pilot`) have
their own budget in the same module: 60 per hour per client address, taken
after the cheap 400 checks and before the GitHub verification call, answered
with 429 `rate_limited`. Every call from project-pilot's server shares one
address and thus one budget.

### 7. Secret handling

Users' GitHub tokens are encrypted at rest by `lib/github-pat.ts`: AES-256-GCM
with a random 12-byte IV per write, stored as `v2:<iv>:<tag>:<ciphertext>`
(base64url) in `User.githubPat`. The id of the user row is the GCM associated
data, so a value copied into another user's row does not decrypt there. The key
is `GITHUB_PAT_ENCRYPTION_KEY`, or `NEXTAUTH_SECRET` when that is unset, fed
through HKDF-SHA256 with a purpose-specific label that names the version. Every
write goes through `encryptGithubPat`, which needs the row id and only writes
`v2:`; reads go through `readGithubPat`, which returns null (not connected) for
a value that does not decrypt (wrong key, tampered, another row's). Legacy
plaintext is still read, and is rewritten as `v2:` on first use with a
compare-and-swap on the value read; the same rewrite runs for every remaining
row in a one-off batched sweep that `instrumentation.ts` starts after the
start-up check, without waiting for it. The earlier `v1:` form (no associated
data) is not read: such a value reads as not connected, the row is left as it
is, and the sweep only counts it in its log line. What the binding does and does
not cover is in [deployment.md](deployment.md#required-secrets) under "What the
binding covers".
The
token is decrypted in memory by the routes that use or check it (publish,
connected status, the broker's refresh decision) and returned to
nobody: `GET /api/dashboard/pat` answers only `connected` and `kind`
(`oauth` or `manual`, from the token prefix), and the session JWT carries no
copy of the OAuth access token.

The publish path sanitizes any embedded GitHub PAT with the shared
`lib/scrub-secrets.ts` before the message reaches logs. It masks the
`x-access-token:...@`, `https://...@` and `http://...@` remote URL forms (the
whole userinfo, so `https://user:<hex>@host` masks too) and the
`gho_/ghp_/ghu_/ghs_/github_pat_` token shapes even when the token follows a
word character (`my_ghp_...`, `x_github_pat_...`); the accepted price is
over-masking a word that ends in a prefix (`highs_...` masks as
`highs_***`). The unprefixed classic 40-hex PAT is masked only in credential
context: a `token`, `Authorization`, `bearer`, `password`, `secret`, `pat` or
`x-access-token` word that needs no word boundary (so it also counts inside
an env or camelCase name: `GITHUB_TOKEN=`, `db_password=`, `githubPat:`), an
optional name suffix (`_value`, `_hash`, `_key`, `string`: `token_value=`,
`password_hash:`), then an optional run of up to 1024 separators (space, `:`,
`=`, `=>`, `->`) with one optional quote on each side (plain, backtick,
typographic or guillemet quotes, each behind up to three backslashes for JSON
escaping; `{"token": "<hex>"}` and `\"token\": \"<hex>\"` match), then the
hex; so a bare 40-hex
git commit SHA in push or log output stays readable, while a SHA right after
a context word is masked as the accepted false positive. Client-facing
publish failures are fixed reason sentences or a generic sentence with a
reference id (`lib/publish-error.ts`), so git stderr, temp-dir paths and
remote URLs never reach clients. AI provider keys and the planforge service
token are read from env only.

The GitHub token reaches `git push` through `publishInitialCommit()` in
`lib/publish-git.ts` and nowhere else, and not through an argument: the push
goes to the clone URL with the user name `x-access-token` and no password (the
user name keeps a host `url.<base>.insteadOf` for the plain origin prefix from
rewriting the push to ssh or to another origin or user), and the token is in
the environment of that one process only (`PROJECT_FORGE_PUSH_TOKEN`, not in the environment of `init`,
`config`, `add` or `commit`). Two extra `GIT_CONFIG_*` pairs for the push first
clear every configured credential helper (host, user and repository config, so
a host `store` helper is never handed the token) and then add an inline helper
scoped to the origin of the clone URL that prints `x-access-token` and the
token from that variable. Another origin, also one git config rewrites the URL
to, gets no `Authorization` header, and a clone URL that is not `https` gets no
token. The token is therefore not in the process list, in `.git/config` or any
other file under `.git`, or in a credential store. It is still readable from
the environment of the push process and its children by the same user and
root, and git children can outlive a push that hits its timeout, so the token
can stay in their environment until they end. A rewrite the host defines for
exactly the push URL with the user name is still followed. A `~/.netrc` entry
for the clone host is tried first (its login is never sent, its password may be
offered under `x-access-token`), and a server that accepts it runs the push as
that identity.

### 8. Authentication surfaces

| Entry point | Credential | Who can use it |
|---|---|---|
| Email/password sign-up (`POST /api/auth/register`) and sign-in | Email and a password of at least 8 characters | Anyone who can reach the instance |
| GitHub sign-in (NextAuth GitHub provider) | GitHub OAuth; the OAuth token is stored as the publish credential. A sign-in whose GitHub-verified email belongs to a password account gets its own account (under `github-<id>@noreply`) and never touches the password account | Anyone with a GitHub account, when `GITHUB_ID` and `GITHUB_SECRET` are set |
| Broker registration (`POST /api/auth/register-from-project-pilot`, see [api.md](api.md#broker-registration)) | A GitHub access token, verified against GitHub's `GET /user`; the email the user row is keyed on is checked against `GET /user/emails` (needs `user:email`) | Any GitHub login, or only the logins in `ALLOWED_GITHUB_LOGINS` when it is set |
| v1 API (`/api/v1/*`) | `X-API-Key` header with a `pf_` token, validated by `validateApiToken` | Holders of a token issued in the dashboard or by broker registration |

`ALLOWED_GITHUB_LOGINS` limits only broker registration; sign-up and GitHub
sign-in are open to anyone who can reach the instance.

## CI/CD Architecture

The pipelines run on GitHub Actions in three workflows:

- `ci.yml` (pushes to `main` and `release/*`, PRs to `main`, also called by the
  release workflow) on Node 24:

  1. `npm ci --no-audit --no-fund`
  2. `npx prisma generate`
  3. `npx tsc --noEmit --skipLibCheck` (typecheck)
  4. `Migrations match schema.prisma` (`sh scripts/check-migrations.sh`:
     applies `prisma/migrations` to a fresh SQLite file and fails when
     `prisma migrate diff` finds a difference to `prisma/schema.prisma`)
  5. `npm run lint` (ESLint)
  6. `Forbid next/font/google` (a grep guard that fails when `next/font/google`
     is imported; fonts are vendored in `app/fonts` and loaded with
     `next/font/local`)
  7. `npm run build` (`next build`)
  8. `sqlite3 --version` (the `scripts/start.sh` tests use the real binary)
  9. `npm run test:coverage` (`vitest run --coverage`, with the coverage
     thresholds from `vitest.config.ts`; includes the `scripts/start.sh`
     tests)

  A second job, `docker-build`, builds the image (no push), checks that it
  carries `scripts/start.sh`, the migrations and `sqlite3`, then starts it with
  generated dummy values (production hardening flags, a SQLite file on a
  tmpfs) and polls `/api/health` until a 90 second deadline (the job as a
  whole has a 15 minute timeout); any answer but 200 with `{"ok":true}` fails
  the job and prints the container logs, and the container is always removed.

- `audit.yml` (PRs and pushes to `main`): npm audit gate. HIGH or CRITICAL
  advisories fail unless an entry in `.github/audit-allowlist.json` (GHSA id,
  reason, review date) covers them; `scripts/audit-gate.mjs` classifies the
  result.
- `release.yml` (tags `v*`): runs `ci.yml`, then creates a GitHub Release whose
  notes are the `CHANGELOG.md` section headed `## [X.Y.Z]` for the tag version.

## Testing Strategy

Test runner: **Vitest** with `happy-dom`. Integration and unit tests live under
`tests/` (`tests/integration/`, `tests/unit/`) and exercise the route handlers
and `lib/` modules directly. Run with `npm test` or `npm run test:watch`;
`npm run test:coverage` also applies CI's coverage thresholds.

## Decisions

See the [ADR log](adrs/) for architectural decisions and their rationale.
