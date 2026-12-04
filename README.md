# gws-multi-account

Multi-account management for [`gws`](https://github.com/googleworkspace/cli), the Google Workspace CLI. A monorepo shipping plugins for four coding agents out of one shared core:

- [**Claude Code**](https://claude.com/claude-code) — a PreToolUse hook that blocks bare `gws` calls, installed via the bundled marketplace (git clone).
- [**opencode**](https://opencode.ai) — a `tool.execute.before` hook and auto-registered skill, published to npm as **`opencode-gws-multi-account`**.
- [**TypeClaw**](https://typeclaw.dev) — a `tool.before` hook and a contributed skill, published to npm as **`typeclaw-gws-multi-account`**.
- [**omo**](https://github.com/code-yeongyu/oh-my-openagent) (omo native) — a `tool_call` extension hook and a bundled skill, published to npm as **`omo-gws-multi-account`**.

All four plugins share the same enforcement logic (`packages/core`) and the same `SKILL.md`. One source tree, four targets.

## Why

The `gws` CLI reads `GOOGLE_WORKSPACE_CLI_CONFIG_DIR` to pick which account's credentials to use. The simplest way to juggle multiple accounts is to put each account's credentials in its own subdirectory and point the env var at the right one:

```bash
GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/personal@gmail.com gws auth login
GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/work@company.com  gws auth login
```

That gives you a per-account layout:

```
~/.config/gws/
├── personal@gmail.com/
│   ├── client_secret.json
│   ├── credentials.enc
│   └── token_cache.json
└── work@company.com/
    ├── client_secret.json
    ├── credentials.enc
    └── token_cache.json
```

And from then on, every call names its account explicitly:

```bash
GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/personal@gmail.com gws gmail ...
GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/work@company.com  gws gmail ...
```

This works — but it's easy for an agent to forget the prefix, and when it does, `gws` silently falls back to the default account and writes to the wrong inbox / calendar / drive. This package is the guardrail: a hook that inspects every `gws` invocation and **blocks any call missing the env var** with an explanatory message the agent can act on. The layout above becomes a contract; the agent picks the account from `~/.config/gws/accounts.json` and the hook makes sure it actually did.

It also blocks a second footgun: **foreground `gws auth login`**. That command starts an interactive OAuth callback server and blocks until a browser redirect completes; the agent shell's ~60s command timeout kills it mid-flow and leaves the user with a dead URL. The hook catches this and points the agent at the background-spawn flow in [`references/auth-login.md`](./skills/gws-multi-account/references/auth-login.md). Legitimate background spawns (`... gws auth login ... &` or `nohup gws auth login ... &`) pass through unchanged.

See [`skills/gws-multi-account/SKILL.md`](./skills/gws-multi-account/SKILL.md) for the full layout contract.

## Install

### Claude Code

```
/plugin marketplace add devxoul/gws-multi-account
/plugin install gws-multi-account@gws-multi-account
```

### opencode

Add to your `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-gws-multi-account"]
}
```

The plugin registers its bundled skill at runtime through opencode's `config` hook — your config files are never modified.

### TypeClaw

Add the package to `plugins[]` in your `typeclaw.json`:

```json
{
  "plugins": ["typeclaw-gws-multi-account"]
}
```

The plugin's `plugin` factory contributes a `tool.before` hook (same enforcement as the other hosts) and the bundled `gws-multi-account` skill via `skillsDirs`. Restart the agent to load it.

### omo

```bash
omo install npm:omo-gws-multi-account
```

The package is a standard senpi/pi package: its `package.json` `pi` manifest loads `dist/extension.js` (a `tool_call` hook that blocks offending `bash` calls) and the bundled `skills/` directory. Add `-l` to install it for the current project only.

## Platform support

- **macOS, Linux** — both plugins work out of the box. The Claude hook runs under Node (bundled with Claude Code), the opencode plugin runs under Bun (bundled with opencode). No shell dependencies.
- **Windows** — the opencode, TypeClaw, and omo plugins work. Besides the POSIX `VAR=value gws ...` prefix (Git Bash, WSL), the hook accepts the env var set earlier in the same command in PowerShell (`$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "..."; gws ...`) and cmd (`set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=..." && gws ...`), and treats `gws.exe` as `gws`. The Claude Code plugin may not load: Claude Code did not expand `${CLAUDE_PLUGIN_ROOT}` in `hooks.json` on Windows ([anthropics/claude-code#32486](https://github.com/anthropics/claude-code/issues/32486), auto-closed as inactive without a fix), so the hook path may never resolve. That is variable interpolation inside Claude Code, not this package.

CI runs the full pipeline on Ubuntu and on native Windows.

## How it works

All four plugins funnel every Bash-style command through the same enforcement function (`packages/core`) before the agent is allowed to run it.

1. **Intercept the command.** On Claude Code, `hooks/hooks.json` registers `hook.js` as a `PreToolUse` hook matching the `Bash` tool; the hook receives the tool payload on stdin. On opencode, `plugin.ts` registers a `tool.execute.before` callback that fires for the `bash` tool with the resolved command args. On TypeClaw, the plugin's `plugin` factory contributes a `tool.before` hook that gates the built-in `bash` tool and returns `{ block: true, reason }` to block. On omo, the extension registers a `tool_call` handler that gates the built-in `bash` tool and likewise returns `{ block: true, reason }`. Non-Bash tools and empty commands short-circuit immediately.
2. **Split into segments.** `parser.ts` splits the command on unquoted shell control operators (`;`, `&&`, `||`, `|`, `&`) and line endings (LF, CRLF, and CR), evaluating each segment independently. It joins backslash-LF continuations and keeps quoted newlines in their arguments. A command with a heredoc is split on every line without quote tracking, and compound-command bodies are scanned like any other line, so an apparent bare `gws` line is blocked even when enclosing syntax would set its environment; heredoc lines never count as PowerShell or cmd env assignments. A command that has both a heredoc and a backslash-LF continuation and mentions `gws` is blocked as ambiguous, since the hook can't tell which lines join; put the `gws` command on one line or run it separately. Line splitting follows Bash, so a PowerShell backtick line continuation is not joined: a `gws` word at the start of the continued line is checked as its own command, so keep such arguments on one line. Because the executing shell is unknown, the command must also pass a plain split on control operators that ignores quotes and escapes, which keeps PowerShell and cmd boundaries that Bash escaping would hide. This is why `cd foo && gws …` requires the env var on the `gws` segment — the `cd` segment is irrelevant.
3. **Find the real command word.** Within a segment, the parser walks past transparent prefixes: `NAME=VALUE` assignments and the `env` builtin. The first bare word is the actual command. If it isn't `gws` (word-boundary match, so `my_gws_wrapper` and `gwsfoo` don't trigger), the segment passes.
4. **Check for foreground `gws auth login`.** If the next two non-flag positional args are `auth` then `login`, and the segment was not backgrounded (trailing `&` at the original split point), it's a violation regardless of whether the env var is set — the env var doesn't help when the real problem is the interactive callback server getting killed by the agent's command timeout. `gws auth status`, `gws auth logout`, `gws auth setup`, and background-spawned `gws auth login ... &` all pass.
5. **Check for the env var.** If any prefix assignment sets `GOOGLE_WORKSPACE_CLI_CONFIG_DIR`, or an earlier segment of the same command sets it with PowerShell `$env:...` or cmd `set`, the segment passes. A `GWS_ACCOUNT=<account>` prefix whose final value is a statically non-empty word also passes, but only when the first executable `gws` on the hook process's `PATH` is the [gws-accounts](https://github.com/sjawhar/gws-accounts) wrapper (detected by the `gws-accounts-wrapper` marker in its first 512 bytes), since that wrapper is what turns `GWS_ACCOUNT` into `GOOGLE_WORKSPACE_CLI_CONFIG_DIR`; real `gws` ignores it. The shorthand fails closed when a relative or empty `PATH` entry comes before that `gws` (the command may run in a different directory than the hook), when `GOOGLE_WORKSPACE_CLI_CONFIG_DIR` is already set in the hook's environment (the wrapper may pass it through), when `GOOGLE_WORKSPACE_CLI_TOKEN` or `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE` is set (the wrapper then skips account selection), when the command is not literally `gws` (e.g. `gws.exe`), when the same segment assigns `PATH`, and after an earlier same-shell segment other than a plain `cd` or `pushd`, because any other command could change what `gws` resolves to. On Windows, the shorthand is denied because this check does not model `PATHEXT`; use the full env var. The probe reads the hook process's environment, not the agent's shell: a `gws` shell function or alias, or a PATH change made by the shell's own startup, is invisible to it. If your shell setup redefines `gws`, don't rely on the shorthand; use the full env var. Otherwise it's a violation.
6. **Block with an actionable message.** Claude's hook writes a `PreToolUse` deny JSON to stdout (`permissionDecision: "deny"`) with the exact offending segment and a fix hint. opencode's hook throws with the same message, which opencode surfaces to the agent. Both messages point at `~/.config/gws/accounts.json` so the agent can pick the right account and retry; the auth-login message additionally points at the skill's background-spawn reference.
7. **Fail open on crash.** If the parser itself throws, the Claude hook logs to stderr and exits 0 rather than bricking the user's Bash. The opencode hook inherits opencode's error surface but never swallows the user's command silently.

On opencode startup there's a second, independent flow: the plugin's `config` hook resolves its bundled `skills/` directory (`../skills` relative to `dist/plugin.js`) and adds it to the in-memory `skills.paths`. Nothing is written to disk, and because the path is re-resolved from `import.meta.url` on every launch it stays correct after package-cache reinstalls.

## Layout

```
.
├── .claude-plugin/           Claude Code plugin + marketplace manifest (git-clone target)
│   ├── marketplace.json
│   └── plugin.json
├── hooks/                    Pre-built Claude hook (committed; marketplace clones from GitHub)
│   ├── hook.js               Built output of packages/claude/src/hook.ts
│   └── hooks.json            References ${CLAUDE_PLUGIN_ROOT}/hooks/hook.js — stays at root
├── skills/                   Canonical skill — COMMITTED at root (Claude clones it; build
│   └── gws-multi-account/    copies it into each npm package)
│       ├── SKILL.md
│       └── references/
│           └── auth-login.md OAuth background-spawn flow
├── packages/
│   ├── core/                 @gws-multi-account/core — shared, private (not published)
│   │   └── src/parser.ts     Enforcement logic (findViolation, buildDenyMessage)
│   ├── claude/               @gws-multi-account/claude — private (built to root hooks/)
│   │   └── src/hook.ts       Claude Code PreToolUse entry (stdin/stdout deny JSON)
│   ├── opencode/             opencode-gws-multi-account (npm)
│   │   └── src/
│   │       ├── plugin.ts     opencode plugin entry (tool.execute.before hook)
│   │       └── skill-registration.ts
│   ├── typeclaw/             typeclaw-gws-multi-account (npm)
│   │   └── src/plugin.ts     TypeClaw plugin entry (definePlugin + tool.before hook)
│   └── omo/                  omo-gws-multi-account (npm, pi package)
│       └── src/extension.ts  omo extension entry (tool_call hook)
├── tests/
│   └── hook.test.ts          bun test — parser, entries, registration, manifests
├── build.ts                  One script, all targets (hooks/ + each npm package's dist/)
├── package.json              Private workspace root (workspaces: packages/*)
├── tsconfig.json / tsconfig.base.json
├── .oxlintrc.json
└── .oxfmtrc.json
```

## Develop

All commands run from the repo root and operate across the whole workspace:

```bash
bun install
bun run build       # hooks/hook.js + packages/{opencode,typeclaw,omo}/dist + skills copies
bun run test
bun run typecheck
bun run lint
bun run format      # writes
bun run format:check
```

### Build outputs

- **`hooks/hook.js`** is **committed to git.** Claude Code's marketplace installer clones from GitHub and cannot run `bun build`, so the pre-built hook must be present in the tree.
- **`skills/`** at the repo root is **committed** — it's the canonical skill source and Claude's marketplace clones it directly.
- **`packages/*/dist/`**, the per-package **`skills/`** copies, and per-package **`README.md`/`LICENSE`** are **gitignored** build artifacts. The three npm packages (`opencode-gws-multi-account`, `typeclaw-gws-multi-account`, `omo-gws-multi-account`) install from npm; `@gws-multi-account/core` is private and bundled inline at build time, so it is never published.

After editing any `packages/*/src/`, run `bun run build` before committing so `hooks/hook.js` stays in sync. CI runs the full pipeline on every push/PR (`bun run lint`, `format:check`, `typecheck`, `test`) and then verifies no drift via `git diff --exit-code hooks/` — so if you forget to rebuild, the check fails with a clear message.

## Design notes

- **Per-segment parsing** — commands split on `;`, `&&`, `||`, `|`, `&` so `cd foo && gws …` is evaluated as two segments; the env-var must live on the `gws` segment.
- **Background-aware split** — the split preserves which separator produced each segment, so a segment terminated by a bare `&` is marked backgrounded. The `gws auth login` check skips backgrounded segments; the env-var check does not (forgetting the env var is wrong in any mode).
- **Transparent prefixes** — `NAME=VALUE` assignments and the `env` builtin are walked over to find the real command word. Wrappers like `nohup`, `setsid`, and `timeout` are **not** walked — they become the command word, so the `gws auth login` check naturally skips them (wrapping in `nohup` is exactly how you background-spawn).
- **Word boundaries** — `gws` must be a standalone word (regex `(^|\s|=)gws(\s|$)`); `my_gws_wrapper` and `gwsfoo` don't trigger.
- **Positional-arg matching** — the `gws auth login` check walks positional args (skipping flags) instead of substring-matching, so a file argument like `some-auth-login.pdf` or an unrelated subcommand like `gws auth something-else-login` never trips it.
- **Fail open on crash** — a parser exception logs to stderr and exits 0 rather than blocking the user's Bash.
- **No config writes** — the opencode plugin injects its skill path through the `config` hook at runtime instead of editing `opencode.json` / `opencode.jsonc`, so JSONC comments are never at risk and nothing is printed on startup.

## License

MIT
