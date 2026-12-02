// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The "Extract changelog for this version" step of .github/workflows/release.yml
 * turns the `## [<version>]` section of CHANGELOG.md into the body of the
 * GitHub Release. It used to always report success, so a tag pushed while
 * CHANGELOG.md still had only `## [Unreleased]` (or with a section of blank
 * lines) published a release with an empty body. The step now fails when the
 * extracted notes hold no non-whitespace character.
 *
 * The test does not re-implement the shell: it parses the workflow, takes the
 * `run` script of that one step and runs it with `sh` in a temp directory that
 * holds a fixture CHANGELOG.md, with VERSION set the way the step's `env`
 * mapping sets it. A change to the step is therefore covered automatically.
 */

const ROOT = path.resolve(__dirname, "../..");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "release.yml");
const STEP_NAME = "Extract changelog for this version";

// js-yaml is not a direct dependency (it arrives through swagger-ui-react and
// is pinned by `overrides`) and ships no types here, so it is loaded with the
// minimal local signature tests/unit/ops-config.test.ts uses.
const { load } = createRequire(import.meta.url)("js-yaml") as { load: (text: string) => unknown };

type Obj = Record<string, unknown>;

function extractStep(): Obj {
  const doc = load(readFileSync(WORKFLOW, "utf-8")) as Obj;
  const jobs = doc.jobs as Obj;
  const steps = ((jobs.release as Obj).steps as Obj[]).filter(
    (step) => step.name === STEP_NAME,
  );
  expect(steps.length, `expected exactly one "${STEP_NAME}" step in release.yml`).toBe(1);
  return steps[0];
}

let script = "";
let dirs: string[] = [];

beforeAll(() => {
  const step = extractStep();
  expect(typeof step.run).toBe("string");
  script = step.run as string;
  // The script reads the version from the environment (ENVIRON["VERSION"] in
  // awk, $VERSION in the messages), which the step's `env` fills from the tag;
  // the test injects the same variable, so this mapping is pinned rather than
  // assumed.
  const env = step.env as Obj | undefined;
  expect(env, `the "${STEP_NAME}" step no longer passes VERSION from the tag`).toBeTruthy();
  expect(String(env?.VERSION)).toContain("steps.version.outputs.version");
});

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** Run the step's own script in a fresh directory holding `changelog`. */
function runExtract(version: string, changelog: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "pf-release-notes-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "CHANGELOG.md"), changelog);
  // The child gets only what the script needs, as in
  // tests/integration/check-migrations-script.test.ts.
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", VERSION: version };
  const r = spawnSync("sh", ["-c", script], {
    cwd: dir,
    encoding: "utf-8",
    timeout: 30_000,
    env: childEnv as NodeJS.ProcessEnv,
  });
  const notes = readFileSync(path.join(dir, "release_notes.md"), "utf-8");
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, notes };
}

const CHANGES = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Fixed",
  "",
  "- pending work",
  "",
].join("\n");

describe("release.yml changelog extraction", () => {
  it("extracts a version section that has content and reports success", () => {
    const r = runExtract(
      "1.2.3",
      `${CHANGES}## [1.2.3]\n\n- shipped fix\n- shipped docs\n\n## [1.2.2]\n\n- older notes\n`,
    );
    expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
    expect(r.notes).toContain("- shipped fix");
    expect(r.notes).toContain("- shipped docs");
    expect(r.notes).not.toContain("- older notes");
    expect(r.notes).not.toContain("pending work");
    expect(r.stdout).toContain("Release notes extracted for v1.2.3");
  });

  it("fails when CHANGELOG.md has no section for the tag", () => {
    const r = runExtract("1.3.0", `${CHANGES}## [1.2.3]\n\n- shipped fix\n`);
    expect(r.status).not.toBe(0);
    expect(r.notes).toBe("");
    expect(r.stderr).toContain("1.3.0");
    expect(r.stderr).toContain("CHANGELOG.md");
    expect(r.stdout).not.toContain("Release notes extracted");
  });

  it("fails when the section of the tag holds only blank lines", () => {
    const r = runExtract(
      "1.4.0",
      `${CHANGES}## [1.4.0]\n\n   \n\t\n\n## [1.3.0]\n\n- shipped fix\n`,
    );
    expect(r.status).not.toBe(0);
    expect(r.notes.trim()).toBe("");
    expect(r.stderr).toContain("1.4.0");
    expect(r.stdout).not.toContain("Release notes extracted");
  });

  it("does not let one version match a neighbouring version that differs in digit count", () => {
    // The awk pattern is built by string concatenation, so the dots of the
    // version stay regex wildcards. The two fixture pairs pin what still keeps
    // a tag out of its neighbour's section: 1.1.0 and 1.10.0 differ at a
    // position where the pattern demands a literal digit, so they cannot
    // collide even with wildcard dots; 1.2.1 and 1.2.10 are identical up to
    // the extra digit, so the closing `]` of the pattern is the only thing
    // separating them (without it the tag 1.2.1 prefix-matches the heading
    // `## [1.2.10]`). Both directions of both pairs are checked, and the
    // second pair in both heading orders, so a neighbour before or after the
    // tag's own section is excluded either way.
    const fixture = `${CHANGES}## [1.10.0]\n\n- ten notes\n\n## [1.1.0]\n\n- one notes\n`;
    const low = runExtract("1.1.0", fixture);
    expect(low.status, `${low.stderr}\n${low.stdout}`).toBe(0);
    expect(low.notes).toContain("- one notes");
    expect(low.notes).not.toContain("- ten notes");
    const high = runExtract("1.10.0", fixture);
    expect(high.status, `${high.stderr}\n${high.stdout}`).toBe(0);
    expect(high.notes).toContain("- ten notes");
    expect(high.notes).not.toContain("- one notes");
    const closeDigits = `${CHANGES}## [1.2.10]\n\n- ten\n\n## [1.2.1]\n\n- one\n`;
    const lowClose = runExtract("1.2.1", closeDigits);
    expect(lowClose.status, `${lowClose.stderr}\n${lowClose.stdout}`).toBe(0);
    expect(lowClose.notes).toContain("- one");
    expect(lowClose.notes).not.toContain("- ten");
    const highClose = runExtract("1.2.10", closeDigits);
    expect(highClose.status, `${highClose.stderr}\n${highClose.stdout}`).toBe(0);
    expect(highClose.notes).toContain("- ten");
    expect(highClose.notes).not.toContain("- one");
    const reversed = `${CHANGES}## [1.2.1]\n\n- one\n\n## [1.2.10]\n\n- ten\n`;
    const lowReversed = runExtract("1.2.1", reversed);
    expect(lowReversed.status, `${lowReversed.stderr}\n${lowReversed.stdout}`).toBe(0);
    expect(lowReversed.notes).toContain("- one");
    expect(lowReversed.notes).not.toContain("- ten");
    const highReversed = runExtract("1.2.10", reversed);
    expect(highReversed.status, `${highReversed.stderr}\n${highReversed.stdout}`).toBe(0);
    expect(highReversed.notes).toContain("- ten");
    expect(highReversed.notes).not.toContain("- one");
  });
});
