/**
 * Links and special files in the planforge archive.
 *
 * `tar` extracts symbolic links, hardlinks and FIFOs, and later reads of the
 * extracted tree would follow them. The client refuses the whole output when
 * the extracted tree holds one. Archives here are packed with the system `tar`
 * (GNU tar in CI and the image, bsdtar on macOS), so every case must hold for
 * both flavours.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { runPlanforgeViaHttp, PlanforgeClientError } from "../../lib/planforge-client";
import { findDisallowedEntry } from "../../lib/planforge-client";

const execFileP = promisify(execFile);

const scratch: string[] = [];
const realFetch = global.fetch;

async function makeDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterEach(async () => {
  global.fetch = realFetch;
  // fs.rm unlinks a symlink without following it.
  await Promise.all(scratch.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  scratch.length = 0;
});

/** Packs `src` (contents, like the planforge server) into a base64 tar.gz. */
async function packBase64(src: string): Promise<string> {
  const { stdout } = await execFileP("tar", ["-czf", "-", "-C", src, "."], {
    encoding: "buffer",
  });
  return stdout.toString("base64");
}

function mockDone(outputTarGz: string): void {
  const body = `event: done\ndata: ${JSON.stringify({
    requestId: "r",
    planOutput: {},
    scaffoldkitInput: null,
    outputTarGz,
    exitCode: 0,
  })}\n\n`;
  global.fetch = vi.fn().mockResolvedValue(
    new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
  ) as unknown as typeof fetch;
}

async function runWith(src: string): Promise<{ outdir: string }> {
  const outdir = await makeDir("extract-links-out-");
  mockDone(await packBase64(src));
  await runPlanforgeViaHttp({
    baseUrl: "http://planforge:8223",
    token: "t",
    input: {},
    outdir,
  });
  return { outdir };
}

