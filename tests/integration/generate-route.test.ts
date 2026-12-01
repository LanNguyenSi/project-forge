import { describe, expect, it, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

/**
 * Integration tests for app/api/generate/route.ts.
 * Auth: getServerSession from 'next-auth'.
 * Covers: 401 no session, 400 missing fields, 400 invalid projectName,
 *         500 missing PLANFORGE env, 200 happy path.
 *
 * The route's local buildFileTree reads the actual FS; we let it run on
 * the real tempDir (contains only .forge-meta.json which is skipped).
 * Task files are served from a pre-created fakeTasksDir that
 * resolvePlanforgeOutputPaths is mocked to return.
 */

vi.mock('next-auth', () => ({
  getServerSession: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authOptions: {},
}));

vi.mock('@/lib/planforge-orchestrator', () => ({
  buildPlanforgeInput: vi.fn().mockResolvedValue({ planforgeInput: {} }),
}));

vi.mock('@/lib/planforge-client', () => {
  class PlanforgeClientError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'PlanforgeClientError';
    }
  }
  return {
    runPlanforgeViaHttp: vi.fn().mockResolvedValue({ scaffoldkit: { exitCode: 0, ran: true } }),
    assertScaffoldkitRan: vi.fn(),
    PlanforgeClientError,
  };
});

vi.mock('@/lib/post-scaffold-review', () => ({
  runPostScaffoldReview: vi.fn().mockResolvedValue({}),
  readPostScaffoldReview: vi.fn().mockResolvedValue(null),
  toScaffoldFitPreview: vi.fn().mockReturnValue(undefined),
}));

vi.mock('@/lib/scaffold-attachments', () => ({
  writeAttachmentsToScaffold: vi.fn().mockResolvedValue([]),
  SCAFFOLD_ATTACHMENTS_DIR: 'docs/context',
}));

vi.mock('@/lib/planforge-output', () => ({
  readScaffoldPreview: vi.fn().mockResolvedValue({
    status: 'full',
    label: 'Full scaffold',
    summary: 'Ready for implementation.',
  }),
  resolvePlanforgeOutputPaths: vi.fn(),
}));

// @/lib/v1-shared: only validateProjectName is imported by this route; keep it real.
// No mock needed — the real implementation is a pure regex function.

import { getServerSession } from 'next-auth';
import { resolvePlanforgeOutputPaths } from '@/lib/planforge-output';
import { runPlanforgeViaHttp } from '@/lib/planforge-client';
import { POST } from '@/app/api/generate/route';

const mGetSession = vi.mocked(getServerSession);
const mResolvePaths = vi.mocked(resolvePlanforgeOutputPaths);
const mRunPlanforge = vi.mocked(runPlanforgeViaHttp);

// Fake task directory created once for the whole suite so the real
// fs.readdir / fs.readFile calls inside the route find real .md files.
let fakeTasksDir = '';

// The route reads FORGE_TEMP_DIR at module-load time; use the same default.
const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? '/tmp/project-forge';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonReq(url: string, body: unknown, method = 'POST'): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const AUTHED_SESSION = { user: { id: 'user-1', email: 'u@test.com' } };
const VALID_BODY = { projectName: 'my-proj', summary: 'Build something great' };

// ---------------------------------------------------------------------------
// Suite setup
// ---------------------------------------------------------------------------

beforeAll(async () => {
  // Create a real fake tasks directory with a stub .md file so the route's
  // fs.readdir + fs.readFile calls succeed on the happy path.
  fakeTasksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-test-tasks-'));
  await fs.writeFile(
    path.join(fakeTasksDir, '001-setup.md'),
    [
      '# Task 001: Setup project',
      '',
      '## Wave',
      '',
      'wave-1',
      '',
      '## Category',
      '',
      'foundation',
      '',
      '## Priority',
      '',
      'P0',
      '',
      '## Summary',
      '',
      'Initialize the project repository',
    ].join('\n')
  );
});

