import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isStaleSession } from "@/lib/session-cutoff";
import { readGithubPat } from "@/lib/github-pat";
import { internalErrorDetails } from "@/lib/server-error";
import { readJsonBody } from "@/lib/read-json-body";
import { DEFAULT_MAX_BODY_BYTES } from "@/lib/limits";
import {
  NOT_RUN,
  SYNC_MAX_LOOKUPS,
  checkGithubToken,
  fullNameOf,
  lookupRepository,
  parseRepoUrl,
  projectNameOf,
  runPool,
  sameFullName,
  startSyncStep,
  type RepoLookup,
  type RepoRef,
} from "@/lib/dashboard-project-sync";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

type Rule = "remove" | "relink";

type Outcome =
  | { status: "removed" }
  | { status: "kept" }
  | { status: "not_checked" }
  | { status: "updated"; repoUrl: string; projectName: string };

type Decision = Outcome | { status: "write_removal" } | { status: "write_relink"; repoUrl: string };

interface ApplyBody {
  remove: string[];
  relink: string[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The two lists of ids and nothing else: every other field of the body is
 * ignored, so no link or name can come from the caller. Null when the body is
 * not two arrays of strings, an id is in both lists, or there are more than
 * SYNC_MAX_LOOKUPS ids in total.
 */
function parseApplyBody(raw: unknown): ApplyBody | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { remove, relink } = raw as Record<string, unknown>;
  if (!isStringArray(remove) || !isStringArray(relink)) return null;
  if (remove.length + relink.length > SYNC_MAX_LOOKUPS) return null;
  const removeSet = new Set(remove);
  if (relink.some((id) => removeSet.has(id))) return null;
  return { remove: [...removeSet], relink: [...new Set(relink)] };
}

/**
 * The new link of a relink, taken from the lookup's own `html_url` and only
 * when that is exactly `https://github.com/<owner>/<repo>` for the lookup's
 * `full_name`. Null otherwise: the entry is then not changed.
 */
function linkOfLookup(fullName: string, htmlUrl: string | null): string | null {
  const ref = parseRepoUrl(htmlUrl);
  if (!ref || htmlUrl !== `https://github.com/${ref.owner}/${ref.repo}`) return null;
  return sameFullName(fullNameOf(ref), fullName) ? htmlUrl : null;
}

/** What the rule of the entry's list does with the answer of its lookup. */
function decide(rule: Rule, ref: RepoRef, lookup: RepoLookup | typeof NOT_RUN): Decision {
  if (lookup === NOT_RUN || lookup.kind === "unchecked") return { status: "not_checked" };
  if (rule === "remove") {
    return lookup.kind === "not_found" ? { status: "write_removal" } : { status: "kept" };
  }
  if (lookup.kind === "not_found") return { status: "kept" };
  if (sameFullName(fullNameOf(ref), lookup.fullName)) return { status: "kept" };
  const repoUrl = linkOfLookup(lookup.fullName, lookup.htmlUrl);
  return repoUrl === null ? { status: "not_checked" } : { status: "write_relink", repoUrl };
}

/**
 * The confirmed step of the "Your projects" sync. The body names the entries
 * the user confirmed, in the list each one came in: `remove` (not found) and
 * `relink` (link change). Each named entry that is the caller's own and not
 * yet removed is looked up on GitHub again, and only the rule of its list is
 * applied to the answer:
 *
 *   remove: still 404 -> soft delete; found again -> kept
 *   relink: found under another name -> the lookup's own link; 404 or the same
 *           name (case aside) -> kept
 *   either: an answer that is no answer (403, 429, 5xx, timeout, network
 *           error) or no lookup made within the budget -> not checked
 *
 * Every write is conditional on id, owner and "not removed", so an entry that
 * changed meanwhile is reported as kept. Nothing is ever erased.
 */
export async function POST(req: Request) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // A failed read answers 500 in exactly the shape the writes below use;
  // nothing is started yet, so a failure here makes no GitHub call.
  let user: { id: string; githubPat: string | null; sessionsValidAfter: Date | null } | null;
  try {
    user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, githubPat: true, sessionsValidAfter: true },
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: "Failed to apply the sync", details: internalErrorDetails("Project sync apply failed", error) },
      { status: 500 },
    );
  }

  // The cutoff comes from the same read as the token (see lib/session-cutoff.ts).
  if (!user || isStaleSession(session.authAt, user.sessionsValidAfter)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let body: ApplyBody | null;
  try {
    body = parseApplyBody(await readJsonBody(req, DEFAULT_MAX_BODY_BYTES));
  } catch {
    // not JSON, or larger than any list of SYNC_MAX_LOOKUPS ids can be
    body = null;
  }
  if (!body) {
    return NextResponse.json({ ok: false, error: "invalid_body" }, { status: 400 });
  }

  const token = await readGithubPat(user);
  if (token === null) {
    return NextResponse.json({ ok: false, error: "github_not_connected" }, { status: 400 });
  }

  const step = startSyncStep();
  try {
    const tokenCheck = await checkGithubToken(token, step);
    if (tokenCheck === "rejected") {
      return NextResponse.json({ ok: false, error: "github_token_rejected" }, { status: 403 });
    }
    if (tokenCheck === "unreachable") {
      return NextResponse.json({ ok: false, error: "github_unreachable" }, { status: 503 });
    }

    // Only the caller's own live entries get a lookup or a write; any other id
    // (unknown, foreign, already removed) has no row here and no result. A
    // failed read answers exactly as a failed write below does, and the finally
    // ends the step.
    const named = [...body.remove, ...body.relink];
    let live: Array<{ id: string; repoUrl: string | null }>;
    try {
      live = await prisma.usageLog.findMany({
        where: { userId: user.id, id: { in: named }, deletedAt: null },
        select: { id: true, repoUrl: true },
      });
    } catch (error) {
      return NextResponse.json(
        { ok: false, error: "Failed to apply the sync", details: internalErrorDetails("Project sync apply failed", error) },
        { status: 500 },
      );
    }
    const liveById = new Map(live.map((entry) => [entry.id, entry]));

    const items: Array<{ id: string; rule: Rule; repoUrl: string | null; ref: RepoRef | null }> = [];
    for (const [rule, ids] of [["remove", body.remove], ["relink", body.relink]] as const) {
      for (const id of ids) {
        const entry = liveById.get(id);
        if (entry) items.push({ id, rule, repoUrl: entry.repoUrl, ref: parseRepoUrl(entry.repoUrl) });
      }
    }

    // An entry whose link is not a repository link cannot be looked up.
    const toLookUp = items.filter((item) => item.ref !== null);
    const lookups = await runPool(toLookUp.length, step, (k) => {
      const { owner, repo } = toLookUp[k].ref!;
      return lookupRepository(owner, repo, token, step);
    });
    const lookupOf = new Map<string, RepoLookup | typeof NOT_RUN>();
    toLookUp.forEach((item, k) => lookupOf.set(item.id, lookups[k]));

    const results: Array<{ id: string } & Outcome> = [];
    try {
      for (const item of items) {
        const decision: Decision = item.ref
          ? decide(item.rule, item.ref, lookupOf.get(item.id) ?? NOT_RUN)
          : { status: "not_checked" };

        if (decision.status === "write_removal") {
          const { count } = await prisma.usageLog.updateMany({
            where: { id: item.id, userId: user.id, deletedAt: null },
            data: { deletedAt: new Date() },
          });
          results.push({ id: item.id, status: count > 0 ? "removed" : "kept" });
        } else if (decision.status === "write_relink") {
          const { count } = await prisma.usageLog.updateMany({
            where: { id: item.id, userId: user.id, deletedAt: null },
            data: { repoUrl: decision.repoUrl },
          });
          results.push(
            count > 0
              ? { id: item.id, status: "updated", repoUrl: decision.repoUrl, projectName: projectNameOf(decision.repoUrl) }
              : { id: item.id, status: "kept" },
          );
        } else {
          results.push({ id: item.id, ...decision });
        }
      }
    } catch (error) {
      return NextResponse.json(
        { ok: false, error: "Failed to apply the sync", details: internalErrorDetails("Project sync apply failed", error) },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, results }, { headers: NO_STORE });
  } finally {
    step.end();
  }
}
