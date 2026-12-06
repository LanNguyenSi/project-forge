/**
 * HTTP client for the agent-planforge service.
 *
 * Sole path for invoking planforge + scaffoldkit from project-forge.
 * ADR-0002 decoupling — see
 * `docs/adrs/0002-tool-decoupling-service-boundary.md`.
 *
 * Shape of the exchange:
 *   1. POST the planforge input JSON to `${PLANFORGE_URL}/api/generate` with
 *      a Bearer `PLANFORGE_SERVICE_TOKEN`.
 *   2. Server streams SSE events — `progress` lines forwarded as-is to the
 *      caller's optional `onProgress` hook, plus a final `done` event
 *      carrying `outputTarGz` (base64 gzipped tarball) and a structured
 *      `scaffoldkit` field describing whether the in-container scaffold
 *      ran cleanly.
 *   3. Client untars `outputTarGz` into the caller-supplied `outdir`. The
 *      tar packs directory *contents* (server does `tar -C <dir> .`), so
 *      extracting straight into `outdir` reproduces the layout planforge
 *      produced on its side — planning artifacts AND scaffolded project
 *      files together, no nested `out/` folder.
 *   4. Downstream code (`resolvePlanforgeOutputPaths`, post-scaffold
 *      review, preview read) keeps reading from `outdir` exactly as
 *      before. scaffoldkit is no longer invoked client-side.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import type { Stats } from "node:fs";
import * as path from "node:path";

export interface RunPlanforgeOptions {
  /** Base URL of the planforge service, e.g. `http://planforge:8223`. */
  baseUrl: string;
  /** Shared service token (PLANFORGE_SERVICE_TOKEN). */
  token: string;
  /** The planforge input payload — same shape the CLI's `--input` accepts. */
  input: unknown;
  /**
   * Optional attachments forwarded as planforge's top-level `attachments`
   * field (v0.1a contract, text-tier ingest in v0.1b). Kept opaque here
   * to avoid coupling this client to the Attachment interface's concrete
   * shape — the server validates and rejects with 400 on malformed entries.
   */
  attachments?: unknown[];
  /** Local directory to extract the CLI output into. Must already exist. */
  outdir: string;
  /**
   * Optional stream sink for SSE `progress` lines. The string passed is the
   * raw stdout/stderr line the CLI wrote — matches the old subprocess-stdout
   * contract so existing progress UIs don't have to change.
   */
  onProgress?: (line: string, stream: "stdout" | "stderr") => void;
  /** Request timeout in ms. The whole POST + SSE + untar cycle. */
  timeoutMs?: number;
}

export interface ScaffoldkitResult {
  invoked: boolean;
  exitCode?: number;
  stderr?: string;
  /**
   * Reason scaffoldkit did not run. Mirrors agent-planforge
   * `server/src/generate.ts` `ScaffoldkitResult.skipped`:
   *   - `no_input`         CLI didn't write scaffoldkit-input.json (ENOENT)
   *   - `input_unreadable` file exists but JSON.parse / IO failed (CLI bug)
   *   - `opt_out`          caller passed `scaffold: false`
   *   - `not_installed`    SCAFFOLDKIT_PYTHON binary is missing (dev/tests)
   * Keep in sync with the server union; an unknown string flows through
   * verbatim via the `?? "unknown"` fallback in `assertScaffoldkitRan`.
   */
  skipped?: "no_input" | "input_unreadable" | "opt_out" | "not_installed";
  /**
   * Populated only when `skipped === "input_unreadable"`. Carries the
   * underlying error message (JSON.parse text or IO errno) so callers
   * can distinguish a CLI bug from a permission issue without rerunning.
   */
  inputReadError?: string;
}

