---
id: dashboard-projects-remove-sync
source: source/meta.json
base_commit: 0c65b64d7b2ece2d940d49a7b1e87ce4e7a13942
commands_ref: 0c65b64d7b2ece2d940d49a7b1e87ce4e7a13942
status: proposed
retired_ids: [DF-2]
---

# Dashboard "Your projects": remove entries and sync with GitHub

## Goal

- GOAL: A signed-in user can bring the "Your projects" card on /dashboard in line with GitHub, by removing one entry after a confirmation or by a sync with the stored GitHub token that removes confirmed not-found entries and updates confirmed changed links, without touching any GitHub repository.

## Context

The card is `components/dashboard/ProjectsCard.tsx`, mounted in
`app/(dashboard)/dashboard/page.tsx`. It fetches `GET /api/dashboard/projects`
(`app/api/dashboard/projects/route.ts`) once on mount and lists usage rows
with a `repoUrl` and no `deletedAt`, newest first. It has no remove control
today. An entry is a `UsageLog` row (`prisma/schema.prisma`); its `repoUrl`
is GitHub's `html_url` written at repository creation
(`app/api/v1/projects/route.ts`).

The existing removal is API-token only: `DELETE /api/v1/projects?id=` in
`app/api/v1/projects/route.ts` checks the owner, answers 404 for an unknown
or foreign id and 409 for an already removed one, and sets `deletedAt`. The
daily publish limit (`reserveUsage` in `lib/db.ts`) counts every row with a
non-null `repoUrl`, soft-deleted rows included, so a soft delete and a link
update to another non-null URL both keep the count (request lines L23, L24).

The stored GitHub token is read with `readGithubPat` (`lib/github-pat.ts`);
`GET /api/dashboard` already returns `githubPatConnected`
(`app/api/dashboard/route.ts`). `fetchGitHubUser` in `lib/github.ts` calls
`GET https://api.github.com/user` and classifies a rejected token
(`GitHubAuthError`) apart from an unreachable GitHub
(`GitHubUnreachableError`). There is no helper for
`GET /repos/{owner}/{repo}` yet. GitHub answers 404 both for a deleted
repository and for one the token cannot see (L25, L26), so a not-found
entry is only a candidate, never removed without the user's confirmation.
`isStaleSession` (`lib/session-cutoff.ts`) is applied by
`app/api/dashboard/pat/route.ts` and answers 401 for a session issued before
the user's `sessionsValidAfter`.

The sync has two server steps (DF-5): a check that changes nothing and
returns three lists (not found, link changes, unchecked), and an
apply step that receives the entries the user confirmed, looks each one up
on GitHub again and only then removes or updates it. The seven questions of
the first pass were answered by the operator (DC-1 to DC-7): all live
entries up to 100 lookups, every link change only after confirmation, other
results reported and kept, a rejected token told apart from an unreachable
GitHub, a disabled sync control with a hint for users without a token, the
stale-session cutoff on both routes, and a recheck before removal. The
cold read showed that the apply step must know which list a confirmed id
came from (DF-5): the removal rule and the relink rule give different
results for the same recheck answer. Three later answers complete it: the
card reloads its list after a removal or an apply (DC-8), a letter-case
difference is no link change (DC-9), and each sync step runs at most 5
GitHub requests at once within 60 seconds (DC-10, AC-19), on top of the
5 second bound per request of DF-8.

Discovery questions settled without a question: the wording of the
not-found list follows from L25 and L26 (AC-10); ownership and removed-state
checks of every removal mirror the existing v1 removal (AC-4, DF-1); the
card after a removal uses its existing empty state (AC-2); removal is the
same soft delete as the API removal, so `GET /api/v1/projects?includeDeleted=true`
lists it like an API removal (AC-3, L20 to L22); no public API documentation
changes, because the new routes are dashboard routes outside `/api/v1`
(NG-4).

## Acceptance

- AC-1: Each entry listed on the "Your projects" card has a remove control; activating it opens a confirmation that names the entry's project name, and cancelling the confirmation sends no removal request and leaves the entry listed.
  - source: SL-4, SL-5, SL-8, SL-9, SL-10
  - owner: LanNguyenSi
- AC-2: After the user confirms the removal of an entry, the card sends one removal request (DF-1) for that entry's id; when it succeeds the card loads `GET /api/dashboard/projects` again and shows that answer: its entries, the "N more projects not shown" line computed from its `total`, and the existing empty state when it holds no entry; when the removal request fails the entry stays listed.
  - source: SL-10
  - owner: LanNguyenSi
