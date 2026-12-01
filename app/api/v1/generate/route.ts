import { NextRequest, NextResponse } from "next/server";
import { validateApiToken } from "@/lib/db";
import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import type { ErrorResponse } from "@/lib/types";
import { buildPlanforgeInput } from "@/lib/planforge-orchestrator";
import { runPlanforgeViaHttp, PlanforgeClientError, assertScaffoldkitRan } from "@/lib/planforge-client";
import { runPostScaffoldReview } from "@/lib/post-scaffold-review";
import { validateProjectName, readPreviewData } from "@/lib/v1-shared";
import { readJsonBody, BodyTooLargeError } from "@/lib/read-json-body";
import {
  GENERATE_MAX_BODY_BYTES,
  MIDDLEWARE_BODY_CLONE_LIMIT_BYTES,
  attachmentLimitError,
  generateTextLimitError,
} from "@/lib/limits";
import { generateBudgetRefusal } from "@/lib/generate-rate-limit";

const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? "/tmp/project-forge";
// End-to-end cap for plan + scaffold + tar + SSE + untar. The planforge
// service alone gives scaffoldkit up to 5 minutes; 3 minutes on the
// client leaves comfortable headroom under that ceiling while still
// failing a stuck run before the Next.js worker timeout.
const GENERATION_TIMEOUT_MS = 3 * 60_000;

interface GenerateRequest {
  projectName: string;
  summary: string;
  features?: string[];
  constraints?: string[];
  targetUsers?: string[];
}

export async function POST(req: NextRequest) {
  const apiKey = req.headers.get("X-API-Key");
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: "Missing X-API-Key header" }, { status: 401 });
  }

  const tokenRecord = await validateApiToken(apiKey);
  if (!tokenRecord) {
    return NextResponse.json({ ok: false, error: "Invalid or revoked API token" }, { status: 401 });
  }

  // Note: generate does NOT count against the publish rate limit (rolling 24-hour window).
  // Only publish does, since generate doesn't create a repo. It has its own
  // per-user budget below (lib/generate-rate-limit.ts).

  let sessionId: string | null = null;

  try {
    const input: GenerateRequest = (await readJsonBody(req, GENERATE_MAX_BODY_BYTES, {
      cloneLimitBytes: MIDDLEWARE_BODY_CLONE_LIMIT_BYTES,
    })) as GenerateRequest;

    if (!input.projectName || !input.summary) {
      return NextResponse.json({ ok: false, error: "Missing required fields: projectName, summary" }, { status: 400 });
    }

    if (!validateProjectName(input.projectName)) {
      return NextResponse.json({ ok: false, error: "Invalid projectName. Use only letters, numbers, dots, hyphens, underscores (max 100 chars)." }, { status: 400 });
    }

    // Same attachment caps as the web route (lib/limits.ts), checked
    // before mkdir: this route ignores `attachments` today, but an
    // oversized one still gets a clean 413 instead of being silently
    // accepted on the wire.
    const attachmentError = attachmentLimitError((input as { attachments?: unknown }).attachments);
    if (attachmentError) {
      return NextResponse.json(
        { ok: false, error: "Attachments exceed the size limits", details: attachmentError },
        { status: 413 },
      );
    }

    // Cap the text fields that reach the paid prompt, before mkdir and
    // before any AI or planforge call (lib/limits.ts).
    const textError = generateTextLimitError(input);
    if (textError) {
      return NextResponse.json(
        { ok: false, error: "Text fields exceed the size limits", details: textError },
        { status: 413 },
      );
    }

    // Per-user generate budget, keyed by the token's owner so all tokens of a
    // user and the web UI share it. Taken after the cheap refusals above and
    // before the first paid step.
    const overBudget = generateBudgetRefusal(tokenRecord.userId);
    if (overBudget) return overBudget;

    sessionId = randomUUID();
    const tempDir = path.join(TEMP_ROOT, sessionId);
    await fs.mkdir(tempDir, { recursive: true });

    // Step 1: Run planforge
    const { planforgeInput } = await buildPlanforgeInput({
      projectName: input.projectName,
      summary: input.summary,
      features: input.features ?? [],
      constraints: input.constraints ?? [],
      targetUsers: input.targetUsers,
    });

    // Plan + scaffold in one call. The planforge service runs scaffoldkit
    // in-container (per agent-planforge PR #62) so the response tarball
    // already contains both planning artifacts AND the scaffolded project
    // tree extracted into tempDir. Default `scaffold: true` is what we want.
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

    // Store metadata for later preview/publish. Written only after the
    // archive is extracted: the extraction refuses a root-level
    // .forge-meta.json or .forge-published, which it could not do if forge's
    // own record were already in the dir, and flag "wx" makes a file that is
    // somehow there fail the request instead of being replaced.
    await fs.writeFile(
      path.join(tempDir, ".forge-meta.json"),
      JSON.stringify({
        tokenId: tokenRecord.id,
        userId: tokenRecord.userId,
        projectName: input.projectName,
        createdAt: new Date().toISOString(),
      }),
      { flag: "wx" },
    );

    // Fail loud if scaffoldkit didn't run or exited nonzero — without this
    // the preview would silently reflect planning-only artifacts.
    assertScaffoldkitRan(planforgeResult);

    await runPostScaffoldReview(tempDir);

    const preview = await readPreviewData(tempDir, input.projectName);

    return NextResponse.json({ ok: true, sessionId, preview });
  } catch (error: unknown) {
    console.error("Generation failed:", error);

    if (error instanceof BodyTooLargeError) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: "Request body too large" },
        { status: 413 },
      );
    }

    if (sessionId) {
      const tempDir = path.join(TEMP_ROOT, sessionId);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    return NextResponse.json<ErrorResponse>(
      { ok: false, error: "Generation failed" },
      { status: 500 },
    );
  }
}
