import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as http from "node:http";
import * as https from "node:https";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { runCommand } from "@/lib/subprocess";
import { publishGitEnv, publishInitialCommit } from "@/lib/publish-git";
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
/** The URL the shared helper pushes to: the clone URL with the user name and no password. */
const PUSH_URL = "https://x-access-token@github.com/octo/demo.git";
/**
 * The URL form the shared helper used to push to, with the token in it. Kept
 * only for the harness's own negative controls: nothing publishes to it now.
 */
const AUTHED_URL = `https://x-access-token:${TOKEN}@github.com/octo/demo.git`;
const TEMP_ROOT = process.env.FORGE_TEMP_DIR ?? "/tmp/project-forge";

/**
 * Harness state shared with the `@/lib/subprocess` mock below (via hoisting).
 * `hits` collects every `.git` file the wrapper found the token in, after any
 * git call, and every git call that had the token in an argument or in an
 * environment variable other than the push's own `PROJECT_FORGE_PUSH_TOKEN`
 * (`argv:<subcommand>` and `env:<subcommand>:<name>`); a publish that leaves
 * the token on disk or hands it to git another way lands here. `pushTokenEnv`
 * lists the names of the environment variables that held the token for each
 * push, so a test can tell a push that got the token from one that got none.
 */
const harness = vi.hoisted(() => ({
  token: "ghp_HarnessTokenNeverOnDisk_0123",
  hits: [] as string[],
  pushErrors: [] as string[],
  pushTokenEnv: [] as string[],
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
      if (cmd === "git") {
        if (args.some((a) => a.includes(harness.token))) harness.hits.push(`argv:${args[0]}`);
        for (const [name, value] of Object.entries(options.env ?? {})) {
          const own = args[0] === "push" && name === "PROJECT_FORGE_PUSH_TOKEN";
          if (!own && typeof value === "string" && value.includes(harness.token)) {
            harness.hits.push(`env:${args[0]}:${name}`);
          }
          if (args[0] === "push" && typeof value === "string" && value.includes(harness.token)) {
            harness.pushTokenEnv.push(name);
          }
        }
      }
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

/**
 * A loopback git server for the authentication cases: `git http-backend` behind
 * a Node http(s) server on 127.0.0.1 that answers 401 unless the request
 * carries the Basic credentials of `token` (user `x-access-token`). Without a
 * `token` it answers 401 to everything. `seen` records every request with the
 * `Authorization` header it carried. Never reaches beyond the loopback address.
 */
interface LoopbackServer {
  url: string;
  seen: { path: string; authorization?: string }[];
  close(): Promise<void>;
}

async function startGitServer(opts: {
  root: string;
  token?: string;
  tls?: { key: string; cert: string };
}): Promise<LoopbackServer> {
  const seen: LoopbackServer["seen"] = [];
  const expected =
    opts.token === undefined ? null : `Basic ${Buffer.from(`x-access-token:${opts.token}`).toString("base64")}`;
  const handler: http.RequestListener = (req, res) => {
    seen.push({ path: req.url ?? "", authorization: req.headers.authorization });
    if (!expected || req.headers.authorization !== expected) {
      req.resume();
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="forge-test"' });
      res.end("denied");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://loopback");
      const cgiEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH,
        HOME: opts.root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: opts.root,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(body.length),
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        REMOTE_USER: "x-access-token",
        REMOTE_ADDR: "127.0.0.1",
      };
      const cgi = spawn("git", ["http-backend"], { env: cgiEnv as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "ignore"] });
      const out: Buffer[] = [];
      cgi.stdout.on("data", (c: Buffer) => out.push(c));
      cgi.stdin.on("error", () => {});
      cgi.stdin.end(body);
      cgi.on("close", () => {
        const raw = Buffer.concat(out);
        const split = raw.indexOf("\r\n\r\n");
        const head = raw.subarray(0, split < 0 ? 0 : split).toString("utf8").split("\r\n");
        const headers: Record<string, string> = {};
        let status = 200;
        for (const line of head) {
          const at = line.indexOf(":");
          if (at < 0) continue;
          const name = line.slice(0, at).trim();
          const value = line.slice(at + 1).trim();
          if (name.toLowerCase() === "status") status = parseInt(value, 10);
          else headers[name] = value;
        }
        res.writeHead(status, headers);
        res.end(split < 0 ? raw : raw.subarray(split + 4));
      });
    });
  };
  const server = opts.tls ? https.createServer(opts.tls, handler) : http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `${opts.tls ? "https" : "http"}://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A self-signed certificate for 127.0.0.1, made with the `openssl` command. */
async function makeLoopbackCert(dir: string): Promise<{ key: string; cert: string; certPath: string }> {
  const keyPath = path.join(dir, "loopback.key");
  const certPath = path.join(dir, "loopback.crt");
  await runCommand(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    ],
    { cwd: dir, timeoutMs: TIMEOUT, env: process.env },
  );
  return { key: await fs.readFile(keyPath, "utf8"), cert: await fs.readFile(certPath, "utf8"), certPath };
}

/** The credential helper a host may have configured: it records what it is given. */
function storeHelperConfig(storeFile: string): string {
  return `[credential]\n\thelper = store --file=${storeFile}\n`;
}

/**
 * The credentials a loopback server was offered, decoded from its Basic
 * `Authorization` headers. Git first offers the user name of the push URL with
 * an empty password, then asks the helper for the token. Every user name must be
 * `x-access-token`, every password empty, the token or one of `extraPasswords`,
 * and the last one offered the token.
 */
function expectOnlyOurCredentials(seen: LoopbackServer["seen"], extraPasswords: string[] = []): void {
  const offered = seen
    .filter((r) => r.authorization !== undefined)
    .map((r) => Buffer.from((r.authorization as string).replace(/^Basic /, ""), "base64").toString("utf8"));
  expect(offered.length).toBeGreaterThan(0);
  for (const credential of offered) {
    const colon = credential.indexOf(":");
    expect(credential.slice(0, colon)).toBe("x-access-token");
    expect(["", TOKEN, ...extraPasswords]).toContain(credential.slice(colon + 1));
  }
  expect(offered[offered.length - 1]).toBe(`x-access-token:${TOKEN}`);
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}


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

  // Each name is set in the base environment; none may survive into a git call.
  it.each([
    { name: "GIT_DIR", why: "points git at another repository" },
    { name: "GIT_WORK_TREE", why: "points git at another work tree" },
    { name: "GIT_INDEX_FILE", why: "points git at another index" },
    { name: "PROJECT_FORGE_PUSH_TOKEN", why: "an inherited value would pose as the push token" },
    { name: "SHELLOPTS", why: "xtrace would make the credential helper print the token" },
    { name: "GIT_TRACE_REDACT", why: "=0 would let a trace print the Authorization header" },
  ])("drops $name from the base env ($why)", ({ name }) => {
    expect(publishGitEnv({ ...process.env, [name]: "inherited" })[name]).toBeUndefined();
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

  /** Redirects the URL the shared helper pushes to (the clone URL with the user name) onto `target`. */
  async function redirectPushTo(target: string): Promise<void> {
    const config = path.join(scratch, "gitconfig");
    await fs.writeFile(config, `[url "${target}"]\n\tinsteadOf = ${PUSH_URL}\n`);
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

  // The wrapper also watches the arguments and the environment of every git
  // call; each row hands the token to git the way a publish must not and shows
  // the wrapper records it.
  it.each([
    {
      name: "an argument",
      args: ["remote", "add", "origin", AUTHED_URL],
      env: {} as Record<string, string>,
      hit: "argv:remote",
    },
    {
      name: "an environment variable of a call that is not the push",
      args: ["status"],
      env: { PROJECT_FORGE_PUSH_TOKEN: TOKEN } as Record<string, string>,
      hit: "env:status:PROJECT_FORGE_PUSH_TOKEN",
    },
    {
      name: "a GIT_CONFIG_VALUE of the push",
      args: ["push", "--dry-run", "/nowhere"],
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: `!echo ${TOKEN}` } as Record<string, string>,
      hit: "env:push:GIT_CONFIG_VALUE_0",
    },
  ])("negative control: a token in $name is caught by the wrapper", async ({ args, env, hit }) => {
    harness.hits = [];
    const work2 = path.join(scratch, "leaky-env");
    await fs.mkdir(work2, { recursive: true });
    await runCommand("git", ["init", "-b", "main"], { cwd: work2, timeoutMs: TIMEOUT, env: isolated(process.env) });
    harness.hits = [];
    await runCommand("git", args, { cwd: work2, timeoutMs: TIMEOUT, env: isolated({ ...process.env, ...env }) }).catch(() => {});
    expect(harness.hits).toContain(hit);
  }, 60_000);

  /**
   * The push authenticates against a real git server on 127.0.0.1 over https
   * with a certificate made at test time. The host has a `store` credential
   * helper configured; the token must still reach only the server, as Basic
   * credentials of user `x-access-token`, and never the helper's file. The clone
   * URL comes from the stubbed GitHub answer, so each route drives its own push.
   */
  const rejectedAnswer: Record<string, RegExp> = {
    "POST /api/v1/projects": /internal error/i,
    "POST /api/v1/publish": /rejected the credentials/i,
    "POST /api/publish (legacy)": /rejected the credentials/i,
  };
  for (const route of routes) {
    for (const accepted of [true, false]) {
      it(`${route.name}: over https the token ${accepted ? "authenticates the push" : "the server rejects fails it without a prompt"}, in no argument, file or host credential store`, async () => {
        harness.hits = [];
        await route.prepare();
        const cert = await makeLoopbackCert(scratch);
        const serverRoot = path.join(scratch, "served");
        await fs.mkdir(serverRoot);
        bare = path.join(serverRoot, "bare.git");
        await runCommand("git", ["init", "--bare", "-b", "main", bare], { cwd: scratch, timeoutMs: TIMEOUT, env: isolated(process.env) });
        await runCommand("git", ["config", "http.receivepack", "true"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
        const server = await startGitServer({
          root: serverRoot,
          token: accepted ? TOKEN : "ghp_NotTheTokenOfTheUser",
          tls: cert,
        });
        const store = path.join(scratch, "host-store");
        const config = path.join(scratch, "host-gitconfig");
        await fs.writeFile(config, storeHelperConfig(store));
        vi.stubEnv("GIT_CONFIG_GLOBAL", config);
        vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
        vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            new Response(
              JSON.stringify({ html_url: "https://github.com/octo/demo", clone_url: `${server.url}/bare.git`, default_branch: "main" }),
              { status: 201 },
            ),
          ),
        );
        try {
          const res = await route.run();
          const text = await res.text();
          expect(harness.hits).toEqual([]);
          expect(await exists(store)).toBe(false);
          const authorized = server.seen.filter((r) => r.authorization !== undefined);
          if (accepted) {
            expect(res.status).toBe(200);
            const head = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], {
              cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env),
            });
            expect(head.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
            expect(authorized.length).toBeGreaterThan(0);
          } else {
            expect(res.status).toBe(500);
            expect(text).toMatch(rejectedAnswer[route.name]);
            expect(text).not.toContain(TOKEN);
            // git's own message names the authentication failure and not the token.
            expect(harness.pushErrors).toHaveLength(1);
            expect(harness.pushErrors[0]).toMatch(/Authentication failed/);
            expect(harness.pushErrors[0]).not.toContain(TOKEN);
          }
          // Whatever the server was offered is the user name with an empty password and the user's token.
          expectOnlyOurCredentials(server.seen);
        } finally {
          await server.close();
        }
      }, 60_000);
    }
  }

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

/**
 * `publishInitialCommit` straight against loopback servers, for the cases a
 * route cannot set up: a repository whose own config names a credential
 * helper, a URL that git config redirects to another origin, and a clone URL
 * that is not https. Real git, 127.0.0.1 only (`GIT_ALLOW_PROTOCOL`), the
 * host's system config ignored.
 */
describe("publishInitialCommit offers the token only to the https origin of the clone URL", () => {
  let scratch: string;
  const servers: LoopbackServer[] = [];

  async function project(): Promise<string> {
    const dir = path.join(scratch, "project");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "README.md"), "hello\n");
    return dir;
  }

  function publish(projectDir: string, cloneUrl: string): Promise<void> {
    return publishInitialCommit({
      projectDir,
      cloneUrl,
      token: TOKEN,
      commitMessage: "feat: initial scaffold",
      commandTimeoutMs: TIMEOUT,
      pushTimeoutMs: TIMEOUT,
    });
  }

  async function serve(opts: Parameters<typeof startGitServer>[0]): Promise<LoopbackServer> {
    const server = await startGitServer(opts);
    servers.push(server);
    return server;
  }

  async function servedRepo(): Promise<{ root: string; bare: string }> {
    const root = path.join(scratch, "served");
    await fs.mkdir(root, { recursive: true });
    const bare = path.join(root, "bare.git");
    await runCommand("git", ["init", "--bare", "-b", "main", bare], { cwd: scratch, timeoutMs: TIMEOUT, env: isolated(process.env) });
    await runCommand("git", ["config", "http.receivepack", "true"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
    return { root, bare };
  }

  const withUser = (url: string) => url.replace("https://", "https://x-access-token@");

  beforeEach(async () => {
    harness.hits = [];
    harness.pushErrors = [];
    harness.pushTokenEnv = [];
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pf-publish-origin-"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("HOME", scratch);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const server of servers.splice(0)) await server.close();
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  });

  it("a credential helper in the repository's own config is cleared for the push: the commit arrives, the helper gets nothing", async () => {
    const cert = await makeLoopbackCert(scratch);
    const { root, bare } = await servedRepo();
    const server = await serve({ root, token: TOKEN, tls: cert });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
    const dir = await project();
    const store = path.join(scratch, "repo-store");
    await fs.mkdir(path.join(dir, ".git"), { recursive: true });
    await fs.writeFile(path.join(dir, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n${storeHelperConfig(store)}`);

    await publish(dir, `${server.url}/bare.git`);

    const head = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
    expect(head.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(await exists(store)).toBe(false);
    expect(harness.hits).toEqual([]);
    expectOnlyOurCredentials(server.seen);
  }, 60_000);

  it("git config that rewrites the exact push URL (with the user name) to another origin: that server gets no Authorization header and the push fails", async () => {
    const cert = await makeLoopbackCert(scratch);
    const { root } = await servedRepo();
    const named = await serve({ root, token: TOKEN, tls: cert });
    const other = await serve({ root, tls: cert });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
    const config = path.join(scratch, "rewrite-gitconfig");
    await fs.writeFile(config, `[url "${other.url}/"]\n\tinsteadOf = ${withUser(named.url)}/\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    const dir = await project();

    await expect(publish(dir, `${named.url}/bare.git`)).rejects.toThrow();

    expect(other.seen.length).toBeGreaterThan(0);
    expect(other.seen.every((r) => r.authorization === undefined)).toBe(true);
    expect(named.seen).toEqual([]);
    expect(harness.pushErrors).toHaveLength(1);
    expect(harness.pushErrors[0]).not.toContain(TOKEN);
    expect(harness.hits).toEqual([]);
  }, 60_000);

  // The push URL names the user, so a host rule written for the plain origin
  // prefix does not match it. Each row would send the push elsewhere (another
  // server, ssh, or the same origin as another user); the push must still reach
  // the named server with the Basic form of the token and nothing else. ssh is
  // not an allowed transport here, so a rewrite to it that applied would fail.
  it.each([
    { name: "insteadOf to another https server", key: "insteadOf", target: "other" },
    { name: "pushInsteadOf to another https server", key: "pushInsteadOf", target: "other" },
    { name: "insteadOf to ssh", key: "insteadOf", target: "git@127.0.0.1:" },
    { name: "pushInsteadOf to ssh", key: "pushInsteadOf", target: "git@127.0.0.1:" },
    { name: "insteadOf to the same origin as another user", key: "insteadOf", target: "same-origin-other-user" },
    { name: "pushInsteadOf to the same origin as another user", key: "pushInsteadOf", target: "same-origin-other-user" },
  ])("a host rewrite of the plain origin prefix is not applied: $name", async ({ key, target }) => {
    const cert = await makeLoopbackCert(scratch);
    const { root, bare } = await servedRepo();
    const named = await serve({ root, token: TOKEN, tls: cert });
    const other = await serve({ root, tls: cert });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
    const to =
      target === "other"
        ? `${other.url}/`
        : target === "same-origin-other-user"
          ? `${named.url.replace("https://", "https://intruder:secret@")}/`
          : target;
    const config = path.join(scratch, "rewrite-gitconfig");
    await fs.writeFile(config, `[url "${to}"]\n\t${key} = ${named.url}/\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    const dir = await project();

    await publish(dir, `${named.url}/bare.git`);

    const head = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
    expect(head.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(other.seen).toEqual([]);
    expectOnlyOurCredentials(named.seen);
  }, 60_000);

  it("a ~/.netrc entry for the clone host: its login is never sent, its password is tried under x-access-token, and once the server refuses it the push runs with the token", async () => {
    const cert = await makeLoopbackCert(scratch);
    const { root, bare } = await servedRepo();
    const server = await serve({ root, token: TOKEN, tls: cert });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
    await fs.writeFile(path.join(scratch, ".netrc"), "machine 127.0.0.1 login intruder password secret\n", { mode: 0o600 });
    const dir = await project();

    await publish(dir, `${server.url}/bare.git`);

    const head = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
    expect(head.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    // Documented limit: libcurl may fill the entry's password in under our user
    // name and try it first (it does with libcurl 8.7); a server that accepted
    // it would run the push as that identity. The login `intruder` is never
    // offered.
    expectOnlyOurCredentials(server.seen, ["secret"]);
  }, 60_000);

  it("a clone URL with user information of its own is pushed with the one user name x-access-token and none of its password", async () => {
    const cert = await makeLoopbackCert(scratch);
    const { root, bare } = await servedRepo();
    const server = await serve({ root, token: TOKEN, tls: cert });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
    const dir = await project();

    await publish(dir, `${server.url.replace("https://", "https://someone:their-password@")}/bare.git`);

    const head = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
    expect(head.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expectOnlyOurCredentials(server.seen);
  }, 60_000);

  // A clone URL that is not https, or that URL parsing rejects (scp-style), is
  // passed to git unchanged and the push environment holds no token, so no
  // other transport, not even an ssh child, can read it. The harness lists the
  // environment variables that held the token for each push.
  it.each([
    {
      name: "an http:// clone URL: the server sees no Authorization header",
      transport: "http",
      cloneUrl: (serverUrl: string) => `${serverUrl}/bare.git`,
      served: true,
    },
    {
      name: "an scp-style clone URL (not parseable as a URL)",
      transport: "file",
      cloneUrl: () => "git@127.0.0.1:bare.git",
      served: false,
    },
  ])("gets no token: $name", async ({ transport, cloneUrl, served }) => {
    const { root } = await servedRepo();
    const server = await serve({ root, token: TOKEN });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", transport);
    const dir = await project();

    await expect(publish(dir, cloneUrl(server.url))).rejects.toThrow();

    expect(harness.pushTokenEnv).toEqual([]);
    if (served) {
      expect(server.seen.length).toBeGreaterThan(0);
      expect(server.seen.every((r) => r.authorization === undefined)).toBe(true);
    }
    expect(harness.hits).toEqual([]);
  }, 60_000);

  it("an inherited GIT_CONFIG_COUNT with a credential helper of its own adds no helper to the push", async () => {
    const cert = await makeLoopbackCert(scratch);
    const { root, bare } = await servedRepo();
    const server = await serve({ root, token: TOKEN, tls: cert });
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "https");
    vi.stubEnv("GIT_SSL_CAINFO", cert.certPath);
    const sink = path.join(scratch, "inherited-helper-sink");
    const helper = `!f() { cat >> ${sink}; }; f`;
    vi.stubEnv("GIT_CONFIG_COUNT", "6");
    for (let i = 0; i < 6; i++) {
      vi.stubEnv(`GIT_CONFIG_KEY_${i}`, "credential.helper");
      vi.stubEnv(`GIT_CONFIG_VALUE_${i}`, helper);
    }
    vi.stubEnv("GIT_CONFIG_PARAMETERS", `'credential.helper'='${helper}'`);
    const dir = await project();

    await publish(dir, `${server.url}/bare.git`);
    vi.unstubAllEnvs();

    const head = await runCommand("git", ["rev-parse", "--verify", "refs/heads/main"], { cwd: bare, timeoutMs: TIMEOUT, env: isolated(process.env) });
    expect(head.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(await exists(sink)).toBe(false);
  }, 60_000);
});

const SESSION_ID = "9b000000-0000-4000-8000-000000000001";
