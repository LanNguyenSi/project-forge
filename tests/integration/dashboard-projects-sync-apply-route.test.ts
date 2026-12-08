import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/dashboard/projects/sync/apply: the confirmed step of the GitHub sync.
 *
 * The usageLog mock applies the `where` of every read and conditional write it
 * receives to a small fixture, so the owner, live-entry and "still not removed"
 * rules are exercised, not just asserted. Every other write function of the
 * client is a spy that must stay untouched (no hard delete, no create). fetch
 * is a stub that answers per URL, records every call and counts the requests
 * in flight. The timing cases run the real constants (5 s per request, 60 s
 * per step) in fake time.
 */

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/github-pat", () => ({ readGithubPat: vi.fn() }));

interface Row {
  id: string;
  userId: string;
  repoUrl: string | null;
  deletedAt: Date | null;
}

interface UserRow {
  id: string;
  githubPat: string | null;
  sessionsValidAfter: Date | null;
}

const rows: Row[] = [];
let userRow: UserRow | null = null;

interface Where {
  id?: string | { in: string[] };
  userId?: string;
  deletedAt?: null;
}

function matches(r: Row, where: Where): boolean {
  if (where.userId !== undefined && r.userId !== where.userId) return false;
  if (typeof where.id === "string" && r.id !== where.id) return false;
  if (where.id && typeof where.id === "object" && !where.id.in.includes(r.id)) return false;
  if (where.deletedAt === null && r.deletedAt !== null) return false;
  return true;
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
      findMany: vi.fn(async (args: { where: Where }) => rows.filter((r) => matches(r, args.where)).map((r) => ({ ...r }))),
      updateMany: vi.fn(async (args: { where: Where; data: { deletedAt?: Date; repoUrl?: string } }) => {
        const hit = rows.filter((r) => matches(r, args.where));
        for (const r of hit) Object.assign(r, args.data);
        return { count: hit.length };
      }),
      count: vi.fn(),
      update: vi.fn(),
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
import { POST } from "@/app/api/dashboard/projects/sync/apply/route";

const mGetSession = vi.mocked(getServerSession);
const mReadPat = vi.mocked(readGithubPat);

const STORED_TOKEN = "gho_storedtoken0123456789";
const USER_URL = "https://api.github.com/user";
const BUDGET_MS = 60_000;

function otherWrites() {
  const user = prisma.user as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const log = prisma.usageLog as unknown as Record<string, ReturnType<typeof vi.fn>>;
  return [
    user.update,
    user.updateMany,
    user.create,
    user.delete,
    log.update,
    log.create,
    log.createMany,
    log.delete,
    log.deleteMany,
    log.upsert,
  ];
}

function updateMany() {
  return prisma.usageLog.updateMany as unknown as ReturnType<typeof vi.fn>;
}

function findMany() {
  return prisma.usageLog.findMany as unknown as ReturnType<typeof vi.fn>;
}

/** Nothing may be written, and nothing but updateMany exists as a way to write. */
function expectNoWrites() {
  expect(updateMany()).not.toHaveBeenCalled();
  for (const spy of otherWrites()) expect(spy).not.toHaveBeenCalled();
}

function expectNoHardDelete() {
  for (const spy of otherWrites()) expect(spy).not.toHaveBeenCalled();
}

/** Lower case letter of an id: "A" -> "a". */
function slug(id: string): string {
  return id.toLowerCase();
}

function own(id: string, over: Partial<Row> = {}): Row {
  return {
    id,
    userId: "user-1",
    repoUrl: `https://github.com/owner-${slug(id)}/repo-${slug(id)}`,
    deletedAt: null,
    ...over,
  };
}

function apiUrlOf(id: string): string {
  return `https://api.github.com/repos/owner-${slug(id)}/repo-${slug(id)}`;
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

/** The lookup answer of an entry that still has the name it was stored under. */
function same(id: string) {
  return json(200, repoBody(`owner-${slug(id)}`, `repo-${slug(id)}`));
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

function request(body: unknown): Request {
  return new Request("http://localhost/api/dashboard/projects/sync/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function run(body: unknown) {
  const res = await POST(request(body));
  return { res, body: await res.json() };
}

function rowOf(id: string): Row {
  return rows.find((r) => r.id === id)!;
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

describe("POST /api/dashboard/projects/sync/apply: who may apply", () => {
  it("401 without a session, no GitHub call, nothing read or written", async () => {
    mGetSession.mockResolvedValue(null);
    rows.push(own("A"));
    stubFetch({});
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(401);
    expect(body).toEqual({ ok: false, error: "Unauthorized" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(findMany()).not.toHaveBeenCalled();
    expectNoWrites();
    expect(rowOf("A").deletedAt).toBeNull();
  });

  it("401 for a session without a user id", async () => {
    mGetSession.mockResolvedValue({ user: {} } as never);
    stubFetch({});
    const { res } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("401 when the user row is gone", async () => {
    userRow = null;
    stubFetch({});
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(401);
    expect(body.ok).toBe(false);
    expect(mReadPat).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("no session wins over an invalid body", async () => {
    mGetSession.mockResolvedValue(null);
    stubFetch({});
    const { res, body } = await run("not json");
    expect(res.status).toBe(401);
    expect(body.error).toBe("Unauthorized");
  });

  it("401 for a stale session: no token read, no GitHub call, nothing read or written", async () => {
    userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: new Date(5_000) };
    rows.push(own("A"));
    stubFetch({});
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(401);
    expect(body).toEqual({ ok: false, error: "Unauthorized" });
    expect(mReadPat).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(findMany()).not.toHaveBeenCalled();
    expectNoWrites();
    expect(rowOf("A").deletedAt).toBeNull();
  });

  it("401 for a session without a mint time once a cutoff exists", async () => {
    userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: new Date(5_000) };
    mGetSession.mockResolvedValue({ user: { id: "user-1" } } as never);
    stubFetch({});
    const { res } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a session minted at or after the cutoff passes the stale check", async () => {
    userRow = { id: "user-1", githubPat: "stored-cipher", sessionsValidAfter: new Date(1_000) };
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    const { res, body } = await run({ remove: [], relink: [] });
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, results: [] });
  });

  it("400 github_not_connected without a readable stored token: no GitHub call, nothing written", async () => {
    mReadPat.mockResolvedValue(null);
    rows.push(own("A"));
    stubFetch({});
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(400);
    expect(body).toEqual({ ok: false, error: "github_not_connected" });
    expect(mReadPat).toHaveBeenCalledWith(expect.objectContaining({ id: "user-1", githubPat: "stored-cipher" }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expectNoWrites();
    expect(rowOf("A").deletedAt).toBeNull();
  });
});

describe("POST /api/dashboard/projects/sync/apply: the token check comes first", () => {
  it.each([401, 403, 404])(
    "GET /user answering %i: token rejected, no repository lookup, nothing written",
    async (status) => {
      rows.push(own("A"), own("B"));
      stubFetch({ [USER_URL]: json(status, { message: "nope" }) });
      const { res, body } = await run({ remove: ["A"], relink: ["B"] });
      expect(res.status).toBe(403);
      expect(body).toEqual({ ok: false, error: "github_token_rejected" });
      expect(calls.map((c) => c.url)).toEqual([USER_URL]);
      expect(calls[0].method).toBe("GET");
      expect(calls[0].authorization).toBe(`Bearer ${STORED_TOKEN}`);
      expectNoWrites();
      expect(rows.every((r) => r.deletedAt === null)).toBe(true);
    },
  );

  it.each([500, 503, 429, 302])("GET /user answering %i: GitHub unreachable, no repository lookup", async (status) => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(status, {}) });
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(503);
    expect(body).toEqual({ ok: false, error: "github_unreachable" });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
  });

  it("GET /user failing with a network error: GitHub unreachable, no repository lookup, nothing written", async () => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: new TypeError("fetch failed") });
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(503);
    expect(body).toEqual({ ok: false, error: "github_unreachable" });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
    expect(rowOf("A").deletedAt).toBeNull();
  });

  it("the token never appears in an answer", async () => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(401, { message: STORED_TOKEN }) });
    const rejected = JSON.stringify((await run({ remove: ["A"], relink: [] })).body);
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}) });
    const ok = JSON.stringify((await run({ remove: ["A"], relink: [] })).body);
    expect(rejected).not.toContain(STORED_TOKEN);
    expect(ok).not.toContain(STORED_TOKEN);
  });
});

