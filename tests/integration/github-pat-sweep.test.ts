import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { decryptGithubPat, encryptGithubPat, startLegacyGithubPatSweep, sweepLegacyGithubPats } from "@/lib/github-pat";
import {
  encryptGithubPatV1,
  WRAPPED_FOREIGN_INNER,
  WRAPPED_GARBAGE,
  WRAPPED_KEY,
  WRAPPED_ROW,
  WRAPPED_V2,
} from "../helpers/github-pat-v1";

/**
 * The start-up sweep against a real SQLite file built from the committed
 * migrations: every legacy plaintext githubPat is rewritten as v2, bound to
 * its row, in batches; a v2 row, a null row and a row in the retired v1 form
 * stay as they are (the v1 rows are only counted), and a second sweep or a
 * reconnect in between is never overwritten.
 */

const ROOT = path.join(__dirname, "..", "..");
const SECRET = "sweep-test-secret";
const ENV = { NEXTAUTH_SECRET: SECRET };
let tmpDir: string;
let url: string;
let db: PrismaClient;

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), "pf-github-pat-sweep-"));
  url = `file:${path.join(tmpDir, "sweep.db")}`;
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

const LEGACY = ["ghp_legacyA", "gho_legacyB", "github_pat_legacyC", "ghp_legacyD", "gho_legacyE"];
let encryptedValue: string;

beforeEach(async () => {
  await db.user.deleteMany();
  for (const [i, token] of LEGACY.entries()) {
    await db.user.create({ data: { id: `legacy-${i}`, email: `l${i}@example.com`, githubPat: token } });
  }
  encryptedValue = encryptGithubPat("ghp_alreadyEncrypted", "encrypted", ENV);
  await db.user.create({ data: { id: "encrypted", email: "e@example.com", githubPat: encryptedValue } });
  await db.user.create({ data: { id: "none", email: "n@example.com", githubPat: null } });
});

async function pats(): Promise<Record<string, string | null>> {
  const rows = await db.user.findMany({ select: { id: true, githubPat: true } });
  return Object.fromEntries(rows.map((r) => [r.id, r.githubPat]));
}

function expectAllLegacyEncrypted(after: Record<string, string | null>) {
  for (const [i, token] of LEGACY.entries()) {
    const stored = after[`legacy-${i}`];
    expect(stored).toMatch(/^v2:/);
    expect(decryptGithubPat(stored, `legacy-${i}`, ENV)).toBe(token);
  }
}

