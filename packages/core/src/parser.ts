export const ENV_VAR = 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR'

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

// Word-boundary match: rejects `my_gws_wrapper` and `gwsfoo` while still
// catching `VAR=x gws ...`. A loose match would let bypasses through; a
// too-strict match would false-positive on common prefixes.
const GWS_WORD = /(^|[\s=])gws(\.exe)?(\s|$)/i
const GWS_COMMAND = /^gws(\.exe)?$/i

// Windows shells set the env var as a separate statement before the call
// (`$env:VAR = "..."; gws ...` in PowerShell, `set "VAR=..." && gws ...` in
// cmd) instead of as an inline prefix. Both are case-insensitive.
const POWERSHELL_ENV_ASSIGNMENT = new RegExp(`^\\$env:${ENV_VAR}\\s*=\\s*(.*)$`, 'i')
const CMD_ENV_ASSIGNMENT = new RegExp(`^set\\s+"?${ENV_VAR}=(.*)$`, 'i')

// PowerShell and cmd never expand `~`, quoted or not.
const WINDOWS_TILDE = /^["']?~([/\\"']|$)/

// `set "VAR="`, `$env:VAR = ""` and `$env:VAR = $null` unset the variable,
// with or without a trailing PowerShell comment.
const WINDOWS_CLEARED_VALUE = /^(["']{0,2}|\$null)\s*(<#.*#>|#.*)?$/i

// Matches a value that starts with a literal `~` inside quotes. Bash does NOT
// expand `~` when the assignment RHS is quoted (`VAR="~/x"` stays literal),
// which causes `gws` to treat `~/.config/gws/...` as a relative path and
// create a stray `~/` directory under $PWD. Unquoted `VAR=~/x` is fine —
// bash expands that, and we must not false-positive on working code. Matches
// `"~"`, `"~/..."`, `'~'`, `'~/...'`.
const QUOTED_TILDE = /^["']~(\/|["']|$)/

// The default `$HOME/.config/gws` root, spelled any way Bash expands to it.
const HOME_CONFIG_ROOT = /^["']?(\$HOME|\$\{HOME\}|~)["']?\/\.config\/gws(\/|["']|$)/

export type ViolationKind =
  | 'missing-env'
  | 'literal-tilde'
  | 'wrong-config-home'
  | 'foreground-auth-login'
  | 'ambiguous-heredoc'

export interface Violation {
  kind: ViolationKind
  segment: string
}

// `bash` is for hosts whose tool always runs Bash (Git Bash on Windows).
// `unknown` is for hosts whose tool may run Bash, PowerShell or cmd.
export type Shell = 'bash' | 'unknown'

// The scanner is not a full parser. Besides the Bash-aware scan, check the
// plain split on control operators that ignores quotes and escapes: it keeps
// PowerShell and cmd boundaries that Bash escaping would hide (e.g.
// `cd C:\dir\; gws ...`). A command passes only when both readings allow it.
// PowerShell `$env:` and cmd `set` assignments only count when the shell may
// be PowerShell or cmd: in Bash, `set "VAR=..."` sets positional parameters
// and `$env:VAR = ...` is not an assignment, so `gws` would run on the
// default account.
//
// `configHome` is set by hosts whose accounts live outside `$HOME/.config/gws`
// (TypeClaw keeps them in the agent workspace and gives bash a scratch
// `$HOME`). There, a `$HOME/.config/gws` value names an empty directory and
// `gws` would report a working account as unauthenticated, so it is denied.
export function findViolation(command: string, shell: Shell = 'unknown', configHome?: string): Violation | null {
  const windowsSyntax = shell === 'unknown'
  return (
    checkSegments(splitSegments(command), windowsSyntax, configHome) ??
    checkSegments(splitOnOperators(command, false), windowsSyntax, configHome)
  )
}

function checkSegments(segments: Segment[], windowsSyntax: boolean, configHome?: string): Violation | null {
  let windowsEnvSet = false
  let windowsTildeValue = false
  // In cmd, `&` runs the next command after the previous one finishes; it
  // never backgrounds anything.
  let cmdDialect = false
  for (const { text, backgrounded, mayBeData, ambiguous } of segments) {
    if (ambiguous) return { kind: 'ambiguous-heredoc', segment: text }
    const assignment = windowsSyntax ? windowsEnvAssignment(text) : null
    if (assignment) {
      if (mayBeData) continue
      windowsEnvSet = !WINDOWS_CLEARED_VALUE.test(assignment.value)
      windowsTildeValue = WINDOWS_TILDE.test(assignment.value)
      if (assignment.shell === 'cmd') cmdDialect = true
      continue
    }

    if (!GWS_WORD.test(text)) continue

    // Walk the token prefix: env assignments and the `env` builtin are
    // transparent; the first bare word is the real command. We only block
    // when that word is literally `gws` AND no prefix assignment set the
    // required env var — this keeps `echo gws` and `grep gws` working.
    const tokens = text.split(/\s+/)
    let hasEnv = windowsEnvSet
    let quotedTildeValue = windowsTildeValue
    let homeConfigValue = false
    let cmdWord: string | null = null
    let cmdIndex = -1

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok === 'env') continue
      if (tok.startsWith(`${ENV_VAR}=`)) {
        hasEnv = true
        const value = tok.slice(ENV_VAR.length + 1)
        if (QUOTED_TILDE.test(value)) quotedTildeValue = true
        homeConfigValue = configHome !== undefined && HOME_CONFIG_ROOT.test(value)
        continue
      }
      if (ENV_ASSIGNMENT.test(tok)) continue
      cmdWord = tok
      cmdIndex = i
      break
    }

    if (cmdWord === null || !GWS_COMMAND.test(cmdWord)) continue

    // `gws auth login` is an interactive OAuth flow that starts a localhost
    // callback server and blocks waiting for a browser redirect. Foregrounded
    // in an agent shell, it will time out (~60s) and kill the callback
    // server, stranding the user with a dead URL. Catch it even when
    // GOOGLE_WORKSPACE_CLI_CONFIG_DIR is set — the env var doesn't help when
    // the real problem is foregrounding. Background spawns (trailing `&`)
    // are exempt.
    if ((!backgrounded || cmdDialect) && isAuthLoginCall(tokens, cmdIndex)) {
      return { kind: 'foreground-auth-login', segment: text }
    }

    if (!hasEnv) return { kind: 'missing-env', segment: text }
    if (quotedTildeValue) return { kind: 'literal-tilde', segment: text }
    if (homeConfigValue) return { kind: 'wrong-config-home', segment: text }
  }
  return null
}

export function buildDenyMessage(
  violation: Violation,
  pluginName: string,
  shell: Shell = 'unknown',
  configHome?: string,
): string {
  const root = configHome ?? '$HOME/.config/gws'
  const tail = `Offending segment: \`${violation.segment}\`. See \`${configHome ?? '~/.config/gws'}/accounts.json\` for configured accounts.`

  if (violation.kind === 'wrong-config-home') {
    return (
      `\`$HOME/.config/gws\` in \`${ENV_VAR}\` blocked by ${pluginName}. ` +
      `gws accounts here live in \`${root}\`, not under the shell's \`$HOME\`, so \`gws\` would find no credentials and report the account as unauthenticated. ` +
      `Fix: use \`${ENV_VAR}="${root}/<email>"\`. ` +
      tail
    )
  }

  if (violation.kind === 'ambiguous-heredoc') {
    return (
      `\`gws\` in a command with both a heredoc and a backslash line continuation blocked by ${pluginName}. ` +
      `The hook can't tell where the heredoc ends or which line continuations apply, so it can't verify the \`gws\` invocation. ` +
      `Fix: put each \`gws\` command on one line, or run it in a separate command from the heredoc. ` +
      tail
    )
  }

  if (violation.kind === 'literal-tilde') {
    return (
      `Quoted literal \`~\` in \`${ENV_VAR}\` blocked by ${pluginName}. ` +
      `Bash does not expand \`~\` inside quoted values (PowerShell and cmd never expand it), so \`gws\` will create a stray \`~/\` directory under the working directory. ` +
      (shell === 'bash'
        ? `Fix: use \`${ENV_VAR}="${root}/<email>"\`. `
        : `Fix: use \`${ENV_VAR}="${root}/<email>"\` on POSIX, ` +
          `\`$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "$env:USERPROFILE\\.config\\gws\\<email>"\` on PowerShell. `) +
      tail
    )
  }

  if (violation.kind === 'foreground-auth-login') {
    return (
      `Foreground \`gws auth login\` blocked by ${pluginName}. ` +
      `\`gws auth login\` is an interactive OAuth flow that starts a localhost callback server; ` +
      `the agent shell's ~60s command timeout will kill it mid-flow and strand the user with a dead URL. ` +
      `Fix: background-spawn it and poll \`gws auth status\`. ` +
      `Follow the flow in \`skills/gws-multi-account/references/auth-login.md\` ` +
      `(tl;dr: \`${ENV_VAR}=... nohup gws auth login --full > /tmp/gws-auth/<email>.log 2>&1 & disown\`, ` +
      `then \`grep -oE 'https://accounts\\.google\\.com/o/oauth2/\\S+' /tmp/gws-auth/<email>.log\` to share the URL; ` +
      `on PowerShell, use the reference's \`Start-Process\` variant). ` +
      tail
    )
  }

  const prefix = `Bare \`gws\` blocked by ${pluginName}. `
  // Bash rejects the PowerShell and cmd forms, so don't suggest them there.
  if (shell === 'bash') {
    return (
      prefix +
      `The gws-multi-account layout requires \`${ENV_VAR}="${root}/<email>"\` on every invocation. ` +
      `Fix: prefix the command with the env var (\`${ENV_VAR}="${root}/<email>" gws ...\`). ` +
      tail
    )
  }
  return (
    prefix +
    `The gws-multi-account layout requires \`${ENV_VAR}="${root}/<email>"\` on every invocation ` +
    `(on Windows: \`%USERPROFILE%\\.config\\gws\\<email>\`). ` +
    `Fix: prefix the command with the env var, or on Windows set it in the same command before \`gws\` ` +
    `(PowerShell: \`$env:${ENV_VAR} = "$env:USERPROFILE\\.config\\gws\\<email>"; gws ...\`, ` +
    `cmd: \`set "${ENV_VAR}=%USERPROFILE%\\.config\\gws\\<email>" && gws ...\`). ` +
    tail
  )
}

interface Segment {
  text: string
  backgrounded: boolean
  // Set when the segment may be heredoc data rather than a command. It is
  // still checked, but must not change state for later segments.
  mayBeData?: boolean
  // Set when the scanner can't tell how the command splits around `gws`.
  ambiguous?: boolean
}

// Split on unquoted shell control operators (`;`, `&&`, `||`, `|`, `&`) and
// line endings (LF, CRLF, CR) so each logical segment is evaluated
// independently. Without this, `cd foo && gws` or `true\ngws` would falsely
// pass: the env assignment must live on the same segment as the `gws` call.
//
// A bare `&` (not `&&`) that terminates a segment means that segment was
// run in the background. Track which split produced each segment so the
// foreground-auth-login check can skip legitimate background spawns like
// `nohup gws auth login ... &`.
//
// This is deliberately not a full shell parser. Backslash-LF continuations
// are joined (backslash-CR only escapes the CR, as in Bash), quoted newlines
// stay in their argument, and `#` starts a comment only at the start of a
// word. A comment hides quotes and continuations but still splits on
// operators, since cmd has no `#` comments.
//
// When the scanner can't follow the shell, it falls back to splitting on
// operators and line endings alone, ignoring quotes: for a command that ends
// inside a quote, and for any heredoc, whose body boundaries depend on
// delimiter quoting and continuation rules this scanner does not model. Every
// heredoc line is then checked, so an apparent bare `gws` line in a body is
// denied, but none of them may change state for later segments.
function splitSegments(command: string): Segment[] {
  const out: Segment[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let comment = false
  let wordStart = true

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!
    const next = command[i + 1]

    if (quote) {
      current += char
      if (char === quote) quote = null
      else if (char === '\\' && quote === '"' && next !== undefined) current += command[++i]
      continue
    }

    let width = 0
    let backgrounded = false
    if (char === '&') {
      width = next === '&' ? 2 : 1
      backgrounded = width === 1
    } else if (char === '|') {
      width = next === '|' ? 2 : 1
    } else if (char === ';') {
      width = 1
    } else if (char === '\n' || char === '\r') {
      width = char === '\r' && next === '\n' ? 2 : 1
    }

    if (width > 0) {
      const text = current.trim()
      if (text) out.push({ text, backgrounded })
      current = ''
      wordStart = true
      i += width - 1
      if (char === '\n' || char === '\r') comment = false
      continue
    }

    if (comment) {
      current += char
      continue
    }

    if (char === '\\') {
      if (next === '\n') {
        i += 1
        continue
      }
      current += char
      if (next !== undefined) current += command[++i]
      wordStart = false
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      wordStart = false
      continue
    }
    if (char === '#' && wordStart) {
      comment = true
      current += char
      continue
    }
    if (char === '<') {
      const second = skipContinuations(command, i + 1)
      if (command[second] === '<') {
        const third = skipContinuations(command, second + 1)
        if (command[third] === '<') {
          current += '<<<'
          i = third
          wordStart = true
          continue
        }
        return splitHeredocCommand(command)
      }
    }

    current += char
    wordStart = /\s|[()<>]/.test(char)
  }

  if (quote) return splitOnOperators(command)
  const tail = current.trim()
  if (tail) out.push({ text: tail, backgrounded: false })
  return out
}

function skipContinuations(command: string, index: number): number {
  while (command[index] === '\\' && command[index + 1] === '\n') index += 2
  return index
}

// Without parsing the heredoc it is unknown where its body ends. Without
// continuations, the physical lines are exactly the lines the shell reads,
// so check each one, without quote tracking so heredoc data can't change how
// later lines are read. With a backslash-LF continuation it is also unknown
// which lines join (not in quoted heredoc bodies or comments, everywhere
// else), so a command that also mentions `gws` is rejected as ambiguous.
function splitHeredocCommand(command: string): Segment[] {
  const continuation = /(?<!\\)((?:\\\\)*)\\\n/g
  if (continuation.test(command) && GWS_WORD.test(command.replace(continuation, '$1') + '\n' + command)) {
    return [{ text: command.trim(), backgrounded: false, ambiguous: true }]
  }
  return splitOnOperators(command).map((segment) => ({ ...segment, mayBeData: true }))
}

function splitOnOperators(command: string, lineEndings = true): Segment[] {
  const out: Segment[] = []
  const re = lineEndings ? /&&|\|\||;|\||&|\r\n|\n|\r/g : /&&|\|\||;|\||&/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(command)) !== null) {
    const text = command.slice(last, match.index).trim()
    if (text) out.push({ text, backgrounded: match[0] === '&' })
    last = match.index + match[0].length
  }
  const tail = command.slice(last).trim()
  if (tail) out.push({ text: tail, backgrounded: false })
  return out
}

function windowsEnvAssignment(segment: string): { shell: 'powershell' | 'cmd'; value: string } | null {
  const powershell = POWERSHELL_ENV_ASSIGNMENT.exec(segment)
  if (powershell) return { shell: 'powershell', value: powershell[1]!.trim() }
  const cmd = CMD_ENV_ASSIGNMENT.exec(segment)
  if (cmd) return { shell: 'cmd', value: cmd[1]!.trim() }
  return null
}

// True when tokens[cmdIndex] is `gws` and the next two non-flag tokens are
// `auth` then `login`. Matches `gws auth login`, `gws auth login --full`,
// `gws --help auth login` (theoretical), etc. Does not match `gws auth
// status`, `gws auth logout`, `gws auth setup`, or file arguments named
// `auth` / `login`.
function isAuthLoginCall(tokens: string[], cmdIndex: number): boolean {
  const positional: string[] = []
  for (let i = cmdIndex + 1; i < tokens.length && positional.length < 2; i += 1) {
    const tok = tokens[i]!
    if (tok.startsWith('-')) continue
    positional.push(tok)
  }
  return positional[0] === 'auth' && positional[1] === 'login'
}