describe("POST /api/dashboard/projects/sync/apply: the body", () => {
  const bad: Array<[string, unknown]> = [
    ["not JSON", "{nope"],
    ["empty", ""],
    ["null", "null"],
    ["an array", [["A"], []]],
    ["a string", "\"A\""],
    ["no remove field", { relink: [] }],
    ["no relink field", { remove: [] }],
    ["remove not an array", { remove: "A", relink: [] }],
    ["relink not an array", { remove: [], relink: { 0: "A" } }],
    ["a number in remove", { remove: [1], relink: [] }],
    ["null in relink", { remove: [], relink: [null] }],
    ["an object in remove", { remove: [{ id: "A" }], relink: [] }],
    ["an id in both lists", { remove: ["A", "B"], relink: ["C", "A"] }],
    ["101 ids in total", { remove: Array.from({ length: 60 }, (_, i) => `r${i}`), relink: Array.from({ length: 41 }, (_, i) => `l${i}`) }],
    ["101 ids in one list", { remove: Array.from({ length: 101 }, (_, i) => `r${i}`), relink: [] }],
  ];

  it.each(bad)("%s: 400 invalid_body, no GitHub call, nothing read or written", async (_label, payload) => {
    rows.push(own("A"), own("B"), own("C"));
    stubFetch({});
    const { res, body } = await run(payload);
    expect(res.status).toBe(400);
    expect(body).toEqual({ ok: false, error: "invalid_body" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(findMany()).not.toHaveBeenCalled();
    expectNoWrites();
    expect(rows.every((r) => r.deletedAt === null)).toBe(true);
  });

  it("an oversized body is invalid, not read to the end", async () => {
    stubFetch({});
    const { res, body } = await run({ remove: ["A".repeat(200_000)], relink: [] });
    expect(res.status).toBe(400);
    expect(body).toEqual({ ok: false, error: "invalid_body" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("exactly 100 ids in total is accepted", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `x${i}`);
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    const { res, body } = await run({ remove: ids.slice(0, 50), relink: ids.slice(50) });
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, results: [] });
  });

  it("empty lists are accepted: only the token check is made", async () => {
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    const { res, body } = await run({ remove: [], relink: [] });
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, results: [] });
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
  });

  it("an id twice in one list is handled once", async () => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}) });
    const { body } = await run({ remove: ["A", "A"], relink: [] });
    expect(body.results).toEqual([{ id: "A", status: "removed" }]);
    expect(lookupCalls()).toHaveLength(1);
    expect(updateMany()).toHaveBeenCalledTimes(1);
  });

  it("every other field of the body is ignored, no URL or name is taken from it", async () => {
    rows.push(own("D"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("D")]: json(200, repoBody("new-owner", "new-name")),
    });
    const { body } = await run({
      remove: [],
      relink: ["D"],
      repoUrl: "https://github.com/evil/evil",
      urls: { D: "https://github.com/evil/evil" },
      userId: "user-2",
      projectName: "evil",
    });
    expect(body.results).toEqual([
      { id: "D", status: "updated", repoUrl: "https://github.com/new-owner/new-name", projectName: "new-name" },
    ]);
    expect(rowOf("D").repoUrl).toBe("https://github.com/new-owner/new-name");
  });
});