async function expectRefused(
  src: string,
  kind: string,
  relPath: string,
): Promise<{ message: string; outdir: string }> {
  const outdir = await makeDir("extract-links-out-");
  mockDone(await packBase64(src));
  let caught: unknown;
  try {
    await runPlanforgeViaHttp({
      baseUrl: "http://planforge:8223",
      token: "t",
      input: {},
      outdir,
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PlanforgeClientError);
  const message = (caught as Error).message;
  expect(message).toContain(kind);
  expect(message).toContain(JSON.stringify(relPath));
  return { message, outdir };
}

describe("planforge archive with links", () => {
  it("extracts a clean archive of files and directories as before", async () => {
    const src = await makeDir("extract-links-src-");
    await fs.mkdir(join(src, "planning"));
    await fs.mkdir(join(src, "empty-dir"));
    await fs.mkdir(join(src, "a", "b"), { recursive: true });
    await fs.writeFile(join(src, "planning", "plan-output.json"), "{}");
    await fs.writeFile(join(src, "a", "b", "deep.txt"), "deep");
    await fs.writeFile(join(src, "README.md"), "# hi");

    const { outdir } = await runWith(src);

    expect(await fs.readFile(join(outdir, "planning", "plan-output.json"), "utf8")).toBe("{}");
    expect(await fs.readFile(join(outdir, "a", "b", "deep.txt"), "utf8")).toBe("deep");
    expect((await fs.stat(join(outdir, "empty-dir"))).isDirectory()).toBe(true);
  });

  it("refuses a symlink to an absolute path and does not name the target", async () => {
    const src = await makeDir("extract-links-src-");
    const secretDir = await makeDir("extract-links-secret-");
    await fs.writeFile(join(secretDir, "token.txt"), "secret");
    await fs.writeFile(join(src, "ok.txt"), "ok");
    await fs.symlink(join(secretDir, "token.txt"), join(src, "architecture-overview.md"));

    const { message } = await expectRefused(src, "symbolic link", "architecture-overview.md");

    expect(message).not.toContain("token.txt");
    expect(message).not.toContain(secretDir);
  });

  it("refuses a relative ../ symlink", async () => {
    const src = await makeDir("extract-links-src-");
    await fs.mkdir(join(src, "planning"));
    await fs.symlink("../../../../../../etc/hostname", join(src, "planning", "plan-output.json"));

    const { message } = await expectRefused(src, "symbolic link", "planning/plan-output.json");

    expect(message).not.toContain("etc/hostname");
  });

  it("refuses a symlink that points inside the tree (any link is refused)", async () => {
    const src = await makeDir("extract-links-src-");
    await fs.writeFile(join(src, "real.txt"), "real");
    await fs.symlink("real.txt", join(src, "alias.txt"));

    await expectRefused(src, "symbolic link", "alias.txt");
  });

  it("refuses a symlink to a directory (it must not be walked as a directory)", async () => {
    const src = await makeDir("extract-links-src-");
    await fs.mkdir(join(src, "real-dir"));
    await fs.writeFile(join(src, "real-dir", "file.txt"), "x");
    await fs.symlink("real-dir", join(src, "dir-alias"));

    await expectRefused(src, "symbolic link", "dir-alias");
  });

  it("refuses a link nested several directories deep", async () => {
    const src = await makeDir("extract-links-src-");
    await fs.mkdir(join(src, "x", "y", "z"), { recursive: true });
    await fs.writeFile(join(src, "x", "plain.txt"), "plain");
    await fs.symlink("/", join(src, "x", "y", "z", "root"));

    await expectRefused(src, "symbolic link", "x/y/z/root");
  });

  it("refuses a hardlink pair, naming the first of the two names", async () => {
    const src = await makeDir("extract-links-src-");
    await fs.writeFile(join(src, "a.txt"), "shared");
    await fs.link(join(src, "a.txt"), join(src, "b.txt"));

    await expectRefused(src, "hardlink", "a.txt");
  });

  it("refuses a FIFO when the platform can pack one", async (ctx) => {
    const src = await makeDir("extract-links-src-");
    try {
      await execFileP("mkfifo", [join(src, "pipe")]);
    } catch {
      ctx.skip("mkfifo is not available in this environment");
      return;
    }
    await fs.writeFile(join(src, "ok.txt"), "ok");

    await expectRefused(src, "FIFO", "pipe");
  });
});

describe("findDisallowedEntry", () => {
  it("returns null for plain files and directories", async () => {
    const root = await makeDir("extract-walk-");
    await fs.mkdir(join(root, "d", "e"), { recursive: true });
    await fs.writeFile(join(root, "d", "e", "f.txt"), "f");
    await fs.writeFile(join(root, "top.txt"), "t");

    expect(await findDisallowedEntry(root)).toBeNull();
  });

  it("reports a symlink to a directory without entering it", async () => {
    const root = await makeDir("extract-walk-");
    const outside = await makeDir("extract-walk-outside-");
    await fs.writeFile(join(outside, "inner.txt"), "i");
    await fs.symlink(outside, join(root, "linked-dir"));

    expect(await findDisallowedEntry(root)).toEqual({
      kind: "symbolic link",
      path: "linked-dir",
    });
  });

  it("reports a dangling symlink", async () => {
    const root = await makeDir("extract-walk-");
    await fs.symlink("does-not-exist", join(root, "dangling"));

    expect(await findDisallowedEntry(root)).toEqual({
      kind: "symbolic link",
      path: "dangling",
    });
  });

  it("reports a nested symlink with its path relative to the root", async () => {
    const root = await makeDir("extract-walk-");
    await fs.mkdir(join(root, "a", "b"), { recursive: true });
    await fs.symlink("..", join(root, "a", "b", "up"));

    expect(await findDisallowedEntry(root)).toEqual({
      kind: "symbolic link",
      path: "a/b/up",
    });
  });

  it("reports a regular file that has a second name outside the tree", async () => {
    const root = await makeDir("extract-walk-");
    const outside = await makeDir("extract-walk-outside-");
    await fs.writeFile(join(outside, "origin.txt"), "o");
    await fs.link(join(outside, "origin.txt"), join(root, "linked.txt"));

    expect(await findDisallowedEntry(root)).toEqual({
      kind: "hardlink",
      path: "linked.txt",
    });
  });

  it("reports a hardlink pair inside the tree", async () => {
    const root = await makeDir("extract-walk-");
    await fs.mkdir(join(root, "sub"));
    await fs.writeFile(join(root, "one.txt"), "1");
    await fs.link(join(root, "one.txt"), join(root, "sub", "two.txt"));

    expect(await findDisallowedEntry(root)).toEqual({ kind: "hardlink", path: "one.txt" });
  });

  it("reports a unix socket as a socket", async (ctx) => {
    const root = await makeDir("extract-walk-");
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(join(root, "s"), resolve);
      });
    } catch {
      server.close();
      ctx.skip("a unix socket cannot be bound in this environment");
      return;
    }
    try {
      expect(await findDisallowedEntry(root)).toEqual({ kind: "socket", path: "s" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("findDisallowedEntry: git metadata", () => {
  const GIT_KIND = "git metadata entry";

  it("reports .git/hooks/pre-commit at the root as the .git entry", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, ".git", "hooks"), { recursive: true });
    await fs.writeFile(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".git" });
  });

  it("reports .git/config alone", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, ".git"));
    await fs.writeFile(join(root, ".git", "config"), "[core]\n");

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".git" });
  });

  it("reports a .git regular file (gitdir redirect)", async () => {
    const root = await makeDir("extract-git-");
    await fs.writeFile(join(root, ".git"), "gitdir: /tmp/x\n");

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".git" });
  });

  it("reports an empty .git directory", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, ".git"));

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".git" });
  });

  it("reports .GIT/hooks/x (upper case)", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, ".GIT", "hooks"), { recursive: true });
    await fs.writeFile(join(root, ".GIT", "hooks", "x"), "x");

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".GIT" });
  });

  it("reports .Git/config (mixed case)", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, ".Git"));
    await fs.writeFile(join(root, ".Git", "config"), "c");

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".Git" });
  });

  it("reports a nested sub/dir/.git/HEAD", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, "sub", "dir", ".git"), { recursive: true });
    await fs.writeFile(join(root, "sub", "dir", ".git", "HEAD"), "ref: refs/heads/main\n");

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: "sub/dir/.git" });
  });

  it("allows names that only start with or contain .git", async () => {
    const root = await makeDir("extract-git-");
    await fs.mkdir(join(root, ".github", "workflows"), { recursive: true });
    await fs.writeFile(join(root, ".github", "workflows", "ci.yml"), "on: push\n");
    for (const f of [".gitignore", ".gitattributes", ".gitkeep", ".gitmodules"]) {
      await fs.writeFile(join(root, f), "");
    }
    await fs.mkdir(join(root, ".git.bak"));
    await fs.writeFile(join(root, ".git.bak", "x"), "x");
    await fs.mkdir(join(root, "x.git"));
    await fs.writeFile(join(root, "x.git", "y"), "y");
    await fs.mkdir(join(root, "git"));
    await fs.writeFile(join(root, "git", "z"), "z");

    expect(await findDisallowedEntry(root)).toBeNull();
  });

  it("reports a symlinked .git as git metadata (the name rule comes before the kind check)", async () => {
    const root = await makeDir("extract-git-");
    await fs.symlink("elsewhere", join(root, ".git"));

    expect(await findDisallowedEntry(root)).toEqual({ kind: GIT_KIND, path: ".git" });
  });

  it("keeps the sorted depth-first order: a symlink that sorts first is reported before a later .git", async () => {
    const root = await makeDir("extract-git-");
    // "-link" (0x2d) sorts before ".git" (0x2e).
    await fs.symlink("elsewhere", join(root, "-link"));
    await fs.mkdir(join(root, ".git"));

    expect(await findDisallowedEntry(root)).toEqual({ kind: "symbolic link", path: "-link" });
  });
});

