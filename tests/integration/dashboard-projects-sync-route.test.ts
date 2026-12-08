import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/dashboard/projects/sync: the check step of the GitHub sync.
 *
 * The usageLog mock applies the `where` and `orderBy` it receives to a small
 * fixture, so the owner, live-entry and newest-first rules are exercised, not
 * just asserted. Every write function of the client is a spy that must stay
 * untouched. fetch is a stub that answers per URL, records every call and
 * counts the requests in flight. The timing cases run the real constants
 * (5 s per request, 60 s per step) in fake time.
 */

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/github-pat", () => ({ readGithubPat: vi.fn() }));

interface Row {
  id: string;
  userId: string;
  repoUrl: string | null;
  deletedAt: Date | null;
  createdAt: Date;
}

interface UserRow {
  id: string;
  githubPat: string | null;
  sessionsValidAfter: Date | null;
}

const rows: Row[] = [];
let userRow: UserRow | null = null;

function matches(r: Row, where: { userId: string; repoUrl: { not: null }; deletedAt: null }) {
  return (
    r.userId === where.userId &&
    (where.repoUrl.not === null ? r.repoUrl !== null : true) &&
    (where.deletedAt === null ? r.deletedAt === null : true)
  );
}

type OrderTerm = Record<string, "asc" | "desc">;

function compare(a: Row, b: Row, orderBy: OrderTerm | OrderTerm[] | undefined): number {
  const terms = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  for (const term of terms) {
    const [[field, dir]] = Object.entries(term);
    const av = (a as unknown as Record<string, Date | string>)[field];
    const bv = (b as unknown as Record<string, Date | string>)[field];
    const x = av instanceof Date ? av.getTime() : av;
    const y = bv instanceof Date ? bv.getTime() : bv;
    if (x === y) continue;
    const order = x < y ? -1 : 1;
    return dir === "desc" ? -order : order;
  }
  return 0;
}

vi.mock("@/lib/db", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => userRow),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
    usageLog: {
      findMany: vi.fn(async (args: { where: never; orderBy?: OrderTerm | OrderTerm[]; take?: number }) => {
        const list = rows.filter((r) => matches(r, args.where)).sort((a, b) => compare(a, b, args.orderBy));
        return args.take ? list.slice(0, args.take) : list;
      }),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      createMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      upsert: vi.fn(),
    },
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/db";
import { readGithubPat } from "@/lib/github-pat";
import { GITHUB_USER_TIMEOUT_MS } from "@/lib/github";
import { POST } from "@/app/api/dashboard/projects/sync/route";

const mGetSession = vi.mocked(getServerSession);
const mReadPat = vi.mocked(readGithubPat);

const STORED_TOKEN = "gho_storedtoken0123456789";
const USER_URL = "https://api.github.com/user";
const BUDGET_MS = 60_000;

function writeSpies() {
  const user = prisma.user as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const log = prisma.usageLog as unknown as Record<string, ReturnType<typeof vi.fn>>;
  return [
    user.update,
    user.updateMany,
    user.create,
    user.delete,
    log.update,
    log.updateMany,
    log.create,
    log.createMany,
    log.delete,
    log.deleteMany,
    log.upsert,
  ];
}

function expectNoWrites() {
  for (const spy of writeSpies()) expect(spy).not.toHaveBeenCalled();
}

function row(n: number, over: Partial<Row> = {}, repo = `repo-${n}`): Row {
  return {
    id: `e${n}`,
    userId: "user-1",
    repoUrl: `https://github.com/owner-${n}/${repo}`,
    deletedAt: null,
    // a higher n is newer
    createdAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000),
    ...over,
  };
}