describe("POST /api/dashboard/projects/sync/apply: one rule per list", () => {
  function fixture() {
    rows.push(
      own("A"),
      own("B"),
      own("C"),
      own("D"),
      own("E"),
      own("H", { repoUrl: "https://github.com/Owner-H/Repo-H" }),
      own("L"),
      own("M"),
      own("F", { userId: "user-2" }),
      own("G", { deletedAt: new Date(7) }),
    );
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("A")]: json(404, { message: "Not Found" }),
      [apiUrlOf("B")]: same("B"),
      [apiUrlOf("C")]: json(200, repoBody("moved-owner", "moved-repo")),
      [apiUrlOf("D")]: json(200, { full_name: "moved-d/renamed-d", html_url: "https://github.com/moved-d/renamed-d" }),
      [apiUrlOf("E")]: json(404, { message: "Not Found" }),
      // the same name as stored, only the case differs
      // the lookup url keeps the case of the stored link
      "https://api.github.com/repos/Owner-H/Repo-H": json(200, repoBody("OWNER-H", "REPO-H")),
      [apiUrlOf("L")]: json(503, {}),
      [apiUrlOf("M")]: json(429, {}),
    });
  }

  const BODY = {
    remove: ["A", "B", "C", "L", "F", "G", "U"],
    relink: ["D", "E", "H", "M"],
    // a URL in the body must not reach any row
    repoUrl: "https://github.com/evil/evil",
    urls: { D: "https://github.com/evil/evil" },
  };

  it("applies to each id only the rule of its list and reports every outcome", async () => {
    fixture();
    const before = rows.map((r) => ({ ...r }));

    const { res, body } = await run(BODY);

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    // body order: the removal list first, then the relink list; F, G and U have no row
    expect(body).toEqual({
      ok: true,
      results: [
        { id: "A", status: "removed" },
        { id: "B", status: "kept" },
        { id: "C", status: "kept" },
        { id: "L", status: "not_checked" },
        { id: "D", status: "updated", repoUrl: "https://github.com/moved-d/renamed-d", projectName: "renamed-d" },
        { id: "E", status: "kept" },
        { id: "H", status: "kept" },
        { id: "M", status: "not_checked" },
      ],
    });
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);

    // A: soft deleted, link kept
    expect(rowOf("A").deletedAt).toBeInstanceOf(Date);
    expect(rowOf("A").repoUrl).toBe(before.find((r) => r.id === "A")!.repoUrl);
    // D: the link of the lookup, not the one of the body; still live
    expect(rowOf("D").repoUrl).toBe("https://github.com/moved-d/renamed-d");
    expect(rowOf("D").deletedAt).toBeNull();
    // everything else is byte for byte what it was
    for (const id of ["B", "C", "E", "H", "L", "M", "F", "G"]) {
      expect(rowOf(id)).toEqual(before.find((r) => r.id === id));
    }

    // one lookup each for A, B, C, D, E, H, L, M and none for F, G and U
    expect(lookupCalls().map((c) => c.url).sort()).toEqual(
      [...["A", "B", "C", "D", "E", "L", "M"].map(apiUrlOf), "https://api.github.com/repos/Owner-H/Repo-H"].sort(),
    );
    // only GET, with the stored token and an abort signal
    expect(calls[0].url).toBe(USER_URL);
    for (const call of calls) {
      expect(call.url.startsWith("https://api.github.com/")).toBe(true);
      expect(call.method).toBe("GET");
      expect(call.authorization).toBe(`Bearer ${STORED_TOKEN}`);
      expect(typeof call.signal?.aborted).toBe("boolean");
      expect(call.signal?.aborted).toBe(false);
    }
    // exactly two writes, both conditional on id, owner and not removed
    expect(updateMany()).toHaveBeenCalledTimes(2);
    expect(updateMany()).toHaveBeenCalledWith({
      where: { id: "A", userId: "user-1", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(updateMany()).toHaveBeenCalledWith({
      where: { id: "D", userId: "user-1", deletedAt: null },
      data: { repoUrl: "https://github.com/moved-d/renamed-d" },
    });
    expectNoHardDelete();
  });

  it("reads the own live entries of the named ids once, before the first lookup", async () => {
    fixture();
    let readBeforeFirstLookup = false;
    const impl = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) !== USER_URL && !readBeforeFirstLookup) readBeforeFirstLookup = findMany().mock.calls.length === 1;
      return impl(input, init);
    });
    await run(BODY);
    expect(readBeforeFirstLookup).toBe(true);
    expect(findMany()).toHaveBeenCalledTimes(1);
    const args = findMany().mock.calls[0][0] as { where: { userId: string; id: { in: string[] }; deletedAt: null } };
    expect(args.where.userId).toBe("user-1");
    expect(args.where.deletedAt).toBeNull();
    expect([...args.where.id.in].sort()).toEqual(["A", "B", "C", "D", "E", "F", "G", "H", "L", "M", "U"]);
  });

  it("an id of the removal list is never relinked, even when its lookup names another repository", async () => {
    rows.push(own("C"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("C")]: json(200, repoBody("moved", "moved")) });
    const { body } = await run({ remove: ["C"], relink: [] });
    expect(body.results).toEqual([{ id: "C", status: "kept" }]);
    expect(rowOf("C").repoUrl).toBe("https://github.com/owner-c/repo-c");
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it("an id of the relink list is never removed, even when its lookup answers 404", async () => {
    rows.push(own("E"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("E")]: json(404, {}) });
    const { body } = await run({ remove: [], relink: ["E"] });
    expect(body.results).toEqual([{ id: "E", status: "kept" }]);
    expect(rowOf("E").deletedAt).toBeNull();
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it.each([403, 429, 500, 502, 503])("an entry answering %i is not checked in either list, unchanged", async (status) => {
    rows.push(own("A"), own("B"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("A")]: json(status, repoBody("moved", "moved")),
      [apiUrlOf("B")]: json(status, repoBody("moved", "moved")),
    });
    const { body } = await run({ remove: ["A"], relink: ["B"] });
    expect(body.results).toEqual([
      { id: "A", status: "not_checked" },
      { id: "B", status: "not_checked" },
    ]);
    expect(rows.every((r) => r.deletedAt === null && r.repoUrl!.includes("owner-"))).toBe(true);
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it.each([
    ["a network error", new TypeError("fetch failed")],
    ["a timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
    ["an abort", new DOMException("aborted", "AbortError")],
  ])("a lookup failing with %s is not checked", async (_label, error) => {
    rows.push(own("A"), own("B"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: error, [apiUrlOf("B")]: error });
    const { body } = await run({ remove: ["A"], relink: ["B"] });
    expect(body.results).toEqual([
      { id: "A", status: "not_checked" },
      { id: "B", status: "not_checked" },
    ]);
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it("a 200 answer that is not JSON or has no full_name is not checked", async () => {
    rows.push(own("A"), own("B"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("A")]: new Response("<html>not json</html>", { status: 200 }),
      [apiUrlOf("B")]: json(200, { html_url: "https://github.com/owner-b/repo-b" }),
    });
    const { body } = await run({ remove: ["A"], relink: ["B"] });
    expect(body.results).toEqual([
      { id: "A", status: "not_checked" },
      { id: "B", status: "not_checked" },
    ]);
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it("a live entry whose link is not a repository link is not checked and gets no lookup", async () => {
    rows.push(own("A", { repoUrl: "https://gitlab.com/a/b" }), own("B", { repoUrl: null }));
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    const { body } = await run({ remove: ["A"], relink: ["B"] });
    expect(body.results).toEqual([
      { id: "A", status: "not_checked" },
      { id: "B", status: "not_checked" },
    ]);
    expect(lookupCalls()).toHaveLength(0);
    expectNoWrites();
  });

  it("the same name or a case-only difference is kept without a write, whatever html_url holds", async () => {
    rows.push(own("A"), own("B", { repoUrl: "https://github.com/OWNER-B/Repo-B" }));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("A")]: json(200, { full_name: "owner-a/repo-a", html_url: null }),
      "https://api.github.com/repos/OWNER-B/Repo-B": json(200, { full_name: "owner-b/repo-b" }),
    });
    const { body } = await run({ remove: [], relink: ["A", "B"] });
    expect(body.results).toEqual([
      { id: "A", status: "kept" },
      { id: "B", status: "kept" },
    ]);
    expect(rowOf("B").repoUrl).toBe("https://github.com/OWNER-B/Repo-B");
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it("a relink whose name differs only in the owner or only in the repository is updated", async () => {
    rows.push(own("A"), own("B"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("A")]: json(200, repoBody("other-owner", "repo-a")),
      [apiUrlOf("B")]: json(200, repoBody("owner-b", "renamed")),
    });
    const { body } = await run({ remove: [], relink: ["A", "B"] });
    expect(body.results).toEqual([
      { id: "A", status: "updated", repoUrl: "https://github.com/other-owner/repo-a", projectName: "repo-a" },
      { id: "B", status: "updated", repoUrl: "https://github.com/owner-b/renamed", projectName: "renamed" },
    ]);
  });
});

describe("POST /api/dashboard/projects/sync/apply: the new link comes only from a sound html_url", () => {
  const cases: Array<[string, unknown]> = [
    ["missing", undefined],
    ["null", null],
    ["not a string", 42],
    ["not a URL", "moved/renamed"],
    ["another host", "https://gitlab.com/moved/renamed"],
    ["http", "http://github.com/moved/renamed"],
    ["more than two segments", "https://github.com/moved/renamed/tree/main"],
    ["a query", "https://github.com/moved/renamed?x=1"],
    ["credentials", "https://user:pw@github.com/moved/renamed"],
    ["a trailing slash", "https://github.com/moved/renamed/"],
    ["a .git suffix", "https://github.com/moved/renamed.git"],
    ["another owner than full_name", "https://github.com/someone-else/renamed"],
    ["another repository than full_name", "https://github.com/moved/another"],
    ["both differing from full_name", "https://github.com/evil/evil"],
  ];

  it.each(cases)("html_url %s: not checked, no write", async (_label, htmlUrl) => {
    rows.push(own("D"));
    const lookup: Record<string, unknown> = { full_name: "moved/renamed" };
    if (htmlUrl !== undefined) lookup.html_url = htmlUrl;
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("D")]: json(200, lookup) });
    const { res, body } = await run({ remove: [], relink: ["D"] });
    expect(res.status).toBe(200);
    expect(body.results).toEqual([{ id: "D", status: "not_checked" }]);
    expect(rowOf("D").repoUrl).toBe("https://github.com/owner-d/repo-d");
    expect(updateMany()).not.toHaveBeenCalled();
  });

  it("an html_url that agrees with full_name up to letter case is taken as given", async () => {
    rows.push(own("D"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("D")]: json(200, { full_name: "Moved/Renamed", html_url: "https://github.com/moved/renamed" }),
    });
    const { body } = await run({ remove: [], relink: ["D"] });
    expect(body.results).toEqual([
      { id: "D", status: "updated", repoUrl: "https://github.com/moved/renamed", projectName: "renamed" },
    ]);
  });

  it("a removal does not depend on html_url", async () => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}) });
    const { body } = await run({ remove: ["A"], relink: [] });
    expect(body.results).toEqual([{ id: "A", status: "removed" }]);
  });
});

