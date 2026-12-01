// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * Body-cap + attachment-limit coverage for POST /api/generate and
 * POST /api/v1/generate: oversized payloads must answer 413 BEFORE the
 * route mkdirs a temp dir or writes any attachment to disk. fs/promises
 * is wrapped (not replaced) so mkdir is observable while every real
 * call still hits the real FS.
 */

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return {
    ...actual,
    mkdir: vi.fn(actual.mkdir),
  };
});

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  authOptions: {},
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    prisma: { usageLog: { create: vi.fn() } },
    validateApiToken: vi.fn(),
    reserveUsage: vi.fn(),
    confirmUsage: vi.fn().mockResolvedValue(undefined),
    releaseUsage: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/lib/planforge-orchestrator", () => ({
  buildPlanforgeInput: vi.fn().mockResolvedValue({ planforgeInput: {} }),
}));

vi.mock("@/lib/planforge-client", () => {
  class PlanforgeClientError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "PlanforgeClientError";
    }
  }
  return {
    runPlanforgeViaHttp: vi.fn().mockResolvedValue({ scaffoldkit: { exitCode: 0, ran: true } }),
    assertScaffoldkitRan: vi.fn(),
    PlanforgeClientError,
  };
});

vi.mock("@/lib/post-scaffold-review", () => ({
  runPostScaffoldReview: vi.fn().mockResolvedValue({}),
  readPostScaffoldReview: vi.fn().mockResolvedValue(null),
  toScaffoldFitPreview: vi.fn().mockReturnValue(undefined),
}));

vi.mock("@/lib/scaffold-attachments", () => ({
  writeAttachmentsToScaffold: vi.fn().mockResolvedValue([]),
  SCAFFOLD_ATTACHMENTS_DIR: "docs/context",
}));

vi.mock("@/lib/planforge-output", () => ({
  readScaffoldPreview: vi.fn().mockResolvedValue({ status: "full", label: "Full scaffold", summary: "Ready." }),
  resolvePlanforgeOutputPaths: vi.fn().mockResolvedValue({
    hasIndex: false,
    indexPath: null,
    tasksDir: "",
    architecturePath: "",
    scaffoldkitInputPath: "",
    planOutputPath: "",
  }),
}));

import { mkdir as mkdirImported } from "fs/promises";
import { getServerSession } from "next-auth";
import { validateApiToken } from "@/lib/db";
import { buildPlanforgeInput } from "@/lib/planforge-orchestrator";
import { writeAttachmentsToScaffold } from "@/lib/scaffold-attachments";
import { POST as generate } from "@/app/api/generate/route";
import { POST as v1Generate } from "@/app/api/v1/generate/route";
import { POST as createProject } from "@/app/api/v1/projects/route";
import { reserveUsage, releaseUsage } from "@/lib/db";
import {
  GENERATE_FEATURES_MAX_CHARS,
  GENERATE_FEATURES_MAX_ITEMS,
  GENERATE_MAX_BODY_BYTES,
  GENERATE_SUMMARY_MAX_CHARS,
  MAX_ATTACHMENT_CHARS,
} from "@/lib/limits";

const mGetSession = vi.mocked(getServerSession);
const mValidateToken = vi.mocked(validateApiToken);
const mBuildPlanforgeInput = vi.mocked(buildPlanforgeInput);
const mWriteAttachments = vi.mocked(writeAttachmentsToScaffold);
const mMkdir = vi.mocked(mkdirImported);
const mReserve = vi.mocked(reserveUsage);
const mRelease = vi.mocked(releaseUsage);

const AUTHED_SESSION = { user: { id: "user-1", email: "u@test.com" } };
const TOKEN_RECORD = { id: "tok-1", userId: "user-1", user: { githubPat: "ghp_x" } };

function attachment(chars: number, name = "doc.md", fill = "x") {
  return { name, mimeType: "text/markdown", tier: "text" as const, inlineText: fill.repeat(chars) };
}