function repoUrlOf(n: number): string {
  return `https://api.github.com/repos/owner-${n}/repo-${n}`;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function repoBody(owner: string, repo: string) {
  return { full_name: `${owner}/${repo}`, html_url: `https://github.com/${owner}/${repo}` };
}

interface Call {
  url: string;
  method: string | undefined;
  authorization: string | undefined;
  signal: AbortSignal | undefined;
}

type Answer = Response | Error | ((init: RequestInit) => Response | Error | Promise<Response | Error>);

let fetchSpy: ReturnType<typeof vi.spyOn>;
let calls: Call[];

/** Answers per URL; an unlisted URL fails the test by throwing. */
function stubFetch(answers: Record<string, Answer>) {
  calls = [];
  fetchSpy.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method, authorization: headers.Authorization, signal: init?.signal ?? undefined });
    const answer = answers[url];
    if (answer === undefined) throw new Error(`unexpected request to ${url}`);
    const value = typeof answer === "function" ? await answer(init ?? {}) : answer;
    if (value instanceof Error) throw value;
    return value;
  });
}

function lookupCalls(): Call[] {
  return calls.filter((c) => c.url !== USER_URL);
}

async function run() {
  const res = await POST();
  return { res, body: await res.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
  calls = [];
  userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: null };
  mGetSession.mockResolvedValue({ user: { id: "user-1", email: "a@test.com" }, authAt: 1_000 } as never);
  mReadPat.mockResolvedValue(STORED_TOKEN);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  fetchSpy.mockRestore();
  vi.useRealTimers();
});

describe("POST /api/dashboard/projects/sync: who may check", () => {
  it("401 without a session, no GitHub call, nothing written", async () => {
    mGetSession.mockResolvedValue(null);
    stubFetch({});
    const { res, body } = await run();
    expect(res.status).toBe(401);
    expect(body).toEqual({ ok: false, error: "Unauthorized" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prisma.usageLog.findMany).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("401 when the session has no user id", async () => {
    mGetSession.mockResolvedValue({ user: {} } as never);
    stubFetch({});
    const { res } = await run();
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("401 when the user row is gone", async () => {
    userRow = null;
    stubFetch({});
    const { res, body } = await run();
    expect(res.status).toBe(401);
    expect(body.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mReadPat).not.toHaveBeenCalled();
  });

  it("401 for a stale session (authAt before sessionsValidAfter): no token read, no GitHub call, nothing written", async () => {
    userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: new Date(5_000) };
    rows.push(row(1));
    stubFetch({});
    const { res, body } = await run();
    expect(res.status).toBe(401);
    expect(body).toEqual({ ok: false, error: "Unauthorized" });
    expect(mReadPat).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prisma.usageLog.findMany).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("401 for a session without a mint time once a cutoff exists", async () => {
    userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: new Date(5_000) };
    mGetSession.mockResolvedValue({ user: { id: "user-1" } } as never);
    stubFetch({});
    const { res } = await run();
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a session minted at or after the cutoff passes the stale check", async () => {
    userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: new Date(1_000) };
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    const { res, body } = await run();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, notFound: [], linkChanges: [], unchecked: [] });
  });

  it("400 github_not_connected without a readable stored token, no GitHub call, nothing written", async () => {
    mReadPat.mockResolvedValue(null);
    rows.push(row(1));
    stubFetch({});
    const { res, body } = await run();
    expect(res.status).toBe(400);
    expect(body).toEqual({ ok: false, error: "github_not_connected" });
    expect(mReadPat).toHaveBeenCalledWith(expect.objectContaining({ id: "user-1", githubPat: "stored-cipher" }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expectNoWrites();
  });
});

describe("POST /api/dashboard/projects/sync: the token check comes first", () => {
  it.each([401, 403, 404])("GET /user answering %i: token rejected, no repository lookup, nothing written", async (status) => {
    rows.push(row(1), row(2));
    stubFetch({ [USER_URL]: json(status, { message: "nope" }) });
    const { res, body } = await run();
    expect(res.status).toBe(403);
    expect(body).toEqual({ ok: false, error: "github_token_rejected" });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].authorization).toBe(`Bearer ${STORED_TOKEN}`);
    expectNoWrites();
  });

  it.each([500, 503, 429, 302])("GET /user answering %i: GitHub unreachable, no repository lookup", async (status) => {
    rows.push(row(1));
    stubFetch({ [USER_URL]: json(status, {}) });
    const { res, body } = await run();
    expect(res.status).toBe(503);
    expect(body).toEqual({ ok: false, error: "github_unreachable" });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
  });

  it("GET /user failing with a network error: GitHub unreachable, no repository lookup", async () => {
    rows.push(row(1));
    stubFetch({ [USER_URL]: new TypeError("fetch failed") });
    const { res, body } = await run();
    expect(res.status).toBe(503);
    expect(body).toEqual({ ok: false, error: "github_unreachable" });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
  });

  it("GET /user failing with a TimeoutError: GitHub unreachable", async () => {
    rows.push(row(1));
    stubFetch({ [USER_URL]: new DOMException("timed out", "TimeoutError") });
    const { res, body } = await run();
    expect(res.status).toBe(503);
    expect(body.error).toBe("github_unreachable");
  });

  it("the token never appears in an answer", async () => {
    rows.push(row(1));
    stubFetch({ [USER_URL]: json(401, { message: STORED_TOKEN }) });
    const rejected = JSON.stringify((await run()).body);
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [repoUrlOf(1)]: json(200, repoBody("owner-1", "repo-1")) });
    const ok = JSON.stringify((await run()).body);
    expect(rejected).not.toContain(STORED_TOKEN);
    expect(ok).not.toContain(STORED_TOKEN);
  });
});

