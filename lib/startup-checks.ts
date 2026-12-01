// Production start-up guard for values that ship as placeholders in the
// example files. It runs from instrumentation.ts. Next.js catches the error
// thrown from register(): the process keeps running and every request
// answers 500, so the container does not exit, but it never serves sessions
// signed with a publicly known value or sends logins to a callback URL that
// belongs to someone else, and its /api/health check fails. The first
// problem found is reported on its own (NEXTAUTH_SECRET is checked first,
// then GITHUB_PAT_ENCRYPTION_KEY, then NEXTAUTH_URL).

// Placeholder values for NEXTAUTH_SECRET: .env.example
// ("your-secret-here-generate-with-openssl-rand-hex-32") and
// docker-compose.override.example.yml
// ("your_nextauth_secret_here-generate-with-openssl-rand-hex-32").
const PLACEHOLDER = /^your[-_]|generate-with-openssl/i;

// Shortest secret/key material accepted: 32 characters, half of what
// `openssl rand -hex 32` prints. Shared by NEXTAUTH_SECRET (which signs
// sessions and derives the API token hash and the GitHub token key when they
// are unset) and GITHUB_PAT_ENCRYPTION_KEY.
const MIN_KEY_MATERIAL_LENGTH = 32;

// Placeholder host of NEXTAUTH_URL ("https://your-forge.example.com"), shipped
// in .env.example and docker-compose.override.example.yml. Only this exact
// host is refused: other your-* hosts are real hostnames.
const URL_PLACEHOLDER_HOST = "your-forge.example.com";

const URL_EXAMPLE = "the public URL of this instance, e.g. https://forge.example.com";

// Mirrors next-auth/utils/parse-url.js (v4): a value that does not start with
// "http" is prefixed with "https://", then parsed with new URL. Returns the
// hostname (already lowercased by URL), or undefined when NextAuth itself
// would throw.
function parseNextAuthHost(value: string): string | undefined {
  try {
    return new URL(value.startsWith("http") ? value : `https://${value}`).hostname;
  } catch {
    return undefined;
  }
}

// Mirrors next-auth/utils/detect-origin.js (v4): without NEXTAUTH_URL, the
// origin is derived from the request when `VERCEL ?? AUTH_TRUST_HOST` is
// truthy (VERCEL, when set at all, wins even if empty).
function trustsRequestHost(env: Record<string, string | undefined>): boolean {
  return Boolean(env.VERCEL ?? env.AUTH_TRUST_HOST);
}

/**
 * Problems with the values that key material is derived from (NEXTAUTH_SECRET
 * and GITHUB_PAT_ENCRYPTION_KEY): missing, a placeholder or shorter than
 * MIN_KEY_MATERIAL_LENGTH, the first one only. findStartupConfigProblems
 * starts with these; the dev server uses them on their own to skip the GitHub
 * token sweep rather than encrypt with a weak or placeholder value.
 */
export function findKeyMaterialProblems(env: Record<string, string | undefined>): string[] {
  const secret = env.NEXTAUTH_SECRET?.trim();
  if (!secret) {
    return ["NEXTAUTH_SECRET is not set (generate one with: openssl rand -hex 32)"];
  }
  if (PLACEHOLDER.test(secret)) {
    return [
      "NEXTAUTH_SECRET is still the placeholder from the example files (generate one with: openssl rand -hex 32)",
    ];
  }
  // A short secret is guessable, and it is not only the session signer: the
  // API token hash and the GitHub token key fall back to it when their own
  // variable is unset. The placeholder check runs first, so a short value that
  // still carries the example hint keeps its existing message.
  if (secret.length < MIN_KEY_MATERIAL_LENGTH) {
    return [
      `NEXTAUTH_SECRET is shorter than ${MIN_KEY_MATERIAL_LENGTH} characters (generate one with: openssl rand -hex 32)`,
    ];
  }
  // Optional: unset or empty falls back to NEXTAUTH_SECRET (lib/github-pat.ts).
  // A value that is set must be a real key, since it encrypts every stored
  // GitHub token.
  const patKey = env.GITHUB_PAT_ENCRYPTION_KEY;
  if (patKey) {
    if (PLACEHOLDER.test(patKey.trim())) {
      return [
        "GITHUB_PAT_ENCRYPTION_KEY is still a placeholder (generate one with: openssl rand -hex 32, or leave it unset to use NEXTAUTH_SECRET)",
      ];
    }
    if (patKey.trim().length < MIN_KEY_MATERIAL_LENGTH) {
      return [
        `GITHUB_PAT_ENCRYPTION_KEY is shorter than ${MIN_KEY_MATERIAL_LENGTH} characters (generate one with: openssl rand -hex 32, or leave it unset to use NEXTAUTH_SECRET)`,
      ];
    }
  }
  return [];
}

export function findStartupConfigProblems(env: Record<string, string | undefined>): string[] {
  const keyProblems = findKeyMaterialProblems(env);
  if (keyProblems.length > 0) return keyProblems;
  const rawUrl = env.NEXTAUTH_URL;
  if (!rawUrl?.trim()) {
    if (trustsRequestHost(env)) {
      return [];
    }
    return [`NEXTAUTH_URL is not set (${URL_EXAMPLE}; or set AUTH_TRUST_HOST=true)`];
  }
  if (parseNextAuthHost(rawUrl) === undefined) {
    return [`NEXTAUTH_URL is not a valid URL (${URL_EXAMPLE})`];
  }
  // NextAuth's startsWith("http") is case-sensitive, so "HTTPS://your-forge..."
  // would parse there as host "https"; the placeholder is still caught by
  // reading the scheme case-insensitively.
  const lowerScheme = rawUrl.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase());
  if (parseNextAuthHost(lowerScheme) === URL_PLACEHOLDER_HOST) {
    return [`NEXTAUTH_URL is still the placeholder from the example files (${URL_EXAMPLE})`];
  }
  return [];
}

export function assertStartupConfig(env: Record<string, string | undefined>): void {
  const problems = findStartupConfigProblems(env);
  if (problems.length > 0) {
    throw new Error(`Refusing to serve: ${problems.join("; ")}`);
  }
}