- AC-3: A removal request from a signed-in user for an own entry that is not yet removed sets that entry's `deletedAt`, keeps the row and its `repoUrl` unchanged, and the entry is then no longer returned by `GET /api/dashboard/projects`.
  - source: SL-9, SL-11, SL-20, SL-22
  - owner: LanNguyenSi
- AC-4: A removal request or a sync apply request without a session, for an id that does not exist, for an id of another user's entry, or for an entry that is already removed changes no row.
  - source: SL-9, SL-16
  - owner: LanNguyenSi
- AC-5: The per-entry removal sends no request to GitHub, and the sync check and the sync apply step send only GET requests to GitHub.
  - source: SL-11
  - owner: LanNguyenSi
- AC-6: A removed entry keeps counting toward the daily publish limit: `reserveUsage` counts a soft-deleted row with a `repoUrl` within the last 24 hours like a live one.
  - source: SL-23, SL-24
  - owner: LanNguyenSi
- AC-7: The sync check and the sync apply step each first check the stored GitHub token with `GET https://api.github.com/user`; when that check fails, the step looks up no repository and changes no entry.
  - source: SL-15
  - owner: LanNguyenSi
- AC-8: A sync check or sync apply request from a user without a readable stored GitHub token (`readGithubPat` returns null) is answered with a non-2xx status and `ok: false`, sends no request to GitHub and changes no entry.
  - source: SL-17, SL-18
  - owner: LanNguyenSi
- AC-9: The sync check looks up each checked entry's repository with `GET https://api.github.com/repos/{owner}/{repo}` (DF-4), using the stored token as Bearer token; the check changes no entry, and its not-found list holds, by entry id and project name, every checked entry whose lookup answered 404.
  - source: SL-4, SL-5, SL-8, SL-12, SL-13, SL-14
  - owner: LanNguyenSi
- AC-10: When a sync result lists not-found entries, the card shows them in a confirmation before any removal, with a text containing "not found or not accessible with your GitHub token" and no text stating that the repositories were deleted; cancelling it sends no request that removes or updates an entry.
  - source: SL-15, SL-16, SL-25, SL-26
  - owner: LanNguyenSi
- AC-11: After the user confirms the sync confirmation, the card sends one apply request whose removal list holds exactly the entries of its not-found list and whose relink list holds exactly the entries of its link-change list (DF-5). For each id of the removal list, and only by the removal rule, the apply step looks the entry up on GitHub again and soft-deletes it only when the lookup still answers 404 and the entry is the user's own and not yet removed; when the lookup answers 200, with the same or another full name, the entry is not changed and is reported back as kept, and the card says it was found again; when the lookup gives an answer AC-13 classes as uncheckable (403, 429, 5xx, a timeout under DF-8 or a network error), the entry is not changed and is reported as not checked; an entry the apply reports as not checked (by such an answer or by the budget of AC-19) is shown under the label of AC-13 and is never said to be found again; after the apply answer the card loads `GET /api/dashboard/projects` again and shows that answer as in AC-2.
  - source: SL-16
  - owner: LanNguyenSi
