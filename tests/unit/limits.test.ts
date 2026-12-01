import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  AI_ASSIST_MAX_BODY_BYTES,
  DEFAULT_MAX_BODY_BYTES,
  FILE_MODE_MAX_CHARS,
  GENERATE_CONSTRAINTS_MAX_CHARS,
  GENERATE_CONSTRAINTS_MAX_ITEMS,
  GENERATE_FEATURES_MAX_CHARS,
  GENERATE_FEATURES_MAX_ITEMS,
  GENERATE_MAX_BODY_BYTES,
  GENERATE_PROJECT_NAME_MAX_CHARS,
  GENERATE_SUMMARY_MAX_CHARS,
  GENERATE_TARGET_USERS_MAX_CHARS,
  GENERATE_TARGET_USERS_MAX_ITEMS,
  GENERATE_TEXT_BUDGET_CHARS,
  MAX_ATTACHMENT_CHARS,
  MAX_ATTACHMENT_TOTAL_CHARS,
  MAX_ATTACHMENTS,
  PROMPT_MODE_MAX_CHARS,
  attachmentLimitError,
  generateTextLimitError,
} from "@/lib/limits";

function attachment(chars: number, name = "doc.md") {
  return { name, mimeType: "text/markdown", tier: "text" as const, inlineText: "x".repeat(chars) };
}

describe("lib/limits constants", () => {
  it("pins the attachment caps the UI enforces", () => {
    expect(MAX_ATTACHMENT_CHARS).toBe(50_000);
    expect(MAX_ATTACHMENT_TOTAL_CHARS).toBe(50_000);
    expect(MAX_ATTACHMENTS).toBe(1);
  });

  it("pins the ai-assist content caps", () => {
    expect(FILE_MODE_MAX_CHARS).toBe(50_000);
    expect(PROMPT_MODE_MAX_CHARS).toBe(10_000);
  });

  it("pins the default body cap", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(64 * 1024);
  });

  it("derives the ai-assist body cap from the content caps (50k + 10k + 200 chars * 6 bytes + 512)", () => {
    expect(AI_ASSIST_MAX_BODY_BYTES).toBe((50_000 + 10_000 + 200) * 6 + 512);
  });

  it("derives the generate body cap from the attachment and text caps (50k + 200 + 50k chars * 6 bytes + 512)", () => {
    expect(GENERATE_MAX_BODY_BYTES).toBe((50_000 + 200 + 50_000) * 6 + 512);
  });
});

describe("attachmentLimitError", () => {
  it("returns null for undefined, null and non-array values", () => {
    expect(attachmentLimitError(undefined)).toBeNull();
    expect(attachmentLimitError(null)).toBeNull();
    expect(attachmentLimitError({ name: "x" })).toBeNull();
  });

  it("returns null for an empty array and for in-budget attachments", () => {
    expect(attachmentLimitError([])).toBeNull();
    expect(attachmentLimitError([attachment(1_000)])).toBeNull();
  });

  it("accepts a single file at exactly the per-file cap (boundary)", () => {
    expect(attachmentLimitError([attachment(MAX_ATTACHMENT_CHARS)])).toBeNull();
  });

  it("rejects one char over the per-file cap, naming the per-file limit", () => {
    const err = attachmentLimitError([attachment(MAX_ATTACHMENT_CHARS + 1, "huge.md")]);
    expect(err).toMatch(/per file/i);
    expect(err).toMatch(/50,001/);
    expect(err).toContain("huge.md");
  });

  it("rejects two mid-size files that together exceed the total, naming the total limit", () => {
    // 30k + 30k: each file passes per-file, together they pass nothing
    // else — the total check is the binding one.
    const err = attachmentLimitError([attachment(30_000), attachment(30_000)]);
    expect(err).toMatch(/total/i);
    expect(err).toMatch(/60,000/);
  });

  it("accepts exactly the count limit's worth of in-budget files…", () => {
    // One file is within count, per-file and total.
    expect(attachmentLimitError([attachment(20_000)])).toBeNull();
  });

  it("rejects more files than the count limit when each is individually in budget", () => {
    // 2 x 20k: per-file passes, total (40k) passes, only count fails.
    const err = attachmentLimitError([attachment(20_000), attachment(20_000)]);
    expect(err).toMatch(/too many attachments/i);
  });

  it("treats a missing or non-string inlineText as empty", () => {
    expect(attachmentLimitError([{ name: "a.md", mimeType: "text/markdown", tier: "text" }])).toBeNull();
    expect(attachmentLimitError([{ name: "a.md", mimeType: "text/markdown", tier: "text", inlineText: 42 }])).toBeNull();
  });
});