describe("POST /api/dashboard/projects/sync/apply: conditional writes", () => {
  it("a removal that matches no row any more (removed meanwhile) is reported kept, no second write", async () => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}) });
    updateMany().mockResolvedValueOnce({ count: 0 });
    const { body } = await run({ remove: ["A"], relink: [] });
    expect(body.results).toEqual([{ id: "A", status: "kept" }]);
    expect(updateMany()).toHaveBeenCalledTimes(1);
    expect(rowOf("A").deletedAt).toBeNull();
  });

  it("a relink that matches no row any more is reported kept", async () => {
    rows.push(own("D"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("D")]: json(200, repoBody("moved", "renamed")) });
    updateMany().mockResolvedValueOnce({ count: 0 });
    const { body } = await run({ remove: [], relink: ["D"] });
    expect(body.results).toEqual([{ id: "D", status: "kept" }]);
    expect(rowOf("D").repoUrl).toBe("https://github.com/owner-d/repo-d");
  });

  it("an entry removed after the read is not removed twice: its write finds nothing", async () => {
    rows.push(own("A"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("A")]: async () => {
        // a removal by the card lands while the lookup is out
        rowOf("A").deletedAt = new Date(3);
        return json(404, {});
      },
    });
    const { body } = await run({ remove: ["A"], relink: [] });
    expect(body.results).toEqual([{ id: "A", status: "kept" }]);
    expect(rowOf("A").deletedAt).toEqual(new Date(3));
  });

  it("a failing write answers 500 without the error text", async () => {
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}) });
    updateMany().mockRejectedValueOnce(new Error(`connection refused ${STORED_TOKEN}`));
    const { res, body } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
  });
});