export interface PlanforgeRunResult {
  requestId: string;
  planOutput: unknown;
  scaffoldkitInput: unknown | null;
  /**
   * Populated unconditionally by the planforge service (post v0.1.0+).
   * `undefined` only on the transition deploys that predate the
   * scaffoldkit-in-service contract. Callers that expect a scaffolded
   * repo MUST assert `scaffoldkit?.invoked === true && exitCode === 0`
   * before publishing — otherwise the tarball contains planning
   * artifacts only and the published repo will look empty to the user.
   */
  scaffoldkit?: ScaffoldkitResult;
}

export class PlanforgeClientError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "PlanforgeClientError";
  }
}

/**
 * Route-side guard: throw if the planforge service didn't actually run
 * scaffoldkit. Without this, a misconfigured planforge container (e.g.
 * missing SCAFFOLDKIT_PYTHON → `skipped: "not_installed"`) would return
 * a tarball with planning artifacts only, and a downstream publish would
 * push a nearly-empty repo to the user's GitHub with no error signal.
 * Fail loud at the service boundary instead.
 *
 * Tolerant on `undefined` — older planforge deploys that predate the
 * scaffoldkit-in-service contract don't populate this field; we skip
 * the assertion in that case so the client stays backward-compatible.
 */
export function assertScaffoldkitRan(result: PlanforgeRunResult): void {
  const sk = result.scaffoldkit;
  if (!sk) return;
  if (sk.invoked && sk.exitCode === 0) return;
  if (sk.invoked) {
    throw new PlanforgeClientError(
      `scaffoldkit ran but exited ${sk.exitCode ?? "unknown"}: ${sk.stderr?.slice(0, 200) ?? "no stderr"}`,
    );
  }
  const reason = sk.skipped ?? "unknown";
  const detail =
    sk.skipped === "input_unreadable" && sk.inputReadError
      ? ` (${sk.inputReadError})`
      : "";
  throw new PlanforgeClientError(
    `scaffoldkit did not run (skipped: ${reason}${detail}); published repo would be missing scaffolded files`,
  );
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export async function runPlanforgeViaHttp(
  options: RunPlanforgeOptions,
): Promise<PlanforgeRunResult> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("planforge HTTP call timed out")),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const res = await fetch(`${options.baseUrl.replace(/\/$/, "")}/api/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.token}`,
        Accept: "text/event-stream",
      },
      // `scaffold: true` is the server's default, but sending it explicitly
      // pins the intent in the wire format. If a future planforge release
      // flips the default to false, this keeps project-forge's contract
      // stable.
      //
      // `attachments` is only added when present — a caller with no
      // attachments produces a body identical to the pre-v0.1 shape, so
      // older planforge deploys that predate the attachments contract
      // keep working.
      body: JSON.stringify({
        input: options.input,
        scaffold: true,
        ...(options.attachments !== undefined ? { attachments: options.attachments } : {}),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      // Body may carry a JSON error message; try but tolerate plain text.
      const body = await res.text().catch(() => "");
      throw new PlanforgeClientError(
        `planforge service returned ${res.status}: ${body.slice(0, 500)}`,
        res.status,
      );
    }
    if (!res.body) {
      throw new PlanforgeClientError("planforge service returned an empty body");
    }

    // SSE is a sequence of `event:` + `data:` blocks separated by blank
    // lines. No off-the-shelf parser — the service writes simple frames
    // (one `event:` line, one `data:` line, then `\n\n`) so we unfold them
    // in-place instead of pulling an sse-client dep.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let doneEvent: {
      requestId: string;
      planOutput: unknown;
      scaffoldkitInput: unknown | null;
      outputTarGz?: string;
      scaffoldkit?: ScaffoldkitResult;
    } | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let frameEnd: number;
      while ((frameEnd = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, frameEnd);
        buf = buf.slice(frameEnd + 2);
        const event = /^event:\s*(.*)$/m.exec(frame)?.[1]?.trim() ?? "message";
        const data = /^data:\s*(.*)$/m.exec(frame)?.[1] ?? "";
        if (!data) continue;
        if (event === "progress") {
          if (options.onProgress) {
            try {
              const payload = JSON.parse(data) as {
                line?: string;
                stream?: "stdout" | "stderr";
              };
              if (payload.line) options.onProgress(payload.line, payload.stream ?? "stdout");
            } catch {
              // Malformed progress frames aren't worth aborting the run.
            }
          }
        } else if (event === "done") {
          doneEvent = JSON.parse(data);
        } else if (event === "error") {
          const payload = JSON.parse(data) as { message?: string; exitCode?: number };
          throw new PlanforgeClientError(
            `planforge error (exit ${payload.exitCode ?? "unknown"}): ${payload.message ?? "no message"}`,
          );
        }
      }
    }

    if (!doneEvent) {
      throw new PlanforgeClientError("planforge stream ended without a done event");
    }
    if (!doneEvent.outputTarGz) {
      // Older deploys before feat/generate-returns-tarball shipped would
      // hit this — once the fleet is on the tarball contract (current
      // deploy state, 2026-04-18+), this branch is unreachable.
      throw new PlanforgeClientError(
        "planforge done event did not include outputTarGz — service deploy predates the tarball contract",
      );
    }

    await extractTarGzInto(options.outdir, doneEvent.outputTarGz);

    return {
      requestId: doneEvent.requestId,
      planOutput: doneEvent.planOutput,
      scaffoldkitInput: doneEvent.scaffoldkitInput ?? null,
      scaffoldkit: doneEvent.scaffoldkit,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Pipe the base64 gzipped tarball into `tar -xzf - -C outdir`. Going
 * through the system `tar` binary keeps the dep tree minimal and matches
 * what the server-side wrote it with, so round-trip semantics (empty dirs,
 * modes) can't drift between packer and unpacker.
 *
 * `--no-same-owner` keeps extraction independent of the packer's uid: the
 * app container runs with every capability dropped (no CHOWN), where GNU tar
 * running as root would otherwise try to chown each entry to the archive's
 * owner and fail with "Cannot change ownership". Extracted files belong to
 * the extracting user instead.
 *
 * tar extracts symbolic links, hardlinks and special files from the archive,
 * and the flags above cannot filter them, so after a clean exit the tree is
 * walked with `lstat` and refused when it holds one (`findDisallowedEntry`,
 * below). Genuine planforge output has none.
 *
 * The Next.js production image (node:24-slim, see
 * `Dockerfile`) has GNU tar preinstalled. Bind-mount-based dev on the
 * host also has it.
 */
async function extractTarGzInto(outdir: string, base64: string): Promise<void> {
  const buf = Buffer.from(base64, "base64");
  return new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["-xzf", "-", "--no-same-owner", "-C", outdir], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new PlanforgeClientError(`tar exited ${code}: ${stderr.trim()}`));
        return;
      }
      // tar has no per-entry filter, so links and special files are caught
      // after the fact. The caller's existing cleanup removes the temp dir
      // when this rejects.
      findDisallowedEntry(outdir).then((found) => {
        if (found) {
          reject(
            new PlanforgeClientError(
              `planforge archive contains a ${found.kind}: ${JSON.stringify(found.path)}`,
            ),
          );
        } else {
          resolve();
        }
      }, reject);
    });
    // tar can exit before consuming stdin (an archive it cannot open fails on
    // the first block while the pipe still holds the rest of the payload); the
    // remaining write then emits EPIPE on child.stdin. Without a listener that
    // escapes as an uncaught 'write EPIPE'; the exit code reported by the
    // close handler above is the failure the caller is supposed to see.
    child.stdin.on("error", () => {});
    child.stdin.end(buf);
  });
}

