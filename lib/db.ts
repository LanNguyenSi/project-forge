import { PrismaClient } from "@prisma/client";
import { createHmac, randomBytes, randomUUID } from "crypto";
import { tokenPredatesCutoff } from "./session-cutoff";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({ log: process.env.NODE_ENV === "development" ? ["error"] : [] });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

// Rate limit: max 10 projects per user in any rolling 24-hour window
export const RATE_LIMIT_PER_DAY = 10;

// A reservation (UsageLog row with repoUrl NULL) is written once the body of
// a publish request has been read and filled in when the repo was pushed. A
// reservation counts against the quota for as long as a publish request may
// run: every outbound call between reserveUsage() and
// confirmUsage()/releaseUsage() on both publishing routes is bounded by the
// named constants below, so a request always ends (and releases) before its
// reservation goes stale. A reservation older than RESERVATION_TTL_MS
// belongs to a request that died without releasing it (process crash,
// restart) and stops counting, so a crash cannot burn quota for the whole 24
// hours.
export const RESERVATION_TTL_MS = 15 * 60 * 1000;

// Worst case of the slowest publishing route (POST /api/v1/projects), from
// reserveUsage() to confirmUsage()/releaseUsage(), as a sum of the named
// bounds, in milliseconds:
//   GENERATION_TIMEOUT_MS                                   180000  planforge + scaffold HTTP
//   AI_CALLS_ON_SLOWEST_ROUTE * AI_REQUEST_TIMEOUT_MS
//     * (1 + AI_MAX_RETRIES)                                 180000  intake enrichment + post-scaffold review (lib/ai-provider.ts)
//   GITHUB_REPO_CREATE_TIMEOUT_MS                              30000  api.github.com repo create
//   GIT_COMMAND_TIMEOUT_MS * GIT_COMMANDS_AT_DEFAULT_TIMEOUT
//     + GIT_PUSH_TIMEOUT_MS                                   80000  git init..push (5 default + push)
//   total                                                    470000  (~7.8 min)
// POST /api/v1/publish is the same without the generation step and without
// either AI call (~110000). Against RESERVATION_TTL_MS (900000) the slowest
// route keeps a margin of 430000 ms (~7.2 min);
// tests/unit/reservation-window-bounds.test.ts recomputes this sum from the
// constants themselves and fails if the margin drops below 2 minutes, and the
// two counts are pinned to the code:
// tests/integration/usage-reservation-routes.test.ts for
// GIT_COMMANDS_AT_DEFAULT_TIMEOUT and
// tests/integration/projects-route-ai-call-count.test.ts for
// AI_CALLS_ON_SLOWEST_ROUTE (the margin alone would not notice a count that
// is too low).
//
// What the sum does not count: the Prisma and file system calls along the way.
// The request body read is outside the window: both publishing routes read the
// body before reserveUsage(). The AI term is the whole call now:
// lib/ai-provider.ts races every generateStructuredJson() against one deadline
// of AI_REQUEST_TIMEOUT_MS * (1 + AI_MAX_RETRIES), and that covers the SDK's
// retry wait (including a `Retry-After` / `retry-after-ms` header it is asked
// to sleep for) and reading the response body, not just one attempt up to the
// response headers. The sum also leaves out runCommand's close grace: each
// call waits up to closeGraceMs (default 2000, lib/subprocess.ts) for the
// child's stdio streams to end after it exits, and no git call here sets it,
// so the slowest route pays it once per git call, GIT_COMMANDS_AT_DEFAULT_TIMEOUT
// plus the push = 6 calls, at most 6 * 2000 = 12000 ms more, which stays well
// inside the 430000 ms margin above.

// End-to-end cap for plan + scaffold + tar + SSE + untar + git push.
// Server-side scaffoldkit timeout is 5 min; 3 min here leaves headroom.
export const GENERATION_TIMEOUT_MS = 3 * 60_000;
export const GITHUB_REPO_CREATE_TIMEOUT_MS = 30 * 1000;
export const GIT_COMMAND_TIMEOUT_MS = 10_000;
export const GIT_PUSH_TIMEOUT_MS = 30_000;

/**
 * `generateStructuredJson()` calls (lib/ai-provider.ts) a publishing request
 * can make between reserveUsage() and its release, on the slowest route
 * (POST /api/v1/projects): the intake enrichment inside `buildPlanforgeInput`
 * and the post-scaffold review, one each. Both are skipped when no AI
 * provider is configured; POST /api/v1/publish makes none. Part of the
 * worst-case sum above; the count is pinned to the code by
 * tests/integration/projects-route-ai-call-count.test.ts.
 */
