import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Writes a GitHub token in the v1 form, the way the implementation before the
 * row binding did: AES-256-GCM, no associated data, HKDF info "... v1". The
 * application no longer writes it; tests use it to stand for a row that
 * predates v2.
 */
export function encryptGithubPatV1(plain: string, env: Record<string, string | undefined>): string {
  const material = env.GITHUB_PAT_ENCRYPTION_KEY || env.NEXTAUTH_SECRET;
  if (!material) throw new Error("no key material for the v1 helper");
  const key = Buffer.from(hkdfSync("sha256", material, Buffer.alloc(0), "project-forge github-pat aes-256-gcm v1", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${[iv, tag, ciphertext].map((part) => part.toString("base64url")).join(":")}`;
}