describe("planforge archive with git metadata", () => {
  it("refuses an archive with .git/hooks/pre-commit and names the kind and .git", async () => {
    const src = await makeDir("extract-git-src-");
    await fs.mkdir(join(src, ".git", "hooks"), { recursive: true });
    await fs.writeFile(join(src, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(join(src, "ok.txt"), "ok");

    await expectRefused(src, "git metadata entry", ".git");
  });

  it("extracts an archive with .github/workflows/ci.yml and .gitignore", async () => {
    const src = await makeDir("extract-git-src-");
    await fs.mkdir(join(src, ".github", "workflows"), { recursive: true });
    await fs.writeFile(join(src, ".github", "workflows", "ci.yml"), "on: push\n");
    await fs.writeFile(join(src, ".gitignore"), "node_modules\n");

    const { outdir } = await runWith(src);
    expect(await fs.readFile(join(outdir, ".github", "workflows", "ci.yml"), "utf8")).toBe("on: push\n");
    expect(await fs.readFile(join(outdir, ".gitignore"), "utf8")).toBe("node_modules\n");
  });
});

describe("findDisallowedEntry: forge bookkeeping names", () => {
  const FORGE_KIND = "forge bookkeeping entry";

  it("reports a root .forge-meta.json", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ".forge-meta.json"), "{}");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".forge-meta.json" });
  });

  it("reports a root .forge-published", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ".forge-published"), "");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".forge-published" });
  });

  it("reports a root .FORGE-META.JSON (ASCII case-insensitive)", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ".FORGE-META.JSON"), "{}");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".FORGE-META.JSON" });
  });

  it("reports a root .Forge-Published (ASCII case-insensitive)", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ".Forge-Published"), "");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".Forge-Published" });
  });

  it("reports a root .forge-meta.json directory without entering it", async () => {
    const root = await makeDir("extract-forge-");
    await fs.mkdir(join(root, ".forge-meta.json"));
    await fs.writeFile(join(root, ".forge-meta.json", "inner.txt"), "x");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".forge-meta.json" });
  });

  it("allows .forge-meta.json and .forge-published below the root", async () => {
    const root = await makeDir("extract-forge-");
    await fs.mkdir(join(root, "sub"));
    await fs.writeFile(join(root, "sub", ".forge-meta.json"), "{}");
    await fs.writeFile(join(root, "sub", ".forge-published"), "");

    expect(await findDisallowedEntry(root)).toBeNull();
  });

  it("allows names that only contain the bookkeeping names", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ".forge-meta.json.bak"), "{}");
    await fs.writeFile(join(root, "x.forge-meta.json"), "{}");
    await fs.writeFile(join(root, ".forge-published-old"), "");

    expect(await findDisallowedEntry(root)).toBeNull();
  });

  it("reports a root .forge-meta.json symlink by the name rule, not as a symbolic link (name rule wins over kind)", async () => {
    const root = await makeDir("extract-forge-");
    await fs.symlink("elsewhere", join(root, ".forge-meta.json"));

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".forge-meta.json" });
  });

  it("keeps the sorted walk order: an earlier symlink is reported before a later root bookkeeping name", async () => {
    const root = await makeDir("extract-forge-");
    await fs.symlink("elsewhere", join(root, ".a-link"));
    await fs.writeFile(join(root, ".forge-meta.json"), "{}");

    expect(await findDisallowedEntry(root)).toEqual({ kind: "symbolic link", path: ".a-link" });
  });

  it("reports the root bookkeeping name before a later nested .git entry in sorted order", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ".forge-meta.json"), "{}");
    await fs.mkdir(join(root, "z", ".git"), { recursive: true });

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ".forge-meta.json" });
  });

  // Compatibility aliases of the two names: a normalization- or
  // case-insensitive filesystem folds each of them onto the real name, so a
  // name that only differs by a compatibility character is the same file.
  // Built from escapes so this file stays ASCII.
  const LONG_S = "\u017f";
  const FULLWIDTH_J = "\uff4a";
  const ALIAS_PUBLISHED = `.forge-publi${LONG_S}hed`;
  const ALIAS_PUBLISHED_UPPER = `.FORGE-PUBLI${LONG_S}HED`;
  const ALIAS_META = `.forge-meta.${FULLWIDTH_J}son`;

  it("reports a root .forge-published spelled with U+017F long s", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ALIAS_PUBLISHED), "");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ALIAS_PUBLISHED });
  });

  it("reports a root .forge-meta.json spelled with a fullwidth j", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ALIAS_META), "{}");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ALIAS_META });
  });

  it("reports a root upper-case .FORGE-PUBLISHED spelled with U+017F", async () => {
    const root = await makeDir("extract-forge-");
    await fs.writeFile(join(root, ALIAS_PUBLISHED_UPPER), "");

    expect(await findDisallowedEntry(root)).toEqual({ kind: FORGE_KIND, path: ALIAS_PUBLISHED_UPPER });
  });

  it("allows each compatibility alias one level below the root", async () => {
    for (const name of [ALIAS_PUBLISHED, ALIAS_META, ALIAS_PUBLISHED_UPPER]) {
      const root = await makeDir("extract-forge-");
      await fs.mkdir(join(root, "sub"));
      await fs.writeFile(join(root, "sub", name), "");

      expect(await findDisallowedEntry(root)).toBeNull();
    }
  });

  it("allows a root name that only resembles a bookkeeping name after the fold", async () => {
    const root = await makeDir("extract-forge-");
    for (const name of [".forge-published.bak", ".forge-publishe", `${ALIAS_PUBLISHED}.bak`]) {
      await fs.writeFile(join(root, name), "");
    }

    expect(await findDisallowedEntry(root)).toBeNull();
  });
});

