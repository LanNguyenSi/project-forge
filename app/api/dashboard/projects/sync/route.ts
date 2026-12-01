import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isStaleSession } from "@/lib/session-cutoff";
import { readGithubPat } from "@/lib/github-pat";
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
 * github_unreachable (GitHub could not be asked).
 */
export async function POST() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, githubPat: true, sessionsValidAfter: true },
  });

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

    const entries = await prisma.usageLog.findMany({
      where: { userId: user.id, repoUrl: { not: null }, deletedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, repoUrl: true },
    });

    const result = await checkEntries(entries, token, step);
    return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
  } finally {
    step.end();
  }
}