function jsonReq(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/generate body & attachment caps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    process.env.PLANFORGE_URL = "http://planforge:8223";
    process.env.PLANFORGE_SERVICE_TOKEN = "svc-token";
  });

  it("413 on a body over GENERATE_MAX_BODY_BYTES, before mkdir or any pipeline call", async () => {
    const res = await generate(
      jsonReq("http://test/api/generate", {
        projectName: "my-proj",
        summary: "x".repeat(GENERATE_MAX_BODY_BYTES + 1000),
      })
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/body too large/i);
    expect(mMkdir).not.toHaveBeenCalled();
    expect(mBuildPlanforgeInput).not.toHaveBeenCalled();
    expect(mWriteAttachments).not.toHaveBeenCalled();
  });

  it("413 on one attachment over the per-file cap (before any write)", async () => {
    const res = await generate(
      jsonReq("http://test/api/generate", {
        projectName: "my-proj",
        summary: "A test",
        attachments: [attachment(MAX_ATTACHMENT_CHARS + 1, "huge.md")],
      })
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.details).toMatch(/per file/i);
    expect(body.details).toMatch(/50,001/);
    expect(mMkdir).not.toHaveBeenCalled();
    expect(mWriteAttachments).not.toHaveBeenCalled();
  });

  it("413 when attachments together exceed the total cap (each file individually in budget)", async () => {
    const res = await generate(
      jsonReq("http://test/api/generate", {
        projectName: "my-proj",
        summary: "A test",
        attachments: [attachment(30_000, "a.md"), attachment(30_000, "b.md")],
      })
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.details).toMatch(/total/i);
    expect(mMkdir).not.toHaveBeenCalled();
    expect(mWriteAttachments).not.toHaveBeenCalled();
  });

  it("413 on more attachments than the count cap (per-file and total in budget)", async () => {
    const res = await generate(
      jsonReq("http://test/api/generate", {
        projectName: "my-proj",
        summary: "A test",
        attachments: [attachment(20_000, "a.md"), attachment(20_000, "b.md")],
      })
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.details).toMatch(/too many attachments/i);
    expect(mMkdir).not.toHaveBeenCalled();
    expect(mWriteAttachments).not.toHaveBeenCalled();
  });

  it("accepts a single attachment at exactly the per-file/total cap (boundary): proceeds past the gate", async () => {
    // PLANFORGE_URL unset makes the pipeline fail with its existing 500
    // after the attachment gate; what is pinned here is that the answer
    // is NOT 413 and the route got as far as creating the session dir.
    delete process.env.PLANFORGE_URL;
    const res = await generate(
      jsonReq("http://test/api/generate", {
        projectName: "my-proj",
        summary: "A test",
        attachments: [attachment(MAX_ATTACHMENT_CHARS)],
      })
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toMatch(/failed to generate/i);
    expect(mWriteAttachments).not.toHaveBeenCalled();
    expect(mMkdir).toHaveBeenCalledOnce();
  });

  it("accepts a legitimate maximal body far above 64 KiB on the wire", async () => {
    // A single attachment at exactly the per-file/total cap (50k chars)
    // plus a summary at its escaped-width cap, all U+0001 (the worst-case JSON escape, 6
    // bytes per char): ~304 KB on the wire, 4.6x over the 64 KiB
    // default cap yet inside GENERATE_MAX_BODY_BYTES, so no check on
    // the route's way may answer 413. PLANFORGE_URL unset makes the
    // pipeline fail with its existing 500 after every size gate, which
    // is what pins "accepted": the answer is the pipeline 500, and the
    // session dir got created.
    delete process.env.PLANFORGE_URL;
    delete process.env.PLANFORGE_SERVICE_TOKEN;
    const body = {
      projectName: "my-proj",
      summary: "\u0001".repeat(Math.floor(GENERATE_SUMMARY_MAX_CHARS / 6)),
      attachments: [attachment(MAX_ATTACHMENT_CHARS, "doc.md", "\u0001")],
    };
    const wireBytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    expect(wireBytes).toBeGreaterThan(64 * 1024);
    expect(wireBytes).toBeLessThanOrEqual(GENERATE_MAX_BODY_BYTES);
    const res = await generate(jsonReq("http://test/api/generate", body));
    expect(res.status).not.toBe(413);
    expect(res.status).toBe(500);
    const payload = await res.json();
    expect(payload.error).toMatch(/failed to generate/i);
    expect(mMkdir).toHaveBeenCalledOnce();
  });
});

