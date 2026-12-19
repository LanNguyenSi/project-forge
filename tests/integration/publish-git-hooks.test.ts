import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { NextRequest } from "next/server";
import { runCommand } from "@/lib/subprocess";
import { publishGitEnv } from "@/lib/publish-git";
import { validateApiToken, reserveUsage, confirmUsage, releaseUsage, prisma } from "@/lib/db";
import { getServerSession } from "next-auth";
import { readGithubPat } from "@/lib/github-pat";
import { buildPlanforgeInput } from "@/lib/planforge-orchestrator";
import { runPlanforgeViaHttp, assertScaffoldkitRan } from "@/lib/planforge-client";
import { runPostScaffoldReview } from "@/lib/post-scaffold-review";
import { POST as v1PublishPOST } from "@/app/api/v1/publish/route";
import { POST as projectsPOST } from "@/app/api/v1/projects/route";
import { POST as legacyPOST } from "@/app/api/publish/route";

/**
 * The shared token the harness watches for. It is the value every publish in
 * this file pushes with, so it must never appear in a file under the session
 * directory's `.git`, whatever the outcome of the push.
 */
const TOKEN = "ghp_HarnessTokenNeverOnDisk_0123";
/** The plain clone URL of the fresh repo every publish here pushes to. */
const CLONE_URL = "https://github.com/octo/demo.git";
/** The authenticated push URL the shared helper builds for that clone URL. */
const AUTHED_URL = `https://x-access-token:${TOKEN}@github.com/octo/demo.git`;
const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? "/tmp/project-forge";

/**
 * Harness state shared with the `@/lib/subprocess` mock below (via hoisting).
 * `hits` collects every `.git` file the wrapper found the token in, after any
 * git call; a publish that leaves the token on disk lands here.
 */
const harness = vi.hoisted(() => ({
  token: "ghp_HarnessTokenNeverOnDisk_0123",
  hits: [] as string[],
  pushErrors: [] as string[],
}));

/**
 * Real git, only observed: `runCommand` runs the real subprocess but after
 * every `git` call scans `<cwd>/.git` for the token, so a leak is recorded even
 * though the route removes the session directory right after the push. A
 * failed `git push` is recorded in `pushErrors` with git's own message, so a
 * test can tell a push that reached the local target from one that failed for
 * another reason.
 */
vi.mock("@/lib/subprocess", async () => {
  const actual = await vi.importActual<typeof import("@/lib/subprocess")>("@/lib/subprocess");
  const nodeFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const nodePath = await vi.importActual<typeof import("node:path")>("node:path");
  const scan = (cwd: string): string[] => {
    const hits: string[] = [];
    const stack = [nodePath.join(cwd, ".git")];
    while (stack.length) {
      const dir = stack.pop() as string;
      let entries: import("node:fs").Dirent[];
      try {
        entries = nodeFs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = nodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          if (nodeFs.statSync(full).size > 2_000_000) continue;
          if (nodeFs.readFileSync(full).includes(harness.token)) hits.push(full);
        } catch {
          /* unreadable entry: nothing to leak through it here */
        }
      }
    }
    return hits;
  };
  return {
    ...actual,
    runCommand: async (
      cmd: string,
      args: string[],
      options: Parameters<typeof actual.runCommand>[2],
    ) => {
      try {
        return await actual.runCommand(cmd, args, options);
      } catch (error) {
        if (cmd === "git" && args[0] === "push") harness.pushErrors.push(String((error as Error).message));
        throw error;
      } finally {
        if (cmd === "git" && options.cwd) {
          for (const hit of scan(options.cwd)) harness.hits.push(hit);
        }
      }
    },
  };
});

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    validateApiToken: vi.fn(),
    reserveUsage: vi.fn(),
    confirmUsage: vi.fn(),
    releaseUsage: vi.fn(),
    prisma: { user: { findUnique: vi.fn() }, usageLog: { findMany: vi.fn(), count: vi.fn() } },
  };
});

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/github-pat", async () => {
  const actual = await vi.importActual<typeof import("@/lib/github-pat")>("@/lib/github-pat");
  return { ...actual, readGithubPat: vi.fn() };
});
vi.mock("@/lib/planforge-orchestrator", () => ({ buildPlanforgeInput: vi.fn() }));
vi.mock("@/lib/planforge-client", () => ({
  runPlanforgeViaHttp: vi.fn(),
  assertScaffoldkitRan: vi.fn(),
  PlanforgeClientError: class extends Error {},
}));
vi.mock("@/lib/post-scaffold-review", () => ({ runPostScaffoldReview: vi.fn() }));

