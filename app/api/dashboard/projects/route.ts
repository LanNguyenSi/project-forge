import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isStaleSession } from "@/lib/session-cutoff";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * The signed-in user's recorded projects: usage rows with a repo URL that are
 * not soft-deleted. Same filter as GET /api/v1/projects, but session-authed.
 * A row with a NULL repoUrl is a reservation of a publish still in flight, not
 * a project yet. Publishes through the web form write no row, so they are not
 * listed here.
 */
export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // Clamp to 1-50 for any input (zero, negative, non-numeric, fractional).
  const limitParam = Number(req.nextUrl.searchParams.get("limit"));
  const limit = Math.trunc(Math.max(1, Math.min(limitParam || DEFAULT_LIMIT, MAX_LIMIT)));

  const where = {
    userId: session.user.id,
    repoUrl: { not: null },
    deletedAt: null,
  };

  const [rows, total] = await Promise.all([
    prisma.usageLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      select: { id: true, repoUrl: true, createdAt: true },
    }),
    prisma.usageLog.count({ where }),
  ]);

  return NextResponse.json({
    ok: true,
    projects: rows.map((p: { id: string; repoUrl: string | null; createdAt: Date }) => ({
      id: p.id,
      repoUrl: p.repoUrl ?? "",
      projectName: p.repoUrl?.split("/").pop() ?? "",
      createdAt: p.createdAt.toISOString(),
    })),
    total,
  });
}

/**
 * Soft-delete one of the signed-in user's own live entries (DF-1 in
 * specs/dashboard-projects-remove-sync/spec.md): the same removal as
 * DELETE /api/v1/projects (404 unknown or foreign id, 409 already removed,
 * deletedAt set) but session-authed, with the stale-session cutoff
 * checked before the id is looked up. The row and its repoUrl are kept, so
 * the entry keeps counting toward the daily publish limit (reserveUsage).
 * No GitHub call: a removal by the user's own choice needs no recheck.
 */
export async function DELETE(req: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // A session issued before the user's sessions cutoff is refused before
  // anything of the caller's entries is read (isStaleSession in
  // lib/session-cutoff.ts); a session whose user row is gone is refused too.
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, sessionsValidAfter: true },
  });

  if (!user || isStaleSession(session.authAt, user.sessionsValidAfter)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ ok: false, error: "Missing id parameter" }, { status: 400 });
  }

  // The owner rides in the lookup, so another user's id answers like an
  // unknown one and never reveals whose row it is.
  const entry = await prisma.usageLog.findFirst({
    where: { id, userId: session.user.id },
  });

  if (!entry) {
    return NextResponse.json({ ok: false, error: "Project not found" }, { status: 404 });
  }

  if (entry.deletedAt) {
    return NextResponse.json({ ok: false, error: "Already deleted" }, { status: 409 });
  }

  // Owner and live state ride in the write too, so a removal that committed
  // after the read above cannot be soft-deleted a second time by this
  // request, and a row that changed hands is never written.
  const updated = await prisma.usageLog.updateMany({
    where: { id, userId: session.user.id, deletedAt: null },
    data: { deletedAt: new Date() },
  });

  if (updated.count !== 1) {
    return NextResponse.json({ ok: false, error: "Already deleted" }, { status: 409 });
  }

  return NextResponse.json({ ok: true });
}