afterAll(async () => {
  if (fakeTasksDir) {
    await fs.rm(fakeTasksDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/generate', () => {
  let savedPlanforgeUrl: string | undefined;
  let savedPlanforgeToken: string | undefined;
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    savedPlanforgeUrl = process.env.PLANFORGE_URL;
    savedPlanforgeToken = process.env.PLANFORGE_SERVICE_TOKEN;
    process.env.PLANFORGE_URL = 'http://planforge:8223';
    process.env.PLANFORGE_SERVICE_TOKEN = 'svc-token';

    // Default happy-path mock for resolvePlanforgeOutputPaths; tests that
    // need a different value override it before calling POST.
    mResolvePaths.mockResolvedValue({
      hasIndex: false,
      indexPath: null,
      tasksDir: fakeTasksDir,
      architecturePath: path.join(fakeTasksDir, 'nonexistent-arch.md'),
      scaffoldkitInputPath: '',
      planOutputPath: '',
    });
  });

  afterEach(async () => {
    if (savedPlanforgeUrl === undefined) delete process.env.PLANFORGE_URL;
    else process.env.PLANFORGE_URL = savedPlanforgeUrl;

    if (savedPlanforgeToken === undefined) delete process.env.PLANFORGE_SERVICE_TOKEN;
    else process.env.PLANFORGE_SERVICE_TOKEN = savedPlanforgeToken;

    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // -------------------------------------------------------------------------
  // AUTH: no session
  // -------------------------------------------------------------------------

  it('401 when session is null (unauthenticated)', async () => {
    mGetSession.mockResolvedValue(null);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/not authenticated/i);
  });

  it('401 when session exists but user.id is missing', async () => {
    mGetSession.mockResolvedValue({ user: {} } as never);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 400: missing required fields
  // -------------------------------------------------------------------------

  it('400 when projectName is absent', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', { summary: 'A test' }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/missing required fields/i);
  });

  it('400 when summary is absent', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', { projectName: 'my-proj' }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/missing required fields/i);
  });

  // -------------------------------------------------------------------------
  // 400: invalid projectName
  // -------------------------------------------------------------------------

  it('400 when projectName contains spaces (invalid chars)', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(
      jsonReq('http://test/api/generate', {
        projectName: 'invalid name with spaces',
        summary: 'A test',
      })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/invalid projectname/i);
  });

  it('400 when projectName exceeds 100 chars', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const longName = 'a'.repeat(101);
    const res = await POST(
      jsonReq('http://test/api/generate', {
        projectName: longName,
        summary: 'A test',
      })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/invalid projectname/i);
  });

  // -------------------------------------------------------------------------
  // 500: missing PLANFORGE_URL / PLANFORGE_SERVICE_TOKEN
  // -------------------------------------------------------------------------

  it('500 when PLANFORGE_URL is not set', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    delete process.env.PLANFORGE_URL;
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.ok).toBe(false);
    // Route catch block returns generic message + details
    expect(body.error).toMatch(/failed to generate/i);
  });

  it('500 when PLANFORGE_SERVICE_TOKEN is not set', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    delete process.env.PLANFORGE_SERVICE_TOKEN;
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/failed to generate/i);
  });

  // -------------------------------------------------------------------------
  // 200: happy path
  // -------------------------------------------------------------------------

  it('200 with preview on valid authenticated request', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);

    const res = await POST(
      jsonReq('http://test/api/generate', {
        projectName: 'my-proj',
        summary: 'Build something great',
        features: ['auth', 'dashboard'],
        constraints: ['TypeScript only'],
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.preview).toBeDefined();
    expect(body.preview.sessionId).toBeTruthy();
    expect(body.preview.projectName).toBe('my-proj');
    // tasks parsed from the stub .md file in fakeTasksDir
    expect(Array.isArray(body.preview.tasks)).toBe(true);
    expect(body.preview.taskCount).toBeGreaterThanOrEqual(1);
    expect(body.preview.fileTree).toBeDefined();

    // Track temp dir for cleanup
    if (body.preview?.sessionId) {
      createdDirs.push(path.join(TEMP_ROOT, body.preview.sessionId as string));
    }
  });
});

