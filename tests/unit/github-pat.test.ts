import { describe, expect, it, vi } from "vitest";
import { createDecipheriv, hkdfSync } from "node:crypto";
import {
  decryptGithubPat,
  encryptGithubPat,
  isCurrentGithubPat,
  isEncryptedGithubPat,
  readGithubPat,
} from "@/lib/github-pat";
import {
  encryptGithubPatV1,
  WRAPPED_FOREIGN_INNER,
  WRAPPED_GARBAGE,
  WRAPPED_INNER,
  WRAPPED_KEY,
  WRAPPED_ROW,
  WRAPPED_TOKEN,
  WRAPPED_V1_TWICE,
  WRAPPED_V2,
  WRAPPED_V2_TWICE,
} from "../helpers/github-pat-v1";

const KEY = "k".repeat(64);
const SECRET = "s".repeat(64);
const OTHER_SECRET = "t".repeat(64);
const TOKEN = "gho_exampleToken123";

// A v1 value as the implementation before the row binding wrote it (no
// associated data, HKDF info "... v1"), kept as a literal with its key.
const V1_KEY = "fixture-key-0123456789abcdef0123456789abcdef";
const V1_TOKEN = "gho_fixtureV1Token";
const V1_FIXTURE = "v1:59qBNkqx7rXae1Ty:W1_Vb94a0gyoXgmvRjs5oA:A-lm0laqUA_ZnRRiCgtQ1G6d";

function parts(stored: string) {
  const [version, iv, tag, ciphertext] = stored.split(":");
  return { version, iv, tag, ciphertext };
}

// Flips the first byte of one base64url part and puts the value back together.
function tamper(stored: string, index: 1 | 2 | 3): string {
  const split = stored.split(":");
  const bytes = Buffer.from(split[index], "base64url");
  bytes[0] ^= 0x01;
  split[index] = bytes.toString("base64url");
  return split.join(":");
}

describe("encryptGithubPat / decryptGithubPat", () => {
  const env = { NEXTAUTH_SECRET: SECRET };

  it("round trips a token", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    expect(decryptGithubPat(stored, "u1", env)).toBe(TOKEN);
  });

  it("stores v2:<iv>:<tag>:<ciphertext> in base64url, without the token in it", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    expect(stored).toMatch(/^v2:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    expect(stored).not.toContain(TOKEN);
    const p = parts(stored);
    expect(Buffer.from(p.iv, "base64url")).toHaveLength(12);
    expect(Buffer.from(p.tag, "base64url")).toHaveLength(16);
    expect(isEncryptedGithubPat(stored)).toBe(true);
  });

  it("uses a random IV: two encryptions of the same token differ", () => {
    const a = encryptGithubPat(TOKEN, "u1", env);
    const b = encryptGithubPat(TOKEN, "u1", env);
    expect(a).not.toBe(b);
    expect(parts(a).iv).not.toBe(parts(b).iv);
    expect(decryptGithubPat(a, "u1", env)).toBe(TOKEN);
    expect(decryptGithubPat(b, "u1", env)).toBe(TOKEN);
  });

  it("fails closed on a tampered IV", () => {
    expect(decryptGithubPat(tamper(encryptGithubPat(TOKEN, "u1", env), 1), "u1", env)).toBeNull();
  });

  it("fails closed on a tampered auth tag", () => {
    expect(decryptGithubPat(tamper(encryptGithubPat(TOKEN, "u1", env), 2), "u1", env)).toBeNull();
  });

  it("fails closed on a tampered ciphertext", () => {
    expect(decryptGithubPat(tamper(encryptGithubPat(TOKEN, "u1", env), 3), "u1", env)).toBeNull();
  });

  it("fails closed on a truncated auth tag (4, 8 and 12 bytes)", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    const p = parts(stored);
    const tag = Buffer.from(p.tag, "base64url");
    for (const length of [4, 8, 12]) {
      const short = tag.subarray(0, length).toString("base64url");
      expect(decryptGithubPat(`v2:${p.iv}:${short}:${p.ciphertext}`, "u1", env)).toBeNull();
    }
  });

  it("fails closed on an IV that is not 12 bytes", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    const p = parts(stored);
    const iv = Buffer.from(p.iv, "base64url");
    for (const bad of [iv.subarray(0, 8), Buffer.concat([iv, Buffer.alloc(4)])]) {
      expect(decryptGithubPat(`v2:${bad.toString("base64url")}:${p.tag}:${p.ciphertext}`, "u1", env)).toBeNull();
    }
  });

  it("fails closed on a wrong key", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    expect(decryptGithubPat(stored, "u1", { NEXTAUTH_SECRET: OTHER_SECRET })).toBeNull();
  });

  it("fails closed on malformed values", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    const p = parts(stored);
    expect(decryptGithubPat("v2:", "u1", env)).toBeNull();
    expect(decryptGithubPat(`v2:${p.iv}:${p.tag}`, "u1", env)).toBeNull();
    expect(decryptGithubPat(`${stored}:extra`, "u1", env)).toBeNull();
    expect(decryptGithubPat(`v2:${p.iv}:${p.tag}:`, "u1", env)).toBeNull();
    expect(decryptGithubPat(`v2:AAAA:${p.tag}:${p.ciphertext}`, "u1", env)).toBeNull();
    expect(decryptGithubPat(`v2:${p.iv}:AAAA:${p.ciphertext}`, "u1", env)).toBeNull();
  });

  it("derives the AES key with HKDF-SHA256 and the purpose-specific info string", () => {
    const stored = encryptGithubPat(TOKEN, "u1", env);
    const p = parts(stored);
    const decrypt = (info: string) => {
      const key = Buffer.from(hkdfSync("sha256", SECRET, Buffer.alloc(0), info, 32));
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(p.iv, "base64url"));
      d.setAAD(Buffer.from("project-forge github-pat v2 user:u1", "utf8"));
      d.setAuthTag(Buffer.from(p.tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(p.ciphertext, "base64url")), d.final()]).toString("utf8");
    };
    expect(decrypt("project-forge github-pat aes-256-gcm v2")).toBe(TOKEN);
    // Any other derivation from the same secret is a different key, the v1 one included.
    expect(() => decrypt("")).toThrow();
    expect(() => decrypt("project-forge github-pat aes-256-gcm v1")).toThrow();
  });

  it("reads a value without the version prefix as legacy plaintext", () => {
    expect(decryptGithubPat("ghp_legacyPlain", "u1", env)).toBe("ghp_legacyPlain");
    expect(decryptGithubPat("gho_legacyPlain", "u1", {})).toBe("gho_legacyPlain");
    expect(isEncryptedGithubPat("ghp_legacyPlain")).toBe(false);
  });

  it("reads null, undefined and an empty string as not connected", () => {
    expect(decryptGithubPat(null, "u1", env)).toBeNull();
    expect(decryptGithubPat(undefined, "u1", env)).toBeNull();
    expect(decryptGithubPat("", "u1", env)).toBeNull();
  });
});

