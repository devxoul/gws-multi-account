import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'
import { delimiter, isAbsolute } from 'node:path'

export const ENV_VAR = 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR'
export const ACCOUNT_VAR = 'GWS_ACCOUNT'
const ACCOUNTS_WRAPPER_MARKER = 'gws-accounts-wrapper'

// A GWS_ACCOUNT value counts only when it is statically non-empty: a plain
// word, optionally quoted. `GWS_ACCOUNT=""` or `GWS_ACCOUNT=$X` may hand the
// wrapper an empty account.
const STATIC_ACCOUNT = /^(["']?)[\w.@+-]+\1$/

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

export type ViolationKind = 'missing-env' | 'literal-tilde' | 'foreground-auth-login' | 'ambiguous-heredoc'

// Why a GWS_ACCOUNT shorthand on a denied segment did not count.
export type AccountShorthandReason =
  | 'no-wrapper'
  | 'path-assignment'
  | 'path-uncertain'
  | 'inherited-config-dir'
  | 'direct-credentials'

const DIRECT_CREDENTIAL_VARS = ['GOOGLE_WORKSPACE_CLI_TOKEN', 'GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE']

export interface Violation {
  kind: ViolationKind
  segment: string
  accountShorthand?: AccountShorthandReason
}

export interface FindViolationOptions {
  // Whether the first executable gws on the hook's PATH is the gws-accounts
  // wrapper. Computed once per call and only when needed, if not given.
  accountsWrapper?: boolean
}

// gws-accounts (github.com/sjawhar/gws-accounts) is a wrapper that turns
// GWS_ACCOUNT=<name> into GOOGLE_WORKSPACE_CLI_CONFIG_DIR. Real gws ignores
// GWS_ACCOUNT, so the shorthand counts only when the first executable regular
// file named gws on the hook's PATH is that wrapper, which carries its marker
// in its first 512 bytes.
export function gwsOnPathIsAccountsWrapper(pathEnv: string = process.env.PATH ?? ''): boolean {
  if (process.platform === 'win32') return false
  for (const dir of pathEnv.split(delimiter)) {
    // The shell resolves a relative or empty entry against the command's
    // working directory, which can differ from the hook's (opencode has a
    // separate workdir), so the hook cannot tell which gws would run.
    if (!isAbsolute(dir)) return false
    // Appended as is: path.join would collapse `..` lexically, which differs
    // from the shell's lookup when an earlier component is a symlink.
    const candidate = `${dir}/gws`
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    // This is the gws the shell runs: it is the wrapper only if its marker
    // can be read.
    let fd: number
    try {
      fd = openSync(candidate, 'r')
    } catch {
      return false
    }
    try {
      const buf = Buffer.alloc(512)
      const n = readSync(fd, buf, 0, 512, 0)
      return buf.subarray(0, n).toString('latin1').includes(ACCOUNTS_WRAPPER_MARKER)
    } catch {
      return false
    } finally {
      closeSync(fd)
    }
  }
  return false
}

// The command runs in a shell this hook can't identify (Bash, PowerShell or
// cmd), and the scanner is not a full parser. Besides the Bash-aware scan,
// check the plain split on control operators that ignores quotes and escapes:
// it keeps PowerShell and cmd boundaries that Bash escaping would hide (e.g.
// `cd C:\dir\; gws ...`). A command passes only when both readings allow it.
export function findViolation(command: string, options: FindViolationOptions = {}): Violation | null {
  return checkSegments(splitSegments(command), options) ?? checkSegments(splitOnOperators(command, false), options)
}

function checkSegments(segments: Segment[], options: FindViolationOptions): Violation | null {
  let windowsEnvSet = false
  let windowsTildeValue = false
  // In cmd, `&` runs the next command after the previous one finishes; it
  // never backgrounds anything.
  let cmdDialect = false
  let accountsWrapper = options.accountsWrapper
  // The probe only sees the hook's PATH. Any earlier same-shell command other
  // than a plain `cd`/`pushd` could change PATH or redefine `gws`.
  let gwsResolutionIsStable = true
  for (const { text, backgrounded, separator, mayBeData, ambiguous } of segments) {
    if (ambiguous) return { kind: 'ambiguous-heredoc', segment: text }
    const resolutionWasStable = gwsResolutionIsStable
    if (runsInSameShell(separator) && !isPlainDirectoryChange(text)) gwsResolutionIsStable = false

    const assignment = windowsEnvAssignment(text)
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
    let hasAccount = false
    let hasPathAssignment = false
    let hasDirectCredentials = false
    let quotedTildeValue = windowsTildeValue
    let cmdWord: string | null = null
    let cmdIndex = -1

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok === 'env') continue
      if (tok.startsWith(`${ENV_VAR}=`)) {
        hasEnv = true
        const value = tok.slice(ENV_VAR.length + 1)
        if (QUOTED_TILDE.test(value)) quotedTildeValue = true
        continue
      }
      if (tok.startsWith(`${ACCOUNT_VAR}=`)) {
        hasAccount = STATIC_ACCOUNT.test(tok.slice(ACCOUNT_VAR.length + 1))
        continue
      }
      if (tok.startsWith('PATH=')) {
        hasPathAssignment = true
        continue
      }
      if (DIRECT_CREDENTIAL_VARS.some((name) => tok.startsWith(`${name}=`))) {
        hasDirectCredentials = true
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

    if (!hasEnv) {
      // The probe only verifies a file named exactly `gws`, not `gws.exe`.
      if (!hasAccount || cmdWord !== 'gws') return { kind: 'missing-env', segment: text }
      const reason = accountShorthandRejection(hasPathAssignment, hasDirectCredentials, resolutionWasStable, () => {
        accountsWrapper ??= gwsOnPathIsAccountsWrapper()
        return accountsWrapper
      })
      if (reason) return { kind: 'missing-env', segment: text, accountShorthand: reason }
    }
    if (quotedTildeValue) return { kind: 'literal-tilde', segment: text }
  }
  return null
}

function accountShorthandRejection(
  hasPathAssignment: boolean,
  hasDirectCredentials: boolean,
  resolutionIsStable: boolean,
  isAccountsWrapper: () => boolean,
): AccountShorthandReason | null {
  if (hasPathAssignment) return 'path-assignment'
  if (!resolutionIsStable) return 'path-uncertain'
  // gws-accounts passes an inherited config dir through untouched when it is
  // not one of the registered accounts, ignoring GWS_ACCOUNT.
  if (process.env[ENV_VAR]) return 'inherited-config-dir'
  // gws-accounts hands off to gws before reading GWS_ACCOUNT when direct
  // credentials are set.
  if (hasDirectCredentials || DIRECT_CREDENTIAL_VARS.some((name) => process.env[name])) return 'direct-credentials'
  if (!isAccountsWrapper()) return 'no-wrapper'
  return null
}

function runsInSameShell(separator: string | null): boolean {
  return separator !== null && separator !== '|' && separator !== '&'
}

function isPlainDirectoryChange(text: string): boolean {
  const tokens = text.split(/\s+/)
  return (tokens[0] === 'cd' || tokens[0] === 'pushd') && tokens.length <= 2
}

export function buildDenyMessage(violation: Violation, pluginName: string): string {
  const tail = `Offending segment: \`${violation.segment}\`. See \`~/.config/gws/accounts.json\` for configured accounts.`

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
      `Fix: use \`${ENV_VAR}="$HOME/.config/gws/<email>"\` on POSIX, ` +
      `\`$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "$env:USERPROFILE\\.config\\gws\\<email>"\` on PowerShell. ` +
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

  return (
    `Bare \`gws\` blocked by ${pluginName}. ` +
    `The gws-multi-account layout requires \`${ENV_VAR}="$HOME/.config/gws/<email>"\` on every invocation ` +
    `(on Windows: \`%USERPROFILE%\\.config\\gws\\<email>\`). ` +
    (violation.accountShorthand ? ACCOUNT_SHORTHAND_REASONS[violation.accountShorthand] : '') +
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
  // The operator or line ending that ended the segment, null for the last.
  separator: string | null
}

const ACCOUNT_SHORTHAND_REASONS: Record<AccountShorthandReason, string> = {
  'no-wrapper': `\`${ACCOUNT_VAR}\` counts only when the first executable \`gws\` on the hook's PATH is the gws-accounts wrapper, reached through absolute PATH entries, and it is not. `,
  'path-assignment': `\`${ACCOUNT_VAR}\` does not count when the same command segment assigns \`PATH\`, because the hook can only verify the first executable \`gws\` on the hook's PATH. `,
  'path-uncertain': `\`${ACCOUNT_VAR}\` does not count because an earlier command segment could change which \`gws\` will run. `,
  'inherited-config-dir': `\`${ACCOUNT_VAR}\` does not count while \`${ENV_VAR}\` is already set in the environment, because gws-accounts may pass it through instead. `,
  'direct-credentials': `\`${ACCOUNT_VAR}\` does not count while ${DIRECT_CREDENTIAL_VARS.map((name) => `\`${name}\``).join(' or ')} is set in the environment, because gws-accounts then skips account selection. `,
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
      if (text) out.push({ text, backgrounded, separator: command.slice(i, i + width) })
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
  if (tail) out.push({ text: tail, backgrounded: false, separator: null })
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
    return [{ text: command.trim(), backgrounded: false, separator: null, ambiguous: true }]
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
    if (text) out.push({ text, backgrounded: match[0] === '&', separator: match[0] })
    last = match.index + match[0].length
  }
  const tail = command.slice(last).trim()
  if (tail) out.push({ text: tail, backgrounded: false, separator: null })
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
