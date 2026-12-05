import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { decryptGithubPat, encryptGithubPat, readGithubPat } from "@/lib/github-pat";
import { encryptGithubPatV1 } from "../helpers/github-pat-v1";

/**
 * A token stored before encryption existed (plaintext) or in the v1 form (not
 * bound to a row) is rewritten as v2, bound to its row, on its first use,
 * against a real SQLite file built from the committed migrations. The rewrite
 * is a compare-and-swap on the value the caller read, so it is idempotent and
 * never overwrites a token written in between.
 */

const ROOT = path.join(__dirname, "..", "..");
let tmpDir: string;
let db: PrismaClient;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), "pf-github-pat-"));
  const url = `file:${path.join(tmpDir, "pat.db")}`;
  execFileSync(path.join(ROOT, "node_modules", ".bin", "prisma"), ["migrate", "deploy"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  db = new PrismaClient({ datasources: { db: { url } } });
}, 60_000);

afterAll(async () => {
  await db.$disconnect();
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.stubEnv("NEXTAUTH_SECRET", "legacy-rewrite-test-secret");
  await db.user.deleteMany();
  return () => vi.unstubAllEnvs();
});

const stored = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).githubPat;

describe("legacy plaintext githubPat", () => {
  it("is rewritten as v2 on first use, and no plaintext remains", async () => {
    const user = await db.user.create({ data: { email: "legacy@example.com", githubPat: "ghp_legacyPlainToken" } });

    expect(await readGithubPat(user, db)).toBe("ghp_legacyPlainToken");

    const after = await stored(user.id);
    expect(after).toMatch(/^v2:/);
    expect(after).not.toContain("ghp_legacyPlainToken");
    expect(decryptGithubPat(after, user.id)).toBe("ghp_legacyPlainToken");
    // Bound to this row: the same value does not read under another id.
    expect(decryptGithubPat(after, "another-user")).toBeNull();
  });

  it("is idempotent: a second use leaves the encrypted value as it is", async () => {
    const user = await db.user.create({ data: { email: "twice@example.com", githubPat: "ghp_twice" } });
    await readGithubPat(user, db);
    const first = await stored(user.id);

    const reread = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await readGithubPat(reread, db)).toBe("ghp_twice");
    expect(await stored(user.id)).toBe(first);
  });

  it("does not overwrite a token written after the legacy value was read", async () => {
    const user = await db.user.create({ data: { email: "race@example.com", githubPat: "ghp_oldPlain" } });
    // A reconnect (or a legacy-row claim) commits between the read and the rewrite.
    const newer = encryptGithubPat("gho_newOwner", user.id);
    await db.user.update({ where: { id: user.id }, data: { githubPat: newer } });

    expect(await readGithubPat(user, db)).toBe("ghp_oldPlain");
    expect(await stored(user.id)).toBe(newer);
  });

  it("two concurrent first uses leave one encrypted value that decrypts", async () => {
    const user = await db.user.create({ data: { email: "both@example.com", githubPat: "ghp_concurrent" } });
    const other = new PrismaClient({ datasources: { db: { url: `file:${path.join(tmpDir, "pat.db")}` } } });
    try {
      const results = await Promise.all([readGithubPat(user, db), readGithubPat(user, other)]);
      expect(results).toEqual(["ghp_concurrent", "ghp_concurrent"]);
    } finally {
      await other.$disconnect();
    }
    const after = await stored(user.id);
    expect(after).toMatch(/^v2:/);
    expect(decryptGithubPat(after, user.id)).toBe("ghp_concurrent");
  });
});

describe("v1 githubPat", () => {
  const v1 = () => encryptGithubPatV1("gho_v1Token", { NEXTAUTH_SECRET: "legacy-rewrite-test-secret" });

  it("is rewritten as v2 on first use, bound to its row", async () => {
    const user = await db.user.create({ data: { email: "v1@example.com", githubPat: v1() } });

    expect(await readGithubPat(user, db)).toBe("gho_v1Token");

    const after = await stored(user.id);
    expect(after).toMatch(/^v2:/);
    expect(decryptGithubPat(after, user.id)).toBe("gho_v1Token");
    expect(decryptGithubPat(after, "another-user")).toBeNull();
  });

  it("is idempotent: a second use leaves the v2 value as it is", async () => {
    const user = await db.user.create({ data: { email: "v1twice@example.com", githubPat: v1() } });
    await readGithubPat(user, db);
    const first = await stored(user.id);

    const reread = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await readGithubPat(reread, db)).toBe("gho_v1Token");
    expect(await stored(user.id)).toBe(first);
  });

  it("does not overwrite a token written after the v1 value was read", async () => {
    const user = await db.user.create({ data: { email: "v1race@example.com", githubPat: v1() } });
    const newer = encryptGithubPat("gho_newOwner", user.id);
    await db.user.update({ where: { id: user.id }, data: { githubPat: newer } });

    expect(await readGithubPat(user, db)).toBe("gho_v1Token");
    expect(await stored(user.id)).toBe(newer);
  });

  it("a v2 value copied from another row reads as not connected and is not rewritten", async () => {
    const owner = await db.user.create({ data: { email: "owner@example.com" } });
    const copied = encryptGithubPat("gho_ownerToken", owner.id);
    const other = await db.user.create({ data: { email: "copy@example.com", githubPat: copied } });

    expect(await readGithubPat(other, db)).toBeNull();
    expect(await stored(other.id)).toBe(copied);
  });
});