/**
 * Post-extraction check for the planforge output tree.
 *
 * The archive is unpacked by the system `tar`, which has no per-entry filter:
 * GNU tar and bsdtar both extract symbolic links, hardlinks and special files
 * (FIFOs, sockets, devices). A link that survives extraction would be followed
 * by every later read of the tree (the preview walk, the artifact readers, the
 * publish step), so the tree is refused as a whole when it holds one. Genuine
 * planforge output is plain files and directories.
 *
 * The walk uses `lstat` and never descends through a link, so a symlinked
 * directory is reported, not entered.
 */
function describeKind(stat: Stats): string | null {
  if (stat.isSymbolicLink()) return "symbolic link";
  if (stat.isDirectory()) return null;
  if (stat.isFile()) {
    // A hardlink has another name for the same inode, inside or outside the
    // tree. Either way the content is not owned by this extraction.
    return stat.nlink > 1 ? "hardlink" : null;
  }
  if (stat.isFIFO()) return "FIFO";
  if (stat.isSocket()) return "socket";
  if (stat.isBlockDevice() || stat.isCharacterDevice()) return "device file";
  return "special file";
}

export interface DisallowedEntry {
  /** Human-readable kind, e.g. "symbolic link" or "hardlink". */
  kind: string;
  /** Path relative to the walked root, with `/` separators. */
  path: string;
}

