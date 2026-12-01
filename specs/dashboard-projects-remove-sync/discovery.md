# Discovery: dashboard-projects-remove-sync

Repository: project-forge, read at base_commit
`0c65b64d7b2ece2d940d49a7b1e87ce4e7a13942` (worktree HEAD equals it).
commands_ref: the same commit.

Marking: **[fact: path]** was checked in the repository at base_commit;
**[inference]** was not checked and is a reading or an expectation.

## Request in one paragraph

On /dashboard the card "Your projects" lists the user's published
repositories, but the user cannot remove an entry whose GitHub repository is
already gone (L3 to L6). The operator chose both options (L8): (a) remove one
entry from project-forge with a confirmation, session-authenticated, GitHub
untouched (L9 to L11); (b) sync with GitHub using the user's stored token:
check the token first, show the repositories not found, remove them only after
a confirmation, update the link of a renamed repository instead of removing
it, no sync for users without a stored token (L12 to L18). Removed entries
keep counting toward the daily publish limit (L23, L24). GitHub answers 404
for deleted and for invisible repositories alike (L25, L26).

## Code the request touches

- Card: `components/dashboard/ProjectsCard.tsx` [fact]. Client component;
  fetches `GET /api/dashboard/projects` once on mount, renders states
  loading / error / empty / ready; ready lists `{id, repoUrl, projectName,
  createdAt}`, renders the name as an external link only for http(s) URLs
  (`isHttpUrl`), shows "N more projects not shown" when `total` exceeds the
  listed rows. No remove control, no refresh after mount.
- Mounted in `app/(dashboard)/dashboard/page.tsx:103` [fact]. The page already
  reads `githubPatConnected` from `GET /api/dashboard`
  (`app/api/dashboard/route.ts:34`, `readGithubPat(user) !== null`) [fact]:
  a ready-made signal for "user has a stored token" (L17, L18).
- Dashboard list route: `app/api/dashboard/projects/route.ts` [fact]. Only
  `GET`; session via `getServerSession(authOptions)`, 401 without
  `session.user.id`; filter `userId`, `repoUrl not null`, `deletedAt null`;
  limit default 20, max 50; returns `total`. `projectName` is the last path
  segment of `repoUrl`.
- Existing removal (API token only): `DELETE /api/v1/projects?id=` in
  `app/api/v1/projects/route.ts:92-126` [fact]. Owner check via
  `findFirst({id, userId})`, 404 unknown, 409 already deleted, then
  `update({deletedAt: new Date()})`. Documented in `docs/api.md:89-100` and
  `public/openapi.json` (operation `deleteProject`) [fact]. The new
  session-authed removal can mirror this logic [inference].
- Data model: `prisma/schema.prisma` model `UsageLog { id, userId, tokenId,
  createdAt, repoUrl?, deletedAt? }` [fact]. An "entry" is a UsageLog row with
  `repoUrl` set. No owner/name columns: owner and repo name must be parsed
  from `repoUrl` [fact: schema; parsing is inference]. `repoUrl` is
  GitHub's `html_url` from repo creation (`app/api/v1/projects/route.ts:342`)
  [fact]; the publish route `app/api/v1/publish` is the other writer
  [fact: docs/api.md:7-9; not read in detail].
- Quota: `reserveUsage` in `lib/db.ts:129-170` counts every row of the last
  24 h with `repoUrl IS NOT NULL`, soft-deleted included (comment
  `lib/db.ts:120-121`, SQL `lib/db.ts:148-154`) [fact]. So a soft delete
  (`deletedAt`) keeps the count as L23/L24 want; a hard delete or setting
  `repoUrl` to NULL would free quota and break that rule [inference from the
  SQL]. Updating `repoUrl` to a new non-null URL on rename keeps the row
  counted [inference from the SQL].
- Stored GitHub token: `lib/github-pat.ts`, `readGithubPat(user)` decrypts
  `User.githubPat` (AES-GCM, `v1:` prefix), returns null when missing or
  unreadable [fact]. Tokens are an OAuth `gho_` token or a manual `ghp_` PAT,
  both with repo scope (comment `lib/github-pat.ts:4-5`) [fact].
- GitHub helper: `lib/github.ts` `fetchGitHubUser(accessToken)` calls
  `GET https://api.github.com/user` with a 5 s timeout
  (`GITHUB_USER_TIMEOUT_MS`), throws `GitHubAuthError` on 401/403/404 and
  `GitHubUnreachableError` on network errors and other non-OK answers [fact].
  Usable for the "check the token first" safeguard (L15) [inference]. There is
  no helper yet for `GET /repos/{owner}/{repo}` [fact: no such call in lib/].
- Session staleness: `lib/session-cutoff.ts` `isStaleSession(authAt,
  sessionsValidAfter)` is used by `app/api/dashboard/pat/route.ts:34` and
  `app/api/dashboard/tokens/route.ts:38` [fact], not by
  `app/api/dashboard/tokens/[id]/route.ts` (DELETE revoke) nor by the
  projects GET [fact]. A route that reads and uses the stored GitHub token
  (sync) is in the same position as the PAT route [inference].
- Middleware: `middleware.ts` gates `/dashboard`, `/create`, `/settings` pages
  by session and `/api/v1/*` by presence of `X-API-Key`; `/api/dashboard/*`
  is not in its matcher, each route checks the session itself [fact]. No
  CSRF/Origin check in middleware [fact]; existing session-authed mutations
  (`DELETE /api/dashboard/tokens/[id]`, `POST /api/dashboard/pat`) rely on the
  NextAuth session cookie only [fact for the code; cookie SameSite default is
  inference].