describe("sweepLegacyGithubPats", () => {
  it("counts v1 rows and leaves them as they are, in every batch, while plaintext beside them is rewritten", async () => {
    await db.user.deleteMany();
    const v1Rows: Record<string, string> = {};
    for (const [id, token] of Object.entries({ "v1-a": "gho_v1A", "v1-b": "ghp_v1B", "v1-c": "gho_v1C" })) {
      v1Rows[id] = encryptGithubPatV1(token, ENV);
      await db.user.create({ data: { id, email: `${id}@example.com`, githubPat: v1Rows[id] } });
    }
    const v2 = encryptGithubPat("ghp_alreadyV2", "v2-row", ENV);
    await db.user.create({ data: { id: "v2-row", email: "v2@example.com", githubPat: v2 } });
    await db.user.create({ data: { id: "plain", email: "plain@example.com", githubPat: "ghp_plainBeside" } });

    expect(await sweepLegacyGithubPats(db, ENV, 2)).toEqual({ skipped: false, rewritten: 1, failed: 0, retiredV1: 3 });

    const after = await pats();
    for (const [id, value] of Object.entries(v1Rows)) expect(after[id]).toBe(value);
    expect(decryptGithubPat(after.plain, "plain", ENV)).toBe("ghp_plainBeside");
    expect(after["v2-row"]).toBe(v2);
    // A second pass rewrites nothing and counts the same rows again.
    expect(await sweepLegacyGithubPats(db, ENV, 2)).toEqual({ skipped: false, rewritten: 0, failed: 0, retiredV1: 3 });
    expect(await pats()).toEqual(after);
  });

  it("handles one row of each kind: plaintext rewritten, v1, v2 and an unreadable v2 untouched", async () => {
    await db.user.deleteMany();
    const v1 = encryptGithubPatV1("gho_v1Only", ENV);
    const v2 = encryptGithubPat("gho_v2Own", "v2-row", ENV);
    const unreadable = encryptGithubPat("gho_otherKey", "lost", { NEXTAUTH_SECRET: "another-secret" });
    await db.user.create({ data: { id: "plain", email: "plain@example.com", githubPat: "ghp_plainOnly" } });
    await db.user.create({ data: { id: "v1-row", email: "v1@example.com", githubPat: v1 } });
    await db.user.create({ data: { id: "v2-row", email: "v2@example.com", githubPat: v2 } });
    await db.user.create({ data: { id: "lost", email: "lost@example.com", githubPat: unreadable } });

    expect(await sweepLegacyGithubPats(db, ENV, 2)).toEqual({ skipped: false, rewritten: 1, failed: 0, retiredV1: 1 });

    const after = await pats();
    expect(decryptGithubPat(after.plain, "plain", ENV)).toBe("ghp_plainOnly");
    expect(after["v1-row"]).toBe(v1);
    expect(after["v2-row"]).toBe(v2);
    expect(after.lost).toBe(unreadable);
  });

  it("counts rows a rollback wrapped (v1 of a v2 value) and leaves them as they are", async () => {
    await db.user.deleteMany();
    const env = { GITHUB_PAT_ENCRYPTION_KEY: WRAPPED_KEY };
    const rows: Record<string, string> = {
      [WRAPPED_ROW]: WRAPPED_V2,
      "user-b": WRAPPED_V2,
      foreign: WRAPPED_FOREIGN_INNER,
      garbage: WRAPPED_GARBAGE,
    };
    for (const [id, value] of Object.entries(rows)) {
      await db.user.create({ data: { id, email: `${id}@example.com`, githubPat: value } });
    }

    expect(await sweepLegacyGithubPats(db, env, 2)).toEqual({ skipped: false, rewritten: 0, failed: 0, retiredV1: 4 });

    expect(await pats()).toEqual(rows);
  });

  it("leaves a v2 value copied from another row as it is and does not count it", async () => {
    await db.user.deleteMany();
    const copied = encryptGithubPat("gho_ownerToken", "owner", ENV);
    await db.user.create({ data: { id: "copy", email: "copy@example.com", githubPat: copied } });

    expect(await sweepLegacyGithubPats(db, ENV, 2)).toEqual({ skipped: false, rewritten: 0, failed: 0, retiredV1: 0 });
    expect((await pats()).copy).toBe(copied);
  });

  it("encrypts every legacy row across several batches and leaves encrypted and null rows as they are", async () => {
    const result = await sweepLegacyGithubPats(db, ENV, 2);

    expect(result).toEqual({ skipped: false, rewritten: LEGACY.length, failed: 0, retiredV1: 0 });
    const after = await pats();
    expectAllLegacyEncrypted(after);
    expect(after.encrypted).toBe(encryptedValue);
    expect(after.none).toBeNull();
  });

  it("is idempotent: a second pass rewrites nothing and changes no value", async () => {
    await sweepLegacyGithubPats(db, ENV, 2);
    const first = await pats();

    expect(await sweepLegacyGithubPats(db, ENV, 2)).toEqual({ skipped: false, rewritten: 0, failed: 0, retiredV1: 0 });
    expect(await pats()).toEqual(first);
  });

  it("two instances sweeping at once leave each row encrypted once, with its own token", async () => {
    const other = new PrismaClient({ datasources: { db: { url } } });
    try {
      const results = await Promise.all([sweepLegacyGithubPats(db, ENV, 2), sweepLegacyGithubPats(other, ENV, 2)]);
      expect(results[0].rewritten + results[1].rewritten).toBe(LEGACY.length);
      expect(results[0].failed + results[1].failed).toBe(0);
    } finally {
      await other.$disconnect();
    }
    const after = await pats();
    expectAllLegacyEncrypted(after);
    expect(after.encrypted).toBe(encryptedValue);
  });

  it("does not overwrite a reconnect that commits after the batch was read", async () => {
    const reconnected = encryptGithubPat("gho_reconnected", "legacy-0", ENV);
    let once = true;
    const client = {
      user: {
        findMany: (async (args) => {
          const rows = await db.user.findMany(args as never);
          if (once) {
            once = false;
            await db.user.update({ where: { id: "legacy-0" }, data: { githubPat: reconnected } });
          }
          return rows;
        }) as typeof db.user.findMany,
        updateMany: db.user.updateMany.bind(db.user),
      },
    };

    const result = await sweepLegacyGithubPats(client as never, ENV, 2);

    expect(result.rewritten).toBe(LEGACY.length - 1);
    const after = await pats();
    expect(after["legacy-0"]).toBe(reconnected);
    for (const [i, token] of LEGACY.entries()) {
      if (i === 0) continue;
      expect(decryptGithubPat(after[`legacy-${i}`], `legacy-${i}`, ENV)).toBe(token);
    }
  });

  it("is skipped entirely when no key is configured", async () => {
    const before = await pats();
    expect(await sweepLegacyGithubPats(db, { NEXTAUTH_SECRET: "", GITHUB_PAT_ENCRYPTION_KEY: "" }, 2)).toEqual({
      skipped: true,
      rewritten: 0,
      failed: 0,
      retiredV1: 0,
    });
    expect(await pats()).toEqual(before);
  });
});