describe("planforge archive with forge bookkeeping names", () => {
  it("refuses an archive with a root .forge-meta.json and names the kind and the path", async () => {
    const src = await makeDir("extract-forge-src-");
    await fs.writeFile(
      join(src, ".forge-meta.json"),
      JSON.stringify({ userId: "someone-else", projectName: "x", createdAt: "2999-01-01T00:00:00Z" }),
    );
    await fs.writeFile(join(src, "ok.txt"), "ok");

    await expectRefused(src, "forge bookkeeping entry", ".forge-meta.json");
  });

  it("refuses an archive with a root .forge-published and names the kind and the path", async () => {
    const src = await makeDir("extract-forge-src-");
    await fs.writeFile(join(src, ".forge-published"), "");
    await fs.writeFile(join(src, "ok.txt"), "ok");

    await expectRefused(src, "forge bookkeeping entry", ".forge-published");
  });

  it("refuses an archive whose root entry is the U+017F alias of .forge-published", async () => {
    const src = await makeDir("extract-forge-src-");
    const alias = `.forge-publi${"\u017f"}hed`;
    await fs.writeFile(join(src, alias), "");
    await fs.writeFile(join(src, "ok.txt"), "ok");

    await expectRefused(src, "forge bookkeeping entry", alias);
  });

  it("extracts an archive whose only bookkeeping-like names are nested", async () => {
    const src = await makeDir("extract-forge-src-");
    await fs.mkdir(join(src, "docs"));
    await fs.writeFile(join(src, "docs", ".forge-meta.json"), "{}");
    await fs.writeFile(join(src, "plan.md"), "# plan\n");

    const { outdir } = await runWith(src);
    expect(await fs.readFile(join(outdir, "docs", ".forge-meta.json"), "utf8")).toBe("{}");
    expect(await fs.readFile(join(outdir, "plan.md"), "utf8")).toBe("# plan\n");
  });

  it("extracts a plain archive normally into a dir that holds no bookkeeping files", async () => {
    const src = await makeDir("extract-forge-src-");
    await fs.writeFile(join(src, "plan.md"), "# plan\n");

    const { outdir } = await runWith(src);
    expect(await fs.readFile(join(outdir, "plan.md"), "utf8")).toBe("# plan\n");
  });
});
