# Configuration: project-forge

Environment variables read by the `app` container. Copy `.env.example` to
`.env` and fill in the required values before running `make deploy` or
`docker compose up`. For Docker deploys, also follow
[deployment.md](deployment.md): the database path needs no setting
(`docker-compose.yml` keeps it on the persistent volume), and deploys that run
`docker compose -f docker-compose.yml` skip `docker-compose.override.yml`, so
their secrets belong in `.env`.

## Required

| Variable | Description |
|---|---|
| `NEXTAUTH_SECRET` | Random secret (`openssl rand -hex 32`), at least 32 characters: a shorter value makes the production server refuse to serve, and keeps the dev server's GitHub token sweep from starting |
| `NEXTAUTH_URL` | Public URL (e.g. `https://project-forge.example.com`) |
| `DATABASE_URL` | SQLite path for local development (`.env.example` ships `file:./db/project-forge.db`). In Docker the container gets `file:/data/project-forge.db`; the `.env` value does not reach it. Use `FORGE_DATABASE_URL` (below) to change the container path. |
| `PLANFORGE_URL` | URL of the planforge HTTP service. Only local development needs it: uncomment it in `.env` (`http://localhost:8223`, as `.env.example` ships it). `docker-compose.yml` sets the container's value itself (`${FORGE_PLANFORGE_URL:-http://planforge:8223}`, below), so this `.env` value does not reach the container. |
| `PLANFORGE_SERVICE_TOKEN` | Shared bearer token for the planforge HTTP service. Generate with `openssl rand -hex 32`. Same value in both `app` and `planforge` containers. |

