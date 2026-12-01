import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fullNameOf,
  parseRepoUrl,
  projectNameOf,
  sameFullName,
  NOT_RUN,
  checkGithubToken,
  lookupRepository,
  runPool,
  startSyncStep,
  SYNC_BUDGET_MS,
  SYNC_CONCURRENCY,
} from "@/lib/dashboard-project-sync";

describe("parseRepoUrl", () => {
  it("takes owner and name of an https://github.com/<owner>/<repo> link", () => {
    expect(parseRepoUrl("https://github.com/LanNguyenSi/project-forge")).toEqual({
      owner: "LanNguyenSi",
      repo: "project-forge",
    });
  });

  it("tolerates a trailing slash and a .git suffix", () => {
    expect(parseRepoUrl("https://github.com/a/b/")).toEqual({ owner: "a", repo: "b" });
    expect(parseRepoUrl("https://github.com/a/b.git")).toEqual({ owner: "a", repo: "b" });
    expect(parseRepoUrl("https://github.com/a/b.git/")).toEqual({ owner: "a", repo: "b" });
  });

  it("keeps dots, dashes and underscores in names", () => {
    expect(parseRepoUrl("https://github.com/a-b/c_d.e")).toEqual({ owner: "a-b", repo: "c_d.e" });
  });

  it.each([
    ["not a URL", "owner/repo"],
    ["a non-github host", "https://gitlab.com/a/b"],
    ["a look-alike host", "https://github.com.evil.test/a/b"],
    ["a subdomain", "https://www.github.com/a/b"],
    ["http", "http://github.com/a/b"],
    ["an owner only", "https://github.com/a"],
    ["no path", "https://github.com"],
    ["extra segments", "https://github.com/a/b/tree/main"],
    ["a third segment", "https://github.com/a/b/c"],
    ["a query", "https://github.com/a/b?x=1"],
    ["a fragment", "https://github.com/a/b#readme"],
    ["a port", "https://github.com:8443/a/b"],
    ["credentials", "https://user:pw@github.com/a/b"],
    ["a dot-dot segment", "https://github.com/a/.."],
    ["an encoded slash", "https://github.com/a/b%2Fc"],
    ["an empty repo name after .git", "https://github.com/a/.git"],
    ["empty", ""],
  ])("is no repository link: %s", (_label, url) => {
    expect(parseRepoUrl(url)).toBeNull();
  });

  it("is null for null and undefined", () => {
    expect(parseRepoUrl(null)).toBeNull();
    expect(parseRepoUrl(undefined)).toBeNull();
  });
});

describe("full names", () => {
  it("fullNameOf joins owner and name as stored", () => {
    expect(fullNameOf({ owner: "Owner", repo: "Repo" })).toBe("Owner/Repo");
  });

  it("sameFullName ignores letter case only", () => {
    expect(sameFullName("Owner/Repo", "owner/repo")).toBe(true);
    expect(sameFullName("owner/repo", "owner/repo2")).toBe(false);
    expect(sameFullName("owner/repo", "other/repo")).toBe(false);
  });

  it("projectNameOf is the last segment of the link", () => {
    expect(projectNameOf("https://github.com/a/b")).toBe("b");
    expect(projectNameOf(null)).toBe("");
  });
});

describe("runPool", () => {
  it("runs every index and keeps results in index order", async () => {
    const step = startSyncStep();
    try {
      const out = await runPool(7, step, async (i) => i * 2);
      expect(out).toEqual([0, 2, 4, 6, 8, 10, 12]);
    } finally {
      step.end();
    }
  });

  it("never has more than SYNC_CONCURRENCY workers running", async () => {
    const step = startSyncStep();
    let running = 0;
    let max = 0;
    try {
      await runPool(23, step, async () => {
        running += 1;
        max = Math.max(max, running);
        await new Promise((r) => setTimeout(r, 1));
        running -= 1;
      });
    } finally {
      step.end();
    }
    expect(max).toBe(SYNC_CONCURRENCY);
  });

  it("starts nothing once the 60 s budget is over", async () => {
    vi.useFakeTimers();
    const step = startSyncStep();
    try {
      const started: number[] = [];
      // 35 s per item: items 0-4 run 0-35 s, items 5-9 run 35-70 s, and at
      // 70 s the budget is over, so items 10-14 never start.
      const pending = runPool(15, step, async (i) => {
        started.push(i);
        await new Promise((r) => setTimeout(r, 35_000));
        return i;
      });
      await vi.advanceTimersByTimeAsync(70_000);
      const out = await pending;
      expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(out.slice(0, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(out.slice(10)).toEqual([NOT_RUN, NOT_RUN, NOT_RUN, NOT_RUN, NOT_RUN]);
    } finally {
      step.end();
      vi.useRealTimers();
    }
  });

  it("an empty pool resolves at once", async () => {
    const step = startSyncStep();
    try {
      expect(await runPool(0, step, async () => 1)).toEqual([]);
    } finally {
      step.end();
    }
  });
});

describe("lookupRepository once the budget is over", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends no request and says it could not be checked", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const step = startSyncStep();
    await vi.advanceTimersByTimeAsync(SYNC_BUDGET_MS);
    expect(step.budget.aborted).toBe(true);
    expect(await lookupRepository("a", "b", "tok", step)).toEqual({ kind: "unchecked" });
    expect(fetchSpy).not.toHaveBeenCalled();
    step.end();
  });
});

