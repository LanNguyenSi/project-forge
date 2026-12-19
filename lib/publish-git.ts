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
 * The credential is not passed through a `GIT_CONFIG_*` pair of this base
 * environment; the one push adds its own pairs (see `publishInitialCommit`),
 * none of them holds the token.
 *
 * Other config-driven programs (filter and diff drivers selected by a tree's
 * `.gitattributes`, commit signing) only run when host config defines them;
 * this guard relies on that config being clean. Credential helpers are handled
 * by the push itself, which clears every configured one; URL rewrites and
 * `~/.netrc` are handled by the user name in the push URL (see `publishPush`).
 */
const DROPPED = [
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "PROJECT_FORGE_PUSH_TOKEN",
  // Where `sh` is bash, an inherited SHELLOPTS with xtrace makes the inline
  // credential helper print the token it expands.
  "SHELLOPTS",
  // An inherited GIT_TRACE_REDACT=0 lets a git trace print the Authorization
  // header, which holds the token.
  "GIT_TRACE_REDACT",
] as const;

/** The user name of the push URL and of the helper's answer. */
const PUSH_USER = "x-access-token";

/** The variable only the push process gets; the inline helper reads it. */
const PUSH_TOKEN_VAR = "PROJECT_FORGE_PUSH_TOKEN";

/**
 * Inline credential helper (a `!` helper: git runs it in `sh` with the action
 * appended, so `f get`). It answers `get` from the environment of the push and
 * ignores `store` and `erase`. The text names the variable and never holds the
 * token. POSIX `sh` only; `printf` is a builtin, so the token is not an
 * argument of any program.
 */
const PUSH_CREDENTIAL_HELPER =
  `!f() { if [ "$1" = get ]; then printf 'username=${PUSH_USER}\npassword=%s\n' "$${PUSH_TOKEN_VAR}"; fi; }; f`;

/**
 * What the one push needs: the URL it is addressed to and its environment.
 *
 * For an https clone URL the push goes to the same URL with the user name
 * `x-access-token` and no password (a user name already in the clone URL is
 * replaced, its password is dropped). The user name keeps a host rule such as
 * `url.<base>.insteadOf` for the plain origin prefix from matching the push
 * URL (a rewrite to ssh or to another origin or user would take the push over,
 * as it could not with the authenticated URL this replaces), and keeps the
 * login of a `~/.netrc` entry of the host from being sent. A rewrite the host
 * defines for exactly this URL with the user name is still followed. Limit: the
 * password of a `~/.netrc` entry for the clone host is still tried first, under
 * `x-access-token`, before the helper is asked.
 *
 * The environment is the base environment plus two extra `GIT_CONFIG_*` pairs
 * that first clear every credential helper (host, user, repository) and then
 * add the inline helper for the origin of the clone URL only. A server on
 * another origin, also one that git config redirects the URL to, is never
 * offered the token. A clone URL that is not https, or that cannot be parsed
 * (an scp-style `git@host:path`, a local path), is passed on unchanged with
 * the base environment: no helper and no token.
 */
function publishPush(cloneUrl: string, token: string): { url: string; env: NodeJS.ProcessEnv } {
  const env = publishGitEnv();
  let url: URL;
  try {
    url = new URL(cloneUrl);
  } catch {
    return { url: cloneUrl, env };
  }
  if (url.protocol !== "https:") return { url: cloneUrl, env };
  const origin = url.origin;
  url.username = PUSH_USER;
  url.password = "";
  return {
    url: url.href,
    env: {
      ...env,
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_2: "credential.helper",
      GIT_CONFIG_VALUE_2: "",
      GIT_CONFIG_KEY_3: `credential.${origin}.helper`,
      GIT_CONFIG_VALUE_3: PUSH_CREDENTIAL_HELPER,
      [PUSH_TOKEN_VAR]: token,
    },
  };
}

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
 * hands the token to git.
 *
 * It makes the single initial commit and pushes it to `main` with hooks and
 * the fsmonitor off (`publishGitEnv`) and `--no-verify` on both the commit and
 * the push. It never writes the token into the repository or into an argument:
 * the push goes to the clone URL with the user name `x-access-token` and no
 * password as a one-off argument, not to a named remote, and without `-u`, so
 * git records no `remote.origin.url` and no `branch.main.remote`. The token
 * reaches git only through the environment of the push process
 * (`publishPush`), where an inline credential helper for
 * the origin of the clone URL reads it; configured credential helpers are
 * cleared for that push, so a helper such as `store` never receives it. What is
 * left on disk under `.git` after this function is the commit and the local
 * refs, on a successful push and on a failed or timed-out one alike; it does
 * not depend on the outcome and no later "neutralising" step is needed.
 *
 * Still exposed: while the push runs the token is in the environment of the
 * push process and its children (the helper shell, `git-remote-https`), which
 * the same user and root can read. Git children can outlive a push that hits
 * its timeout, so the token can stay in their environment until they end. A
 * rewrite the host defines for exactly the push URL with the user name is still
 * followed. A `~/.netrc` entry for the clone host is tried before the helper is
 * asked (libcurl may offer its password under `x-access-token`, never its
 * login), and a server that accepts it runs the push as that identity. The
 * token is not in the process arguments, in `.git`, or in a host credential
 * store.
 */
export async function publishInitialCommit(opts: PublishCommitOptions): Promise<void> {
  const { projectDir, cloneUrl, token, commitMessage, commandTimeoutMs, pushTimeoutMs } = opts;

  const git = (args: string[], timeoutMs: number) =>
    runCommand("git", args, { cwd: projectDir, timeoutMs, env: publishGitEnv() });

  await git(["init", "-b", "main"], commandTimeoutMs);
  await excludePlanforgeArtifactsFromPublish(projectDir);
  await prunePublishedPlanforgeIndex(projectDir);
  await git(["config", "user.email", "forge@project-forge.dev"], commandTimeoutMs);
  await git(["config", "user.name", "project-forge"], commandTimeoutMs);
  await git(["add", "-A"], commandTimeoutMs);
  await git(["commit", "--no-verify", "-m", commitMessage], commandTimeoutMs);
  const push = publishPush(cloneUrl, token);
  await runCommand("git", ["push", "--no-verify", push.url, "main:main"], {
    cwd: projectDir,
    timeoutMs: pushTimeoutMs,
    env: push.env,
  });
}
