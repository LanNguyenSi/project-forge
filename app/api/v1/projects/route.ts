import { NextRequest, NextResponse } from "next/server";
import {
  validateApiToken,
  reserveUsage,
  confirmUsage,
  releaseUsage,
  prisma,
  GENERATION_TIMEOUT_MS,
  GITHUB_REPO_CREATE_TIMEOUT_MS,
  GIT_COMMAND_TIMEOUT_MS,
  GIT_PUSH_TIMEOUT_MS,
} from "@/lib/db";
import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { excludePlanforgeArtifactsFromPublish, prunePublishedPlanforgeIndex } from "@/lib/planforge-output";
import { buildPlanforgeInput } from "@/lib/planforge-orchestrator";
import { runPlanforgeViaHttp, PlanforgeClientError, assertScaffoldkitRan } from "@/lib/planforge-client";
import { runPostScaffoldReview } from "@/lib/post-scaffold-review";
import { runCommand } from "@/lib/subprocess";
import { internalErrorDetails, UserFacingError } from "@/lib/server-error";
import { readJsonBody, BodyTooLargeError } from "@/lib/read-json-body";
import { GENERATE_MAX_BODY_BYTES, MIDDLEWARE_BODY_CLONE_LIMIT_BYTES, generateTextLimitError } from "@/lib/limits";
import { readGithubPat } from "@/lib/github-pat";
import { publishGitEnv } from "@/lib/publish-git";
import { generateBudgetRefusal } from "@/lib/generate-rate-limit";

const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? "/tmp/project-forge";

interface ProjectRequest {
  projectName: string;
  summary: string;
  features?: string[];
  constraints?: string[];
  targetUsers?: string[];
}

export async function GET(req: NextRequest) {
  const apiKey = req.headers.get("X-API-Key");
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "Missing X-API-Key header" }, { status: 401 });
  }

  const tokenRecord = await validateApiToken(apiKey);
  if (!tokenRecord) {
    return NextResponse.json({ ok: false, error: "Invalid or revoked API token" }, { status: 401 });
  }

  // Clamp so the spec's documented minimum/maximum (limit: 1-200, offset: >=0)
  // hold for any input, including 0, negative, non-numeric, or fractional
  // query values. Math.trunc runs after the clamp (spec: integer schema) so
  // a fractional value like 1.5 still clamps against 1/200 before rounding.
  const limitParam = Number(req.nextUrl.searchParams.get("limit"));
  const limit = Math.trunc(Math.max(1, Math.min(limitParam || 50, 200)));
  const offsetParam = Number(req.nextUrl.searchParams.get("offset"));
  const offset = Math.trunc(Math.max(0, offsetParam || 0));
  const includeDeleted = req.nextUrl.searchParams.get("includeDeleted") === "true";

  // repoUrl NULL is a reservation of a publish still in flight (see
  // reserveUsage in lib/db.ts), not a project yet.
  const where = {
    userId: tokenRecord.userId,
    repoUrl: { not: null },
    ...(!includeDeleted && { deletedAt: null }),
  };

  const [projects, total] = await Promise.all([
    prisma.usageLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: { id: true, repoUrl: true, createdAt: true, deletedAt: true },
    }),
    prisma.usageLog.count({ where }),
  ]);

  return NextResponse.json({
    ok: true,
    projects: projects.map((p: { id: string; repoUrl: string | null; createdAt: Date }) => ({
      id: p.id,
      repoUrl: p.repoUrl ?? "",
      projectName: p.repoUrl?.split("/").pop() ?? "",
      createdAt: p.createdAt.toISOString(),
    })),
    total,
    limit,
    offset,
  });
}

export async function DELETE(req: NextRequest) {
  const apiKey = req.headers.get("X-API-Key");
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "Missing X-API-Key header" }, { status: 401 });
  }

  const tokenRecord = await validateApiToken(apiKey);
  if (!tokenRecord) {
    return NextResponse.json({ ok: false, error: "Invalid or revoked API token" }, { status: 401 });
  }

  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ ok: false, error: "Missing id parameter" }, { status: 400 });
  }

  const entry = await prisma.usageLog.findFirst({
    where: { id, userId: tokenRecord.userId },
  });

  if (!entry) {
    return NextResponse.json({ ok: false, error: "Project not found" }, { status: 404 });
  }

  if (entry.deletedAt) {
    return NextResponse.json({ ok: false, error: "Already deleted" }, { status: 409 });
  }

  await prisma.usageLog.update({
    where: { id },
    data: { deletedAt: new Date() },
  });

  return NextResponse.json({ ok: true });
}