- AC-12: An entry whose repository lookup answers 200 with a `full_name` that differs, compared without regard to letter case, from the owner and name in its `repoUrl` (a rename or a transfer; `fetch` follows GitHub's redirect, so the route sees the final 200 answer) is not in the not-found list and is not removed; the check lists it as a link change with the old and the new full name and writes nothing, and the card shows it in the sync confirmation. A `full_name` that differs only in letter case is no link change: the entry counts as found and unchanged.
  - source: SL-16, SL-17
  - owner: LanNguyenSi
- AC-13: An entry whose repository lookup answers anything other than 200 or 404 (403, 429, 5xx, a timeout or a network error), or whose `repoUrl` has no owner and repository name per DF-4, is neither in the not-found list nor in the link-change list; the check goes on with the other entries and puts it in its unchecked list, the card shows such entries under the label "could not be checked", and the sync never removes or updates them.
  - source: SL-13
  - owner: LanNguyenSi
- AC-14: The sync check walks all of the user's entries that are not removed in the order of DF-6 and makes at most 100 repository lookups per check; an entry without a parsable `repoUrl` goes to the unchecked list without using one of the 100 lookups, the token check `GET /user` is not one of them, and every entry still left once 100 lookups are made is put in the unchecked list and is not looked up.
  - source: SL-12
  - owner: LanNguyenSi
- AC-15: For each id of the relink list, and only by the relink rule, the apply step looks the entry up on GitHub again and, when the lookup still answers 200 with a `full_name` that differs, compared without regard to letter case, from the one in its `repoUrl`, sets the entry's `repoUrl` to the `html_url` of that lookup (DF-7), keeping `deletedAt` null, and reports the entry as updated with its new `repoUrl` and project name; when the lookup answers 404, or 200 with the same full name or one that differs only in letter case, the entry is not changed and is reported back as kept; when it gives an answer AC-13 classes as uncheckable (403, 429, 5xx, a timeout under DF-8 or a network error), the entry is not changed, is reported as not checked and is shown under the label of AC-13. The card then shows an updated entry with its new project name and link.
  - source: SL-17
  - owner: LanNguyenSi
- AC-16: When the token check of a sync fails, the card shows no not-found list; for a token GitHub rejects (401, 403 or 404 on `GET /user`) it shows a hint with a link to /settings to reconnect GitHub, and for an unreachable GitHub (a network error, a timeout or another non-OK answer) it shows a message containing "try again later"; the check route tells the two cases apart in its answer.
  - source: SL-15
  - owner: LanNguyenSi
- AC-17: For a user without a stored GitHub token (`githubPatConnected` false, DF-3), the card shows the sync control disabled together with a hint that links to /settings to connect GitHub, and activating the control sends no sync request.
  - source: SL-17, SL-18
  - owner: LanNguyenSi
- AC-18: The per-entry removal route, the sync check route and the sync apply route answer 401 and change no entry and send no request to GitHub when `isStaleSession` is true for the session's `authAt` and the user's `sessionsValidAfter`.
  - source: SL-9, SL-12
  - owner: LanNguyenSi
- AC-19: Each sync step (the check and the apply) has at most 5 GitHub requests in flight at once and a total budget of 60 seconds from the start of its token check, the token check included; a repository lookup that has not answered when the budget ends is aborted, no further lookup starts, and the step answers. In the check every entry not looked up to an answer within the budget goes to the unchecked list; in the apply every such entry is not changed and is reported as not checked.
  - source: SL-12
  - owner: LanNguyenSi

## Non-goals

- NG-1: The API-token removal `DELETE /api/v1/projects` and the v1 project list keep their behaviour.
  - paths: app/api/v1/projects/route.ts
- NG-2: The daily publish limit rule does not change.
  - paths: lib/db.ts
- NG-3: No database schema change and no migration.
  - paths: prisma/schema.prisma, prisma/migrations/**
- NG-4: The public API documentation and the OpenAPI description do not change; the new routes are dashboard routes.
  - paths: docs/api.md, public/openapi.json
- NG-5: Storage, encryption and reading of the GitHub token do not change.
  - paths: lib/github-pat.ts
- NG-6: The middleware does not change.
  - paths: middleware.ts
- NG-7: No entry is ever erased from the database and no GitHub repository is created, changed or deleted by this change.

## Defaults

- DF-1: The per-entry removal is `DELETE /api/dashboard/projects?id=<id>`, session-authenticated, answering 401 without a session, 400 without an id, 404 for an unknown or foreign id, 409 for an already removed entry and 200 with `ok: true` after setting `deletedAt`.
  - reason: Mirrors the existing removal named in L21 (app/api/v1/projects/route.ts, DELETE) on the card's own route (app/api/dashboard/projects/route.ts), with the session check of that route.
  - affects_behavior: true
- DF-3: The dashboard page passes `githubPatConnected` of `GET /api/dashboard` to the card as a prop, and the card decides from it whether the user has a stored token.
  - reason: app/api/dashboard/route.ts already returns githubPatConnected as readGithubPat(user) !== null, and app/(dashboard)/dashboard/page.tsx reads it into its state and renders ProjectsCard on the same page.
  - affects_behavior: false
- DF-4: Owner and repository name of an entry are the last two path segments of its `repoUrl` when it is an https://github.com/<owner>/<repo> URL.
  - reason: repoUrl is GitHub's html_url https://github.com/<owner>/<repo> (app/api/v1/projects/route.ts, repository creation); the dashboard route already takes the project name as the last segment (app/api/dashboard/projects/route.ts).
  - affects_behavior: false
- DF-5: The sync check is a session-authenticated `POST /api/dashboard/projects/sync` that returns the not-found, link-change and unchecked lists; the confirmed sync is a session-authenticated `POST /api/dashboard/projects/sync/apply` whose JSON body is `{ "remove": [<entry id>, ...], "relink": [<entry id>, ...] }`, and which answers per entry id whether it was removed, updated (with its new `repoUrl` and project name), kept, or not checked (AC-19).
  - reason: The two lists carry the two rules decided in DC-7 and DC-2, so the server never applies one list's rule to an id of the other. Dashboard routes live under app/api/dashboard and check the session themselves (middleware.ts does not match /api/dashboard); tests/integration/openapi-contract.test.ts scans only app/api/v1/**/route.ts, so no OpenAPI entry is needed. The route paths and body shape are seen only by the card.
  - affects_behavior: false
- DF-6: When the user has more than 100 entries that are not removed, the check looks up the 100 newest by `createdAt`, the order the card lists them in.
  - reason: app/api/dashboard/projects/route.ts orders the card's list by createdAt desc, so the entries the user sees on the card are the ones checked first.
  - affects_behavior: true
- DF-7: The apply step takes the new link of a confirmed link change from its own GitHub lookup, never from the request body.
  - reason: repoUrl is always a value GitHub returned to the server (html_url, app/api/v1/projects/route.ts at repository creation), never client input.
  - affects_behavior: true
- DF-8: Every GitHub request of the sync check and the apply step (the token check and each repository lookup) is bounded by 5 seconds, the value of `GITHUB_USER_TIMEOUT_MS`; a repository lookup over it counts as a timeout under AC-13.
  - reason: lib/github.ts bounds its GitHub call with GITHUB_USER_TIMEOUT_MS (5000 ms), the repository's existing per-request bound for GitHub.
  - affects_behavior: true
- DF-9: The 5 second bound of the token check and of each repository lookup (DF-8) and the 60 second budget of a sync step (AC-19) are timed with `setTimeout` and an `AbortController`, not with `AbortSignal.timeout`, so that vitest fake timers drive them in TP-3 and TP-8; the sync therefore does not call fetchGitHubUser as it is, but classifies the token check the same way (401, 403 and 404 rejected, anything else unreachable).
  - reason: lib/github.ts uses AbortSignal.timeout, which vitest fake timers (vi.useFakeTimers, used with the happy-dom environment of vitest.config.ts) do not advance; with setTimeout the tests run the real values of 5 s and 60 s in fake time instead of smaller stand-in values that would leave the real constants untested. The timing mechanism is not visible to a user.
  - affects_behavior: false

## Decisions

- DC-1: The sync checks all of the user's entries that are not removed, with at most 100 GitHub lookups per sync; entries beyond the cap are reported as not checked.
  - question: QN-1
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:50Z
- DC-2: Every link change, a rename and a transfer alike, is shown in the sync confirmation and written only after the user confirms.
  - question: QN-2
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:51Z
- DC-3: Entries whose lookup neither found nor missed the repository, or whose repoUrl is not a GitHub repository URL, do not stop the sync; they are listed as could not be checked and never removed.
  - question: QN-3
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:51Z
- DC-4: A rejected token shows a hint to reconnect GitHub in /settings, an unreachable GitHub shows a try-again-later message, and neither shows a not-found list.
  - question: QN-4
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:51Z
- DC-5: Without a stored token the sync control is shown disabled with a hint to connect GitHub in /settings.
  - question: QN-5
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:51Z
- DC-6: The removal route and the sync routes refuse a stale session (isStaleSession) with 401.
  - question: QN-6
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:51Z
- DC-7: Before removing a confirmed entry the server looks it up again and removes only those still answering 404; an entry found again stays and is reported.
  - question: QN-7
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:29:51Z
- DC-8: After a removal or a sync apply the card reloads `GET /api/dashboard/projects`; the list, the not-shown count and the empty state follow the server.
  - question: QN-8
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:39:00Z
- DC-9: A `full_name` that differs from the stored `repoUrl` only in letter case is not a link change; the entry counts as unchanged.
  - question: QN-9
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:39:00Z
- DC-10: At most 5 GitHub calls are in flight at once, with a total budget of 60 s per sync step, the token check included; entries not looked up within the budget go to the unchecked list.
  - question: QN-10
  - provenance:
    - channel: chat
    - author: LanNguyenSi
    - time: 2026-12-01T15:39:26Z

## Residuals

- RS-1: Which entries a sync checks, and whether the number of GitHub lookups per sync has an upper bound.
  - class: blind-spot
  - status: resolved
  - question: QN-1
- RS-2: How a renamed or transferred repository updates its entry's link: during the sync or after a confirmation, and whether a change of owner is handled like a rename.
  - class: blind-spot
  - status: resolved
  - question: QN-2
- RS-3: What the card shows for entries whose lookup neither found nor missed the repository, or whose repoUrl is not a GitHub repository URL, and whether such a result ends the whole sync.
  - class: blind-spot
  - status: resolved
  - question: QN-3
- RS-4: What the card shows when the token check fails, for a rejected token and for an unreachable GitHub.
  - class: blind-spot
  - status: resolved
  - question: QN-4
- RS-5: What a user without a stored token sees of the sync on the card.
  - class: blind-spot
  - status: resolved
  - question: QN-5
- RS-6: Whether the removal and sync routes refuse a session issued before the user's sessions cutoff.
  - class: blind-spot
  - status: resolved
  - question: QN-6
- RS-7: Whether the removal after the sync confirmation asks GitHub again before removing an entry.
  - class: blind-spot
  - status: resolved
  - question: QN-7
- RS-8: Whether the card loads its list again after a removal or a sync apply, or updates its rows and total locally, and so what it shows when the last listed entry is removed while more entries exist.
  - class: blind-spot
  - status: resolved
  - question: QN-8
- RS-9: Whether a `full_name` that differs from the `repoUrl` only in letter case is a link change.
  - class: blind-spot
  - status: resolved
  - question: QN-9
- RS-10: How long one sync step can run at most, and whether its GitHub calls run in parallel under a total budget.
  - class: blind-spot
  - status: resolved
  - question: QN-10

## Source ledger

- SL-1: L1-345d5e99e11c -> out
  - reason: Title of the request; the requirements are in L9 to L18.
- SL-2: L2-88463ac5362c -> out
  - reason: Section heading, no requirement.
- SL-3: L3-f3924256c2f9 -> out
  - reason: Names the repository and the card; the requirements are in L9 to L18.
- SL-4: L4-83aa2f83a106 -> AC-1, AC-9
- SL-5: L5-0ef6e42b3d0e -> AC-1, AC-9
- SL-6: L6-fde5681505e2 -> out
  - reason: End of the wish and a request to look, carried by L9 to L18.
- SL-7: L7-c0cadba7220e -> out
  - reason: Section heading, no requirement.
- SL-8: L8-29c0884aa623 -> AC-1, AC-9
- SL-9: L9-63a07ead784b -> AC-1, AC-3, AC-4, AC-18, DF-1
- SL-10: L10-9e4f263432c6 -> AC-1, AC-2, RS-8, DC-8
- SL-11: L11-2d4c7066a8ef -> AC-3, AC-5, NG-7
- SL-12: L12-20b94d1d4d82 -> AC-9, AC-14, AC-19, DF-6, RS-1, DC-1, RS-10, DC-10
- SL-13: L13-ecb20f0bbcbd -> AC-9, AC-11, AC-13, RS-3, DC-3
- SL-14: L14-2e669d4b46e5 -> AC-9
- SL-15: L15-a14ce6a83c0b -> AC-7, AC-10, AC-16, RS-4, DC-4
- SL-16: L16-6632a53ee67e -> AC-10, AC-11, AC-12, RS-7, DC-7
- SL-17: L17-99e017aee55c -> AC-8, AC-12, AC-15, AC-17, DF-7, RS-2, DC-2, RS-5, DC-5, RS-9, DC-9
- SL-18: L18-4b53ebba81f3 -> AC-8, AC-17
- SL-19: L19-47db0a7bb92c -> out
  - reason: Section heading, no requirement.
- SL-20: L20-2e493bfdb6e5 -> AC-3
- SL-21: L21-4a2243bb9108 -> DF-1, NG-1
- SL-22: L22-36a53183cf75 -> AC-3
- SL-23: L23-4a1fef03d25f -> AC-6, NG-2
- SL-24: L24-4f9f5ef04c1c -> AC-6
- SL-25: L25-584ee9e0ac0f -> AC-10
- SL-26: L26-e05cd5f99976 -> AC-10
