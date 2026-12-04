#!/usr/bin/env node

// packages/claude/src/hook.ts
import { stdin } from "node:process";

// packages/core/src/parser.ts
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
var ENV_VAR = "GOOGLE_WORKSPACE_CLI_CONFIG_DIR";
var ACCOUNT_VAR = "GWS_ACCOUNT";
var ACCOUNTS_WRAPPER_MARKER = "gws-accounts-wrapper";
var STATIC_ACCOUNT = /^(["']?)[\w.@+-]+\1$/;
var ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
var GWS_WORD = /(^|[\s=])gws(\.exe)?(\s|$)/i;
var GWS_COMMAND = /^gws(\.exe)?$/i;
var POWERSHELL_ENV_ASSIGNMENT = new RegExp(`^\\$env:${ENV_VAR}\\s*=\\s*(.*)$`, "i");
var CMD_ENV_ASSIGNMENT = new RegExp(`^set\\s+"?${ENV_VAR}=(.*)$`, "i");
var WINDOWS_TILDE = /^["']?~([/\\"']|$)/;
var WINDOWS_CLEARED_VALUE = /^(["']{0,2}|\$null)\s*(<#.*#>|#.*)?$/i;
var QUOTED_TILDE = /^["']~(\/|["']|$)/;
var DIRECT_CREDENTIAL_VARS = ["GOOGLE_WORKSPACE_CLI_TOKEN", "GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE"];
function gwsOnPathIsAccountsWrapper(pathEnv = process.env.PATH ?? "") {
  if (process.platform === "win32")
    return false;
  for (const dir of pathEnv.split(delimiter)) {
    if (!isAbsolute(dir))
      return false;
    const candidate = `${dir}/gws`;
    try {
      if (!statSync(candidate).isFile())
        continue;
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    let fd;
    try {
      fd = openSync(candidate, "r");
    } catch {
      return false;
    }
    try {
      const buf = Buffer.alloc(512);
      const n = readSync(fd, buf, 0, 512, 0);
      return buf.subarray(0, n).toString("latin1").includes(ACCOUNTS_WRAPPER_MARKER);
    } catch {
      return false;
    } finally {
      closeSync(fd);
    }
  }
  return false;
}
function findViolation(command, options = {}) {
  return checkSegments(splitSegments(command), options) ?? checkSegments(splitOnOperators(command, false), options);
}
function checkSegments(segments, options) {
  let windowsEnvSet = false;
  let windowsTildeValue = false;
  let cmdDialect = false;
  let accountsWrapper = options.accountsWrapper;
  let gwsResolutionIsStable = true;
  for (const { text, backgrounded, separator, mayBeData, ambiguous } of segments) {
    if (ambiguous)
      return { kind: "ambiguous-heredoc", segment: text };
    const resolutionWasStable = gwsResolutionIsStable;
    if (runsInSameShell(separator) && !isPlainDirectoryChange(text))
      gwsResolutionIsStable = false;
    const assignment = windowsEnvAssignment(text);
    if (assignment) {
      if (mayBeData)
        continue;
      windowsEnvSet = !WINDOWS_CLEARED_VALUE.test(assignment.value);
      windowsTildeValue = WINDOWS_TILDE.test(assignment.value);
      if (assignment.shell === "cmd")
        cmdDialect = true;
      continue;
    }
    if (!GWS_WORD.test(text))
      continue;
    const tokens = text.split(/\s+/);
    let hasEnv = windowsEnvSet;
    let hasAccount = false;
    let hasPathAssignment = false;
    let hasDirectCredentials = false;
    let quotedTildeValue = windowsTildeValue;
    let cmdWord = null;
    let cmdIndex = -1;
    for (let i = 0;i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === "env")
        continue;
      if (tok.startsWith(`${ENV_VAR}=`)) {
        hasEnv = true;
        const value = tok.slice(ENV_VAR.length + 1);
        if (QUOTED_TILDE.test(value))
          quotedTildeValue = true;
        continue;
      }
      if (tok.startsWith(`${ACCOUNT_VAR}=`)) {
        hasAccount = STATIC_ACCOUNT.test(tok.slice(ACCOUNT_VAR.length + 1));
        continue;
      }
      if (tok.startsWith("PATH=")) {
        hasPathAssignment = true;
        continue;
      }
      if (DIRECT_CREDENTIAL_VARS.some((name) => tok.startsWith(`${name}=`))) {
        hasDirectCredentials = true;
        continue;
      }
      if (ENV_ASSIGNMENT.test(tok))
        continue;
      cmdWord = tok;
      cmdIndex = i;
      break;
    }
    if (cmdWord === null || !GWS_COMMAND.test(cmdWord))
      continue;
    if ((!backgrounded || cmdDialect) && isAuthLoginCall(tokens, cmdIndex)) {
      return { kind: "foreground-auth-login", segment: text };
    }
    if (!hasEnv) {
      if (!hasAccount || cmdWord !== "gws")
        return { kind: "missing-env", segment: text };
      const reason = accountShorthandRejection(hasPathAssignment, hasDirectCredentials, resolutionWasStable, () => {
        accountsWrapper ??= gwsOnPathIsAccountsWrapper();
        return accountsWrapper;
      });
      if (reason)
        return { kind: "missing-env", segment: text, accountShorthand: reason };
    }
    if (quotedTildeValue)
      return { kind: "literal-tilde", segment: text };
  }
  return null;
}
function accountShorthandRejection(hasPathAssignment, hasDirectCredentials, resolutionIsStable, isAccountsWrapper) {
  if (hasPathAssignment)
    return "path-assignment";
  if (!resolutionIsStable)
    return "path-uncertain";
  if (process.env[ENV_VAR])
    return "inherited-config-dir";
  if (hasDirectCredentials || DIRECT_CREDENTIAL_VARS.some((name) => process.env[name]))
    return "direct-credentials";
  if (!isAccountsWrapper())
    return "no-wrapper";
  return null;
}
function runsInSameShell(separator) {
  return separator !== null && separator !== "|" && separator !== "&";
}
function isPlainDirectoryChange(text) {
  const tokens = text.split(/\s+/);
  return (tokens[0] === "cd" || tokens[0] === "pushd") && tokens.length <= 2;
}
function buildDenyMessage(violation, pluginName) {
  const tail = `Offending segment: \`${violation.segment}\`. See \`~/.config/gws/accounts.json\` for configured accounts.`;
  if (violation.kind === "ambiguous-heredoc") {
    return `\`gws\` in a command with both a heredoc and a backslash line continuation blocked by ${pluginName}. ` + `The hook can't tell where the heredoc ends or which line continuations apply, so it can't verify the \`gws\` invocation. ` + `Fix: put each \`gws\` command on one line, or run it in a separate command from the heredoc. ` + tail;
  }
  if (violation.kind === "literal-tilde") {
    return `Quoted literal \`~\` in \`${ENV_VAR}\` blocked by ${pluginName}. ` + `Bash does not expand \`~\` inside quoted values (PowerShell and cmd never expand it), so \`gws\` will create a stray \`~/\` directory under the working directory. ` + `Fix: use \`${ENV_VAR}="$HOME/.config/gws/<email>"\` on POSIX, ` + `\`$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "$env:USERPROFILE\\.config\\gws\\<email>"\` on PowerShell. ` + tail;
  }
  if (violation.kind === "foreground-auth-login") {
    return `Foreground \`gws auth login\` blocked by ${pluginName}. ` + `\`gws auth login\` is an interactive OAuth flow that starts a localhost callback server; ` + `the agent shell's ~60s command timeout will kill it mid-flow and strand the user with a dead URL. ` + `Fix: background-spawn it and poll \`gws auth status\`. ` + `Follow the flow in \`skills/gws-multi-account/references/auth-login.md\` ` + `(tl;dr: \`${ENV_VAR}=... nohup gws auth login --full > /tmp/gws-auth/<email>.log 2>&1 & disown\`, ` + `then \`grep -oE 'https://accounts\\.google\\.com/o/oauth2/\\S+' /tmp/gws-auth/<email>.log\` to share the URL; ` + `on PowerShell, use the reference's \`Start-Process\` variant). ` + tail;
  }
  return `Bare \`gws\` blocked by ${pluginName}. ` + `The gws-multi-account layout requires \`${ENV_VAR}="$HOME/.config/gws/<email>"\` on every invocation ` + `(on Windows: \`%USERPROFILE%\\.config\\gws\\<email>\`). ` + (violation.accountShorthand ? ACCOUNT_SHORTHAND_REASONS[violation.accountShorthand] : "") + `Fix: prefix the command with the env var, or on Windows set it in the same command before \`gws\` ` + `(PowerShell: \`$env:${ENV_VAR} = "$env:USERPROFILE\\.config\\gws\\<email>"; gws ...\`, ` + `cmd: \`set "${ENV_VAR}=%USERPROFILE%\\.config\\gws\\<email>" && gws ...\`). ` + tail;
}
var ACCOUNT_SHORTHAND_REASONS = {
  "no-wrapper": `\`${ACCOUNT_VAR}\` counts only when the first executable \`gws\` on the hook's PATH is the gws-accounts wrapper, reached through absolute PATH entries, and it is not. `,
  "path-assignment": `\`${ACCOUNT_VAR}\` does not count when the same command segment assigns \`PATH\`, because the hook can only verify the first executable \`gws\` on the hook's PATH. `,
  "path-uncertain": `\`${ACCOUNT_VAR}\` does not count because an earlier command segment could change which \`gws\` will run. `,
  "inherited-config-dir": `\`${ACCOUNT_VAR}\` does not count while \`${ENV_VAR}\` is already set in the environment, because gws-accounts may pass it through instead. `,
  "direct-credentials": `\`${ACCOUNT_VAR}\` does not count while ${DIRECT_CREDENTIAL_VARS.map((name) => `\`${name}\``).join(" or ")} is set in the environment, because gws-accounts then skips account selection. `
};
function splitSegments(command) {
  const out = [];
  let current = "";
  let quote = null;
  let comment = false;
  let wordStart = true;
  for (let i = 0;i < command.length; i += 1) {
    const char = command[i];
    const next = command[i + 1];
    if (quote) {
      current += char;
      if (char === quote)
        quote = null;
      else if (char === "\\" && quote === '"' && next !== undefined)
        current += command[++i];
      continue;
    }
    let width = 0;
    let backgrounded = false;
    if (char === "&") {
      width = next === "&" ? 2 : 1;
      backgrounded = width === 1;
    } else if (char === "|") {
      width = next === "|" ? 2 : 1;
    } else if (char === ";") {
      width = 1;
    } else if (char === `
` || char === "\r") {
      width = char === "\r" && next === `
` ? 2 : 1;
    }
    if (width > 0) {
      const text = current.trim();
      if (text)
        out.push({ text, backgrounded, separator: command.slice(i, i + width) });
      current = "";
      wordStart = true;
      i += width - 1;
      if (char === `
` || char === "\r")
        comment = false;
      continue;
    }
    if (comment) {
      current += char;
      continue;
    }
    if (char === "\\") {
      if (next === `
`) {
        i += 1;
        continue;
      }
      current += char;
      if (next !== undefined)
        current += command[++i];
      wordStart = false;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      wordStart = false;
      continue;
    }
    if (char === "#" && wordStart) {
      comment = true;
      current += char;
      continue;
    }
    if (char === "<") {
      const second = skipContinuations(command, i + 1);
      if (command[second] === "<") {
        const third = skipContinuations(command, second + 1);
        if (command[third] === "<") {
          current += "<<<";
          i = third;
          wordStart = true;
          continue;
        }
        return splitHeredocCommand(command);
      }
    }
    current += char;
    wordStart = /\s|[()<>]/.test(char);
  }
  if (quote)
    return splitOnOperators(command);
  const tail = current.trim();
  if (tail)
    out.push({ text: tail, backgrounded: false, separator: null });
  return out;
}
function skipContinuations(command, index) {
  while (command[index] === "\\" && command[index + 1] === `
`)
    index += 2;
  return index;
}
function splitHeredocCommand(command) {
  const continuation = /(?<!\\)((?:\\\\)*)\\\n/g;
  if (continuation.test(command) && GWS_WORD.test(command.replace(continuation, "$1") + `
` + command)) {
    return [{ text: command.trim(), backgrounded: false, separator: null, ambiguous: true }];
  }
  return splitOnOperators(command).map((segment) => ({ ...segment, mayBeData: true }));
}
function splitOnOperators(command, lineEndings = true) {
  const out = [];
  const re = lineEndings ? /&&|\|\||;|\||&|\r\n|\n|\r/g : /&&|\|\||;|\||&/g;
  let last = 0;
  let match;
  while ((match = re.exec(command)) !== null) {
    const text = command.slice(last, match.index).trim();
    if (text)
      out.push({ text, backgrounded: match[0] === "&", separator: match[0] });
    last = match.index + match[0].length;
  }
  const tail = command.slice(last).trim();
  if (tail)
    out.push({ text: tail, backgrounded: false, separator: null });
  return out;
}
function windowsEnvAssignment(segment) {
  const powershell = POWERSHELL_ENV_ASSIGNMENT.exec(segment);
  if (powershell)
    return { shell: "powershell", value: powershell[1].trim() };
  const cmd = CMD_ENV_ASSIGNMENT.exec(segment);
  if (cmd)
    return { shell: "cmd", value: cmd[1].trim() };
  return null;
}
function isAuthLoginCall(tokens, cmdIndex) {
  const positional = [];
  for (let i = cmdIndex + 1;i < tokens.length && positional.length < 2; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith("-"))
      continue;
    positional.push(tok);
  }
  return positional[0] === "auth" && positional[1] === "login";
}

// packages/claude/src/hook.ts
var PLUGIN_NAME = "gws-multi-account plugin";
async function readStdin() {
  const chunks = [];
  for await (const chunk of stdin)
    chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
function parsePayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null)
      return null;
    return parsed;
  } catch {
    return null;
  }
}
function emitDeny(violation) {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: buildDenyMessage(violation, PLUGIN_NAME)
    }
  })}
`);
}
async function main() {
  const raw = await readStdin();
  const payload = parsePayload(raw);
  if (!payload)
    process.exit(0);
  const toolInput = payload.tool_input;
  const command = toolInput?.command;
  if (payload.tool_name !== "Bash" || typeof command !== "string" || !command) {
    process.exit(0);
  }
  const violation = findViolation(command);
  if (violation)
    emitDeny(violation);
  process.exit(0);
}
main().catch((err) => {
  const stack = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`${PLUGIN_NAME} hook error: ${stack}
`);
  process.exit(0);
});