describe("POST /api/dashboard/projects/sync: sorting the entries", () => {
  it("looks each parsable entry up once with GET and the stored token and sorts the answers", async () => {
    // e1 same name, e2 case-only difference, e3 gone, e4 moved to another
    // owner and name (the final answer of a followed redirect, `redirected`
    // left false), e5 503, e6 TimeoutError, e7 not a github.com URL, e8 403,
    // e9 429, e10 AbortError, e11 200 without a full_name, e12 200 that is
    // not JSON, e13 a removed entry, e14 another user's entry.
    rows.push(
      row(1),
      row(2),
      row(3),
      row(4),
      row(5),
      row(6),
      row(7, { repoUrl: "https://gitlab.com/owner-7/repo-7" }),
      row(8),
      row(9),
      row(10),
      row(11),
      row(12),
      row(13, { deletedAt: new Date(1) }),
      row(14, { userId: "user-2" }),
    );
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(1)]: json(200, repoBody("owner-1", "repo-1")),
      [repoUrlOf(2)]: json(200, repoBody("OWNER-2", "Repo-2")),
      [repoUrlOf(3)]: json(404, { message: "Not Found" }),
      [repoUrlOf(4)]: json(200, repoBody("new-owner", "new-name")),
      // a non-200 answer is judged by its status, whatever its body says
      [repoUrlOf(5)]: json(503, repoBody("moved-5", "repo-5")),
      [repoUrlOf(6)]: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      [repoUrlOf(8)]: json(403, repoBody("moved-8", "repo-8")),
      [repoUrlOf(9)]: json(429, repoBody("moved-9", "repo-9")),
      [repoUrlOf(10)]: new DOMException("aborted", "AbortError"),
      [repoUrlOf(11)]: json(200, { html_url: "https://github.com/owner-11/repo-11" }),
      [repoUrlOf(12)]: new Response("<html>not json</html>", { status: 200 }),
    });

    const { res, body } = await run();

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(body.ok).toBe(true);
    expect(body.notFound).toEqual([{ id: "e3", projectName: "repo-3" }]);
    expect(body.linkChanges).toEqual([
      { id: "e4", projectName: "repo-4", oldFullName: "owner-4/repo-4", newFullName: "new-owner/new-name" },
    ]);
    // newest first: e12, e11, e10, e9, e8, e7, e6, e5
    expect(body.unchecked.map((e: { id: string }) => e.id)).toEqual(["e12", "e11", "e10", "e9", "e8", "e7", "e6", "e5"]);
    expect(body.unchecked[0]).toEqual({ id: "e12", projectName: "repo-12" });
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);

    // GET /user first, then one lookup per parsable live entry of the user
    expect(calls[0].url).toBe(USER_URL);
    expect(lookupCalls().map((c) => c.url).sort()).toEqual(
      [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12].map(repoUrlOf).sort(),
    );
    for (const call of calls) {
      expect(call.url.startsWith("https://api.github.com/")).toBe(true);
      expect(call.method).toBe("GET");
      expect(call.authorization).toBe(`Bearer ${STORED_TOKEN}`);
      expect(typeof call.signal?.aborted).toBe("boolean");
      expect(call.signal?.aborted).toBe(false);
    }
    expectNoWrites();
  });

  it("a 200 answer with an empty full_name could not be checked", async () => {
    rows.push(row(1));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(1)]: json(200, { full_name: "", html_url: "https://github.com/owner-1/repo-1" }),
    });
    const { res, body } = await run();
    expect(res.status).toBe(200);
    expect(body).toEqual({
      ok: true,
      notFound: [],
      linkChanges: [],
      unchecked: [{ id: "e1", projectName: "repo-1" }],
    });
  });

  it("a case-only difference in full_name is in no list", async () => {
    rows.push(row(1));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(1)]: json(200, repoBody("OWNER-1", "REPO-1")),
    });
    const { body } = await run();
    expect(body).toEqual({ ok: true, notFound: [], linkChanges: [], unchecked: [] });
  });

  it("a found entry whose lookup names only the owner or only the name differently is a link change", async () => {
    rows.push(row(1), row(2));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(1)]: json(200, repoBody("other-owner", "repo-1")),
      [repoUrlOf(2)]: json(200, repoBody("owner-2", "renamed")),
    });
    const { body } = await run();
    expect(body.linkChanges).toEqual([
      { id: "e2", projectName: "repo-2", oldFullName: "owner-2/repo-2", newFullName: "owner-2/renamed" },
      { id: "e1", projectName: "repo-1", oldFullName: "owner-1/repo-1", newFullName: "other-owner/repo-1" },
    ]);
  });

  it("a user without live entries gets three empty lists and only the token check", async () => {
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    const { res, body } = await run();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, notFound: [], linkChanges: [], unchecked: [] });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
  });

  it("reads the live entries of the caller newest first, without a row limit", async () => {
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    await run();
    const args = vi.mocked(prisma.usageLog.findMany).mock.calls[0][0] as unknown as {
      where: unknown;
      orderBy: unknown;
      take?: number;
    };
    expect(args.where).toEqual({ userId: "user-1", repoUrl: { not: null }, deletedAt: null });
    expect(args.take).toBeUndefined();
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
  });
});

