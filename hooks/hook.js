#!/usr/bin/env node

// packages/claude/src/hook.ts
import { stdin } from "node:process";

// packages/core/src/parser.ts
var ENV_VAR = "GOOGLE_WORKSPACE_CLI_CONFIG_DIR";
var ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
var GWS_WORD = /(^|[\s=])gws(\.exe)?(\s|$)/i;
var GWS_COMMAND = /^gws(\.exe)?$/i;
var POWERSHELL_ENV_ASSIGNMENT = new RegExp(`^\\$env:${ENV_VAR}\\s*=\\s*(.*)$`, "i");
var CMD_ENV_ASSIGNMENT = new RegExp(`^set\\s+"?${ENV_VAR}=(.*)$`, "i");
var WINDOWS_TILDE = /^["']?~([/\\"']|$)/;
var WINDOWS_CLEARED_VALUE = /^(["']{0,2}|\$null)\s*(<#.*#>|#.*)?$/i;
var QUOTED_TILDE = /^["']~(\/|["']|$)/;
var HOME_CONFIG_ROOT = /^["']?(\$HOME|\$\{HOME\}|~)["']?\/\.config\/gws(\/|["']|$)/;
function findViolation(command, shell = "unknown", configHome) {
  const windowsSyntax = shell === "unknown";
  return checkSegments(splitSegments(command), windowsSyntax, configHome) ?? checkSegments(splitOnOperators(command, false), windowsSyntax, configHome);
}
function checkSegments(segments, windowsSyntax, configHome) {
  let windowsEnvSet = false;
  let windowsTildeValue = false;
  let cmdDialect = false;
  for (const { text, backgrounded, mayBeData, ambiguous } of segments) {
    if (ambiguous)
      return { kind: "ambiguous-heredoc", segment: text };
    const assignment = windowsSyntax ? windowsEnvAssignment(text) : null;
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
    let quotedTildeValue = windowsTildeValue;
    let homeConfigValue = false;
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
        homeConfigValue = configHome !== undefined && HOME_CONFIG_ROOT.test(value);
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
    if (!hasEnv)
      return { kind: "missing-env", segment: text };
    if (quotedTildeValue)
      return { kind: "literal-tilde", segment: text };
    if (homeConfigValue)
      return { kind: "wrong-config-home", segment: text };
  }
  return null;
}
function buildDenyMessage(violation, pluginName, shell = "unknown", configHome) {
  const root = configHome ?? "$HOME/.config/gws";
  const tail = `Offending segment: \`${violation.segment}\`. See \`${configHome ?? "~/.config/gws"}/accounts.json\` for configured accounts.`;
  if (violation.kind === "wrong-config-home") {
    return `\`$HOME/.config/gws\` in \`${ENV_VAR}\` blocked by ${pluginName}. ` + `gws accounts here live in \`${root}\`, not under the shell's \`$HOME\`, so \`gws\` would find no credentials and report the account as unauthenticated. ` + `Fix: use \`${ENV_VAR}="${root}/<email>"\`. ` + tail;
  }
  if (violation.kind === "ambiguous-heredoc") {
    return `\`gws\` in a command with both a heredoc and a backslash line continuation blocked by ${pluginName}. ` + `The hook can't tell where the heredoc ends or which line continuations apply, so it can't verify the \`gws\` invocation. ` + `Fix: put each \`gws\` command on one line, or run it in a separate command from the heredoc. ` + tail;
  }
  if (violation.kind === "literal-tilde") {
    return `Quoted literal \`~\` in \`${ENV_VAR}\` blocked by ${pluginName}. ` + `Bash does not expand \`~\` inside quoted values (PowerShell and cmd never expand it), so \`gws\` will create a stray \`~/\` directory under the working directory. ` + (shell === "bash" ? `Fix: use \`${ENV_VAR}="${root}/<email>"\`. ` : `Fix: use \`${ENV_VAR}="${root}/<email>"\` on POSIX, ` + `\`$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "$env:USERPROFILE\\.config\\gws\\<email>"\` on PowerShell. `) + tail;
  }
  if (violation.kind === "foreground-auth-login") {
    return `Foreground \`gws auth login\` blocked by ${pluginName}. ` + `\`gws auth login\` is an interactive OAuth flow that starts a localhost callback server; ` + `the agent shell's ~60s command timeout will kill it mid-flow and strand the user with a dead URL. ` + `Fix: background-spawn it and poll \`gws auth status\`. ` + `Follow the flow in \`skills/gws-multi-account/references/auth-login.md\` ` + `(tl;dr: \`${ENV_VAR}=... nohup gws auth login --full > /tmp/gws-auth/<email>.log 2>&1 & disown\`, ` + `then \`grep -oE 'https://accounts\\.google\\.com/o/oauth2/\\S+' /tmp/gws-auth/<email>.log\` to share the URL; ` + `on PowerShell, use the reference's \`Start-Process\` variant). ` + tail;
  }
  const prefix = `Bare \`gws\` blocked by ${pluginName}. `;
  if (shell === "bash") {
    return prefix + `The gws-multi-account layout requires \`${ENV_VAR}="${root}/<email>"\` on every invocation. ` + `Fix: prefix the command with the env var (\`${ENV_VAR}="${root}/<email>" gws ...\`). ` + tail;
  }
  return prefix + `The gws-multi-account layout requires \`${ENV_VAR}="${root}/<email>"\` on every invocation ` + `(on Windows: \`%USERPROFILE%\\.config\\gws\\<email>\`). ` + `Fix: prefix the command with the env var, or on Windows set it in the same command before \`gws\` ` + `(PowerShell: \`$env:${ENV_VAR} = "$env:USERPROFILE\\.config\\gws\\<email>"; gws ...\`, ` + `cmd: \`set "${ENV_VAR}=%USERPROFILE%\\.config\\gws\\<email>" && gws ...\`). ` + tail;
}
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
        out.push({ text, backgrounded });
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
    out.push({ text: tail, backgrounded: false });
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
    return [{ text: command.trim(), backgrounded: false, ambiguous: true }];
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
      out.push({ text, backgrounded: match[0] === "&" });
    last = match.index + match[0].length;
  }
  const tail = command.slice(last).trim();
  if (tail)
    out.push({ text: tail, backgrounded: false });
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
      permissionDecisionReason: buildDenyMessage(violation, PLUGIN_NAME, "bash")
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
  const violation = findViolation(command, "bash");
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
