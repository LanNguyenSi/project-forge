import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type {
  ProjectInput,
  GenerateResponse,
  ErrorResponse,
  Task,
  FileTreeNode,
} from '../../../lib/types';
import { readScaffoldPreview, resolvePlanforgeOutputPaths } from '@/lib/planforge-output';
import { buildPlanforgeInput } from '@/lib/planforge-orchestrator';
import { runPlanforgeViaHttp, PlanforgeClientError, assertScaffoldkitRan } from '@/lib/planforge-client';
import { readPostScaffoldReview, runPostScaffoldReview, toScaffoldFitPreview } from '@/lib/post-scaffold-review';
import { writeAttachmentsToScaffold } from '@/lib/scaffold-attachments';
import { resolveDependsOn, validateProjectName } from '@/lib/v1-shared';
import { internalErrorDetails } from "@/lib/server-error";
import { readJsonBody, BodyTooLargeError } from '@/lib/read-json-body';
import { GENERATE_MAX_BODY_BYTES, attachmentLimitError, generateTextLimitError } from '@/lib/limits';
import { generateBudgetRefusal } from '@/lib/generate-rate-limit';

const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? '/tmp/project-forge';
// End-to-end cap for plan + scaffold + tar + SSE + untar. Server-side
// scaffoldkit timeout is 5 min; 3 min here leaves headroom.
const GENERATION_TIMEOUT_MS = 3 * 60_000;

