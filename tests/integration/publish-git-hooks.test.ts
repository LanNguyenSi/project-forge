import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { runCommand } from "@/lib/subprocess";
import { publishGitEnv } from "@/lib/publish-git";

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

/** The route's sequence; `noVerify` mirrors the flags the routes pass. */
async function publishSequence(env: NodeJS.ProcessEnv, noVerify: boolean): Promise<void> {
  const git = (args: string[]) => runCommand("git", args, { cwd: work, timeoutMs: TIMEOUT, env });
  const flag = noVerify ? ["--no-verify"] : [];
  await git(["init", "-b", "main"]);
  await git(["config", "user.email", "forge@project-forge.dev"]);
  await git(["config", "user.name", "project-forge"]);
  await git(["add", "-A"]);
  await git(["commit", ...flag, "-m", "feat: initial scaffold"]);
  await git(["remote", "add", "origin", remote]);
  await git(["push", ...flag, "-u", "origin", "main"]);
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