describe("POST /api/dashboard/projects/sync: at most 100 lookups", () => {
  it("102 live entries with the third newest unparsable: 100 lookups, the unparsable and the oldest unchecked", async () => {
    // inserted in a scrambled order so only the sort decides who is newest
    const order = Array.from({ length: 102 }, (_, i) => i + 1);
    order.sort((a, b) => ((a * 37) % 102) - ((b * 37) % 102));
    for (const n of order) {
      rows.push(n === 100 ? row(n, { repoUrl: "https://example.com/not/a/repo/url" }) : row(n));
    }
    const answers: Record<string, Answer> = { [USER_URL]: json(200, { id: 1 }) };
    for (let n = 1; n <= 102; n++) {
      answers[repoUrlOf(n)] = json(200, repoBody(`owner-${n}`, `repo-${n}`));
    }
    stubFetch(answers);

    const { res, body } = await run();

    expect(res.status).toBe(200);
    // e102 and e101 are the newest, e100 is the third newest (unparsable), e1 the oldest
    const looked = lookupCalls().map((c) => c.url);
    expect(looked).toHaveLength(100);
    const expected = new Set<string>();
    for (let n = 2; n <= 102; n++) if (n !== 100) expected.add(repoUrlOf(n));
    expect(new Set(looked)).toEqual(expected);
    expect(calls).toHaveLength(101); // GET /user is not one of the 100
    expect(body.notFound).toEqual([]);
    expect(body.linkChanges).toEqual([]);
    expect(body.unchecked).toEqual([
      { id: "e100", projectName: "url" },
      { id: "e1", projectName: "repo-1" },
    ]);
    expectNoWrites();
  });

  it("exactly 100 parsable entries are all looked up, none unchecked", async () => {
    const answers: Record<string, Answer> = { [USER_URL]: json(200, { id: 1 }) };
    for (let n = 1; n <= 100; n++) {
      rows.push(row(n));
      answers[repoUrlOf(n)] = json(200, repoBody(`owner-${n}`, `repo-${n}`));
    }
    stubFetch(answers);
    const { body } = await run();
    expect(lookupCalls()).toHaveLength(100);
    expect(body.unchecked).toEqual([]);
  });
});