- Confirmation UI: `components/DialogShell.tsx` and
  `components/ConfirmModal.tsx` exist [fact]; ConfirmModal is specific to the
  create flow (props `projectName, taskCount, waveCount`). The settings page
  has a revoke-token confirmation flow (`app/(dashboard)/settings/page.tsx:23,
  42, 127`) [fact], a likely pattern for a per-entry confirmation [inference].
- Docs: `docs/api.md` documents only `/api/v1` and the quota rule
  (`docs/api.md:7-12`) [fact]; `docs/architecture.md:74` lists the v1
  projects route [fact]. Dashboard routes are not in `public/openapi.json`;
  `tests/integration/openapi-contract.test.ts` scans only
  `app/api/v1/**/route.ts` [fact], so a new `/api/dashboard/...` route needs
  no OpenAPI entry, while a new `/api/v1` route would [inference].

## How the repository tests today

- Runner: vitest 4, `vitest.config.*` with `environment: 'happy-dom'`,
  setup `tests/setup/forge-temp-dir.ts`, coverage thresholds incl. per-file
  floors for several dashboard routes [fact]. Tests live in
  `tests/unit/*.test.ts(x)` and `tests/integration/*.test.ts` [fact].
- `package.json` scripts: `test` = `vitest run`, `typecheck` =
  `tsc --noEmit`, `lint` = `eslint .` [fact].
- CI `.github/workflows/ci.yml`: npm ci, prisma generate, tsc, migration
  check (`scripts/check-migrations.sh`), lint, font guard, ... [fact, first 40
  lines read]. A schema change would need a migration under
  `prisma/migrations/` (latest `20261116000000_user_sessions_valid_after`)
  [fact]; the request needs none if soft delete and a `repoUrl` update suffice
  [inference].
- Patterns to follow:
  - `tests/integration/dashboard-projects-route.test.ts`: mocks `next-auth`
    `getServerSession` and `@/lib/db` prisma with an in-memory fixture whose
    `where` is applied for real [fact].
  - `tests/unit/dashboard-projects-card.test.tsx`: renders `ProjectsCard`
    with `fetch` stubbed via `vi.stubGlobal` [fact].
  - `tests/unit/github.test.ts`: spies on `globalThis.fetch` for GitHub calls
    [fact].
  - Also relevant: `tests/integration/cross-user-isolation.test.ts`,
    `tests/integration/dashboard-token-management.test.ts`,
    `tests/integration/v1-projects-list-clamp.test.ts`,
    `tests/unit/dashboard-page-github-state.test.tsx` [fact: exist; contents
    not read in full].

## Test command

Test command at commands_ref: unit

I read `git show 0c65b64:.spec-gate/commands.yaml`: `unit` has argv
`["npx", "vitest", "run", "{selector}"]`, which runs one repository test
file (selectors from `discovery` argv `npx vitest list --filesOnly`);
`typecheck` (`npm run typecheck`) and `lint` (`npm run lint`) do not run tests.

## Facts about GitHub (not checked here)

- [inference, not checked in this run] `GET /repos/{owner}/{repo}` answers
  301 with the new location for a renamed or transferred repository, and
  `fetch` follows redirects by default, so the final response's `html_url`
  would carry the new name; a transfer to another owner looks the same as a
  rename to the client.
- [from the ticket L25, L26] 404 for both deleted and not-visible
  repositories.

## Could not be determined

- Whether any existing `repoUrl` values are not `https://github.com/<owner>/<repo>`
  (for example from `app/api/v1/publish` or older data); not checked against
  data, only code.
- Production data volume per user (how many entries a sync would check).

## Open questions

1. Which entries does a sync check: all of the user's non-deleted entries, or
   only those shown on the card (up to 20 of `total`)? Is there an upper bound
   on GitHub calls per sync (GitHub rate limit, request duration)?
2. Rename/transfer (L16, L17): when GitHub redirects to a repository with a
   different owner (transfer, not rename), update the link too, or treat it
   differently? Is the link updated automatically during sync or only after
   the same confirmation as the removals?
3. 404 ambiguity (L25, L26): how should the confirmation word the list
   ("not found or not accessible with your token") so the user does not
   remove an entry that still exists but is invisible to the token?
4. Per-repository results other than 200/301/404 (403, 429 rate limit, 5xx,
   timeout): reported as "could not be checked" and never removed? Does one
   such error abort the whole sync?
5. Token check (L15): what happens when the token is invalid (401) vs GitHub
   unreachable: error message on the card and no list, or a hint to reconnect
   GitHub in settings?
6. Confirmation of the sync removals: does the remove step remove exactly the
   ids the user confirmed (sent back by the client) and must the server
   re-verify ownership and not-deleted state for each id? Should it re-check
   GitHub before removing?
7. Users without a stored token (L17, L18): hide the sync control, or show
   it disabled with a hint to connect GitHub?
8. Per-entry removal route shape: a new session-authed
   `DELETE /api/dashboard/projects?id=` (mirroring v1: 404 unknown/foreign,
   409 already deleted), and should it and the sync route apply the
   `isStaleSession` cutoff like `app/api/dashboard/pat/route.ts`?
9. Entries whose `repoUrl` is not a parsable GitHub repository URL: skipped
   by sync and shown as "not checked", or left out silently?
10. After a removal or sync, does the card reload the list (and `total`), and
    what does it show when the last entry is gone?
11. Should `GET /api/v1/projects?includeDeleted=true` show sync-removed
    entries the same as API-removed ones (same `deletedAt` mechanism)? And is
    any documentation change wanted (docs/api.md describes only `/api/v1`)?

## Embedded instructions

None found in the ticket or the repository content read.