export async function POST(req: NextRequest) {
  const apiKey = req.headers.get("X-API-Key");

  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "Missing X-API-Key header" }, { status: 401 });
  }

  // Validate API token
  const tokenRecord = await validateApiToken(apiKey);

  if (!tokenRecord) {
    return NextResponse.json({ ok: false, error: "Invalid or revoked API token" }, { status: 401 });
  }

  // Read and parse the bounded body before the quota slot is taken, so a
  // reservation only ever spans the work the named timeouts in lib/db.ts
  // bound, never the request body read. Today the middleware already buffers
  // every /api/v1 body before this route runs (next.config.mjs), so a client
  // that drips its body cannot hold a slot either way; this order keeps that
  // true without relying on the middleware matcher. The same order means an
  // oversized or malformed body answers before the quota is consulted. The
  // byte caps, the clone limit and the reader are unchanged.
  let input: ProjectRequest;
  try {
    // One-shot create carries the same project shape as the generate
    // routes, so it reads under GENERATE_MAX_BODY_BYTES, not the 64 KiB
    // default meant for the small token/PAT-shaped bodies.
    input = (await readJsonBody(req, GENERATE_MAX_BODY_BYTES, {
      cloneLimitBytes: MIDDLEWARE_BODY_CLONE_LIMIT_BYTES,
    })) as ProjectRequest;
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) {
      return NextResponse.json(
        { ok: false, error: "Request body too large" },
        { status: 413 }
      );
    }
    // Invalid JSON keeps the route's existing 500, with no reservation taken.
    return NextResponse.json(
      {
        ok: false,
        error: "Project generation failed",
        details: internalErrorDetails("Project generation failed", error),
      },
      { status: 500 }
    );
  }

  // Check the quota and take a slot in one atomic step, only now that the
  // body is fully read and parsed, before the slow generate + push. Every
  // exit that does not publish releases the slot in the finally below, so a
  // failed attempt does not count.
  const reservation = await reserveUsage(tokenRecord.userId, tokenRecord.id);

  if (!reservation.allowed) {
    return NextResponse.json(
      {
        ok: false,
        error: "Rate limit exceeded",
        details: `Maximum 10 projects per rolling 24 hours. Used: ${reservation.used}/10`,
      },
      { status: 429 }
    );
  }
  let usageConfirmed = false;

  let sessionId: string | null = null;

  try {
    if (!input.projectName || !input.summary) {
      return NextResponse.json(
        { ok: false, error: "Missing required fields: projectName, summary" },
        { status: 400 }
      );
    }

    // Cap the text fields that reach the paid prompt, before the PAT
    // lookup, mkdir and any AI or planforge call (lib/limits.ts). The
    // finally below releases the reserved slot.
    const textError = generateTextLimitError(input);
    if (textError) {
      return NextResponse.json(
        { ok: false, error: "Text fields exceed the size limits", details: textError },
        { status: 413 }
      );
    }

    // Per-user generate budget (lib/generate-rate-limit.ts), shared with the
    // generate routes. Inside the try, so the finally below releases the
    // reserved publish slot when the call is refused; before the PAT lookup.
    const overBudget = generateBudgetRefusal(tokenRecord.userId);
    if (overBudget) return overBudget;

    // Get user's GitHub PAT
    const user = tokenRecord.user;
    // Decrypted only here, for the push; a token that does not decrypt (key
    // rotated) counts as not configured.
    const githubPat = await readGithubPat(user);

    if (!githubPat) {
      return NextResponse.json(
        { ok: false, error: "GitHub PAT not configured. Please add it in your dashboard." },
        { status: 400 }
      );
    }

    sessionId = randomUUID();
    const tempDir = path.join(TEMP_ROOT, sessionId);
    await fs.mkdir(tempDir, { recursive: true });

    // Plan + scaffold via the planforge HTTP service. The response tarball
    // contains both planning artifacts and the scaffolded project tree.
    const { planforgeInput } = await buildPlanforgeInput({
      projectName: input.projectName,
      summary: input.summary,
      features: input.features ?? [],
      constraints: input.constraints ?? [],
      targetUsers: input.targetUsers,
    });
    const baseUrl = process.env.PLANFORGE_URL;
    const token = process.env.PLANFORGE_SERVICE_TOKEN;
    if (!baseUrl || !token) {
      throw new PlanforgeClientError(
        "PLANFORGE_URL and PLANFORGE_SERVICE_TOKEN are required",
      );
    }
    const planforgeResult = await runPlanforgeViaHttp({
      baseUrl,
      token,
      input: planforgeInput,
      outdir: tempDir,
      timeoutMs: GENERATION_TIMEOUT_MS,
    });
    // Fail loud if scaffoldkit didn't run — pushing a planning-only repo
    // to the user's GitHub with no error signal is a silent regression.
    assertScaffoldkitRan(planforgeResult);

    await runPostScaffoldReview(tempDir);

    // Step 3: Create GitHub repo and push
    const repoUrl = await createAndPushRepo(
      tempDir,
      input.projectName,
      githubPat,
      user.githubOwner || user.githubLogin || user.email?.split("@")[0] || "user"
    );

    // Turn the reserved slot into the usage row of the published repo
    await confirmUsage(reservation.reservationId, repoUrl);
    usageConfirmed = true;

    // Cleanup temp directory
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});

    return NextResponse.json({
      ok: true,
      result: {
        repoUrl,
        cloneUrl: repoUrl + ".git",
        projectName: input.projectName,
      },
    });
  } catch (error: unknown) {
    if (sessionId) {
      const tempDir = path.join(TEMP_ROOT, sessionId);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    return NextResponse.json(
      {
        ok: false,
        error: "Project generation failed",
        details: internalErrorDetails("Project generation failed", error),
      },
      { status: 500 }
    );
  } finally {
    if (!usageConfirmed) await releaseUsage(reservation.reservationId);
  }
}