/** A stub that counts the requests in flight; `answerAfterMs` of fake time. */
function slowFetch(answerAfterMs: number, answerFor: (url: string) => Response) {
  const state = { inFlight: 0, maxInFlight: 0, started: 0, aborted: 0 };
  calls = [];
  fetchSpy.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method, authorization: headers.Authorization, signal: init?.signal ?? undefined });
    state.started += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    return new Promise<Response>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        state.inFlight -= 1;
        resolve(answerFor(url));
      }, answerAfterMs);
      init?.signal?.addEventListener("abort", () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        state.inFlight -= 1;
        state.aborted += 1;
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  });
  return state;
}

describe("POST /api/dashboard/projects/sync: 5 in flight and a 60 second budget", () => {
  it("pins the real constants the timing cases run with", () => {
    expect(GITHUB_USER_TIMEOUT_MS).toBe(5_000);
  });

  it("100 live entries, every answer after 4.5 s: never more than 5 in flight, answers at 60 s with 60 sorted and 40 unchecked", async () => {
    vi.useFakeTimers();
    for (let n = 1; n <= 100; n++) rows.push(row(n));
    // The k-th newest entry (k = 0 is e100) answers 404 when k is even and
    // "found, unchanged" when k is odd.
    const state = slowFetch(4_500, (url) => {
      if (url === USER_URL) return json(200, { id: 1 });
      const n = Number(url.split("/").pop()!.replace("repo-", ""));
      return (100 - n) % 2 === 0 ? json(404, {}) : json(200, repoBody(`owner-${n}`, `repo-${n}`));
    });

    let settled = false;
    const pending = POST().then(async (res) => {
      settled = true;
      return { res, body: await res.json() };
    });

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { res, body } = await pending;

    expect(settled).toBe(true);
    expect(res.status).toBe(200);
    expect(state.maxInFlight).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
    // GET /user plus 12 rounds of 5 answered; the 13th round was aborted
    expect(state.started).toBe(1 + 65);
    expect(state.aborted).toBe(5);
    const expectedNotFound = [];
    for (let k = 0; k < 60; k += 2) expectedNotFound.push({ id: `e${100 - k}`, projectName: `repo-${100 - k}` });
    expect(body.notFound).toEqual(expectedNotFound);
    expect(body.linkChanges).toEqual([]);
    expect(body.unchecked).toHaveLength(40);
    expect(body.unchecked.map((e: { id: string }) => e.id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `e${40 - i}`),
    );
    expectNoWrites();
  });

  it("a hanging lookup is aborted at 5 s and the step answers before 60 s", async () => {
    vi.useFakeTimers();
    rows.push(row(1), row(2), row(3));
    let hangingSignal: AbortSignal | undefined;
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(3)]: json(404, {}),
      [repoUrlOf(2)]: (init) =>
        new Promise<Response>((_resolve, reject) => {
          hangingSignal = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      [repoUrlOf(1)]: json(404, {}),
    });

    let settled = false;
    const pending = POST().then(async (res) => {
      settled = true;
      return { res, body: await res.json() };
    });

    await vi.advanceTimersByTimeAsync(GITHUB_USER_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(hangingSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { res, body } = await pending;

    expect(hangingSignal?.aborted).toBe(true);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(res.status).toBe(200);
    expect(body.notFound).toEqual([
      { id: "e3", projectName: "repo-3" },
      { id: "e1", projectName: "repo-1" },
    ]);
    expect(body.unchecked).toEqual([{ id: "e2", projectName: "repo-2" }]);
    expectNoWrites();
  });

  it("a lookup whose fetch ignores its signal still ends at 5 s as unchecked", async () => {
    vi.useFakeTimers();
    rows.push(row(1), row(2));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(2)]: () => new Promise<Response>(() => {}),
      [repoUrlOf(1)]: json(404, {}),
    });
    const pending = POST().then(async (res) => ({ res, body: await res.json() }));
    await vi.advanceTimersByTimeAsync(GITHUB_USER_TIMEOUT_MS);
    const { res, body } = await pending;
    expect(res.status).toBe(200);
    expect(body.notFound).toEqual([{ id: "e1", projectName: "repo-1" }]);
    expect(body.unchecked).toEqual([{ id: "e2", projectName: "repo-2" }]);
  });

  it("a hanging GET /user is aborted at 5 s: GitHub unreachable, no lookup", async () => {
    vi.useFakeTimers();
    rows.push(row(1));
    let userSignal: AbortSignal | undefined;
    stubFetch({
      [USER_URL]: (init) =>
        new Promise<Response>((_resolve, reject) => {
          userSignal = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    const pending = POST().then(async (res) => ({ res, body: await res.json() }));
    await vi.advanceTimersByTimeAsync(GITHUB_USER_TIMEOUT_MS - 1);
    expect(userSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { res, body } = await pending;
    expect(userSignal?.aborted).toBe(true);
    expect(res.status).toBe(503);
    expect(body.error).toBe("github_unreachable");
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
  });
});

describe("POST /api/dashboard/projects/sync: no timer is left behind", () => {
  it("a normal answer leaves no timer running", async () => {
    vi.useFakeTimers();
    rows.push(row(1), row(2));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [repoUrlOf(1)]: json(404, {}),
      [repoUrlOf(2)]: json(200, repoBody("owner-2", "repo-2")),
    });
    const { res } = await run();
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a rejected token leaves no timer running", async () => {
    vi.useFakeTimers();
    rows.push(row(1));
    stubFetch({ [USER_URL]: json(403, {}) });
    const { res } = await run();
    expect(res.status).toBe(403);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an unreachable GitHub leaves no timer running", async () => {
    vi.useFakeTimers();
    stubFetch({ [USER_URL]: new TypeError("fetch failed") });
    const { res } = await run();
    expect(res.status).toBe(503);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** The generic sentence and reference id of `internalErrorDetails`. */
const GENERIC = /^An internal error occurred\. Reference: [0-9a-f]{8}$/;

describe("POST /api/dashboard/projects/sync: a failed read answers 500", () => {
  it("a rejecting user read answers the route's 500 shape without its error text, no step, no GitHub call, nothing written", async () => {
    vi.useFakeTimers();
    rows.push(row(1));
    stubFetch({});
    vi.mocked(prisma.user.findUnique).mockRejectedValueOnce(new Error(`database down ${STORED_TOKEN}`));
    const { res, body } = await run();
    expect(res.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("Failed to check the sync");
    expect(body.details).toMatch(GENERIC);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prisma.usageLog.findMany).not.toHaveBeenCalled();
    expectNoWrites();
    // no step was started, so there is no timer to end either
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a rejecting entry read answers the route's 500 shape without its error text, no write, the step ended", async () => {
    vi.useFakeTimers();
    rows.push(row(1), row(2));
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    vi.mocked(prisma.usageLog.findMany).mockRejectedValueOnce(new Error(`database down ${STORED_TOKEN}`));
    const { res, body } = await run();
    expect(res.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("Failed to check the sync");
    expect(body.details).toMatch(GENERIC);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
    // the token check happened, no lookup was asked for, nothing was written
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
    // step.end() ran: the 60 second budget timer is gone
    expect(vi.getTimerCount()).toBe(0);
  });
});