const GIT_METADATA_KIND = "git metadata entry";

/**
 * The tree later becomes a repository root that is `git init`-ed and
 * committed. An existing `.git` directory would keep its `hooks/` (run by the
 * commit) and `config` (`core.hooksPath`, `core.fsmonitor`), and a `.git`
 * file redirects git to another directory with `gitdir:`. So any entry named
 * `.git`, in any ASCII letter case (git itself refuses it as a path
 * component), at any depth and of any kind, is refused. Names that merely
 * start with `.git` (`.github`, `.gitignore`, `.gitattributes`, `.gitkeep`,
 * `.gitmodules`) are ordinary files and stay allowed.
 */
function isGitMetadataName(name: string): boolean {
  return name.toLowerCase() === ".git";
}

const FORGE_BOOKKEEPING_KIND = "forge bookkeeping entry";

/**
 * The generate routes record the session owner in `.forge-meta.json` at the
 * root of the session dir, and the v1 publish route takes its lock with
 * `.forge-published` there. Both are read back as trusted state (owner check,
 * TTL, repository name, 409 on publish), so an archive entry with either name
 * at the root would replace or pre-seed forge's own record. The name is
 * compared after `normalize("NFKC")` and after ASCII case folding: a
 * normalization- or case-insensitive filesystem folds a Unicode compatibility
 * alias (U+017F long s for `s`, U+FF4A fullwidth `j` for `j`) onto the same
 * file as the plain name, so such an alias is the same entry as the real name
 * there and is refused too. Only the root is read: entries with these names
 * deeper in the tree are ordinary files, and names that merely contain them
 * (`.forge-meta.json.bak`) are different names.
 */
function isForgeBookkeepingName(name: string): boolean {
  const folded = name.normalize("NFKC").toLowerCase();
  return folded === ".forge-meta.json" || folded === ".forge-published";
}

/**
 * Returns the first entry under `root` (sorted order, depth first) that is a
 * `.git` entry at any depth or a forge bookkeeping entry at the root (both
 * checked by name before the kind, and never entered), or anything but a
 * regular file with one name or a directory, or null when the tree is plain.
 * A link's target is never read or reported.
 */
export async function findDisallowedEntry(root: string): Promise<DisallowedEntry | null> {
  const walk = async (dir: string): Promise<DisallowedEntry | null> => {
    const names = (await fs.readdir(dir)).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = () => path.relative(root, full).split(path.sep).join("/");
      // Name rule first: a `.git` entry of any kind is refused before the
      // kind check and is never entered.
      if (isGitMetadataName(name)) {
        return { kind: GIT_METADATA_KIND, path: rel() };
      }
      // Same for forge's own bookkeeping names, at the walk root only.
      if (dir === root && isForgeBookkeepingName(name)) {
        return { kind: FORGE_BOOKKEEPING_KIND, path: rel() };
      }
      const stat = await fs.lstat(full);
      const kind = describeKind(stat);
      if (kind) {
        return { kind, path: rel() };
      }
      if (stat.isDirectory()) {
        const found = await walk(full);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(root);
}