// A client over the real database that stops a sweep that does not end (more
// than 50 queries) and can make the rewrite of chosen rows fail.
function boundedClient(failIds: Set<string> = new Set()) {
  let queries = 0;
  return {
    user: {
      findMany: (async (args) => {
        if (++queries > 50) throw new Error("sweep does not terminate");
        return db.user.findMany(args as never);
      }) as typeof db.user.findMany,
      updateMany: async (args: { where: { id: string } }) => {
        if (failIds.has(args.where.id)) throw new Error("database is locked");
        return db.user.updateMany(args as never);
      },
    },
  };
}

describe("sweepLegacyGithubPats: cursor and failures", () => {
  it("ends and moves past rows that stay as they are when they fill a batch", async () => {
    await db.user.deleteMany();
    await db.user.create({ data: { id: "a", email: "a@example.com", githubPat: "" } });
    await db.user.create({ data: { id: "b", email: "b@example.com", githubPat: "" } });
    await db.user.create({ data: { id: "c", email: "c@example.com", githubPat: "ghp_afterTheEmptyOnes" } });

    expect(await sweepLegacyGithubPats(boundedClient() as never, ENV, 2)).toEqual({
      skipped: false,
      rewritten: 1,
      failed: 0,
      retiredV1: 0,
    });
    const after = await pats();
    expect(after.a).toBe("");
    expect(after.b).toBe("");
    expect(decryptGithubPat(after.c, "c", ENV)).toBe("ghp_afterTheEmptyOnes");
  }, 15_000);

  it("counts a row whose rewrite fails, leaves it as it is and encrypts the later rows", async () => {
    const result = await sweepLegacyGithubPats(boundedClient(new Set(["legacy-1"])) as never, ENV, 2);

    expect(result).toEqual({ skipped: false, rewritten: LEGACY.length - 1, failed: 1, retiredV1: 0 });
    const after = await pats();
    expect(after["legacy-1"]).toBe(LEGACY[1]);
    for (const [i, token] of LEGACY.entries()) {
      if (i === 1) continue;
      expect(decryptGithubPat(after[`legacy-${i}`], `legacy-${i}`, ENV)).toBe(token);
    }
  }, 15_000);

  it("ends when failing rows fill a whole batch, and still encrypts the rows after it", async () => {
    const result = await sweepLegacyGithubPats(boundedClient(new Set(["legacy-0", "legacy-1"])) as never, ENV, 2);

    expect(result).toEqual({ skipped: false, rewritten: LEGACY.length - 2, failed: 2, retiredV1: 0 });
    const after = await pats();
    expect(after["legacy-0"]).toBe(LEGACY[0]);
    expect(after["legacy-1"]).toBe(LEGACY[1]);
    for (const i of [2, 3, 4]) expect(decryptGithubPat(after[`legacy-${i}`], `legacy-${i}`, ENV)).toBe(LEGACY[i]);
  }, 15_000);
});