> Publishing a repo uses each **user's own** GitHub credential (the OAuth token
> from GitHub sign-in or a classic PAT saved in Settings, see
> [GitHub publishing](api.md#github-publishing)), not a platform-wide token.
> There is no server-level `GITHUB_TOKEN` or `GITHUB_OWNER` env var. For OAuth
> sign-in, set the optional `GITHUB_ID` / `GITHUB_SECRET` below.

With `docker-compose.yml`, `FORGE_TEMP_DIR` and `DATABASE_URL` are fixed in the
service's `environment:` block, which takes precedence over `.env`. The
container path in `FORGE_TEMP_DIR` is fixed on purpose: the `forge_tmp` volume
is mounted at `/tmp/project-forge` and the hourly prune cron cleans exactly
that path (see [deployment.md](deployment.md#session-cleanup)), so changing it
in `docker-compose.override.yml` would leave the volume and the prune pointing
at the old path. The container's `PLANFORGE_URL` is
`${FORGE_PLANFORGE_URL:-http://planforge:8223}`: `FORGE_PLANFORGE_URL` is a
compose-only knob read from `.env` or the shell (compose only; the app does
not read it), and it is the one that survives deploys that run
`docker compose -f docker-compose.yml` and skip the override; the
`PLANFORGE_URL` in `.env` is for local development and does not reach the
container. The container's `DATABASE_URL` is
`${FORGE_DATABASE_URL:-file:/data/project-forge.db}`: set `FORGE_DATABASE_URL`
in `.env` or the shell to use another file on the `forge_db` volume (compose
only; the app does not read it). The full precedence, including the override
and `docker compose -f docker-compose.yml` deploys that skip it, is in
[deployment.md](deployment.md#database-location).

## Optional

AI provider: the first configured provider wins, in this order: local (needs
both `LOCAL_AI_BASE_URL` and `LOCAL_AI_MODEL`), Groq (`GROQ_API_KEY`), OpenAI
(`OPENAI_API_KEY`). A configured provider enables magic fill, AI intake
enrichment, and the AI part of the post-scaffold review; without one, intake
mapping and the scaffold review stay deterministic.

| Variable | Description |
|---|---|
| `OPENAI_API_KEY` | Enables the AI features with OpenAI (`gpt-4o-mini`); used when neither a local provider nor Groq is configured |
| `GROQ_API_KEY` | Enables the AI features with Groq; used when no local provider is configured |
| `GROQ_MODEL` | Groq model id (defaults to `openai/gpt-oss-120b`). Set it when Groq retires the default. Reasoning handling (low effort, extra token budget) applies only to `openai/gpt-oss-*`; other Groq reasoning models are not supported. |
| `LOCAL_AI_BASE_URL` | Base URL of a local OpenAI-compatible endpoint; takes effect only together with `LOCAL_AI_MODEL` |
| `LOCAL_AI_MODEL` | Model name for the local AI endpoint |
| `LOCAL_AI_API_KEY` | Optional API key for the local AI endpoint |
| `GITHUB_ID` | GitHub OAuth app Client ID. Set the OAuth app's authorization callback URL to `<NEXTAUTH_URL>/api/auth/callback/github`; sign-in requests the scopes `repo`, `workflow`, and `user:email`. |
| `GITHUB_SECRET` | GitHub OAuth app Client Secret |
| `ALLOWED_GITHUB_LOGINS` | Comma-separated allowlist of GitHub logins permitted to register via the project-pilot broker. Unset/empty = accept any. |
| `FORGE_TEMP_DIR` | Directory for temporary build artifacts (defaults to `/tmp/project-forge`) |
| `PLANFORGE_CONTEXT` | Compose-only, optional. Build context of the `planforge` image; default is the pinned agent-planforge git URL in `docker-compose.yml`. Set to `../agent-planforge` to build from a local checkout, see [Planforge version](deployment.md#planforge-version). |
| `FORGE_DATABASE_URL` | Docker only, read by compose (not by the app) from `.env` or the shell: the container's `DATABASE_URL`. Unset or empty = `file:/data/project-forge.db`. It must point onto the `forge_db` volume (below `/data`, after `..` and symlinks are resolved): the production container start refuses any other path. See [deployment.md](deployment.md#database-location). |
| `FORGE_PRE_MIGRATE_COPIES_WARN` | Docker container start (`scripts/start.sh`), read from `.env`: warn when more than this many `*.pre-migrate-*` copies lie in the database's directory. Unset or empty = 5; `0` warns on any copy; a value that is not a whole number from 0 to 999999999 gets a warning and the default. It only warns: nothing deletes a copy. See [deployment.md](deployment.md#pre-migrate-copy). |
| `FORGE_ALLOW_DATABASE_OUTSIDE_VOLUME` | Docker container start (`scripts/start.sh`, `NODE_ENV=production` only). Exactly `1` lets the start use a database path that is not on the `forge_db` volume (it warns); any other value does not. Left set, it switches the volume check off for every later start, and the data then lives where you put it. See [deployment.md](deployment.md#database-location). |
| `FORGE_DB_VOLUME_DIR` | Docker container start (`scripts/start.sh`, `NODE_ENV=production` only): the directory where the volume is mounted. Unset or empty = `/data`, where `docker-compose.yml` mounts `forge_db`. Change it only if you mount the volume elsewhere; its path must contain no whitespace or backslash. See [deployment.md](deployment.md#database-location). |
| `FORGE_ALLOW_NEW_DATABASE` | Docker container start (`scripts/start.sh`), one start only, remove afterwards. Exactly `1` lets the start create a new, empty database although the database file is missing or has 0 bytes and other database files lie in its directory, or although the directory of the database path does not exist; any other value does not. Left set, it switches that check off for every later start. See [deployment.md](deployment.md#no-database-file-at-the-path). |
| `GITHUB_PAT_ENCRYPTION_KEY` | Key for encrypting the users' GitHub tokens (`User.githubPat`) at rest with AES-256-GCM. Each stored value is `v2:<iv>:<tag>:<ciphertext>` and is bound to its user row (the user id is the GCM associated data), so a value copied into another user's row does not decrypt there; legacy plaintext values are still read and are rewritten as `v2:` on first use and by the start-up sweep, and values in the earlier `v1:` form are not read (those users connect GitHub again). Optional: unset or empty = a key derived from `NEXTAUTH_SECRET` with HKDF-SHA256 and a purpose-specific label. When set, at least 32 characters (`openssl rand -hex 32`); a shorter value or a placeholder makes the production server refuse to serve. Changing the key in effect (this one, or `NEXTAUTH_SECRET` while this is unset) makes every stored GitHub token unreadable: those users show as not connected and connect GitHub again. See [Required secrets](deployment.md#required-secrets). |
| `API_TOKEN_HASH_SECRET` | HMAC-SHA256 key for hashing API tokens (`pf_*`) at rest. Defaults to `NEXTAUTH_SECRET` when unset. Changing whichever key is in effect invalidates all previously issued API tokens: every existing token is then rejected and its owner has to issue a new one, because the stored hashes cannot be recomputed (the plaintext is not kept). `scripts/backfill-api-token-hashes.js` is the one-off 0.7.0 expand/contract migration that hashed the then-plaintext `token` column ahead of dropping it, not a key-rotation tool: with the plaintext column gone it reports "nothing to expand" and rehashes nothing. See [Hash key](deployment.md#hash-key). |
