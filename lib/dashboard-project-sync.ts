import { GITHUB_USER_TIMEOUT_MS } from "@/lib/github";

/**
 * GitHub side of the dashboard project sync: the token check, the repository
 * lookup, the parser for an entry's link and the pool that runs the lookups of
 * one sync step.
 *
 * Every GitHub request here is a GET to api.github.com. Each one is bounded by
 * GITHUB_USER_TIMEOUT_MS and the whole step by SYNC_BUDGET_MS, both timed with
 * `setTimeout` and an AbortController rather than `AbortSignal.timeout`, so
 * fake timers drive them in tests. A request that does not end by itself when
 * its signal fires is still cut off, because the signal is raced.
 */

/** Requests in flight at once within one sync step. */
export const SYNC_CONCURRENCY = 5;

/** Total time of one sync step, counted from the start of its token check. */
export const SYNC_BUDGET_MS = 60_000;

/** Repository lookups of one check; the token check is not one of them. */
export const SYNC_MAX_LOOKUPS = 100;

const GITHUB_API = "https://api.github.com";

export interface SyncStep {
  /** Fires when the budget of the step is used up. */
  readonly budget: AbortSignal;
  /** Stops the budget timer; call it when the step has answered. */
  end(): void;
}

/** Starts the budget of a sync step. The caller ends it in a `finally`. */
export function startSyncStep(): SyncStep {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SYNC_BUDGET_MS);
  return {
    budget: controller.signal,
    end: () => clearTimeout(timer),
  };
}

/**
 * Releases the connection of a response whose body is not read. Callers decide
 * their verdict from the status first and do not wait for this: a body whose
 * cancel never settles must not change the verdict.
 */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The answer is already judged; a body that cannot be cancelled is not an error.
  }
}

function abortError(): Error {
  return new DOMException("The request was aborted", "AbortError");
}

/**
 * One bounded GET. Resolves with what `read` makes of the response, rejects
 * when the request fails, runs over GITHUB_USER_TIMEOUT_MS or the budget ends.
 * `read` runs inside the bound, so a body that never arrives is cut off too.
 */
async function boundedGet<T>(
  url: string,
  token: string,
  step: SyncStep,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  if (step.budget.aborted) throw abortError();

  const controller = new AbortController();
  const stop = () => controller.abort();
  step.budget.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, GITHUB_USER_TIMEOUT_MS);

  const cutOff = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });

  try {
    const exchange = (async () => {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
        },
        signal: controller.signal,
      });
      return read(response);
    })();
    return await Promise.race([exchange, cutOff]);
  } finally {
    clearTimeout(timer);
    step.budget.removeEventListener("abort", stop);
  }
}

export type TokenCheck = "ok" | "rejected" | "unreachable";

/**
 * `GET /user` with the stored token. Classified like fetchGitHubUser: 401, 403
 * and 404 mean GitHub rejected the token; any other non-OK answer, a network
 * error or a timeout means GitHub could not be asked.
 */
export async function checkGithubToken(token: string, step: SyncStep): Promise<TokenCheck> {
  try {
    return await boundedGet(`${GITHUB_API}/user`, token, step, async (response) => {
      void discardBody(response);
      if (response.status === 401 || response.status === 403 || response.status === 404) return "rejected";
      return response.ok ? "ok" : "unreachable";
    });
  } catch {
    return "unreachable";
  }
}

export type RepoLookup =
  | { kind: "found"; fullName: string; htmlUrl: string | null }
  | { kind: "not_found" }
  /** 403, 429, 5xx, another status, a body that cannot be read, a timeout or a network error. */
  | { kind: "unchecked" };

/**
 * `GET /repos/{owner}/{repo}`. A redirect that fetch followed is judged by its
 * final answer only: 404 is not found, 200 is found under the `full_name` of
 * the body, everything else could not be checked.
 */
export async function lookupRepository(
  owner: string,
  repo: string,
  token: string,
  step: SyncStep,
): Promise<RepoLookup> {
  const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  try {
    return await boundedGet<RepoLookup>(url, token, step, async (response) => {
      if (response.status !== 200) {
        void discardBody(response);
        return response.status === 404 ? { kind: "not_found" } : { kind: "unchecked" };
      }
      const body = (await response.json()) as { full_name?: unknown; html_url?: unknown } | null;
      if (!body || typeof body.full_name !== "string" || body.full_name === "") return { kind: "unchecked" };
      return {
        kind: "found",
        fullName: body.full_name,
        htmlUrl: typeof body.html_url === "string" ? body.html_url : null,
      };
    });
  } catch {
    return { kind: "unchecked" };
  }
}