describe("startLegacyGithubPatSweep", () => {
  it("returns before the sweep finishes and logs counts only", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const client = {
      user: {
        findMany: (async (args) => {
          await gate;
          return db.user.findMany(args as never);
        }) as typeof db.user.findMany,
        updateMany: db.user.updateMany.bind(db.user),
      },
    };
    try {
      expect(startLegacyGithubPatSweep(client as never)).toBeUndefined();
      // Nothing written yet: the caller was not held up by the sweep.
      expect((await pats())["legacy-0"]).toBe("ghp_legacyA");
      release();
      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      const line = String(info.mock.calls[0][0]);
      expect(line).toBe(`GitHub token sweep: ${LEGACY.length} legacy token(s) encrypted, 0 failed`);
      for (const token of LEGACY) expect(line).not.toContain(token);
    } finally {
      info.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("names the retired v1 rows by count only, and no logged line holds a token or ciphertext", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    await db.user.deleteMany();
    const v1 = encryptGithubPatV1("gho_v1SecretToken", ENV);
    await db.user.create({ data: { id: "v1-log-a", email: "a@example.com", githubPat: v1 } });
    await db.user.create({ data: { id: "v1-log-b", email: "b@example.com", githubPat: v1 } });
    await db.user.create({ data: { id: "plain-log", email: "p@example.com", githubPat: "ghp_plainLogToken" } });
    const spies = (["info", "warn", "error", "log", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    try {
      startLegacyGithubPatSweep(db as never);
      await vi.waitFor(() => expect(spies[0]).toHaveBeenCalled());
      expect(spies[0]).toHaveBeenCalledTimes(1);
      expect(String(spies[0].mock.calls[0][0])).toBe(
        "GitHub token sweep: 1 legacy token(s) encrypted, 0 failed, 2 token(s) in the retired v1 form not read; those users connect GitHub again"
      );
      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      for (const secret of ["gho_v1SecretToken", "ghp_plainLogToken", v1, v1.slice(3), "v1-log-a", "v1-log-b", "plain-log"]) {
        expect(logged).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("logs the count line when only v1 rows are left, and nothing when there is nothing to report", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await db.user.deleteMany();
      // The sweep has finished once its one (empty) query has returned and the
      // promise chain behind it has run; no wall-clock wait.
      let queried!: () => void;
      const queryDone = new Promise<void>((resolve) => (queried = resolve));
      const watched = {
        user: {
          findMany: (async (args) => {
            const rows = await db.user.findMany(args as never);
            queried();
            return rows;
          }) as typeof db.user.findMany,
          updateMany: db.user.updateMany.bind(db.user),
        },
      };
      startLegacyGithubPatSweep(watched as never);
      await queryDone;
      await new Promise((resolve) => setImmediate(resolve));
      expect(info).not.toHaveBeenCalled();

      await db.user.create({ data: { id: "v1-only", email: "o@example.com", githubPat: encryptGithubPatV1("gho_o", ENV) } });
      startLegacyGithubPatSweep(db as never);
      await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
      expect(String(info.mock.calls[0][0])).toBe(
        "GitHub token sweep: 0 legacy token(s) encrypted, 0 failed, 1 token(s) in the retired v1 form not read; those users connect GitHub again"
      );
    } finally {
      info.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("logs a fixed message without the error text when the query fails", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = {
      user: {
        findMany: async () => {
          throw new Error("SQLITE_BUSY near ghp_legacyA");
        },
        updateMany: db.user.updateMany.bind(db.user),
      },
    };
    try {
      startLegacyGithubPatSweep(client as never);
      await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error.mock.calls[0]).toHaveLength(1);
      expect(String(error.mock.calls[0][0])).not.toContain("ghp_legacyA");
    } finally {
      error.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