/** The generic sentence and reference id of `internalErrorDetails`. */
const GENERIC = /^An internal error occurred\. Reference: [0-9a-f]{8}$/;

describe("POST /api/dashboard/projects/sync/apply: a failed read answers 500", () => {
  it("a rejecting user read answers the writes' 500 shape without its error text, no fetch, nothing read or written", async () => {
    vi.useFakeTimers();
    rows.push(own("A"), own("B"));
    stubFetch({});
    vi.mocked(prisma.user.findUnique).mockRejectedValueOnce(new Error(`database down ${STORED_TOKEN}`));
    const { res, body } = await run({ remove: ["A"], relink: ["B"] });
    expect(res.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("Failed to apply the sync");
    expect(body.details).toMatch(GENERIC);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(findMany()).not.toHaveBeenCalled();
    expectNoWrites();
    expect(rows.every((r) => r.deletedAt === null)).toBe(true);
    // no step was started, so there is no timer to end either
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a rejecting live-entry read answers the writes' 500 shape without its error text, no write, the step ended", async () => {
    vi.useFakeTimers();
    rows.push(own("A"), own("B"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }) });
    findMany().mockRejectedValueOnce(new Error(`database down ${STORED_TOKEN}`));
    const { res, body } = await run({ remove: ["A"], relink: ["B"] });
    expect(res.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("Failed to apply the sync");
    expect(body.details).toMatch(GENERIC);
    expect(JSON.stringify(body)).not.toContain(STORED_TOKEN);
    // the token check happened, no lookup was asked for, nothing was written
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expect(updateMany()).not.toHaveBeenCalled();
    expectNoHardDelete();
    expect(rowOf("A").deletedAt).toBeNull();
    expect(rowOf("B").repoUrl).toBe("https://github.com/owner-b/repo-b");
    // step.end() ran: the 60 second budget timer is gone
    expect(vi.getTimerCount()).toBe(0);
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

describe("POST /api/dashboard/projects/sync/apply: 5 in flight and a 60 second budget", () => {
  it("pins the real constants the timing cases run with", () => {
    expect(GITHUB_USER_TIMEOUT_MS).toBe(5_000);
  });

  it("100 entries, every answer after 4.5 s: never more than 5 in flight, answers at 60 s, 60 removed and 40 not checked", async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 100 }, (_, i) => `e${i + 1}`);
    for (const id of ids) rows.push(own(id));
    const state = slowFetch(4_500, (url) => (url === USER_URL ? json(200, { id: 1 }) : json(404, {})));

    let settled = false;
    const pending = POST(request({ remove: ids, relink: [] })).then(async (res) => {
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
    expect(body.results).toHaveLength(100);
    expect(body.results.slice(0, 60)).toEqual(ids.slice(0, 60).map((id) => ({ id, status: "removed" })));
    expect(body.results.slice(60)).toEqual(ids.slice(60).map((id) => ({ id, status: "not_checked" })));
    expect(rows.filter((r) => r.deletedAt !== null).map((r) => r.id)).toEqual(ids.slice(0, 60));
    expect(updateMany()).toHaveBeenCalledTimes(60);
    expectNoHardDelete();
  });

  it("a hanging lookup is aborted at 5 s and the step answers before 60 s", async () => {
    vi.useFakeTimers();
    rows.push(own("J"), own("K"));
    let hangingSignal: AbortSignal | undefined;
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("J")]: json(404, {}),
      [apiUrlOf("K")]: (init) =>
        new Promise<Response>((_resolve, reject) => {
          hangingSignal = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });

    let settled = false;
    const pending = POST(request({ remove: ["J", "K"], relink: [] })).then(async (res) => {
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
    expect(body.results).toEqual([
      { id: "J", status: "removed" },
      { id: "K", status: "not_checked" },
    ]);
    expect(rowOf("J").deletedAt).toBeInstanceOf(Date);
    expect(rowOf("K").deletedAt).toBeNull();
  });

  it("a lookup whose fetch ignores its signal still ends at 5 s as not checked", async () => {
    vi.useFakeTimers();
    rows.push(own("J"), own("K"));
    stubFetch({
      [USER_URL]: json(200, { id: 1 }),
      [apiUrlOf("J")]: json(404, {}),
      [apiUrlOf("K")]: () => new Promise<Response>(() => {}),
    });
    const pending = POST(request({ remove: ["J"], relink: ["K"] })).then(async (res) => ({ res, body: await res.json() }));
    await vi.advanceTimersByTimeAsync(GITHUB_USER_TIMEOUT_MS);
    const { res, body } = await pending;
    expect(res.status).toBe(200);
    expect(body.results).toEqual([
      { id: "J", status: "removed" },
      { id: "K", status: "not_checked" },
    ]);
  });

  it("a hanging GET /user is aborted at 5 s: GitHub unreachable, no lookup, no write", async () => {
    vi.useFakeTimers();
    rows.push(own("A"));
    let userSignal: AbortSignal | undefined;
    stubFetch({
      [USER_URL]: (init) =>
        new Promise<Response>((_resolve, reject) => {
          userSignal = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    const pending = POST(request({ remove: ["A"], relink: [] })).then(async (res) => ({ res, body: await res.json() }));
    await vi.advanceTimersByTimeAsync(GITHUB_USER_TIMEOUT_MS - 1);
    expect(userSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { res, body } = await pending;
    expect(userSignal?.aborted).toBe(true);
    expect(res.status).toBe(503);
    expect(body.error).toBe("github_unreachable");
    expect(calls.map((c) => c.url)).toEqual([USER_URL]);
    expectNoWrites();
  });

  it("the token check counts against the same 60 s budget", async () => {
    vi.useFakeTimers();
    // GET /user takes 4.9 s, every lookup 4.9 s: after the token check 55.1 s
    // are left for 11 rounds of 5 (53.9 s) and a twelfth that is cut off at 60 s
    const ids = Array.from({ length: 60 }, (_, i) => `n${i}`);
    for (const id of ids) rows.push(own(id));
    const state = slowFetch(4_900, (url) => (url === USER_URL ? json(200, { id: 1 }) : json(404, {})));
    const pending = POST(request({ remove: ids, relink: [] })).then(async (res) => ({ res, body: await res.json() }));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    const { body } = await pending;
    const removed = body.results.filter((r: { status: string }) => r.status === "removed").length;
    const notChecked = body.results.filter((r: { status: string }) => r.status === "not_checked").length;
    // 4.9 + 11 * 4.9 = 58.8 s; the twelfth round would end at 63.7 s
    expect(removed).toBe(55);
    expect(notChecked).toBe(5);
    expect(state.maxInFlight).toBe(5);
  });
});

describe("POST /api/dashboard/projects/sync/apply: no timer is left behind", () => {
  it("a normal answer leaves no timer running", async () => {
    vi.useFakeTimers();
    rows.push(own("A"), own("B"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}), [apiUrlOf("B")]: same("B") });
    const { res } = await run({ remove: ["A", "B"], relink: [] });
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a rejected token leaves no timer running", async () => {
    vi.useFakeTimers();
    stubFetch({ [USER_URL]: json(403, {}) });
    const { res } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(403);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failing write leaves no timer running", async () => {
    vi.useFakeTimers();
    rows.push(own("A"));
    stubFetch({ [USER_URL]: json(200, { id: 1 }), [apiUrlOf("A")]: json(404, {}) });
    updateMany().mockRejectedValueOnce(new Error("db down"));
    const { res } = await run({ remove: ["A"], relink: [] });
    expect(res.status).toBe(500);
    expect(vi.getTimerCount()).toBe(0);
  });
});
