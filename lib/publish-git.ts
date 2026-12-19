import { runCommand } from "@/lib/subprocess";
import { excludePlanforgeArtifactsFromPublish, prunePublishedPlanforgeIndex } from "@/lib/planforge-output";

/**
 * Environment for the git calls of a publish.
 *
 * The publish routes run `git init`, `add`, `commit` and `push` inside the
 * session directory, a tree that came from outside (a planforge archive).
 * This guard switches off hooks and the fsmonitor command at command scope
 * (`GIT_CONFIG_COUNT` pairs rank above repository, global and system config).
 * The count is set to exactly the two pairs below and the keys 0 and 1 are
 * overwritten, so a `GIT_CONFIG_COUNT` or a pair inherited from the outer
 * environment cannot add a third entry or change ours. `GIT_CONFIG_PARAMETERS`
 * is read after the pairs and would win, so it is dropped, together with the
 * variables that would point git at another repository, work tree or index.
 * The credential is never handed through a `GIT_CONFIG_*` pair either: the
 * count stays at the two pairs below, so the token cannot enter a config file.
 *
 * Other config-driven programs (filter and diff drivers selected by a tree's
 * `.gitattributes`, credential helpers, commit signing) only run when host
 * config defines them; this guard relies on that config being clean.
 */
const DROPPED = ["GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] as const;

export function publishGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const rest: NodeJS.ProcessEnv = { ...base };
  for (const name of DROPPED) delete rest[name];
  return {
    ...rest,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
  };
}

export interface PublishCommitOptions {
  /** The session directory the initial commit is made in. */
  projectDir: string;
  /** The plain clone URL of the fresh repository, no credential in it. */
  cloneUrl: string;
  /** The decrypted GitHub token, used only for the one push. */
  token: string;
  /** The message of the single initial commit. */
  commitMessage: string;
  /** Bound for the git calls other than the push (GIT_COMMAND_TIMEOUT_MS). */
  commandTimeoutMs: number;
  /** Bound for the push (GIT_PUSH_TIMEOUT_MS). */
  pushTimeoutMs: number;
}

/**
 * The authenticated push every publish route shares, and the only place that
 * combines the token with a repository URL.
 *
 * It makes the single initial commit and pushes it to `main` with hooks and
 * the fsmonitor off (`publishGitEnv`) and `--no-verify` on both the commit and
 * the push. It never writes the token into the repository: the push goes to the
 * authenticated URL as a one-off argument, not to a named remote, and without
 * `-u`, so git records no `remote.origin.url` and no `branch.main.remote` and
 * the token never reaches `.git/config` or any reflog. What is left on disk
 * under `.git` after this function is the commit and the local refs, on a
 * successful push and on a failed or timed-out one alike; it does not depend on
 * the outcome and no later "neutralising" step is needed, so a crash or a
 * timeout in the middle of the push cannot leave the token behind either.
 *
 * While the push runs the token is visible in the git process arguments, as it
 * was before; that is out of scope here.
 */
export async function publishInitialCommit(opts: PublishCommitOptions): Promise<void> {
  const { projectDir, cloneUrl, token, commitMessage, commandTimeoutMs, pushTimeoutMs } = opts;

  const git = (args: string[], timeoutMs: number) =>
    runCommand("git", args, { cwd: projectDir, timeoutMs, env: publishGitEnv() });

  // Inject the token as the username of the one push URL (GitHub's documented
  // `x-access-token` form); the token is never stored, only passed to this one
  // process. The URL never reaches a remote, so nothing writes it to `.git`.
  const pushUrl = cloneUrl.replace(/^https:\/\//, `https://x-access-token:${token}@`);

  await git(["init", "-b", "main"], commandTimeoutMs);
  await excludePlanforgeArtifactsFromPublish(projectDir);
  await prunePublishedPlanforgeIndex(projectDir);
  await git(["config", "user.email", "forge@project-forge.dev"], commandTimeoutMs);
  await git(["config", "user.name", "project-forge"], commandTimeoutMs);
  await git(["add", "-A"], commandTimeoutMs);
  await git(["commit", "--no-verify", "-m", commitMessage], commandTimeoutMs);
  await git(["push", "--no-verify", pushUrl, "main:main"], pushTimeoutMs);
}