/**
 * Real git, no mocks: a work dir that arrives with a `.git` whose hooks and
 * `core.fsmonitor` would each leave a marker file, run through the publish
 * sequence. With `publishGitEnv()` no marker may appear; the same sequence
 * with the plain env is the negative control that shows the fixture fires.
 */

const HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-push"] as const;
const TIMEOUT = 20_000;

let root: string;
let work: string;
let remote: string;
let markers: string;

/** Host config out of the picture so the result depends on the fixture only. */
function isolated(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function writer(name: string): string {
  return `#!/bin/sh\necho fired > "${path.join(markers, name)}"\nexit 0\n`;
}

async function fixture(): Promise<void> {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pf-publish-git-"));
  work = path.join(root, "work");
  remote = path.join(root, "remote.git");
  markers = path.join(root, "markers");
  await fs.mkdir(markers);
  await fs.mkdir(path.join(work, ".git", "hooks"), { recursive: true });
  await fs.writeFile(path.join(work, "README.md"), "hello\n");
  for (const hook of HOOKS) {
    await fs.writeFile(path.join(work, ".git", "hooks", hook), writer(hook), { mode: 0o755 });
  }
  await fs.writeFile(path.join(root, "fsmonitor.sh"), writer("fsmonitor"), { mode: 0o755 });
  await fs.writeFile(
    path.join(work, ".git", "config"),
    `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${path.join(root, "fsmonitor.sh")}\n`,
  );
  await runCommand("git", ["init", "--bare", "-b", "main", remote], {
    cwd: root,
    timeoutMs: TIMEOUT,
    env: isolated(process.env),
  });
}

async function fired(): Promise<string[]> {
  return (await fs.readdir(markers)).sort();
}

/**
 * The shared helper's git sequence with a local bare repository as the push
 * target: no named remote and no `-u`, the push goes to the target as an
 * argument. `noVerify` mirrors the flags the routes pass.
 */
async function publishSequence(env: NodeJS.ProcessEnv, noVerify: boolean): Promise<void> {
  const git = (args: string[]) => runCommand("git", args, { cwd: work, timeoutMs: TIMEOUT, env });
  const flag = noVerify ? ["--no-verify"] : [];
  await git(["init", "-b", "main"]);
  await git(["config", "user.email", "forge@project-forge.dev"]);
  await git(["config", "user.name", "project-forge"]);
  await git(["add", "-A"]);
  await git(["commit", ...flag, "-m", "feat: initial scaffold"]);
  await git(["push", ...flag, remote, "main:main"]);
}

beforeEach(fixture);
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("publishGitEnv", () => {
  it("runs no hook and no fsmonitor command, and the commit and push still succeed", async () => {
    await publishSequence(isolated(publishGitEnv()), true);
    expect(await fired()).toEqual([]);
    const pushed = await runCommand("git", ["rev-parse", "main"], {
      cwd: remote,
      timeoutMs: TIMEOUT,
      env: isolated(process.env),
    });
    expect(pushed.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  }, 60_000);

  it("negative control: the plain env with the same flags fires the fsmonitor and the hooks --no-verify does not skip", async () => {
    await publishSequence(isolated({ ...process.env, GIT_TERMINAL_PROMPT: "0" }), true);
    const seen = await fired();
    expect(seen).toContain("fsmonitor");
    expect(seen).toContain("prepare-commit-msg");
    expect(seen).toContain("post-commit");
  }, 60_000);

  it("negative control: the plain env without --no-verify fires every hook", async () => {
    await publishSequence(isolated({ ...process.env, GIT_TERMINAL_PROMPT: "0" }), false);
    expect(await fired()).toEqual(["commit-msg", "fsmonitor", "post-commit", "pre-commit", "pre-push", "prepare-commit-msg"]);
  }, 60_000);

  it("the env alone is the guard: no marker even without --no-verify", async () => {
    await publishSequence(isolated(publishGitEnv()), false);
    expect(await fired()).toEqual([]);
  }, 60_000);

  it("an inherited GIT_CONFIG_COUNT and pairs cannot add a third entry or change ours", async () => {
    const env = publishGitEnv({
      ...process.env,
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/somewhere/else",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "/somewhere/else.sh",
      GIT_CONFIG_KEY_2: "core.hooksPath",
      GIT_CONFIG_VALUE_2: path.join("/", "nonexistent"),
    });
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("core.hooksPath");
    expect(env.GIT_CONFIG_VALUE_0).toBe("/dev/null");
    expect(env.GIT_CONFIG_KEY_1).toBe("core.fsmonitor");
    expect(env.GIT_CONFIG_VALUE_1).toBe("false");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    await publishSequence(isolated(env), false);
    expect(await fired()).toEqual([]);
  }, 60_000);

  it("an inherited GIT_CONFIG_PARAMETERS cannot point git at another hooks dir or fsmonitor", async () => {
    const outerHooks = path.join(root, "outer-hooks");
    await fs.mkdir(outerHooks);
    for (const hook of HOOKS) {
      await fs.writeFile(path.join(outerHooks, hook), writer(`outer-${hook}`), { mode: 0o755 });
    }
    const outer = `'core.hooksPath'='${outerHooks}' 'core.fsmonitor'='${path.join(root, "fsmonitor.sh")}'`;
    const env = publishGitEnv({ ...process.env, GIT_CONFIG_PARAMETERS: outer });
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    await publishSequence(isolated(env), false);
    expect(await fired()).toEqual([]);
  }, 60_000);

  it("negative control: the same GIT_CONFIG_PARAMETERS next to our pairs fires the outer hooks", async () => {
    const outerHooks = path.join(root, "outer-hooks");
    await fs.mkdir(outerHooks);
    for (const hook of HOOKS) {
      await fs.writeFile(path.join(outerHooks, hook), writer(`outer-${hook}`), { mode: 0o755 });
    }
    const env = {
      ...publishGitEnv(),
      GIT_CONFIG_PARAMETERS: `'core.hooksPath'='${outerHooks}'`,
    };
    await publishSequence(isolated(env), false);
    expect(await fired()).toContain("outer-pre-commit");
  }, 60_000);

  it("drops the variables that would point git at another repository, work tree or index", () => {
    const env = publishGitEnv({
      ...process.env,
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_INDEX_FILE: "/elsewhere/index",
    });
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
  });

  it("keeps the other variables of the base env", () => {
    expect(publishGitEnv({ ...process.env, PATH: "/bin", FOO: "bar" })).toMatchObject({ PATH: "/bin", FOO: "bar" });
  });
});

/**
 * The token is never written into the session repository, on a successful push
 * or on a failed one. Driven with real git through the one shared push helper
 * and, in the table, through each of the three publish routes. The push URL is
 * redirected to a local bare repository with a `GIT_CONFIG_GLOBAL` `insteadOf`
 * and git is limited to the `file` transport (`GIT_ALLOW_PROTOCOL`) with the
 * host's system config ignored, so a push URL that is not rewritten fails
 * instead of reaching the network; the `@/lib/subprocess` mock above scans `<cwd>/.git`
 * after every git call, so a token left on disk is recorded even though the
 * route removes the session directory right after the push.
 */
describe("the publish token never reaches a file under .git", () => {
  let scratch: string;
  let bare: string;
  const createdSessions: string[] = [];

  function tokenRecord() {
    return {
      id: "tok-1",
      userId: "user-1",
      revokedAt: null,
      user: { id: "user-1", email: "u@test.com", githubPat: TOKEN, githubOwner: "octo", githubLogin: "octo" },
    };
  }

  /** Redirects the shared helper's push URL to `target` and points git at it. */
  async function redirectPushTo(target: string): Promise<void> {
    const config = path.join(scratch, "gitconfig");
    await fs.writeFile(config, `[url "${target}"]\n\tinsteadOf = ${AUTHED_URL}\n`);
    process.env.GIT_CONFIG_GLOBAL = config;
  }

  async function makeBareRepo(): Promise<string> {
    const dir = path.join(scratch, "bare.git");
    await runCommand("git", ["init", "--bare", "-b", "main", dir], {
      cwd: scratch,
      timeoutMs: TIMEOUT,
      env: isolated(process.env),
    });
    return dir;
  }

  /**
   * What planforge leaves next to the scaffold: an index naming the planning
   * directory and the scaffoldkit export (plus one export that ships), and the
   * files themselves. The publish must keep the planning artifacts out of the
   * commit and prune them from the shipped index.
   */
  async function writePlanforgeArtifacts(dir: string): Promise<void> {
    await fs.mkdir(path.join(dir, "planning"), { recursive: true });
    await fs.mkdir(path.join(dir, "exports"), { recursive: true });
    await fs.writeFile(path.join(dir, "planning", "plan-output.json"), "{}\n");
    await fs.writeFile(path.join(dir, "exports", "scaffoldkit-input.json"), "{}\n");
    await fs.writeFile(path.join(dir, "exports", "devreview.json"), "{}\n");
    await fs.writeFile(
      path.join(dir, "planforge-index.json"),
      JSON.stringify({
        generatedBy: "agent-planforge",
        rootFiles: { readme: "README.md" },
        directories: { planning: "planning", exports: "exports" },
        planning: { planOutput: "planning/plan-output.json" },
        exports: { scaffoldkit: "exports/scaffoldkit-input.json", devreview: "exports/devreview.json" },
        ai: {},
      }),
    );
  }

  async function sessionDir(sessionId: string): Promise<string> {
    const dir = path.join(TEMP_ROOT, sessionId);
    await fs.mkdir(dir, { recursive: true });
    createdSessions.push(dir);
    await fs.writeFile(path.join(dir, "file.txt"), "hello\n");
    await writePlanforgeArtifacts(dir);
    await fs.writeFile(
      path.join(dir, ".forge-meta.json"),
      JSON.stringify({ userId: "user-1", projectName: "demo", createdAt: new Date().toISOString() }),
    );
    return dir;
  }

  function post(url: string, body: unknown, apiKey = "pf_test"): NextRequest {
    return new NextRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
      body: JSON.stringify(body),
    });
  }

  const routes = [
    {
      name: "POST /api/v1/projects",
      commitMessage: "Initial commit via project-forge",
      run: () => projectsPOST(post("http://t/api/v1/projects", { projectName: "demo", summary: "s" })),
      prepare: async () => {
        vi.mocked(validateApiToken).mockResolvedValue(tokenRecord() as never);
        vi.mocked(reserveUsage).mockResolvedValue({ allowed: true, reservationId: "r" } as never);
        vi.mocked(confirmUsage).mockResolvedValue(undefined);
        vi.mocked(releaseUsage).mockResolvedValue(undefined);
        vi.mocked(buildPlanforgeInput).mockResolvedValue({ planforgeInput: {} } as never);
        vi.mocked(runPostScaffoldReview).mockResolvedValue({} as never);
        vi.mocked(assertScaffoldkitRan).mockReturnValue(undefined);
        vi.mocked(runPlanforgeViaHttp).mockImplementation((async (opts: unknown) => {
          const outdir = (opts as { outdir?: string }).outdir;
          if (outdir) {
            await fs.writeFile(path.join(outdir, "README.md"), "scaffolded\n");
            await writePlanforgeArtifacts(outdir);
          }
          return {};
        }) as never);
      },
    },
    {
      name: "POST /api/v1/publish",
      commitMessage:
        "feat: initial scaffold\n\nGenerated with project-forge\nPlanned with agent-planforge · Scaffolded with scaffoldkit",
      run: () => v1PublishPOST(post("http://t/api/v1/publish", { sessionId: SESSION_ID })),
      prepare: async () => {
        vi.mocked(validateApiToken).mockResolvedValue(tokenRecord() as never);
        vi.mocked(reserveUsage).mockResolvedValue({ allowed: true, reservationId: "r" } as never);
        vi.mocked(confirmUsage).mockResolvedValue(undefined);
        vi.mocked(releaseUsage).mockResolvedValue(undefined);
        await sessionDir(SESSION_ID);
      },
    },
    {
      name: "POST /api/publish (legacy)",
      commitMessage:
        "feat: initial scaffold\n\nGenerated with project-forge\nPlanned with agent-planforge (https://github.com/LanNguyenSi/agent-planforge) · Scaffolded with scaffoldkit (https://github.com/LanNguyenSi/scaffoldkit)",
      run: () => legacyPOST(new NextRequest("http://t/api/publish", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: SESSION_ID, projectName: "demo" }) })),
      prepare: async () => {
        vi.mocked(getServerSession).mockResolvedValue({ user: { id: "user-1" }, authAt: new Date().toISOString() } as never);
        vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: "user-1", githubPat: TOKEN } as never);
        await sessionDir(SESSION_ID);
      },
    },
  ];

  for (const outcome of ["a successful push", "a failed push"] as const) {
    for (const route of routes) {
      const ok = outcome === "a successful push";
      it(`${route.name}: no file under .git holds the token after ${outcome}`, async () => {
        harness.hits = [];
        await route.prepare();
        bare = await makeBareRepo();
        await redirectPushTo(ok ? `file://${bare}` : `file://${path.join(scratch, "not-a-repo")}`);
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            new Response(JSON.stringify({ html_url: "https://github.com/octo/demo", clone_url: CLONE_URL, default_branch: "main" }), { status: 201 }),
          ),
        );

        const res = await route.run();
        expect(res.status).toBe(ok ? 200 : 500);

        // The token is not in any file the git steps touched under `.git`.
        expect(harness.hits).toEqual([]);
        // The push really went to the local bare repository on success, and did
        // not on failure: the shared helper still drives a real push.
        const main = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], {
          cwd: bare,
          timeoutMs: TIMEOUT,
          env: isolated(process.env),
        }).then((r) => r.stdout.trim()).catch(() => "");
        const inBare = (args: string[]) =>
          runCommand("git", args, { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) }).then((r) => r.stdout);
        if (ok) {
          expect(main).toMatch(/^[0-9a-f]{40}$/);
          // What was pushed: the scaffold, without the planning artifacts, with
          // the pruned index, under this route's message and the forge identity.
          const files = (await inBare(["ls-tree", "-r", "--name-only", "main"])).split("\n").filter(Boolean);
          expect(files).toContain("planforge-index.json");
          expect(files).toContain("exports/devreview.json");
          expect(files.filter((f) => f.startsWith("planning/"))).toEqual([]);
          expect(files).not.toContain("exports/scaffoldkit-input.json");
          const index = JSON.parse(await inBare(["show", "main:planforge-index.json"]));
          expect(index.planning).toEqual({});
          expect(index.exports).toEqual({ devreview: "exports/devreview.json" });
          expect(index.directories).toEqual({ exports: "exports" });
          expect((await inBare(["log", "-1", "--format=%B", "main"])).trimEnd()).toBe(route.commitMessage);
          expect((await inBare(["log", "-1", "--format=%an <%ae>", "main"])).trim()).toBe(
            "project-forge <forge@project-forge.dev>",
          );
        } else {
          expect(main).toBe("");
          // The push reached the local target and failed there, not for another reason.
          expect(harness.pushErrors).toHaveLength(1);
          expect(harness.pushErrors[0]).toMatch(/does not appear to be a git repository/);
          expect(harness.pushErrors[0]).toContain("not-a-repo");
        }
      }, 60_000);
    }
  }

  it("negative control: a remote that stores the token is caught by the scan", async () => {
    // The old pattern, kept as the harness's own check that it would report a
    // token left under `.git`: `git remote add origin <authed>` writes it to
    // .git/config, which the wrapper must then record.
    harness.hits = [];
    const work2 = path.join(scratch, "leaky");
    await fs.mkdir(work2, { recursive: true });
    await fs.writeFile(path.join(work2, "file.txt"), "x\n");
    await runCommand("git", ["init", "-b", "main"], { cwd: work2, timeoutMs: TIMEOUT, env: isolated(process.env) });
    await runCommand("git", ["remote", "add", "origin", AUTHED_URL], { cwd: work2, timeoutMs: TIMEOUT, env: isolated(process.env) });
    expect(harness.hits.some((h) => h.endsWith(path.join(".git", "config")))).toBe(true);
  }, 60_000);

  beforeEach(async () => {
    harness.hits = [];
    harness.pushErrors = [];
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pf-publish-token-"));
    // Every git call of the routes: file transport only, no host system config.
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("PLANFORGE_URL", "http://planforge:8223");
    vi.stubEnv("PLANFORGE_SERVICE_TOKEN", "svc");
    vi.mocked(readGithubPat).mockResolvedValue(TOKEN);
  });

  afterEach(async () => {
    delete process.env.GIT_CONFIG_GLOBAL;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    for (const dir of createdSessions.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  });
});

const SESSION_ID = "9b000000-0000-4000-8000-000000000001";