describe("POST /api/v1/generate body & attachment caps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mValidateToken.mockResolvedValue(TOKEN_RECORD as never);
  });

  function v1Req(body: unknown): NextRequest {
    return new NextRequest("http://test/api/v1/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "pf_test" },
      body: JSON.stringify(body),
    });
  }

  it("413 on a body over GENERATE_MAX_BODY_BYTES, before mkdir", async () => {
    const res = await v1Generate(
      v1Req({ projectName: "my-proj", summary: "x".repeat(GENERATE_MAX_BODY_BYTES + 1000) })
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error).toMatch(/body too large/i);
    expect(mMkdir).not.toHaveBeenCalled();
    expect(mBuildPlanforgeInput).not.toHaveBeenCalled();
  });

  it("413 on an attachment over the per-file cap, before mkdir", async () => {
    const res = await v1Generate(
      v1Req({
        projectName: "my-proj",
        summary: "A test",
        attachments: [attachment(MAX_ATTACHMENT_CHARS + 1)],
      })
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.details).toMatch(/per file/i);
    expect(mMkdir).not.toHaveBeenCalled();
  });

  it("accepts a legitimate maximal body far above 64 KiB on the wire", async () => {
    // Same worst-case-escaped payload as the web route's acceptance
    // test: an attachment at exactly the per-file/total cap plus a
    // summary at its escaped-width cap, ~304 KB on the wire. The v1 route still runs the
    // attachment gate and reads under GENERATE_MAX_BODY_BYTES, so the
    // answer is the pipeline's own failure, never 413.
    delete process.env.PLANFORGE_URL;
    delete process.env.PLANFORGE_SERVICE_TOKEN;
    const body = {
      projectName: "my-proj",
      summary: "\u0001".repeat(Math.floor(GENERATE_SUMMARY_MAX_CHARS / 6)),
      attachments: [attachment(MAX_ATTACHMENT_CHARS, "doc.md", "\u0001")],
    };
    const wireBytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    expect(wireBytes).toBeGreaterThan(64 * 1024);
    expect(wireBytes).toBeLessThanOrEqual(GENERATE_MAX_BODY_BYTES);
    const res = await v1Generate(v1Req(body));
    expect(res.status).not.toBe(413);
    expect(res.status).toBe(500);
    const payload = await res.json();
    expect(payload.error).toMatch(/generation failed/i);
  });
});