describe("generateTextLimitError", () => {
  const base = { projectName: "my-proj", summary: "A test" };

  it("pins the caps and keeps their sum inside the text budget", () => {
    expect(GENERATE_PROJECT_NAME_MAX_CHARS).toBe(100);
    expect(GENERATE_SUMMARY_MAX_CHARS).toBe(4_000);
    expect([GENERATE_FEATURES_MAX_CHARS, GENERATE_FEATURES_MAX_ITEMS]).toEqual([8_000, 100]);
    expect([GENERATE_CONSTRAINTS_MAX_CHARS, GENERATE_CONSTRAINTS_MAX_ITEMS]).toEqual([4_000, 50]);
    expect([GENERATE_TARGET_USERS_MAX_CHARS, GENERATE_TARGET_USERS_MAX_ITEMS]).toEqual([2_000, 30]);
    const sum =
      GENERATE_PROJECT_NAME_MAX_CHARS +
      GENERATE_SUMMARY_MAX_CHARS +
      GENERATE_FEATURES_MAX_CHARS +
      GENERATE_CONSTRAINTS_MAX_CHARS +
      GENERATE_TARGET_USERS_MAX_CHARS;
    expect(sum).toBeLessThanOrEqual(GENERATE_TEXT_BUDGET_CHARS);
  });

  it("passes non-objects and a body with only the required fields", () => {
    expect(generateTextLimitError(null)).toBeNull();
    expect(generateTextLimitError("x")).toBeNull();
    expect(generateTextLimitError(base)).toBeNull();
  });

  it("treats absent, null and empty optional arrays as passing", () => {
    expect(generateTextLimitError({ ...base, features: undefined })).toBeNull();
    expect(generateTextLimitError({ ...base, features: null, constraints: [], targetUsers: [] })).toBeNull();
    expect(generateTextLimitError({ ...base, summary: "" })).toBeNull();
  });

  it.each([
    ["projectName", GENERATE_PROJECT_NAME_MAX_CHARS],
    ["summary", GENERATE_SUMMARY_MAX_CHARS],
  ])("%s: at the cap passes, cap+1 fails", (field, cap) => {
    expect(generateTextLimitError({ ...base, [field]: "x".repeat(cap) })).toBeNull();
    expect(generateTextLimitError({ ...base, [field]: "x".repeat(cap + 1) })).toMatch(
      new RegExp(`^${field} is `)
    );
  });

  it.each([
    ["features", GENERATE_FEATURES_MAX_ITEMS, GENERATE_FEATURES_MAX_CHARS],
    ["constraints", GENERATE_CONSTRAINTS_MAX_ITEMS, GENERATE_CONSTRAINTS_MAX_CHARS],
    ["targetUsers", GENERATE_TARGET_USERS_MAX_ITEMS, GENERATE_TARGET_USERS_MAX_CHARS],
  ])("%s: item count and summed chars at the cap pass, +1 fails", (field, maxItems, maxChars) => {
    // Items at the max, one char each: inside the char cap.
    expect(generateTextLimitError({ ...base, [field]: Array.from({ length: maxItems }, () => "x") })).toBeNull();
    expect(generateTextLimitError({ ...base, [field]: Array.from({ length: maxItems + 1 }, () => "x") })).toMatch(
      new RegExp(`^${field} has `)
    );

    // Summed chars exactly at the cap across a few entries pass; +1 fails
    // although every entry is small (a longest-entry check would pass).
    const per = Math.floor(maxChars / 4);
    const atCap = [per, per, per, maxChars - 3 * per].map((n) => "x".repeat(n));
    expect(generateTextLimitError({ ...base, [field]: atCap })).toBeNull();
    expect(generateTextLimitError({ ...base, [field]: [...atCap, "x"] })).toMatch(
      new RegExp(`^${field} total ${(maxChars + 1).toLocaleString("en-US")} chars`)
    );

    // A single entry at the cap passes, cap+1 fails.
    expect(generateTextLimitError({ ...base, [field]: ["x".repeat(maxChars)] })).toBeNull();
    expect(generateTextLimitError({ ...base, [field]: ["x".repeat(maxChars + 1)] })).toMatch(/total/);
  });

  it.each([
    [{ summary: 1 }, /^summary must be a string/],
    [{ projectName: 5 }, /^projectName must be a string/],
    [{ summary: 0 }, /^summary must be a string/],
    [{ summary: false }, /^summary must be a string/],
    [{ projectName: 0 }, /^projectName must be a string/],
    [{ features: "x" }, /^features must be an array of strings/],
    [{ constraints: { 0: "x" } }, /^constraints must be an array of strings/],
    [{ features: [1] }, /^features must be an array of strings/],
    [{ targetUsers: ["ok", null] }, /^targetUsers must be an array of strings/],
  ])("refuses the wrong type %j", (patch, message) => {
    expect(generateTextLimitError({ ...base, ...patch })).toMatch(message);
  });

  it("reports the first violation in the documented field order when several are over", () => {
    const over = {
      projectName: "x".repeat(GENERATE_PROJECT_NAME_MAX_CHARS + 1),
      summary: "x".repeat(GENERATE_SUMMARY_MAX_CHARS + 1),
      features: Array.from({ length: GENERATE_FEATURES_MAX_ITEMS + 1 }, () => "f"),
      constraints: Array.from({ length: GENERATE_CONSTRAINTS_MAX_ITEMS + 1 }, () => "c"),
      targetUsers: Array.from({ length: GENERATE_TARGET_USERS_MAX_ITEMS + 1 }, () => "t"),
    };
    expect(generateTextLimitError(over)).toMatch(/^projectName /);
    const { projectName: _p, ...noName } = over;
    expect(generateTextLimitError({ ...base, ...noName })).toMatch(/^summary /);
    const { summary: _s, ...noSummary } = noName;
    expect(generateTextLimitError({ ...base, ...noSummary })).toMatch(/^features /);
    const { features: _f, ...noFeatures } = noSummary;
    expect(generateTextLimitError({ ...base, ...noFeatures })).toMatch(/^constraints /);
    const { constraints: _c, ...onlyUsers } = noFeatures;
    expect(generateTextLimitError({ ...base, ...onlyUsers })).toMatch(/^targetUsers /);
  });

  it("checks the item count before the summed chars within one array", () => {
    const features = Array.from({ length: GENERATE_FEATURES_MAX_ITEMS + 1 }, () =>
      "x".repeat(GENERATE_FEATURES_MAX_CHARS)
    );
    expect(generateTextLimitError({ ...base, features })).toMatch(/^features has /);
  });

  it("counts characters untrimmed: a whitespace-only entry over the cap fails", () => {
    expect(
      generateTextLimitError({ ...base, features: [" ".repeat(GENERATE_FEATURES_MAX_CHARS + 1)] })
    ).toMatch(/^features total /);
    expect(generateTextLimitError({ ...base, features: [" ".repeat(GENERATE_FEATURES_MAX_CHARS)] })).toBeNull();
  });

  it.each([["''", ""], ["0", 0], ["false", false]])(
    "a falsy non-array features value %s fails with the array-type error",
    (_label, features) => {
      expect(generateTextLimitError({ ...base, features })).toMatch(/^features must be an array of strings/);
    }
  );

  it("treats a null summary as absent (the required-field check is the caller's job)", () => {
    expect(generateTextLimitError({ ...base, summary: null })).toBeNull();
  });

  describe("JSON-escaped width", () => {
    const esc = (s: string) => JSON.stringify(s).length - 2;

    it("keeps the worst case at the caps (control characters) inside the text budget", () => {
      // Each field filled with U+0001 (6 escaped chars each) up to its cap.
      const fill = (cap: number) => "\u0001".repeat(Math.floor(cap / 6));
      const worst = {
        projectName: fill(GENERATE_PROJECT_NAME_MAX_CHARS),
        summary: fill(GENERATE_SUMMARY_MAX_CHARS),
        features: [fill(GENERATE_FEATURES_MAX_CHARS)],
        constraints: [fill(GENERATE_CONSTRAINTS_MAX_CHARS)],
        targetUsers: [fill(GENERATE_TARGET_USERS_MAX_CHARS)],
      };
      expect(generateTextLimitError(worst)).toBeNull();
      const escaped =
        esc(worst.projectName) +
        esc(worst.summary) +
        esc(worst.features[0]) +
        esc(worst.constraints[0]) +
        esc(worst.targetUsers[0]);
      expect(escaped).toBeGreaterThan(0.9 * 18_100);
      expect(escaped).toBeLessThanOrEqual(GENERATE_TEXT_BUDGET_CHARS);
    });

    it.each([
      ["a quote", '"', 2],
      ["a control character", "\u0001", 6],
    ])("summary: %s is counted at its escaped width, the cap passes and one more fails", (_label, ch, width) => {
      const n = Math.floor(GENERATE_SUMMARY_MAX_CHARS / width);
      const atCap = ch.repeat(n) + "x".repeat(GENERATE_SUMMARY_MAX_CHARS - n * width);
      expect(esc(atCap)).toBe(GENERATE_SUMMARY_MAX_CHARS);
      expect(generateTextLimitError({ ...base, summary: atCap })).toBeNull();
      expect(generateTextLimitError({ ...base, summary: atCap + "x" })).toMatch(
        new RegExp(`^summary is ${(GENERATE_SUMMARY_MAX_CHARS + 1).toLocaleString("en-US")} chars`)
      );
    });

    it("array entries: the summed escaped width is capped, not the string length", () => {
      const atCap = ['"'.repeat(GENERATE_TARGET_USERS_MAX_CHARS / 2)];
      expect(generateTextLimitError({ ...base, targetUsers: atCap })).toBeNull();
      expect(generateTextLimitError({ ...base, targetUsers: [...atCap, "x"] })).toMatch(/^targetUsers total /);
    });
  });
});

describe("public/openapi.json ProjectRequest caps", () => {
  const spec = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../public/openapi.json"), "utf-8")
  ) as { components: { schemas: { ProjectRequest: { properties: Record<string, { maxLength?: number; maxItems?: number }> } } } };
  const props = spec.components.schemas.ProjectRequest.properties;

  it("carries maxLength and maxItems equal to the constants", () => {
    expect(props.projectName.maxLength).toBe(GENERATE_PROJECT_NAME_MAX_CHARS);
    expect(props.summary.maxLength).toBe(GENERATE_SUMMARY_MAX_CHARS);
    expect(props.features.maxItems).toBe(GENERATE_FEATURES_MAX_ITEMS);
    expect(props.constraints.maxItems).toBe(GENERATE_CONSTRAINTS_MAX_ITEMS);
    expect(props.targetUsers.maxItems).toBe(GENERATE_TARGET_USERS_MAX_ITEMS);
  });
});