/** A response whose body is a stream that reports when it is cancelled. */
function responseWithBody(status: number, onCancel: () => void, json?: unknown): Response {
  const body = new ReadableStream({
    start(controller) {
      if (json !== undefined) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(json)));
        controller.close();
      }
    },
    cancel: onCancel,
  });
  return new Response(body, { status });
}

describe("response bodies that are not read are cancelled", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([404, 403, 429, 500, 503])("a lookup answering %i cancels its body", async (status) => {
    const cancelled = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(responseWithBody(status, cancelled));
    const step = startSyncStep();
    try {
      const result = await lookupRepository("a", "b", "tok", step);
      expect(result).toEqual(status === 404 ? { kind: "not_found" } : { kind: "unchecked" });
      expect(cancelled).toHaveBeenCalledTimes(1);
    } finally {
      step.end();
    }
  });

  it("a lookup answering 200 reads its body instead of cancelling it", async () => {
    const cancelled = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      responseWithBody(200, cancelled, { full_name: "a/b", html_url: "https://github.com/a/b" }),
    );
    const step = startSyncStep();
    try {
      expect(await lookupRepository("a", "b", "tok", step)).toEqual({
        kind: "found",
        fullName: "a/b",
        htmlUrl: "https://github.com/a/b",
      });
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      step.end();
    }
  });

  it.each([
    [200, "ok"],
    [401, "rejected"],
    [403, "rejected"],
    [404, "rejected"],
    [500, "unreachable"],
  ])("a token check answering %i (%s) cancels its body", async (status, verdict) => {
    const cancelled = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(responseWithBody(status, cancelled));
    const step = startSyncStep();
    try {
      expect(await checkGithubToken("tok", step)).toBe(verdict);
      expect(cancelled).toHaveBeenCalledTimes(1);
    } finally {
      step.end();
    }
  });

  it("a body that cannot be cancelled does not change the verdict", async () => {
    const response = new Response("x", { status: 404 });
    Object.defineProperty(response, "body", {
      value: { cancel: () => Promise.reject(new Error("locked")) },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const step = startSyncStep();
    try {
      expect(await lookupRepository("a", "b", "tok", step)).toEqual({ kind: "not_found" });
    } finally {
      step.end();
    }
  });
});

describe("a body whose cancel never settles does not change the verdict", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stuckBody(status: number): Response {
    const response = new Response("x", { status });
    Object.defineProperty(response, "body", {
      value: { cancel: () => new Promise<void>(() => {}) },
    });
    return response;
  }

  it.each([
    [401, "rejected"],
    [403, "rejected"],
    [404, "rejected"],
    [200, "ok"],
    [500, "unreachable"],
  ])("a token check answering %i stays %s", async (status, verdict) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(stuckBody(status));
    const step = startSyncStep();
    try {
      expect(await checkGithubToken("tok", step)).toBe(verdict);
    } finally {
      step.end();
    }
  });

  it.each([
    [404, { kind: "not_found" }],
    [403, { kind: "unchecked" }],
    [503, { kind: "unchecked" }],
  ])("a lookup answering %i stays %j", async (status, expected) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(stuckBody(status));
    const step = startSyncStep();
    try {
      expect(await lookupRepository("a", "b", "tok", step)).toEqual(expected);
    } finally {
      step.end();
    }
  });
});

describe("a request takes its listener off the budget when it ends", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["an answer", () => Promise.resolve(new Response("{}", { status: 404 }))],
    ["a network error", () => Promise.reject(new TypeError("fetch failed"))],
  ])("after %s no abort listener stays on the budget", async (_label, answer) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(answer as never);
    const step = startSyncStep();
    const added = vi.spyOn(step.budget, "addEventListener");
    const removed = vi.spyOn(step.budget, "removeEventListener");
    try {
      await lookupRepository("a", "b", "tok", step);
      await checkGithubToken("tok", step);
      expect(added).toHaveBeenCalledTimes(2);
      expect(removed).toHaveBeenCalledTimes(2);
      for (const [i, call] of added.mock.calls.entries()) {
        expect(removed.mock.calls[i][0]).toBe(call[0]);
        expect(removed.mock.calls[i][1]).toBe(call[1]);
      }
    } finally {
      step.end();
    }
  });
});