// Which input supplies the key. GITHUB_PAT_ENCRYPTION_KEY wins whenever it is
// non-empty; NEXTAUTH_SECRET is the fallback; neither means no key.
describe("key precedence", () => {
  it("key only: the key is used", () => {
    const stored = encryptGithubPat(TOKEN, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY });
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY })).toBe(TOKEN);
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY, NEXTAUTH_SECRET: SECRET })).toBe(TOKEN);
    expect(decryptGithubPat(stored, "u1", { NEXTAUTH_SECRET: SECRET })).toBeNull();
  });

  it("secret only: NEXTAUTH_SECRET is used", () => {
    const stored = encryptGithubPat(TOKEN, "u1", { NEXTAUTH_SECRET: SECRET });
    expect(decryptGithubPat(stored, "u1", { NEXTAUTH_SECRET: SECRET })).toBe(TOKEN);
    // Setting a key later replaces the fallback: the stored value no longer reads.
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY, NEXTAUTH_SECRET: SECRET })).toBeNull();
  });

  it("both set: the key wins and NEXTAUTH_SECRET is ignored", () => {
    const stored = encryptGithubPat(TOKEN, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY, NEXTAUTH_SECRET: SECRET });
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY })).toBe(TOKEN);
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY, NEXTAUTH_SECRET: OTHER_SECRET })).toBe(TOKEN);
    expect(decryptGithubPat(stored, "u1", { NEXTAUTH_SECRET: SECRET })).toBeNull();
  });

  it("neither set: encrypting throws, an encrypted value reads as not connected, legacy plaintext still reads", () => {
    const stored = encryptGithubPat(TOKEN, "u1", { NEXTAUTH_SECRET: SECRET });
    expect(() => encryptGithubPat(TOKEN, "u1", {})).toThrow(/GITHUB_PAT_ENCRYPTION_KEY \(or NEXTAUTH_SECRET\)/);
    expect(decryptGithubPat(stored, "u1", {})).toBeNull();
    expect(decryptGithubPat("ghp_legacyPlain", "u1", {})).toBe("ghp_legacyPlain");
  });

  it("empty key with a secret: the empty key counts as absent and NEXTAUTH_SECRET is used", () => {
    const stored = encryptGithubPat(TOKEN, "u1", { GITHUB_PAT_ENCRYPTION_KEY: "", NEXTAUTH_SECRET: SECRET });
    expect(decryptGithubPat(stored, "u1", { NEXTAUTH_SECRET: SECRET })).toBe(TOKEN);
  });

  it("empty key and empty secret: no key", () => {
    expect(() => encryptGithubPat(TOKEN, "u1", { GITHUB_PAT_ENCRYPTION_KEY: "", NEXTAUTH_SECRET: "" })).toThrow();
  });

  it("key with an empty secret: the key is used", () => {
    const stored = encryptGithubPat(TOKEN, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY, NEXTAUTH_SECRET: "" });
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY })).toBe(TOKEN);
  });

  it("placeholder key: still used as the key (the production start-up check refuses it)", () => {
    const placeholder = "your-github-pat-key-here-generate-with-openssl-rand-hex-32";
    const stored = encryptGithubPat(TOKEN, "u1", { GITHUB_PAT_ENCRYPTION_KEY: placeholder, NEXTAUTH_SECRET: SECRET });
    expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: placeholder })).toBe(TOKEN);
    expect(decryptGithubPat(stored, "u1", { NEXTAUTH_SECRET: SECRET })).toBeNull();
  });

  it("reads process.env when no env is passed", () => {
    vi.stubEnv("GITHUB_PAT_ENCRYPTION_KEY", KEY);
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    try {
      const stored = encryptGithubPat(TOKEN, "u1");
      expect(decryptGithubPat(stored, "u1", { GITHUB_PAT_ENCRYPTION_KEY: KEY })).toBe(TOKEN);
      expect(decryptGithubPat(stored, "u1")).toBe(TOKEN);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("v2 is bound to its row", () => {
  const env = { NEXTAUTH_SECRET: SECRET };

  it("round trips for the same user id", () => {
    expect(decryptGithubPat(encryptGithubPat(TOKEN, "user-a", env), "user-a", env)).toBe(TOKEN);
  });

  it("does not decrypt under another user id", () => {
    const stored = encryptGithubPat(TOKEN, "user-a", env);
    expect(decryptGithubPat(stored, "user-b", env)).toBeNull();
    // Not a prefix or a case match either.
    expect(decryptGithubPat(stored, "user-", env)).toBeNull();
    expect(decryptGithubPat(stored, "USER-A", env)).toBeNull();
    expect(decryptGithubPat(stored, "user-a ", env)).toBeNull();
  });

  it("does not decrypt without a user id", () => {
    const stored = encryptGithubPat(TOKEN, "user-a", env);
    expect(decryptGithubPat(stored, "", env)).toBeNull();
  });

  it("refuses to encrypt without a user id", () => {
    expect(() => encryptGithubPat(TOKEN, "", env)).toThrow(/user id/);
  });

  it("does not decrypt once its prefix is rewritten to v1 (the retired form)", () => {
    const stored = encryptGithubPat(TOKEN, "user-a", env);
    const relabelled = `v1:${stored.slice("v2:".length)}`;
    expect(decryptGithubPat(relabelled, "user-a", env)).toBeNull();
    expect(decryptGithubPat(relabelled, "user-b", env)).toBeNull();
  });

  it("does not treat a value with an unknown prefix as encrypted", () => {
    const stored = encryptGithubPat(TOKEN, "user-a", env);
    // Anything without v1: or v2: is legacy plaintext and is returned as it is,
    // never decrypted: a v3 label is not read as v2.
    const unknown = `v3:${stored.slice("v2:".length)}`;
    expect(isEncryptedGithubPat(unknown)).toBe(false);
    expect(decryptGithubPat(unknown, "user-a", env)).toBe(unknown);
  });

  it("flags v1 and v2 as encrypted and only v2 as current", () => {
    expect(isEncryptedGithubPat(V1_FIXTURE)).toBe(true);
    expect(isCurrentGithubPat(V1_FIXTURE)).toBe(false);
    const v2 = encryptGithubPat(TOKEN, "user-a", env);
    expect(isEncryptedGithubPat(v2)).toBe(true);
    expect(isCurrentGithubPat(v2)).toBe(true);
    expect(isCurrentGithubPat("ghp_legacyPlain")).toBe(false);
  });
});

describe("v1 values are not read", () => {
  const env = { GITHUB_PAT_ENCRYPTION_KEY: V1_KEY };

  it("read as null under the right key, for any user id, and the value is never returned", () => {
    for (const userId of ["user-a", "user-b", ""]) {
      expect(decryptGithubPat(V1_FIXTURE, userId, env)).toBeNull();
    }
    // A value made by the v1 writer helper, under the key it was made with.
    const made = encryptGithubPatV1(V1_TOKEN, env);
    expect(decryptGithubPat(made, "user-a", env)).toBeNull();
    expect(decryptGithubPat(made, "user-b", env)).toBeNull();
  });

  it("is not treated as legacy plaintext: nothing that starts with v1: is returned as a token", () => {
    const values = [V1_FIXTURE, encryptGithubPatV1(V1_TOKEN, env), "v1:", "v1:x", "v1:a:b:c", `${V1_FIXTURE}:extra`];
    for (const value of values) {
      for (const e of [env, {}, { NEXTAUTH_SECRET: SECRET }]) {
        expect(decryptGithubPat(value, "user-a", e)).toBeNull();
      }
    }
  });

  it("read as null on a tampered, truncated or malformed value as well", () => {
    const p = parts(V1_FIXTURE);
    for (const index of [1, 2, 3] as const) {
      expect(decryptGithubPat(tamper(V1_FIXTURE, index), "user-a", env)).toBeNull();
    }
    const short = Buffer.from(p.tag, "base64url").subarray(0, 8).toString("base64url");
    expect(decryptGithubPat(`v1:${p.iv}:${short}:${p.ciphertext}`, "user-a", env)).toBeNull();
    expect(decryptGithubPat(`v1:${p.iv}:${p.tag}`, "user-a", env)).toBeNull();
  });

  // The key-input table of the v2 tests, applied to a v1 value made under V1_KEY:
  // every combination reads as null, so the key in effect no longer matters.
  it("read as null under each key-input combination, the matching key included", () => {
    const combos: Array<Record<string, string | undefined>> = [
      { GITHUB_PAT_ENCRYPTION_KEY: V1_KEY },
      { GITHUB_PAT_ENCRYPTION_KEY: V1_KEY, NEXTAUTH_SECRET: SECRET },
      { NEXTAUTH_SECRET: V1_KEY },
      { GITHUB_PAT_ENCRYPTION_KEY: "", NEXTAUTH_SECRET: V1_KEY },
      { GITHUB_PAT_ENCRYPTION_KEY: KEY, NEXTAUTH_SECRET: V1_KEY },
      { GITHUB_PAT_ENCRYPTION_KEY: KEY },
      { NEXTAUTH_SECRET: SECRET },
      { GITHUB_PAT_ENCRYPTION_KEY: "", NEXTAUTH_SECRET: "" },
      {},
    ];
    for (const combo of combos) expect(decryptGithubPat(V1_FIXTURE, "user-a", combo)).toBeNull();
  });

  it("a v1 label put on a v2 value does not read, and the v2 value itself still does", () => {
    const e = { NEXTAUTH_SECRET: SECRET };
    const v2 = encryptGithubPat(TOKEN, "user-a", e);
    expect(decryptGithubPat(`v1:${v2.slice("v2:".length)}`, "user-a", e)).toBeNull();
    expect(decryptGithubPat(v2, "user-a", e)).toBe(TOKEN);
  });
});

describe("a v1 value that wraps a v2 value (left by a rollback) is not read", () => {
  const env = { GITHUB_PAT_ENCRYPTION_KEY: WRAPPED_KEY };

  it("is null for the row the inner value belongs to, under the key it was made with", () => {
    expect(decryptGithubPat(WRAPPED_V2, WRAPPED_ROW, env)).toBeNull();
  });

  it("is null in every other row, with no key and under a wrong key", () => {
    for (const other of ["user-b", "", "USER-A", "user-a "]) {
      expect(decryptGithubPat(WRAPPED_V2, other, env)).toBeNull();
    }
    expect(decryptGithubPat(WRAPPED_V2, WRAPPED_ROW, {})).toBeNull();
    expect(decryptGithubPat(WRAPPED_V2, WRAPPED_ROW, { GITHUB_PAT_ENCRYPTION_KEY: KEY })).toBeNull();
  });

  it("is null for garbage inside, a foreign inner value and nested wraps", () => {
    for (const value of [WRAPPED_GARBAGE, WRAPPED_FOREIGN_INNER, WRAPPED_V2_TWICE, WRAPPED_V1_TWICE]) {
      expect(decryptGithubPat(value, WRAPPED_ROW, env)).toBeNull();
    }
  });

  it("is never applied to a v2 outer value: its plaintext is returned as it is, not opened further", () => {
    expect(decryptGithubPat(encryptGithubPat(WRAPPED_INNER, WRAPPED_ROW, env), WRAPPED_ROW, env)).toBe(WRAPPED_INNER);
    expect(decryptGithubPat(encryptGithubPat(WRAPPED_V2, WRAPPED_ROW, env), WRAPPED_ROW, env)).toBe(WRAPPED_V2);
  });

  it("the inner v2 value alone still reads for its own row only", () => {
    expect(decryptGithubPat(WRAPPED_INNER, WRAPPED_ROW, env)).toBe(WRAPPED_TOKEN);
    expect(decryptGithubPat(WRAPPED_INNER, "user-b", env)).toBeNull();
  });
});

describe("readGithubPat", () => {
  function client() {
    return { user: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
  }

  it("rewrites a legacy plaintext value as v2 with a compare-and-swap on the value read", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    try {
      const c = client();
      expect(await readGithubPat({ id: "u1", githubPat: "ghp_legacyPlain" }, c)).toBe("ghp_legacyPlain");
      expect(c.user.updateMany).toHaveBeenCalledTimes(1);
      const args = c.user.updateMany.mock.calls[0][0];
      expect(args.where).toEqual({ id: "u1", githubPat: "ghp_legacyPlain" });
      expect(args.data.githubPat).toMatch(/^v2:/);
      expect(decryptGithubPat(args.data.githubPat, "u1")).toBe("ghp_legacyPlain");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns null and does not write for a v1 value, under the key it was made with", async () => {
    vi.stubEnv("GITHUB_PAT_ENCRYPTION_KEY", V1_KEY);
    try {
      const c = client();
      expect(await readGithubPat({ id: "u1", githubPat: V1_FIXTURE }, c)).toBeNull();
      expect(await readGithubPat({ id: "u2", githubPat: V1_FIXTURE }, c)).toBeNull();
      expect(await readGithubPat({ id: "u1", githubPat: encryptGithubPatV1(V1_TOKEN, { GITHUB_PAT_ENCRYPTION_KEY: V1_KEY }) }, c)).toBeNull();
      expect(c.user.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not write for a v2 value", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    try {
      const c = client();
      expect(await readGithubPat({ id: "u1", githubPat: encryptGithubPat(TOKEN, "u1") }, c)).toBe(TOKEN);
      expect(c.user.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns null and does not write for a value that does not decrypt", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    try {
      const c = client();
      const stored = encryptGithubPat(TOKEN, "u1", { NEXTAUTH_SECRET: OTHER_SECRET });
      expect(await readGithubPat({ id: "u1", githubPat: stored }, c)).toBeNull();
      expect(await readGithubPat({ id: "u1", githubPat: null }, c)).toBeNull();
      expect(c.user.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("still returns a legacy token when no key is set, and leaves the row as it is", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "");
    vi.stubEnv("GITHUB_PAT_ENCRYPTION_KEY", "");
    try {
      const c = client();
      expect(await readGithubPat({ id: "u1", githubPat: "ghp_legacyPlain" }, c)).toBe("ghp_legacyPlain");
      expect(c.user.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns null and does not write for a wrapped v2 value, for its own row and for another", async () => {
    vi.stubEnv("GITHUB_PAT_ENCRYPTION_KEY", WRAPPED_KEY);
    try {
      const c = client();
      expect(await readGithubPat({ id: WRAPPED_ROW, githubPat: WRAPPED_V2 }, c)).toBeNull();
      expect(await readGithubPat({ id: "user-b", githubPat: WRAPPED_V2 }, c)).toBeNull();
      expect(c.user.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns null and does not write for a v2 value that belongs to another row", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    try {
      const c = client();
      const ofA = encryptGithubPat(TOKEN, "user-a");
      expect(await readGithubPat({ id: "user-b", githubPat: ofA }, c)).toBeNull();
      expect(c.user.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the token and logs nothing when the rewrite fails", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", SECRET);
    const logs = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    try {
      const c = { user: { updateMany: vi.fn().mockRejectedValue(new Error("database is locked ghp_legacyPlain")) } };
      expect(await readGithubPat({ id: "u1", githubPat: "ghp_legacyPlain" }, c)).toBe("ghp_legacyPlain");
      for (const spy of logs) expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      for (const spy of logs) spy.mockRestore();
    }
  });
});
