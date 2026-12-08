import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isStaleSession } from "@/lib/session-cutoff";
import { readGithubPat } from "@/lib/github-pat";
import { internalErrorDetails } from "@/lib/server-error";
import { checkEntries, checkGithubToken, startSyncStep } from "@/lib/dashboard-project-sync";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

/**
 * The check step of the "Your projects" sync. It asks GitHub about the caller's
 * live entries (newest first, at most 100 lookups) with the stored token and
 * sorts them into not found, link change and unchecked. It changes no row: the
 * apply step looks every confirmed entry up again before it writes.
 *
 * Token trouble is told apart in the error: 400 github_not_connected (no
 * readable stored token), 403 github_token_rejected (GitHub refused it), 503
 * github_unreachable (GitHub could not be asked). A failed read answers 500
 * with the `{ ok: false, error, details }` shape the apply route's writes use;
 * its `details` carries a reference id, never the raw error text.
 */
export async function POST() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // A failed read answers 500 in the same shape as the apply route's writes;
  // nothing is started yet, so a failure here makes no GitHub call.
  let user: { id: string; githubPat: string | null; sessionsValidAfter: Date | null } | null;
  try {
    user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, githubPat: true, sessionsValidAfter: true },
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: "Failed to check the sync", details: internalErrorDetails("Project sync check failed", error) },
      { status: 500 },
    );
  }

  // The cutoff comes from the same read as the token (see lib/session-cutoff.ts).
  if (!user || isStaleSession(session.authAt, user.sessionsValidAfter)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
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

    // A failed read answers 500 the same way; the finally below still ends the
    // step, so no timer or request is left behind.
    let entries: Array<{ id: string; repoUrl: string | null }>;
    try {
      entries = await prisma.usageLog.findMany({
        where: { userId: user.id, repoUrl: { not: null }, deletedAt: null },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, repoUrl: true },
      });
    } catch (error) {
      return NextResponse.json(
        { ok: false, error: "Failed to check the sync", details: internalErrorDetails("Project sync check failed", error) },
        { status: 500 },
      );
    }

    const result = await checkEntries(entries, token, step);
    return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
  } finally {
    step.end();
  }
}
