/**
 * Environment for the git calls of a publish.
 *
 * The publish routes run `git init`, `add`, `commit` and `push` inside the
 * session directory, a tree that came from outside (a planforge archive).
 * Hooks and an fsmonitor command are the two config-driven ways git runs a
 * program of the tree's or the host's choosing, so both are switched off at
 * command scope (`GIT_CONFIG_COUNT` pairs rank above repository, global and
 * system config). The count is set to exactly the two pairs below and the
 * keys 0 and 1 are overwritten, so a `GIT_CONFIG_COUNT` or a pair inherited
 * from the outer environment cannot add a third entry or change ours.
 */
export function publishGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
  };
}
