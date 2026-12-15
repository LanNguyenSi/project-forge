import { expect } from "vitest";

/**
 * Shared linear-scaling measurement for pattern time budgets.
 * Timing an input at one size cannot tell a fast machine from a linear
 * pattern, so the ratio of two sizes carries the assertion and no absolute
 * ceiling is used anywhere: a loaded machine scales both sides together.
 *
 * The ratio compares one pass over `large` with ten passes over `small`
 * (same total bytes; a single small pass against a single large one,
 * bounded at 20x for a 10x size ratio, left only 2x headroom and failed on
 * CI runners). The minimum of 5 rounds is taken on each side. Linear code
 * lands near 1, quadratic code near the size ratio (10); the bound is 5.
 * The function under test is a parameter so every module can be measured
 * with the same code.
 */
export const repeated = (unit: string, bytes: number): string =>
  unit.repeat(Math.ceil(bytes / unit.length));

/** Ratio of one pass over `large` to 10 passes over `small`; near 1 when linear. */
export function scalingRatio(
  fn: (input: string) => unknown,
  small: string,
  large: string
): number {
  let smallBest = Number.POSITIVE_INFINITY;
  let largeBest = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 5; round++) {
    let t0 = performance.now();
    for (let pass = 0; pass < 10; pass++) fn(small);
    smallBest = Math.min(smallBest, performance.now() - t0);
    t0 = performance.now();
    fn(large);
    largeBest = Math.min(largeBest, performance.now() - t0);
  }
  return largeBest / smallBest;
}

export function expectRatioLinear(
  fn: (input: string) => unknown,
  small: string,
  large: string
): void {
  expect(scalingRatio(fn, small, large)).toBeLessThan(5);
}