export const AI_CALLS_ON_SLOWEST_ROUTE = 2;

/**
 * `runCommand("git", ...)` invocations of the shared publish helper
 * (`publishInitialCommit()` in lib/publish-git.ts) that run at the default
 * `GIT_COMMAND_TIMEOUT_MS`: init, the two `config` calls, add and commit. The
 * same sequence in all three publishing routes; the push is the separate
 * `GIT_PUSH_TIMEOUT_MS`. Part of the worst-case sum above, so adding a git step
 * to the publish helper has to raise this constant (and grows the sum);
 * tests/integration/usage-reservation-routes.test.ts pins the count each v1
 * route actually makes.
 */
export const GIT_COMMANDS_AT_DEFAULT_TIMEOUT = 5;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A reservation (UsageLog row with repoUrl NULL) older than this is a leak: a
 * request that was killed between reserveUsage() and confirmUsage()/
 * releaseUsage() left its row behind for good, since nothing else deletes it.
 * reserveUsage() deletes such rows (of every user) before the quota check.
 * The age is at least DAY_MS, the quota window, so a row this old is already
 * outside every count and deleting it can never change a quota decision, and
 * it is far above RESERVATION_TTL_MS and the 470000 ms worst case above, so a
 * reservation of a request that may still be running is never touched.
 * tests/unit/reservation-window-bounds.test.ts pins both relations.
 */
export const LEAKED_RESERVATION_MAX_AGE_MS = DAY_MS;

// Narrow client shape so a test can hand in its own PrismaClient (separate
// connections to one SQLite file) instead of the module singleton.
type UsageClient = Pick<PrismaClient, "$executeRaw" | "usageLog">;

export type UsageReservation =
  | { allowed: true; reservationId: string }
  | { allowed: false; used: number };

/**
 * Checks the quota and reserves one slot in a single step.
 *
 * The count and the insert are ONE statement (`INSERT ... SELECT ... WHERE
 * (SELECT count(*) ...) < limit`). SQLite takes the write lock when such a
 * statement starts, so the count is read under that lock and two parallel
 * requests can never both see "9 used" and both insert. A count-then-create
 * pair of statements would not give that: the slot would be taken only after
 * the slow git push, and N parallel requests would all read the same count.
 *
 * Counted rows: every row of the last 24 hours that has a repoUrl (a finished
 * publish, soft-deleted ones included, as before), plus reservations younger
 * than RESERVATION_TTL_MS. The reservation is released with releaseUsage()
 * when the request fails, so a failed attempt does not burn quota, and is
 * completed with confirmUsage() when it succeeds.
 *
 * Relies on the datasource being SQLite (a single writer at a time); on an
 * MVCC database the statement alone would not serialize concurrent callers.
 */
export async function reserveUsage(
  userId: string,
  tokenId: string,
  client: UsageClient = prisma
): Promise<UsageReservation> {
  const now = Date.now();
  const id = randomUUID();
  // Rows a dead request left behind are gone before the quota check, so they
  // do not pile up in the table forever. The cleanup is best effort: a failed
  // delete must not fail the reservation (no row data in the log line).
  try {
    await client.usageLog.deleteMany({
      where: { repoUrl: null, createdAt: { lt: new Date(now - LEAKED_RESERVATION_MAX_AGE_MS) } },
    });
  } catch (error) {
    console.error("reserveUsage: leaked reservation cleanup failed, continuing", error);
  }
  const inserted = await client.$executeRaw`
    INSERT INTO "UsageLog" ("id", "userId", "tokenId", "createdAt")
    SELECT ${id}, ${userId}, ${tokenId}, ${new Date(now)}
    WHERE (
      SELECT count(*) FROM "UsageLog"
      WHERE "userId" = ${userId}
        AND "createdAt" >= ${new Date(now - DAY_MS)}
        AND ("repoUrl" IS NOT NULL OR "createdAt" >= ${new Date(now - RESERVATION_TTL_MS)})
    ) < ${RATE_LIMIT_PER_DAY}`;
  if (inserted === 1) return { allowed: true, reservationId: id };

  // Refused. The number is only shown to the caller (429 details), the
  // decision above is already made.
  const used = await client.usageLog.count({
    where: {
      userId,
      createdAt: { gte: new Date(now - DAY_MS) },
      OR: [{ repoUrl: { not: null } }, { createdAt: { gte: new Date(now - RESERVATION_TTL_MS) } }],
    },
  });
  // The insert was refused because the limit was reached; a request that
  // released its slot in between can make the fresh count read lower, so the
  // reported number never drops below the limit.
  return { allowed: false, used: Math.max(used, RATE_LIMIT_PER_DAY) };
}