export async function POST(req: NextRequest) {
  let sessionId: string | null = null;

  try {
    // Gate the costly plan + scaffold pipeline behind a logged-in session.
    // Mirrors app/api/publish/route.ts so an anonymous caller can't drive
    // the planforge/LLM generation, and so the temp dir carries an owner.
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: 'Not authenticated' },
        { status: 401 }
      );
    }

    const input: ProjectInput = (await readJsonBody(req, GENERATE_MAX_BODY_BYTES)) as ProjectInput;

    if (!input.projectName || !input.summary) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: 'Missing required fields: projectName, summary' },
        { status: 400 }
      );
    }

    if (!validateProjectName(input.projectName)) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: 'Invalid projectName. Use only letters, numbers, dots, hyphens, underscores (max 100 chars).' },
        { status: 400 }
      );
    }

    // Enforce the UI's attachment caps (lib/limits.ts) server-side,
    // before mkdir or writeAttachmentsToScaffold touches the disk:
    // a direct API caller must not be able to persist bodies the
    // browser would have refused.
    const attachmentError = attachmentLimitError(input.attachments);
    if (attachmentError) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: 'Attachments exceed the size limits', details: attachmentError },
        { status: 413 }
      );
    }

    // Cap the text fields that reach the paid prompt, before mkdir and
    // before any AI or planforge call (lib/limits.ts).
    const textError = generateTextLimitError(input);
    if (textError) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: 'Text fields exceed the size limits', details: textError },
        { status: 413 }
      );
    }

    // Per-user generate budget (lib/generate-rate-limit.ts), shared with the
    // API routes: taken after the cheap refusals above and before the first
    // paid step, so a refused call never reaches mkdir, AI or planforge.
    const overBudget = generateBudgetRefusal(session.user.id);
    if (overBudget) return overBudget;

    sessionId = randomUUID();
    const tempDir = path.join(TEMP_ROOT, sessionId);
    await fs.mkdir(tempDir, { recursive: true });

    // Attachments are a service-layer concern in planforge's contract —
    // they ride alongside `input` in the POST body, not inside it. Peel
    // them off the ProjectInput so the rest of the planforge-side shape
    // (`planforgeInputSource`) stays lean, but **pass them as a sibling
    // arg into buildPlanforgeInput** so the AI enrichment step gets
    // visibility on uploaded arc42/RFC/charter content — without that,
    // v0.1c attachments never reached the LLM (only the heuristic CLI).
    // Back-compat: absent/empty → pipeline sees the pre-v0.1 shape.
    // Only the known intake fields are forwarded: an unknown body key
    // never reaches the prompt.
    const { attachments } = input;
    const planforgeInputSource: ProjectInput = {
      projectName: input.projectName,
      summary: input.summary,
      features: input.features,
      constraints: input.constraints,
      targetUsers: input.targetUsers,
    };
    // Plan + scaffold via the planforge HTTP service. The response tarball
    // contains both planning artifacts and the scaffolded project tree;
    // they're extracted directly into tempDir so downstream code reads
    // from the same layout the legacy subprocess produced.
    const { planforgeInput } = await buildPlanforgeInput(planforgeInputSource, attachments);
    const baseUrl = process.env.PLANFORGE_URL;
    const token = process.env.PLANFORGE_SERVICE_TOKEN;
    if (!baseUrl || !token) {
      throw new PlanforgeClientError(
        'PLANFORGE_URL and PLANFORGE_SERVICE_TOKEN are required',
      );
    }
    const planforgeResult = await runPlanforgeViaHttp({
      baseUrl,
      token,
      input: planforgeInput,
      // Only send `attachments` to planforge when the caller supplied some.
      // An empty array would still satisfy the server's shape validator,
      // but sending it on every request makes logs and packet captures
      // noisier without adding information — preserve the pre-v0.1 body
      // for the no-attachments case.
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      outdir: tempDir,
      timeoutMs: GENERATION_TIMEOUT_MS,
    });

    // Record ownership so app/api/publish/route.ts can bind the session
    // dir to its creator (IDOR guard). Matches the v1 generate route's
    // .forge-meta.json shape, scoped by NextAuth session.user.id.
    // Written only after the archive is extracted: the extraction refuses a
    // root-level .forge-meta.json or .forge-published, which it could not do
    // if forge's own record were already in the dir, and flag "wx" makes a
    // file that is somehow there fail the request instead of being replaced.
    await fs.writeFile(
      path.join(tempDir, '.forge-meta.json'),
      JSON.stringify({
        userId: session.user.id,
        projectName: input.projectName,
        createdAt: new Date().toISOString(),
      }),
      { flag: 'wx' }
    );

    // Fail loud if scaffoldkit didn't run — without this the preview
    // would silently render a planning-only structure to the user.
    assertScaffoldkitRan(planforgeResult);
    const artifacts = await resolvePlanforgeOutputPaths(tempDir);

    // v0.2a: persist the user's uploaded attachments inside the scaffold
    // tree BEFORE the post-scaffold review + file-tree walk so they
    // appear in the preview and travel with the eventual publish. No-op
    // when no attachments were sent — the scaffold stays pristine for
    // the pre-v0.2a flow.
    const persisted = await writeAttachmentsToScaffold(tempDir, attachments);
    if (persisted.length > 0) {
      // Intentionally log count only — attachment filenames can carry
      // PII or project-specific context ("internal-roadmap-q2.md") that
      // shouldn't land in shared server logs. The names DO end up in
      // the published GitHub repo, but that's a different audience
      // than log aggregation.
      console.info(`[generate] persisted ${persisted.length} attachment(s) to docs/context/`);
    }

    await runPostScaffoldReview(tempDir);

    // Parse planforge output
    const tasksDir = artifacts.tasksDir;
    const archPath = artifacts.architecturePath;

    const taskFiles = (await fs.readdir(tasksDir).catch(() => [])).filter(
      (f) => f.endsWith('.md')
    );

    // Task ids parsed from this response's own file listing (same
    // /^(\d+)-/ prefix match used per-file below). Used to filter dangling
    // dependsOn edges below, via the shared resolveDependsOn helper (also
    // used by v1's readPreviewData in lib/v1-shared.ts). agent-planforge's
    // task filenames are always zero-padded digits ("001-slug.md"), so in
    // practice knownIds only ever holds numeric ids -- but the /^(\d+)-/
    // match falls back to `file.replace('.md', '')` for a non-conforming
    // filename, so a file literally named "None.md" would put the literal
    // string "None" into knownIds. agent-planforge's toMarkdownList renders
    // "- None" for an empty dependsOn list, so relying on knownIds
    // membership alone is NOT unconditional protection against that
    // sentinel leaking through as dependsOn: ["None"]. The explicit
    // `depId !== 'None'` exact-match term below (deliberately kept out of
    // the shared resolveDependsOn helper, which v1 doesn't need it) makes
    // the exclusion unconditional regardless of tasksDir's file listing.
    const knownIds = new Set(
      taskFiles.map((file) => file.match(/^(\d+)-/)?.[1] ?? file.replace('.md', ''))
    );

    const tasks: Task[] = await Promise.all(
      taskFiles.map(async (file) => {
        const content = await fs.readFile(path.join(tasksDir, file), 'utf-8');
        const idMatch = file.match(/^(\d+)-/);
        const titleMatch = content.match(/# Task \d+[:\s]+(.+)/);
        const waveMatch = content.match(/## Wave\s*\n\s*\n\s*(.+)/);
        const categoryMatch = content.match(/## Category\s*\n\s*\n\s*(.+)/);
        const priorityMatch = content.match(/## Priority\s*\n\s*\n\s*(.+)/);
        const summaryMatch = content.match(/## Summary\s*\n\s*\n\s*(.+)/);
        const dependsOnMatch = content.match(/## Depends On\s*\n\s*\n\s*([\s\S]*?)(?=\n## )/);
        const rawDependsOn = dependsOnMatch?.[1]
          ?.split('\n')
          .map((line) => line.replace(/^-\s*/, '').trim())
          .filter(Boolean);
        // Shared Set-dedup + knownIds dangling-filter (resolveDependsOn,
        // lib/v1-shared.ts) -- same semantics v1's readPreviewData uses,
        // even though this route reads a different data source (tasks/*.md
        // markdown, not plan-output.json) -- plus one route-local term
        // applied before the shared helper runs: an exact-match exclusion
        // of the literal "None" sentinel. See the knownIds comment above
        // for why knownIds membership alone isn't unconditional here.
        const dependsOn = resolveDependsOn(
          rawDependsOn?.filter((depId) => depId !== 'None'),
          knownIds
        );
        return {
          id: idMatch?.[1] ?? file.replace('.md', ''),
          title: (titleMatch?.[1] ?? file).trim(),
          wave: (waveMatch?.[1] ?? 'wave-1').trim(),
          category: (categoryMatch?.[1] ?? 'feature').trim(),
          priority: (priorityMatch?.[1] ?? 'P1').trim(),
          summary: summaryMatch?.[1]?.trim(),
          ...(dependsOn ? { dependsOn } : {}),
        };
      })
    );

    const architectureOverview = await fs
      .readFile(archPath, 'utf-8')
      .catch(() => '(Architecture overview not generated)');
    const scaffold = await readScaffoldPreview(tempDir);
    const scaffoldFit = toScaffoldFitPreview(await readPostScaffoldReview(tempDir));

    const fileTree = await buildFileTree(tempDir);

    const waves = new Set(tasks.map((t) => t.wave));

    const response: GenerateResponse = {
      ok: true,
      preview: {
        sessionId,
        projectName: input.projectName,
        scaffold,
        scaffoldFit,
        tasks,
        architectureOverview,
        fileTree,
        taskCount: tasks.length,
        waveCount: waves.size,
      },
    };

    return NextResponse.json(response);
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) {
      return NextResponse.json<ErrorResponse>(
        { ok: false, error: 'Request body too large' },
        { status: 413 }
      );
    }

    if (sessionId) {
      const tempDir = path.join(TEMP_ROOT, sessionId);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    return NextResponse.json<ErrorResponse>(
      {
        ok: false,
        error: 'Failed to generate project',
        details: internalErrorDetails("Generation failed", error),
      },
      { status: 500 }
    );
  }
}

async function buildFileTree(
  dirPath: string,
  basePath = ''
): Promise<FileTreeNode[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const nodes: FileTreeNode[] = [];

  // Skip certain directories
  const skipDirs = new Set(['node_modules', '.git', 'venv', '__pycache__']);
  // Skip forge bookkeeping files so they don't surface in the preview or
  // travel into the published repo (matches lib/v1-shared buildFileTree).
  const skipFiles = new Set(['.forge-meta.json', '.forge-published']);

  for (const entry of entries) {
    if (skipDirs.has(entry.name) || skipFiles.has(entry.name)) continue;

    const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name;
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      const children = await buildFileTree(fullPath, relativePath);
      nodes.push({
        name: entry.name,
        path: relativePath,
        type: 'directory',
        children,
      });
    } else {
      nodes.push({
        name: entry.name,
        path: relativePath,
        type: 'file',
      });
    }
  }

  return nodes.sort((a, b) => {
    if (a.type === 'directory' && b.type === 'file') return -1;
    if (a.type === 'file' && b.type === 'directory') return 1;
    return a.name.localeCompare(b.name);
  });
}