async function createAndPushRepo(
  projectDir: string,
  repoName: string,
  githubPat: string,
  owner: string
): Promise<string> {
  // Create GitHub repo via API. The signal bounds the call so the request
  // ends, and the finally releases the reservation, well before its TTL
  // (see the worst-case sum comment next to RESERVATION_TTL_MS in lib/db.ts).
  const createRes = await fetch("https://api.github.com/user/repos", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${githubPat}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: repoName,
      private: false,
      auto_init: false,
    }),
    signal: AbortSignal.timeout(GITHUB_REPO_CREATE_TIMEOUT_MS),
  });

  if (!createRes.ok) {
    const errorText = await createRes.text();

    // Provide specific error messages based on status code
    if (createRes.status === 401) {
      throw new UserFacingError(
        "Invalid or expired GitHub PAT. Please update your GitHub Personal Access Token in the dashboard."
      );
    } else if (createRes.status === 403) {
      throw new UserFacingError(
        "GitHub PAT lacks required permissions. Please ensure your PAT has 'repo' scope enabled."
      );
    } else if (createRes.status === 422) {
      let message = "Repository validation failed. ";
      try {
        const errorData = JSON.parse(errorText);
        if (errorData.message?.includes("name already exists")) {
          message += "A repository with this name already exists in your account.";
        } else {
          message += errorData.message || "Please check the repository name.";
        }
      } catch {
        message += "Please check the repository name and try again.";
      }
      throw new UserFacingError(message);
    } else {
      throw new Error(`GitHub repo creation failed (${createRes.status}): ${errorText}`);
    }
  }

  const repo = await createRes.json();
  const repoUrl = repo.html_url;
  const pushUrl = repo.clone_url.replace("https://", `https://${githubPat}@`);

  // Initialize git and push
  const git = (args: string[], timeoutMs = GIT_COMMAND_TIMEOUT_MS) =>
    runCommand("git", args, { cwd: projectDir, timeoutMs, env: publishGitEnv() });

  await git(["init"]);
  await excludePlanforgeArtifactsFromPublish(projectDir);
  await prunePublishedPlanforgeIndex(projectDir);
  await git(["config", "user.email", "forge@project-forge.dev"]);
  await git(["config", "user.name", "project-forge"]);
  await git(["add", "."]);
  await git(["commit", "--no-verify", "-m", "Initial commit via project-forge"]);
  await git(["branch", "-M", "main"]);
  await git(["remote", "add", "origin", pushUrl]);
  await git(["push", "--no-verify", "-u", "origin", "main"], GIT_PUSH_TIMEOUT_MS);

  return repoUrl;
}