/** Turns a reservation into the normal usage row of the published repo. */
export async function confirmUsage(
  reservationId: string,
  repoUrl: string,
  client: Pick<PrismaClient, "usageLog"> = prisma
): Promise<void> {
  await client.usageLog.update({ where: { id: reservationId }, data: { repoUrl } });
}

/**
 * Gives a reservation back after a failed request. Never throws: it runs on
 * error paths, where a second failure must not replace the response; a
 * release that fails leaves the reservation to expire after RESERVATION_TTL_MS.
 */
export async function releaseUsage(
  reservationId: string,
  client: Pick<PrismaClient, "usageLog"> = prisma
): Promise<void> {
  try {
    await client.usageLog.deleteMany({ where: { id: reservationId, repoUrl: null } });
  } catch (error) {
    console.error("releaseUsage failed; the reservation expires on its own", error);
  }
}

// API tokens are hashed at rest (keyed SHA-256 / HMAC-SHA256) rather than
// stored in plaintext. A keyed hash keeps token lookup a plain unique-index
// equality check (`WHERE tokenHash = ?`), which a per-row bcrypt/argon2
// compare cannot offer without iterating every active token.
//
// The HMAC key defaults to NEXTAUTH_SECRET, which is already a required app
// secret, so existing deployments need no new config. Set
// API_TOKEN_HASH_SECRET to use a dedicated key that can rotate independently
// of the session secret (rotating either one invalidates every issued API
// token, since the hash can no longer be reproduced — same blast radius as
// NextAuth session-secret rotation already has today).
function getTokenHashSecret(): string {
  const secret = process.env.API_TOKEN_HASH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret) {
    throw new Error(
      "API_TOKEN_HASH_SECRET (or NEXTAUTH_SECRET) must be set to hash/verify API tokens"
    );
  }
  return secret;
}

export function hashApiToken(rawToken: string): string {
  return createHmac("sha256", getTokenHashSecret()).update(rawToken).digest("hex");
}

// Non-secret display hint for the dashboard's masked token list, e.g.
// "pf_ab12cd3" (10 chars: the "pf_" prefix + 7 of the 32 base64url chars
// generateApiToken() produces from its 24 random bytes). Long enough to
// tell tokens apart, short enough to leave the ~25 remaining base64url
// characters of the secret (~150 bits) unguessable.
export function tokenPrefixOf(rawToken: string): string {
  return rawToken.slice(0, 10);
}

export async function validateApiToken(token: string) {
  if (!token.startsWith("pf_")) return null;
  const record = await prisma.apiToken.findUnique({
    where: { tokenHash: hashApiToken(token) },
  });
  if (!record || record.revokedAt) return null;
  // The user row is read after the token row, on purpose and as its own query
  // (not `include`, whose order would be up to Prisma). Claiming a legacy
  // GitHub-only row commits the cutoff, the new owner's token and the revoke
  // of the older API tokens together, so a user read that sees the claimed
  // githubPat also sees the cutoff, and a token that existed before the claim
  // is refused here even when the token read above ran just before the claim
  // committed. See lib/session-cutoff.ts.
  const user = await prisma.user.findUnique({ where: { id: record.userId } });
  if (!user) return null;
  if (tokenPredatesCutoff(record.createdAt, user.sessionsValidAfter)) return null;
  // Update lastUsedAt
  await prisma.apiToken.update({
    where: { id: record.id },
    data: { lastUsedAt: new Date() },
  });
  return { ...record, user };
}

export function generateApiToken(): string {
  return `pf_${randomBytes(24).toString("base64url")}`;
}

/**
 * Creates a new API token row and returns the one and only time the raw
 * secret is available: the caller must hand `raw` back to the end user
 * immediately (dashboard "show once" UI, or the register-from-project-pilot
 * broker response) and never persist it — it cannot be recovered from the
 * DB afterwards, only re-verified via hashApiToken().
 *
 * Takes the Prisma client explicitly (rather than closing over the module's
 * own `prisma` export) so callers that test against a swapped-in mock
 * client get that mock here too, instead of this function silently talking
 * to the real database underneath the mock. Only requires an `apiToken.create`
 * method (not the full PrismaClient shape) so a minimal test double works.
 */
export async function createApiToken(
  client: { apiToken: Pick<PrismaClient["apiToken"], "create"> },
  userId: string,
  name: string
) {
  const raw = generateApiToken();
  const record = await client.apiToken.create({
    data: {
      tokenHash: hashApiToken(raw),
      tokenPrefix: tokenPrefixOf(raw),
      name,
      userId,
    },
  });
  return { raw, record };
}