export interface RepoRef {
  owner: string;
  repo: string;
}

const NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Owner and repository name of an entry: the two path segments of an
 * `https://github.com/<owner>/<repo>` link (a trailing slash and a `.git`
 * suffix are tolerated). Any other host, scheme, port, credentials, query,
 * fragment or number of segments is not a repository link, and neither is a
 * segment outside GitHub's name alphabet.
 */
export function parseRepoUrl(repoUrl: string | null | undefined): RepoRef | null {
  if (!repoUrl) return null;
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
  if (url.port || url.username || url.password || url.search || url.hash) return null;

  const segments = url.pathname.replace(/\/$/, "").split("/").slice(1);
  if (segments.length !== 2) return null;
  const [owner, rawRepo] = segments;
  const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
  for (const part of [owner, repo]) {
    if (!NAME.test(part) || part === "." || part === "..") return null;
  }
  return { owner, repo };
}

/** `owner/repo` of a parsed link, as stored. */
export function fullNameOf(ref: RepoRef): string {
  return `${ref.owner}/${ref.repo}`;
}

/** Full names are equal when they differ at most in letter case. */
export function sameFullName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The project name of an entry: the last segment of its link, as the card lists it. */
export function projectNameOf(repoUrl: string | null | undefined): string {
  return repoUrl?.split("/").pop() ?? "";
}

/** Marks an item the pool did not start because the budget was over. */
export const NOT_RUN = Symbol("not-run");

/**
 * Runs `worker` for the indexes 0..count-1 with at most SYNC_CONCURRENCY in
 * flight, in index order. Once the budget of the step is over no further index
 * starts; those slots stay NOT_RUN. A worker that is running when the budget
 * ends is expected to end itself (boundedGet does).
 */
export async function runPool<R>(
  count: number,
  step: SyncStep,
  worker: (index: number) => Promise<R>,
): Promise<Array<R | typeof NOT_RUN>> {
  const results: Array<R | typeof NOT_RUN> = new Array(count).fill(NOT_RUN);
  let next = 0;

  const lane = async () => {
    while (next < count && !step.budget.aborted) {
      const index = next++;
      results[index] = await worker(index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, count) }, lane));
  return results;
}

export interface CheckEntry {
  id: string;
  repoUrl: string | null;
}

export interface SyncCheckResult {
  notFound: Array<{ id: string; projectName: string }>;
  linkChanges: Array<{ id: string; projectName: string; oldFullName: string; newFullName: string }>;
  unchecked: Array<{ id: string; projectName: string }>;
}

/**
 * Looks up the entries (newest first) and sorts them. At most SYNC_MAX_LOOKUPS
 * lookups are made, for the first parsable entries; an entry that is not a
 * repository link, one past the cap and one the budget did not reach go to
 * `unchecked` without a lookup. Writes nothing.
 */
export async function checkEntries(
  entries: CheckEntry[],
  token: string,
  step: SyncStep,
): Promise<SyncCheckResult> {
  const refs = entries.map((entry) => parseRepoUrl(entry.repoUrl));
  const toLookUp: number[] = [];
  refs.forEach((ref, i) => {
    if (ref && toLookUp.length < SYNC_MAX_LOOKUPS) toLookUp.push(i);
  });

  const lookups = await runPool(toLookUp.length, step, (k) => {
    const ref = refs[toLookUp[k]]!;
    return lookupRepository(ref.owner, ref.repo, token, step);
  });
  const resultOf = new Map<number, RepoLookup>();
  toLookUp.forEach((entryIndex, k) => {
    const lookup = lookups[k];
    if (lookup !== NOT_RUN) resultOf.set(entryIndex, lookup);
  });

  const out: SyncCheckResult = { notFound: [], linkChanges: [], unchecked: [] };
  entries.forEach((entry, i) => {
    const summary = { id: entry.id, projectName: projectNameOf(entry.repoUrl) };
    const lookup = resultOf.get(i);
    if (!lookup || lookup.kind === "unchecked") {
      out.unchecked.push(summary);
    } else if (lookup.kind === "not_found") {
      out.notFound.push(summary);
    } else {
      const oldFullName = fullNameOf(refs[i]!);
      if (!sameFullName(oldFullName, lookup.fullName)) {
        out.linkChanges.push({ ...summary, oldFullName, newFullName: lookup.fullName });
      }
    }
  });
  return out;
}
