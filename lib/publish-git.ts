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