describe("text field caps on the paid-AI routes", () => {
  const WEB = "http://test/api/generate";

  function v1Req(url: string, body: unknown): NextRequest {
    return new NextRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "pf_test" },
      body: JSON.stringify(body),
    });
  }

  const routes = [
    {
      name: "POST /api/generate",
      call: (body: unknown) => generate(jsonReq(WEB, body)),
      failure: /failed to generate/i,
    },
    {
      name: "POST /api/v1/generate",
      call: (body: unknown) => v1Generate(v1Req("http://test/api/v1/generate", body)),
      failure: /generation failed/i,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mGetSession.mockResolvedValue(AUTHED_SESSION as never);
    mValidateToken.mockResolvedValue(TOKEN_RECORD as never);
    delete process.env.PLANFORGE_URL;
    delete process.env.PLANFORGE_SERVICE_TOKEN;
  });

  for (const route of routes) {
    describe(route.name, () => {
      it("413 on a summary at cap+1, before mkdir, buildPlanforgeInput and any fetch", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        try {
          const res = await route.call({
            projectName: "my-proj",
            summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS + 1),
          });
          expect(res.status).toBe(413);
          const body = await res.json();
          expect(body.ok).toBe(false);
          expect(body.error).toBe("Text fields exceed the size limits");
          expect(body.details).toMatch(/summary is 4,001 chars; limit is 4,000/);
          expect(mMkdir).not.toHaveBeenCalled();
          expect(mBuildPlanforgeInput).not.toHaveBeenCalled();
          expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
          fetchSpy.mockRestore();
        }
      });

      it("passes the gate with a summary at the cap (pipeline answers its own 500)", async () => {
        const res = await route.call({
          projectName: "my-proj",
          summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS),
        });
        expect(res.status).toBe(500);
        expect((await res.json()).error).toMatch(route.failure);
        expect(mMkdir).toHaveBeenCalledOnce();
      });

      it("413 on a features array over the item count", async () => {
        const res = await route.call({
          projectName: "my-proj",
          summary: "A test",
          features: Array.from({ length: GENERATE_FEATURES_MAX_ITEMS + 1 }, () => "f"),
        });
        expect(res.status).toBe(413);
        expect((await res.json()).details).toMatch(/features has 101 items; limit is 100/);
        expect(mMkdir).not.toHaveBeenCalled();
        expect(mBuildPlanforgeInput).not.toHaveBeenCalled();
      });

      it("413 on features summed over the entries above the char cap, each entry small", async () => {
        const res = await route.call({
          projectName: "my-proj",
          summary: "A test",
          features: Array.from({ length: 81 }, () => "x".repeat(100)),
        });
        expect(res.status).toBe(413);
        expect((await res.json()).details).toMatch(/features total 8,100 chars; limit is 8,000/);
        expect(mMkdir).not.toHaveBeenCalled();
      });

      it("413 on a field of the wrong type", async () => {
        const res = await route.call({ projectName: "my-proj", summary: "A test", features: "one" });
        expect(res.status).toBe(413);
        expect((await res.json()).details).toMatch(/features must be an array of strings/);
        expect(mMkdir).not.toHaveBeenCalled();
      });

      it("reports the first field in the fixed order when two are over", async () => {
        const res = await route.call({
          projectName: "my-proj",
          summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS + 1),
          features: Array.from({ length: GENERATE_FEATURES_MAX_ITEMS + 1 }, () => "f"),
        });
        expect(res.status).toBe(413);
        expect((await res.json()).details).toMatch(/^summary /);
      });
    });
  }

  it("features at the item cap and at the char cap pass the gate", async () => {
    const res = await generate(
      jsonReq(WEB, {
        projectName: "my-proj",
        summary: "A test",
        features: Array.from({ length: GENERATE_FEATURES_MAX_ITEMS }, () =>
          "x".repeat(GENERATE_FEATURES_MAX_CHARS / GENERATE_FEATURES_MAX_ITEMS)
        ),
      })
    );
    expect(res.status).toBe(500);
    expect(mMkdir).toHaveBeenCalledOnce();
  });

  it("POST /api/generate forwards exactly the five known fields, dropping unknown keys", async () => {
    process.env.PLANFORGE_URL = "http://planforge:8223";
    process.env.PLANFORGE_SERVICE_TOKEN = "svc-token";
    await generate(
      jsonReq(WEB, {
        projectName: "my-proj",
        summary: "A test",
        features: ["a"],
        constraints: ["b"],
        targetUsers: ["c"],
        injected: "x".repeat(1000),
        attachments: [],
      })
    );
    expect(mBuildPlanforgeInput).toHaveBeenCalledOnce();
    const [source] = mBuildPlanforgeInput.mock.calls[0];
    expect(Object.keys(source as object).sort()).toEqual(
      ["constraints", "features", "projectName", "summary", "targetUsers"]
    );
    expect(source).toEqual({
      projectName: "my-proj",
      summary: "A test",
      features: ["a"],
      constraints: ["b"],
      targetUsers: ["c"],
    });
  });

  describe("POST /api/v1/projects", () => {
    function projectsReq(body: unknown): NextRequest {
      return v1Req("http://test/api/v1/projects", body);
    }

    beforeEach(() => {
      mReserve.mockResolvedValue({ allowed: true, used: 1, reservationId: "res-1" } as never);
    });

    it("413 on a summary at cap+1, before mkdir and any pipeline call, and releases the slot", async () => {
      const res = await createProject(
        projectsReq({ projectName: "my-proj", summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS + 1) })
      );
      expect(res.status).toBe(413);
      const body = await res.json();
      expect(body.error).toBe("Text fields exceed the size limits");
      expect(body.details).toMatch(/summary is 4,001 chars/);
      expect(mMkdir).not.toHaveBeenCalled();
      expect(mBuildPlanforgeInput).not.toHaveBeenCalled();
      expect(mRelease).toHaveBeenCalledWith("res-1");
    });

    it("413 on a constraints array over the item count", async () => {
      const res = await createProject(
        projectsReq({
          projectName: "my-proj",
          summary: "A test",
          constraints: Array.from({ length: 51 }, () => "c"),
        })
      );
      expect(res.status).toBe(413);
      expect((await res.json()).details).toMatch(/constraints has 51 items; limit is 50/);
      expect(mMkdir).not.toHaveBeenCalled();
      expect(mRelease).toHaveBeenCalledWith("res-1");
    });

    it("a summary at the cap passes the gate and reaches the session dir", async () => {
      const res = await createProject(
        projectsReq({ projectName: "my-proj", summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS) })
      );
      expect(res.status).not.toBe(413);
      expect(mMkdir).toHaveBeenCalledOnce();
    });
  });
});