// ---------------------------------------------------------------------------
// dependsOn parsing: legacy route regexes "## Depends On" out of tasks/*.md
// itself (a different data source than v1's readPreviewData, which reads
// plan-output.json -- see lib/v1-shared.ts). Regression coverage for the
// bug where a dependency-free task emitted dependsOn: ["None"], because
// agent-planforge's toMarkdownList renders "- None" for an empty list.
//
// Ids use agent-planforge's real zero-padded 3-digit form ("001-slug.md",
// "- 001" list entries) -- bootstrap-plan.js's actual filename convention,
// not a 2-digit placeholder.
// ---------------------------------------------------------------------------

describe('POST /api/generate: dependsOn parsing', () => {
  let depsTasksDir = '';
  const createdDirs: string[] = [];
  let savedPlanforgeUrl: string | undefined;
  let savedPlanforgeToken: string | undefined;

  beforeAll(async () => {
    depsTasksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-test-deps-'));
    await fs.writeFile(
      path.join(depsTasksDir, '001-setup.md'),
      ['# Task 001: Setup', '', '## Summary', '', 'No dependencies section at all.'].join('\n')
    );
    await fs.writeFile(
      path.join(depsTasksDir, '002-none.md'),
      // agent-planforge's toMarkdownList renders "- None" for an empty
      // dependsOn list -- this must never surface as dependsOn: ["None"].
      ['# Task 002: Depends on nothing', '', '## Depends On', '', '- None', '', '## Summary', '', 'No deps.'].join(
        '\n'
      )
    );
    await fs.writeFile(
      path.join(depsTasksDir, '003-single.md'),
      ['# Task 003: Depends on 001', '', '## Depends On', '', '- 001', '', '## Summary', '', 'One dep.'].join('\n')
    );
    await fs.writeFile(
      path.join(depsTasksDir, '004-dedup.md'),
      [
        '# Task 004: Duplicate dependency',
        '',
        '## Depends On',
        '',
        '- 001',
        '- 001',
        '',
        '## Summary',
        '',
        'Same dep listed twice.',
      ].join('\n')
    );
    await fs.writeFile(
      path.join(depsTasksDir, '005-dangling.md'),
      [
        '# Task 005: Dangling dependency',
        '',
        '## Depends On',
        '',
        '- 001',
        '- 999',
        '',
        '## Summary',
        '',
        'One real dep, one id not in this response.',
      ].join('\n')
    );
    await fs.writeFile(
      path.join(depsTasksDir, '006-all-dangling.md'),
      [
        '# Task 006: Every dependency is dangling',
        '',
        '## Depends On',
        '',
        '- 997',
        '- 998',
        '- 999',
        '',
        '## Summary',
        '',
        // Pins the `dependsOn ? { dependsOn } : {}` spread contract: when
        // every listed id is dropped, the field must be OMITTED, not [].
        'All dependencies point at ids not in this response.',
      ].join('\n')
    );
  });

  afterAll(async () => {
    if (depsTasksDir) {
      await fs.rm(depsTasksDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    savedPlanforgeUrl = process.env.PLANFORGE_URL;
    savedPlanforgeToken = process.env.PLANFORGE_SERVICE_TOKEN;
    process.env.PLANFORGE_URL = 'http://planforge:8223';
    process.env.PLANFORGE_SERVICE_TOKEN = 'svc-token';

    mResolvePaths.mockResolvedValue({
      hasIndex: false,
      indexPath: null,
      tasksDir: depsTasksDir,
      architecturePath: path.join(depsTasksDir, 'nonexistent-arch.md'),
      scaffoldkitInputPath: '',
      planOutputPath: '',
    });
  });

  afterEach(async () => {
    if (savedPlanforgeUrl === undefined) delete process.env.PLANFORGE_URL;
    else process.env.PLANFORGE_URL = savedPlanforgeUrl;

    if (savedPlanforgeToken === undefined) delete process.env.PLANFORGE_SERVICE_TOKEN;
    else process.env.PLANFORGE_SERVICE_TOKEN = savedPlanforgeToken;

    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('omits dependsOn for a task with no "## Depends On" section at all', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(200);
    const body = await res.json();
    if (body.preview?.sessionId) {
      createdDirs.push(path.join(TEMP_ROOT, body.preview.sessionId as string));
    }

    const byId = new Map(
      (body.preview.tasks as Array<{ id: string; dependsOn?: string[] }>).map((t) => [t.id, t])
    );
    expect(byId.get('001')?.dependsOn).toBeUndefined();
  });

  it('never emits "None" as a dependsOn entry for a dependency-free task', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(200);
    const body = await res.json();
    if (body.preview?.sessionId) {
      createdDirs.push(path.join(TEMP_ROOT, body.preview.sessionId as string));
    }

    const byId = new Map(
      (body.preview.tasks as Array<{ id: string; dependsOn?: string[] }>).map((t) => [t.id, t])
    );
    expect(byId.get('002')?.dependsOn).toBeUndefined();

    // Invariant: no task anywhere in the response carries the literal
    // sentinel string as a dependsOn entry.
    for (const t of byId.values()) {
      expect(t.dependsOn ?? []).not.toContain('None');
    }
  });

  it('dedups a repeated dependency and drops a dangling id not in this response', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(200);
    const body = await res.json();
    if (body.preview?.sessionId) {
      createdDirs.push(path.join(TEMP_ROOT, body.preview.sessionId as string));
    }

    const byId = new Map(
      (body.preview.tasks as Array<{ id: string; dependsOn?: string[] }>).map((t) => [t.id, t])
    );
    expect(byId.get('003')?.dependsOn).toEqual(['001']);
    expect(byId.get('004')?.dependsOn).toEqual(['001']);
    expect(byId.get('005')?.dependsOn).toEqual(['001']);
  });

  it('omits dependsOn entirely when every listed dependency is dangling', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(200);
    const body = await res.json();
    if (body.preview?.sessionId) {
      createdDirs.push(path.join(TEMP_ROOT, body.preview.sessionId as string));
    }

    const byId = new Map(
      (body.preview.tasks as Array<{ id: string; dependsOn?: string[] }>).map((t) => [t.id, t])
    );
    expect(byId.get('006')?.dependsOn).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// dependsOn parsing: "None.md" filename edge case (F1 regression probe).
//
// The route's knownIds fallback is `file.replace('.md', '')` for a filename
// that doesn't start with digits. A tasksDir file literally named "None.md"
// therefore puts the literal string "None" into knownIds -- so relying on
// knownIds membership alone to drop agent-planforge's "- None" empty-list
// sentinel is NOT unconditional. This is the mutation target for the
// explicit `depId !== 'None'` exact-match term in app/api/generate/route.ts.
// Isolated in its own tasksDir/describe block so the extra "None.md" file
// doesn't change knownIds for the other dependsOn-parsing fixtures above.
// ---------------------------------------------------------------------------

describe('POST /api/generate: dependsOn parsing - "None.md" filename edge case', () => {
  let noneEdgeTasksDir = '';
  const createdDirs: string[] = [];
  let savedPlanforgeUrl: string | undefined;
  let savedPlanforgeToken: string | undefined;

  beforeAll(async () => {
    noneEdgeTasksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-test-deps-none-edge-'));
    await fs.writeFile(
      path.join(noneEdgeTasksDir, 'None.md'),
      // No numeric prefix -> knownIds fallback yields the literal "None".
      ['# Task: Not a numbered task', '', '## Summary', '', 'Filename has no numeric prefix.'].join('\n')
    );
    await fs.writeFile(
      path.join(noneEdgeTasksDir, '001-uses-none.md'),
      ['# Task 001: Depends on the None sentinel', '', '## Depends On', '', '- None', '', '## Summary', '', 'Regression probe.'].join(
        '\n'
      )
    );
  });

  afterAll(async () => {
    if (noneEdgeTasksDir) {
      await fs.rm(noneEdgeTasksDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    savedPlanforgeUrl = process.env.PLANFORGE_URL;
    savedPlanforgeToken = process.env.PLANFORGE_SERVICE_TOKEN;
    process.env.PLANFORGE_URL = 'http://planforge:8223';
    process.env.PLANFORGE_SERVICE_TOKEN = 'svc-token';

    mResolvePaths.mockResolvedValue({
      hasIndex: false,
      indexPath: null,
      tasksDir: noneEdgeTasksDir,
      architecturePath: path.join(noneEdgeTasksDir, 'nonexistent-arch.md'),
      scaffoldkitInputPath: '',
      planOutputPath: '',
    });
  });

  afterEach(async () => {
    if (savedPlanforgeUrl === undefined) delete process.env.PLANFORGE_URL;
    else process.env.PLANFORGE_URL = savedPlanforgeUrl;

    if (savedPlanforgeToken === undefined) delete process.env.PLANFORGE_SERVICE_TOKEN;
    else process.env.PLANFORGE_SERVICE_TOKEN = savedPlanforgeToken;

    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('drops the "None" sentinel dependency even when a file literally named None.md makes "None" a knownIds member', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(200);
    const body = await res.json();
    if (body.preview?.sessionId) {
      createdDirs.push(path.join(TEMP_ROOT, body.preview.sessionId as string));
    }

    const byId = new Map(
      (body.preview.tasks as Array<{ id: string; dependsOn?: string[] }>).map((t) => [t.id, t])
    );
    expect(byId.get('001')?.dependsOn).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Ownership record: written after the planforge archive is extracted, with an
// exclusive create, so an archive can neither replace nor pre-seed it.
// ---------------------------------------------------------------------------

describe('POST /api/generate: ownership record', () => {
  let savedPlanforgeUrl: string | undefined;
  let savedPlanforgeToken: string | undefined;
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    savedPlanforgeUrl = process.env.PLANFORGE_URL;
    savedPlanforgeToken = process.env.PLANFORGE_SERVICE_TOKEN;
    process.env.PLANFORGE_URL = 'http://planforge:8223';
    process.env.PLANFORGE_SERVICE_TOKEN = 'svc-token';
    mResolvePaths.mockResolvedValue({
      hasIndex: false,
      indexPath: null,
      tasksDir: fakeTasksDir,
      architecturePath: path.join(fakeTasksDir, 'nonexistent-arch.md'),
      scaffoldkitInputPath: '',
      planOutputPath: '',
    });
  });

  afterEach(async () => {
    if (savedPlanforgeUrl === undefined) delete process.env.PLANFORGE_URL;
    else process.env.PLANFORGE_URL = savedPlanforgeUrl;
    if (savedPlanforgeToken === undefined) delete process.env.PLANFORGE_SERVICE_TOKEN;
    else process.env.PLANFORGE_SERVICE_TOKEN = savedPlanforgeToken;
    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('writes the record after the planforge call, with the session user and the input name', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    let entriesDuringCall: string[] | null = null;
    mRunPlanforge.mockImplementationOnce((async (opts: { outdir: string }) => {
      entriesDuringCall = await fs.readdir(opts.outdir);
      return { scaffoldkit: { exitCode: 0, ran: true } };
    }) as never);

    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(200);
    const body = await res.json();
    const dir = path.join(TEMP_ROOT, body.preview.sessionId as string);
    createdDirs.push(dir);

    // Not there yet while the archive is being extracted.
    expect(entriesDuringCall).toEqual([]);
    const meta = JSON.parse(await fs.readFile(path.join(dir, '.forge-meta.json'), 'utf8'));
    expect(meta.userId).toBe('user-1');
    expect(meta.projectName).toBe('my-proj');
    expect(typeof meta.createdAt).toBe('string');
  });

  it('answers 500 and removes the session dir when the planforge step leaves a .forge-meta.json behind', async () => {
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    let sessionDir = '';
    mRunPlanforge.mockImplementationOnce((async (opts: { outdir: string }) => {
      sessionDir = opts.outdir;
      await fs.writeFile(
        path.join(opts.outdir, '.forge-meta.json'),
        JSON.stringify({ userId: 'someone-else', projectName: 'x', createdAt: '2999-01-01T00:00:00.000Z' }),
      );
      return { scaffoldkit: { exitCode: 0, ran: true } };
    }) as never);

    const res = await POST(jsonReq('http://test/api/generate', VALID_BODY));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/failed to generate project/i);
    expect(sessionDir).not.toBe('');
    await expect(fs.stat(sessionDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
