// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APIUserAbortError } from "openai";
import { AI_TOTAL_DEADLINE_MS, generateStructuredJson } from "@/lib/ai-provider";

/**
 * The overall deadline of generateStructuredJson(), exercised with the real
 * OpenAI SDK over a faked fetch. A mocked SDK client cannot cover this: the
 * deadline exists for the SDK's own behaviour in client.js of the pinned
 * openai version, where before a retry it sleeps for the whole `Retry-After` /
 * `retry-after-ms` value without looking at any signal, and its per-attempt
 * `timeout` is cleared once the response headers arrive, so a provider that
 * stalls the body is never cut off.
 *
 * tests/unit/ai-provider.test.ts cannot host these cases: it replaces the
 * whole `openai` module with a mock, and that module has to stay real here.
 *
 * The clock is faked, so no test waits in real time: each case advances the
 * fake clock past AI_TOTAL_DEADLINE_MS, which is 90 s.
 */

const ONE_HOUR_MS = 60 * 60 * 1000;

const AI_ENV_KEYS = [
  "LOCAL_AI_BASE_URL",
  "LOCAL_AI_MODEL",
  "LOCAL_AI_API_KEY",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "OPENAI_API_KEY",
] as const;

let saved: Record<string, string | undefined> = {};
let unhandled: unknown[] = [];
let onUnhandled: (reason: unknown) => void = () => {};

function completionJson(content: string): string {
  return JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  });
}

function jsonOk(content: string): Response {
  return new Response(completionJson(content), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function rateLimited(retryAfterMs: string): Response {
  return new Response("{}", { status: 429, headers: { "retry-after-ms": retryAfterMs } });
}

/** Installs a fetch stub that answers one scripted response per call. */
function stubFetch(...responders: Array<(signal: AbortSignal | null) => Response>) {
  const calls: Array<AbortSignal | null> = [];
  const fetchStub = vi.fn(async (_url: string, init?: { signal?: AbortSignal | null }) => {
    const signal = init?.signal ?? null;
    calls.push(signal);
    const responder = responders[Math.min(calls.length - 1, responders.length - 1)];
    return responder(signal);
  });
  vi.stubGlobal("fetch", fetchStub);
  return { calls, fetchStub };
}

/**
 * A 200 whose body never arrives: the headers are there, the stream stays open
 * until the request's signal aborts. That is what a provider that stalls after
 * the headers looks like to fetch, and a real fetch errors the body on that
 * abort, so the wiring is done by hand here.
 */
function stalledBodyResponse(signal: AbortSignal | null, seen: { aborted: boolean }): Response {
  let fail: (error: Error) => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      fail = (error) => controller.error(error);
    },
  });
  signal?.addEventListener(
    "abort",
    () => {
      seen.aborted = true;
      fail(new Error("request aborted"));
    },
    { once: true }
  );
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  saved = {};
  for (const key of AI_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.OPENAI_API_KEY = "sk-test-key";
  vi.useFakeTimers();
  unhandled = [];
  onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  process.off("unhandledRejection", onUnhandled);
  // Let whatever the SDK still has pending (a retry sleep, an aborted read)
  // settle and its rejections land before the test file ends.
  await vi.runOnlyPendingTimersAsync().catch(() => {});
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const key of AI_ENV_KEYS) {
    const val = saved[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

describe("generateStructuredJson overall deadline", () => {
  it("cuts a provider that asks for a one-hour Retry-After short at the deadline", async () => {
    const { calls } = stubFetch(
      () => rateLimited(String(ONE_HOUR_MS)),
      () => jsonOk('{"foo":"never reached"}')
    );

    const call = generateStructuredJson("sys", "user");
    const settled = track(call);

    // Up to the deadline the 429 has been answered and the SDK is asleep for
    // the hour its header asked for, so nothing has settled.
    await vi.advanceTimersByTimeAsync(AI_TOTAL_DEADLINE_MS - 1);
    expect(calls).toHaveLength(1);
    expect(settled.value).toBe("pending");

    // One ms later the deadline fires. The retry the header asked for is never
    // issued: the caller was released at the bound, not after the sleep.
    await vi.advanceTimersByTimeAsync(2);
    await expect(call).rejects.toThrow(/overall deadline/);
    expect(settled.value).toBe("rejected");
    expect(calls).toHaveLength(1);
  });

  it("cuts a stalled response body short, with reading the body inside the bound", async () => {
    const seen = { aborted: false };
    const { calls } = stubFetch((signal) => stalledBodyResponse(signal, seen));

    const call = generateStructuredJson("sys", "user");
    const settled = track(call);

    // The per-attempt timeout of the SDK is already gone here (the headers
    // arrived), so this is the deadline alone holding the body read.
    await vi.advanceTimersByTimeAsync(AI_TOTAL_DEADLINE_MS - 1);
    expect(calls).toHaveLength(1);
    expect(settled.value).toBe("pending");
    expect(seen.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(2);
    await expect(call).rejects.toThrow(/overall deadline/);
    expect(settled.value).toBe("rejected");
    // The stalled read was cut off, not just ignored.
    expect(seen.aborted).toBe(true);
  });

  it("still succeeds on a short retry (429 with a small Retry-After, then an answer)", async () => {
    const { calls } = stubFetch(() => rateLimited("500"), () => jsonOk('{"foo":"bar"}'));

    const call = generateStructuredJson("sys", "user");
    await vi.advanceTimersByTimeAsync(600);

    await expect(call).resolves.toEqual({
      data: { foo: "bar" },
      provider: "openai",
      model: "gpt-4o-mini",
    });
    expect(calls).toHaveLength(2);
    // A retry that finishes inside the deadline leaves no timer behind.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind when the first attempt answers", async () => {
    stubFetch(() => jsonOk('{"foo":"bar"}'));

    await expect(generateStructuredJson("sys", "user")).resolves.toMatchObject({
      data: { foo: "bar" },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("raises no unhandled rejection while the aborted retry dies after the deadline", async () => {
    stubFetch(() => rateLimited(String(ONE_HOUR_MS)), () => jsonOk('{"foo":"never reached"}'));

    const call = generateStructuredJson("sys", "user");
    const settled = track(call);
    // Past the deadline, and past the hour the SDK is sleeping: the attempt it
    // starts afterwards fails on the aborted signal.
    await vi.advanceTimersByTimeAsync(AI_TOTAL_DEADLINE_MS + ONE_HOUR_MS);
    expect(settled.value).toBe("rejected");
    await expect(call).rejects.toThrow(APIUserAbortError);
    await vi.runAllTimersAsync();
    expect(unhandled).toEqual([]);
  });
});

function track(promise: Promise<unknown>): { value: "pending" | "resolved" | "rejected" } {
  const state = { value: "pending" as "pending" | "resolved" | "rejected" };
  void promise.then(
    () => {
      state.value = "resolved";
    },
    () => {
      state.value = "rejected";
    }
  );
  return state;
}
