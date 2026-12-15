import { describe, expect, it } from "vitest";
import { scrubSecrets } from "@/lib/scrub-secrets";
import { expectRatioLinear, repeated } from "./linear-timing";

/**
 * Log-side credential masking (lib/scrub-secrets); the client-facing side is
 * pinned in summarize-publish-error.test.ts. Also a linearity budget for the
 * x-access-token pattern: an unbounded `[^@]+` class backtracks quadratically
 * when the text repeats the `x-access-token:` prefix without a closing `@`,
 * so the class stays bounded (`[^@\s/]`); and an unbounded run of the bounded
 * class is only stopped early by the length cap when the repeats carry no
 * separator at all. Both are pinned by scaling (helper linear-timing.ts),
 * not by absolute time ceilings.
 */
describe("scrubSecrets", () => {
  it("masks the x-access-token userinfo form and keeps the rest of the URL", () => {
    expect(scrubSecrets("push to https://x-access-token:ghs_abc@github.com/o/r.git failed")).toBe(
      "push to https://***@github.com/o/r.git failed",
    );
  });

  it("masks plain https userinfo and bare GitHub token shapes", () => {
    const out = scrubSecrets(
      "https://ghu_tok@github.com/o/r ghp_AbC123 gho_x ghs_y github_pat_11ABC0_DEF",
    );
    expect(out).toContain("https://***@github.com/o/r");
    expect(out).toContain("ghp_***");
    expect(out).toContain("gho_***");
    expect(out).toContain("ghs_***");
    expect(out).toContain("github_pat_***");
    expect(out).not.toContain("AbC123");
    expect(out).not.toContain("11ABC0_DEF");
  });

  it("leaves an x-access-token prefix with no closing @ untouched", () => {
    expect(scrubSecrets("x-access-token:")).toBe("x-access-token:");
  });

  it("scales linearly on 2 MB of x-access-token line prefixes separated by newlines", () => {
    // Realistic adversarial stderr: many log lines each ending in the
    // credential prefix with no closing "@" (newline-separated). An
    // unbounded [^@]+ class then backtracks across every following line
    // from every anchor position (quadratic); the capped run excludes the
    // separator and fails each anchor in one step (linear). Anchors are
    // spaced by ~7 KB of inert filler rather than packed: packed, an
    // unbounded class would scan to the end of the text from every
    // anchor and take minutes per pass; spaced, it still grows
    // quadratically and fails the ratio within seconds.
    const unit = "x-access-token:\n" + "x".repeat(7000);
    const small = repeated(unit, 200 * 1024);
    const large = repeated(unit, 2000 * 1024);
    expect(large.length).toBeGreaterThanOrEqual(2000 * 1024);
    expect(scrubSecrets(large)).toBe(large);
    expectRatioLinear(scrubSecrets, small, large);
  });

  it("scales linearly on packed x-access-token prefixes with no separator", () => {
    // Without whitespace or "/" between the repeats only the length cap
    // keeps the scan linear. Packed is the point here, so the sizes stay
    // small: a capless pattern at this size takes seconds per pass, which
    // bounds the mutant run instead of hanging the suite.
    const unit = "x-access-token:";
    const small = repeated(unit, 20 * 1024);
    const large = repeated(unit, 200 * 1024);
    expect(large.length).toBeGreaterThanOrEqual(200 * 1024);
    expect(scrubSecrets(large)).toBe(large);
    expectRatioLinear(scrubSecrets, small, large);
  });

  it("masks a scheme-less x-access-token credential of 200 characters", () => {
    expect(scrubSecrets(`x-access-token:${"z".repeat(200)}@github.com`)).toBe("x-access-token:***@github.com");
  });

  it("falls back to the bare-token mask for a ghs_ token longer than the cap", () => {
    expect(scrubSecrets(`x-access-token:ghs_${"a".repeat(300)}@github.com`)).toBe("x-access-token:ghs_***@github.com");
  });

  it("still masks a long but realistic token", () => {
    const token = "ghs_" + "a".repeat(200);
    expect(scrubSecrets(`https://x-access-token:${token}@github.com/o/r.git`)).toBe("https://***@github.com/o/r.git");
  });
});
