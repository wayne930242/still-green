/**
 * Variables that say where, by whom or how busily something runs. Every other one counts, so a name that is missing
 * here costs a run, and a name too many could hide a red. Hence `TERM`, `HOME` and `CI` count.
 */
const passing = [
  // The place. What `PATH` finds is asked by its version: Node always, others as `facts`.
  "PWD|OLDPWD|PATH|MANPATH|INFOPATH|FPATH|INIT_CWD|npm_package_json|npm_config_local_prefix|_|SHLVL",
  // The terminal and the login.
  "TERM_PROGRAM(_VERSION)?|TERM_SESSION_ID|TERMINFO|COLUMNS|LINES|WINDOWID|TMUX(_PANE)?|STY|ZELLIJ\\w*|_?P9K_\\w+",
  "(GHOSTTY|ITERM|KITTY|WEZTERM|ALACRITTY|VSCODE)_\\w+|LC_TERMINAL(_VERSION)?|WT_(SESSION|PROFILE_ID)|SSH_\\w+",
  "SECURITYSESSIONID|LaunchInstanceID|XPC_(FLAGS|SERVICE_NAME)|__CFBundleIdentifier|OSLogRateLimit",
  // The session of an agent.
  "PI_(SUBAGENT_\\w+|MODEL|PROVIDER|REASONING_LEVEL|DENY_TOOLS|SESSION_(ID|FILE)|HERDR_AGENTS_SESSION)",
  "PI_INTERCOM_(SESSION|STABLE)_ID|HERDR_(PANE_ID|TAB_ID|WORKSPACE_ID|SESSION|SOCKET_PATH)",
  "AI_AGENT|CLAUDECODE|CLAUDE_(AGENT_SDK|CODE)_\\w+|STRAW_BOSS_(OWNER|ROLE|RUN_\\w+)",
  "SB_(HEAVY_(HELD|ID|SLOT_FILE)|TIER|TODO|TURN_\\w+|SESSION_\\w+)",
  // How many workers a busy machine allows.
  "SB_JOB_THREADS|VITEST_(MAX|MIN)_(WORKERS|THREADS|FORKS)|PYTEST_XDIST_AUTO_NUM_WORKERS|DOTNET_PROCESSOR_COUNT",
  "GOMAXPROCS|CARGO_BUILD_JOBS|RUST_TEST_THREADS|NEXTEST_TEST_THREADS|CMAKE_BUILD_PARALLEL_LEVEL|MAKEFLAGS",
  "RAYON_NUM_THREADS|OMP_NUM_THREADS",
  // The run of a CI job.
  "GITHUB_RUN_(ID|NUMBER|ATTEMPT)|CI_(JOB|PIPELINE)_(ID|IID|URL)",
];
const ignored = new RegExp(`^(${passing.join("|")})$`, process.platform === "win32" ? "i" : "");

/** The variables that count, by name. */
export function environment(env: NodeJS.ProcessEnv, more: string[] = []): [name: string, value: string][] {
  return Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .filter(([name]) => !ignored.test(name) && !more.includes(name))
    .sort(([a], [b]) => (a < b ? -1 : 1));
}
