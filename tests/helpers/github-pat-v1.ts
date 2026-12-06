import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Writes a GitHub token in the v1 form, the way the implementation before the
 * row binding did: AES-256-GCM, no associated data, HKDF info "... v1". The
 * application neither writes nor reads it any more; tests use it to stand for
 * a row in the retired form and pin that such a value reads as not connected.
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

/**
 * Values as they exist after a rollback to a release that does not know v2:
 * that release's first use and its sweep encrypt each v2 value once more as if
 * it were a plaintext token, as a v1 value whose plaintext is the v2 string.
 * A newer release no longer reads them; tests pin that they read as not
 * connected.
 * The v1 layer is made by the earlier implementation's algorithm, the inner v2
 * value by the current one, for the row "user-a". Key: GITHUB_PAT_ENCRYPTION_KEY
 * set to WRAPPED_KEY.
 */
export const WRAPPED_KEY = "fixture-key-0123456789abcdef0123456789abcdef";
export const WRAPPED_TOKEN = "gho_fixtureWrapped";
export const WRAPPED_ROW = "user-a";
// v1( v2(WRAPPED_TOKEN, "user-a") )
export const WRAPPED_V2 =
  "v1:A9cNWiSQxp5h5qD5:ba3YyBoDsW7hZKFjIrMJIg:Ahn_345OyhaslKeZuM0sLaugGmOtJIFDkZUA3uKKVB8pUbly8ZKcLxSKTBbnNDPMpeb8Qx13o5VnS2z3j9p2tvmGVg";
// The inner v2 value of WRAPPED_V2 as it was before the v1 layer.
export const WRAPPED_INNER = "v2:Yolx7a5iVhqfbix4:YRCUgFmIhv-uAni-aH5EQw:qEhpYpj4-hqYeZn3Zm3xDmsj";
// v1( v2(WRAPPED_TOKEN, "user-a") under another key )
export const WRAPPED_FOREIGN_INNER =
  "v1:jH70nPaROw9v1BfX:wmFegkVxVawJ1zVSzhp9Rg:4CSvm-HYSZdGzq2vHFs-UCPLmGJrl-0VbMR7XCDpb-63u0pZ8N-h_cM8iG5SPIzRvwknD1XrY66hvjRjpYWWeNwBGg";
// v1( "v2:garbage" )
export const WRAPPED_GARBAGE = "v1:d9mGw-Ph4ZV0uEm_:-HvVgizJNmQD7H3axS1zMA:5JEj1XLHdQy3Cg";
// v1( v1( WRAPPED_TOKEN ) )
export const WRAPPED_V1_TWICE =
  "v1:P5JutTRZ4gMx10mH:kez0lKlkXjstJBARo7bgFw:Q1dq2lYtyMbgBDw_-LPStpgD3KeHy-BvR8VPE2Q6g5aXyy_mSRfgup1tS51ui2vLZOqgUb_SEa4lG1ILcT17iSDiwA";
// v1( v2( WRAPPED_INNER, "user-a" ) ): the inner value itself holds a v2 string
export const WRAPPED_V2_TWICE =
  "v1:d5qy69qQq4gxQtKB:J9nefFoBRlgichXEkYW9-Q:V-TqNDHUAGtFofA_R4X4WU4jNBghIGryXdpLjGWGk6n4npOgilE_Uz66Zun_8iXrsOwj5TNgf1BnQ4bVocjDd7na913AczMd62WwqwMMSnZxvQWBQTM5V-VlWVg1JV1R1VfR6XQT5kbWDJ5AIacL5FLAOiZmvs-Jujh47wWqFLwOKJHmjg";
