import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { findViolation, buildDenyMessage, gwsOnPathIsAccountsWrapper } = await import('@gws-multi-account/core')
const { addSkillsPath } = await import('../packages/opencode/src/skill-registration.js')
const opencodeModule = await import('../packages/opencode/src/plugin.js')
const typeclawModule = await import('../packages/typeclaw/src/plugin.js')
const omoModule = await import('../packages/omo/src/extension.js')

function createGwsDir(contents: string | null, mode = 0o755): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-path-'))
  const gws = path.join(dir, 'gws')
  if (contents === null) {
    fs.mkdirSync(gws)
  } else {
    fs.writeFileSync(gws, contents)
    fs.chmodSync(gws, mode)
  }
  return dir
}

describe('parser.findViolation', () => {
  test.each([
    ['bare gws', 'gws gmail users getProfile'],
    ['bare gws with flag', 'gws --help'],
    ['bare gws after cd', 'cd /tmp && gws sheets values get'],
    ['bare gws in pipeline', 'gws gmail users messages list | jq .'],
    ['unrelated var prefix', 'FOO=bar gws drive files list'],
    ['bare gws via semicolon', 'ls ; gws drive files list'],
    ['bare gws via ||', 'false || gws drive files list'],
    ['bare gws after LF', 'true\ngws drive files list'],
    ['bare gws after CRLF', 'true\r\ngws drive files list'],
    ['bare gws after CR', 'true\rgws drive files list'],
    ['bare gws after a leading continuation', '\\\ngws drive files list'],
    ['bare gws with continued arguments', "gws drive files list \\\n--params '{}'"],
    ['bare gws after a continued comment', '# comment \\\ngws a'],
    ['bare gws after a continued trailing comment', 'true # c \\\ngws a'],
    ['bare gws after a CRLF continued comment', '# comment \\\r\ngws a'],
    [
      'gws in a function body fails closed despite env on invocation',
      'f() {\n  gws a\n}\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=x f',
    ],
    ['gws-looking heredoc body fails closed', "cat <<'EOF'\ngws drive files list\nEOF"],
    ['bare gws after a heredoc', "cat <<'EOF'\ndata\nEOF\ngws drive files list"],
    ['bare gws after a heredoc with an apostrophe', "cat <<'EOF'\nit's data\nEOF\ngws drive files list"],
    ['bare gws after a tab-stripped heredoc', "cat <<-EOF\n\tit's data\n\tEOF\ngws drive files list"],
    ['bare gws after a CRLF heredoc', "cat <<'EOF'\r\nit's data\r\nEOF\r\ngws drive files list"],
    [
      'heredoc data that looks like an assignment does not set the env var',
      'cat <<\'EOF\'\n$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"\nEOF\ngws drive files list',
    ],
    ['bare gws after backslash-CRLF', 'true \\\r\ngws drive files list'],
    ['bare gws after an unterminated quote', '$env:FOO = "C:\\"; gws drive files list'],
    ['bare gws after a cmd-style hash', 'echo a #& gws drive files list'],
    ['bare gws after a PowerShell path ending in a backslash', 'cd C:\\Users\\; gws drive files list'],
    ['bare gws.exe', 'gws.exe drive files list'],
    ['bare GWS.EXE', 'GWS.EXE drive files list'],
    ['PowerShell env var set after gws', 'gws drive files list; $env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"'],
    ['PowerShell assignment of another var', '$env:FOO = "C:\\a"; gws drive files list'],
    ['cmd set of another var', 'set "FOO=C:\\a" && gws drive files list'],
    ['cmd set cleared', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=" && gws auth status'],
    ['PowerShell set to $null', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = $null; gws auth status'],
    [
      'PowerShell cleared with a block comment after a valid value',
      '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"; $env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = $null <# reset account #>; gws auth status',
    ],
    [
      'PowerShell cleared after a valid value',
      '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"; $env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = ""; gws auth status',
    ],
  ])('denies (missing-env): %s', (_label, cmd) => {
    const v = findViolation(cmd)
    expect(v).not.toBeNull()
    expect(v!.kind).toBe('missing-env')
  })

  test.each([
    ['double-quoted tilde', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws drive files list'],
    ['single-quoted tilde', "GOOGLE_WORKSPACE_CLI_CONFIG_DIR='~/.config/gws/a@b.com' gws drive files list"],
    ['env + quoted tilde', 'env GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws drive files list'],
    ['quoted tilde bare', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~" gws drive files list'],
    ['PowerShell tilde', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "~/.config/gws/a@b.com"; gws drive files list'],
    [
      'PowerShell backslash tilde',
      "$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = '~\\.config\\gws\\a@b.com'; gws drive files list",
    ],
    ['cmd tilde', 'set GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/a@b.com && gws drive files list'],
  ])('denies (literal-tilde): %s', (_label, cmd) => {
    const v = findViolation(cmd)
    expect(v).not.toBeNull()
    expect(v!.kind).toBe('literal-tilde')
  })

  test.each([
    ['bare foreground', 'gws auth login'],
    ['foreground with --full', 'gws auth login --full'],
    ['env-prefixed foreground', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login'],
    ['env + --readonly', 'env GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --readonly'],
    ['after cd', 'cd /tmp && GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login'],
    ['with --scopes', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --scopes a,b,c'],
    ['PowerShell foreground', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"; gws auth login'],
    ['gws.exe foreground', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"; gws.exe auth login --full'],
    ['cmd foreground', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=C:\\a" && gws auth login'],
    ['cmd sequential &', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=C:\\a" && gws auth login & echo done'],
  ])('denies (foreground-auth-login): %s', (_label, cmd) => {
    const v = findViolation(cmd)
    expect(v).not.toBeNull()
    expect(v!.kind).toBe('foreground-auth-login')
  })

  test.each([
    ['continued heredoc delimiter', 'cat <<EOF\ndata\nEO\\\nF\ngws drive files list'],
    ['continued heredoc opener', "cat <\\\n<'EOF'\nit's data\nEOF\ngws drive files list"],
    ['continued gws word after a heredoc', 'cat <<EOF\ndata\nEOF\ng\\\nws drive files list'],
    ['continued comment after a heredoc', 'cat <<EOF\ndata\nEOF\n# c \\\ngws drive files list'],
    [
      'continued login after a continued comment after a heredoc',
      'cat <<EOF\ndata\nEOF\n# c \\\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth \\\nlogin',
    ],
    [
      'continued login after heredoc quote state and a continued comment',
      "cat <<'EOF'\nit's data\nEOF\n# c \\\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth \\\nlogin",
    ],
    [
      'continued login with a literal hash after a heredoc',
      'cat <<EOF\ndata\nEOF\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth --name="a #b" \\\nlogin',
    ],
    [
      'env-prefixed continued gws after a heredoc',
      'cat <<EOF > /tmp/a.json\n{}\nEOF\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list \\\n--params @/tmp/a.json',
    ],
  ])('denies (ambiguous-heredoc): %s', (_label, cmd) => {
    const v = findViolation(cmd)
    expect(v).not.toBeNull()
    expect(v!.kind).toBe('ambiguous-heredoc')
    expect(buildDenyMessage(v!, 'test-plugin')).toContain('put each `gws` command on one line')
  })

  test.each([
    ['absolute path', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws gmail users getProfile'],
    ['quoted absolute path', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="/tmp/a" gws gmail users getProfile'],
    ['unquoted tilde (bash expands it)', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/a@b.com gws drive files list'],
    ['$HOME expansion', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$HOME/.config/gws/a@b.com" gws drive files list'],
    ['env + gws', 'env GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws gmail users getProfile'],
    ['mixed prefix', 'FOO=bar GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list'],
    ['cd; then env gws', 'cd /tmp && GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list'],
    ['env-prefixed gws on a second line', 'true\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list'],
    [
      'env-prefixed gws with continued arguments',
      "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list \\\n--params '{}'",
    ],
    ['double-quoted multiline argument containing gws', 'echo "text\ngws drive files list"'],
    ['single-quoted multiline argument containing gws', "echo 'text\ngws drive files list'"],
    ['single-quoted literal backslash newline', "echo 'text\\\ngws drive files list'"],
    ['heredoc data without gws', "cat <<'EOF'\ndata\nEOF"],
    ['heredoc and continuation without gws', 'cat <<EOF\na \\\nb\nEOF\necho done'],
    ['continued text remains an argument to its command', 'true \\\ngws drive files list'],
    ['hash inside a word is not a comment', 'echo value#comment \\\ngws a'],
    ['hash inside double quotes is not a comment', 'echo "# comment \\\ngws a"'],
    ['hash inside single quotes is not a comment', "echo '# comment \\\ngws a'"],
    ['hash after an escaped space is not a comment', 'echo a\\ #b "text\ngws drive files list"'],
    ['here-string is not a heredoc', 'cat <<< data\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list'],
    ['my_gws_wrapper', 'my_gws_wrapper foo'],
    ['gwsfoo', 'gwsfoo --help'],
    ['echo mentioning gws', 'echo run gws to test'],
    ['empty', ''],
    [
      'background auth login (nohup + redirect + &)',
      'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a nohup gws auth login --full > /tmp/log 2>&1 &',
    ],
    ['background auth login (trailing &)', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --full &'],
    ['background auth login with disown', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login & disown'],
    ['gws auth status', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth status'],
    ['gws auth logout', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth logout'],
    ['gws auth setup', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth setup'],
    [
      'file arg contains auth login',
      'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files upload some-auth-login.pdf',
    ],
    ['subcommand with login in name', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth something-else-login'],
    [
      'PowerShell one-liner',
      '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "$env:USERPROFILE\\.config\\gws\\a@b.com"; gws drive files list',
    ],
    ['PowerShell lowercase env name', '$env:google_workspace_cli_config_dir="C:\\a"; gws.exe drive files list'],
    [
      'cmd quoted set',
      'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=%USERPROFILE%\\.config\\gws\\a@b.com" && gws drive files list',
    ],
    ['cmd unquoted set', 'set GOOGLE_WORKSPACE_CLI_CONFIG_DIR=C:\\a&& gws drive files list'],
    [
      'PowerShell background auth login',
      '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "C:\\a"; Start-Process -FilePath "gws" -ArgumentList @("auth","login","--full") -WindowStyle Hidden',
    ],
    ['env-prefixed gws.exe', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws.exe drive files list'],
    ['gws.exe as a file name', 'ls gws.exe.bak'],
    ['newline inside quoted data', "printf '%s\\n' 'example\n gws auth status\n'"],
  ])('allows: %s', (_label, cmd) => {
    expect(findViolation(cmd)).toBeNull()
  })
})

describe('GWS_ACCOUNT shorthand', () => {
  test('passes when the gws-accounts wrapper is first on PATH', () => {
    expect(findViolation('GWS_ACCOUNT=work gws drive files list', { accountsWrapper: true })).toBeNull()
  })

  test('denies when the wrapper is not on PATH', () => {
    expect(findViolation('GWS_ACCOUNT=work gws drive files list', { accountsWrapper: false })?.kind).toBe('missing-env')
  })

  test.each([
    'PATH=/replacement GWS_ACCOUNT=work gws drive files list',
    'env PATH=/replacement GWS_ACCOUNT=work gws drive files list',
  ])('denies a shorthand when the segment replaces PATH: %s', (cmd) => {
    expect(findViolation(cmd, { accountsWrapper: true })?.kind).toBe('missing-env')
  })

  test.each([
    'export PATH=/replacement; GWS_ACCOUNT=work gws drive files list',
    'PATH=/replacement; GWS_ACCOUNT=work gws drive files list',
    'source /tmp/gws-setup; GWS_ACCOUNT=work gws drive files list',
    'gws(){ :; }; GWS_ACCOUNT=work gws drive files list',
    'export PATH=/replacement\nGWS_ACCOUNT=work gws drive files list',
    'export PATH=/replacement\r\nGWS_ACCOUNT=work gws drive files list',
  ])('denies a shorthand after a same-shell segment can change gws resolution: %s', (cmd) => {
    const violation = findViolation(cmd, { accountsWrapper: true })
    expect(violation?.kind).toBe('missing-env')
    expect(buildDenyMessage(violation!, 'test-plugin')).toContain(
      'an earlier command segment could change which `gws` will run',
    )
  })

  test('allows a multi-line script that only prints a shorthand example', () => {
    expect(
      findViolation("export PATH=/replacement\nprintf '%s\\n' 'Run GWS_ACCOUNT=work gws auth status'", {
        accountsWrapper: false,
      }),
    ).toBeNull()
  })

  test('allows a shorthand with a quoted newline argument', () => {
    expect(
      findViolation('GWS_ACCOUNT=work gws drive files list --query "line\nbreak"', { accountsWrapper: true }),
    ).toBeNull()
  })

  test('allows a shorthand after cd when the hook PATH has only absolute entries', () => {
    const previousPath = process.env.PATH
    process.env.PATH = '/absolute'
    try {
      expect(findViolation('cd /repo && GWS_ACCOUNT=work gws drive files list', { accountsWrapper: true })).toBeNull()
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
    }
  })

  test.each([
    'GWS_ACCOUNT= gws drive files list',
    'GWS_ACCOUNT="" gws drive files list',
    "GWS_ACCOUNT='' gws drive files list",
    'GWS_ACCOUNT=$ACCOUNT gws drive files list',
    'GWS_ACCOUNT=work GWS_ACCOUNT= gws drive files list',
  ])('a GWS_ACCOUNT that may be empty does not count: %s', (cmd) => {
    expect(findViolation(cmd, { accountsWrapper: true })?.kind).toBe('missing-env')
  })

  test.each([
    'GWS_ACCOUNT="work@example.com" gws drive files list',
    'GWS_ACCOUNT= GWS_ACCOUNT=work gws drive files list',
  ])('a statically non-empty final GWS_ACCOUNT counts: %s', (cmd) => {
    expect(findViolation(cmd, { accountsWrapper: true })).toBeNull()
  })

  test.each(['GWS_ACCOUNT=work gws.exe drive files list', 'GWS_ACCOUNT=work GWS drive files list'])(
    'credits the shorthand only for the exact command name the probe checks: %s',
    (cmd) => {
      expect(findViolation(cmd, { accountsWrapper: true })?.kind).toBe('missing-env')
    },
  )

  test.each(['GOOGLE_WORKSPACE_CLI_TOKEN', 'GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE'])(
    'denies a shorthand while %s is set in the environment',
    (name) => {
      process.env[name] = 'set'
      try {
        const violation = findViolation('GWS_ACCOUNT=work gws drive files list', { accountsWrapper: true })
        expect(violation?.kind).toBe('missing-env')
        expect(buildDenyMessage(violation!, 'test-plugin')).toContain('gws-accounts then skips account selection')
      } finally {
        delete process.env[name]
      }
    },
  )

  test.each([
    'GOOGLE_WORKSPACE_CLI_TOKEN=x GWS_ACCOUNT=work gws drive files list',
    'GWS_ACCOUNT=work GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=$CREDS gws drive files list',
    'env GOOGLE_WORKSPACE_CLI_TOKEN= GWS_ACCOUNT=work gws drive files list',
  ])('denies a shorthand when the command prefix sets direct credentials: %s', (cmd) => {
    const violation = findViolation(cmd, { accountsWrapper: true })
    expect(violation?.kind).toBe('missing-env')
    expect(buildDenyMessage(violation!, 'test-plugin')).toContain('gws-accounts then skips account selection')
  })

  test('denies a shorthand while the config dir is inherited from the environment', () => {
    process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR = '/elsewhere'
    try {
      const violation = findViolation('GWS_ACCOUNT=work gws drive files list', { accountsWrapper: true })
      expect(violation?.kind).toBe('missing-env')
      expect(buildDenyMessage(violation!, 'test-plugin')).toContain(
        '`GWS_ACCOUNT` does not count while `GOOGLE_WORKSPACE_CLI_CONFIG_DIR` is already set in the environment',
      )
    } finally {
      delete process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR
    }
  })

  test('foreground auth login is still denied', () => {
    expect(findViolation('GWS_ACCOUNT=work gws auth login', { accountsWrapper: true })?.kind).toBe(
      'foreground-auth-login',
    )
  })

  test.each(['gws drive files list', 'GWS_ACCOUNT= gws drive files list'])(
    'a denial without the shorthand keeps the original message: %s',
    (cmd) => {
      expect(buildDenyMessage(findViolation(cmd, { accountsWrapper: true })!, 'test-plugin')).toBe(
        buildDenyMessage({ kind: 'missing-env', segment: cmd }, 'test-plugin'),
      )
    },
  )

  test('a denied shorthand says why it did not count', () => {
    const violation = findViolation('GWS_ACCOUNT=work gws drive files list', { accountsWrapper: false })!
    expect(buildDenyMessage(violation, 'test-plugin')).toContain(
      "`GWS_ACCOUNT` counts only when the first executable `gws` on the hook's PATH is the gws-accounts wrapper, reached through absolute PATH entries, and it is not. ",
    )
  })
})

describe('gwsOnPathIsAccountsWrapper', () => {
  const WRAPPER = '#!/usr/bin/env bash\n# gws-accounts-wrapper: test\n'
  const REAL = '#!/usr/bin/env node\n'
  const dirs: string[] = []

  // A PATH entry holding a `gws` file with these contents and mode, or a
  // directory named `gws` when contents is null.
  function gwsDir(contents: string | null, mode = 0o755): string {
    const dir = createGwsDir(contents, mode)
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  const onPath = (...entries: string[]) => gwsOnPathIsAccountsWrapper(entries.join(path.delimiter))

  test.skipIf(process.platform === 'win32')('detects the wrapper by its marker, first gws on PATH only', () => {
    const wrapperDir = gwsDir(WRAPPER)
    const realDir = gwsDir(REAL)
    expect(onPath(wrapperDir, realDir)).toBe(true)
    expect(onPath(realDir, wrapperDir)).toBe(false)
  })

  test.skipIf(process.platform === 'win32')('uses the hook process PATH when options are omitted', () => {
    const previousPath = process.env.PATH
    process.env.PATH = gwsDir(WRAPPER)
    try {
      expect(findViolation('GWS_ACCOUNT=work gws drive files list')).toBeNull()
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
    }
  })

  // The command may run in a different directory than the hook (opencode's
  // workdir), so a relative or empty entry makes the resolved gws unknown.
  test.skipIf(process.platform === 'win32')('fails closed on a relative or empty PATH entry', () => {
    const previousCwd = process.cwd()
    const wrapperDir = gwsDir(WRAPPER)
    try {
      process.chdir(wrapperDir)
      expect(gwsOnPathIsAccountsWrapper('')).toBe(false)
      expect(onPath('.', wrapperDir)).toBe(false)
      expect(onPath('bin', wrapperDir)).toBe(false)
    } finally {
      process.chdir(previousCwd)
    }
  })

  // `<link>/..` is the symlink target's parent for the shell, not the
  // directory holding the link.
  test.skipIf(process.platform === 'win32')('resolves `..` after a symlink as the shell does', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-link-'))
    dirs.push(root)
    fs.mkdirSync(path.join(root, 'target', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(root, 'target', 'gws'), WRAPPER, { mode: 0o755 })
    fs.writeFileSync(path.join(root, 'gws'), REAL, { mode: 0o755 })
    fs.symlinkSync(path.join(root, 'target', 'deep'), path.join(root, 'link'))
    expect(gwsOnPathIsAccountsWrapper(`${root}/link/..`)).toBe(true)
  })

  test.skipIf(process.platform !== 'win32')('fails closed on Windows because PATHEXT is not modelled', () => {
    expect(onPath(gwsDir(WRAPPER))).toBe(false)
  })

  test.skipIf(process.platform === 'win32')('skips a directory named gws, as the shell does', () => {
    expect(onPath(gwsDir(null), gwsDir(WRAPPER))).toBe(true)
    expect(onPath(gwsDir(null), gwsDir(REAL))).toBe(false)
  })

  // Windows has no execute bit: Node treats X_OK as F_OK there.
  test.skipIf(process.platform === 'win32')('skips a gws that is not executable, as the shell does', () => {
    expect(onPath(gwsDir(WRAPPER, 0o644), gwsDir(REAL))).toBe(false)
    expect(onPath(gwsDir(REAL, 0o644), gwsDir(WRAPPER))).toBe(true)
  })

  // Root reads any file, so the unreadable case only exists for other users.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an executable gws whose marker cannot be read is not the wrapper',
    () => {
      expect(onPath(gwsDir(WRAPPER, 0o111), gwsDir(WRAPPER))).toBe(false)
    },
  )
})

describe('parser.buildDenyMessage', () => {
  const missing = buildDenyMessage({ kind: 'missing-env', segment: 'gws drive files list' }, 'test-plugin')
  test('missing-env: includes plugin name', () => {
    expect(missing).toContain('test-plugin')
  })
  test('missing-env: includes env var', () => {
    expect(missing).toContain('GOOGLE_WORKSPACE_CLI_CONFIG_DIR')
  })
  test('missing-env: includes offending segment', () => {
    expect(missing).toContain('gws drive files list')
  })
  test('missing-env: suggests $HOME', () => {
    expect(missing).toContain('$HOME')
  })

  const tilde = buildDenyMessage(
    { kind: 'literal-tilde', segment: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws drive files list' },
    'test-plugin',
  )
  test('literal-tilde: mentions quoted tilde', () => {
    expect(tilde).toContain('~')
    expect(tilde.toLowerCase()).toContain('expand')
  })
  test('literal-tilde: suggests $HOME fix', () => {
    expect(tilde).toContain('$HOME')
  })

  const authLogin = buildDenyMessage({ kind: 'foreground-auth-login', segment: 'gws auth login --full' }, 'test-plugin')
  test('foreground-auth-login: includes plugin name', () => {
    expect(authLogin).toContain('test-plugin')
  })
  test('foreground-auth-login: mentions interactive OAuth', () => {
    expect(authLogin.toLowerCase()).toContain('oauth')
    expect(authLogin.toLowerCase()).toContain('timeout')
  })
  test('foreground-auth-login: points to skill reference', () => {
    expect(authLogin).toContain('auth-login.md')
  })
  test('foreground-auth-login: suggests background spawn', () => {
    expect(authLogin).toContain('nohup')
  })
})

describe('opencode plugin entry', () => {
  async function getHook() {
    return opencodeModule.GwsMultiAccountPlugin({ directory: '/tmp', worktree: '/tmp' } as never)
  }

  test('returns tool.execute.before hook', async () => {
    const hooks = await getHook()
    expect(typeof hooks['tool.execute.before']).toBe('function')
  })

  test('throws on bare gws', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!(
        { tool: 'bash', sessionID: 's', callID: 'c' },
        { args: { command: 'gws drive files list' } },
      ),
    ).rejects.toThrow('opencode-gws-multi-account plugin')
  })

  test('throws on quoted literal tilde', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!(
        { tool: 'bash', sessionID: 's', callID: 'c' },
        { args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws drive files list' } },
      ),
    ).rejects.toThrow(/\$HOME/)
  })

  test('throws on foreground gws auth login even with env var set', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!(
        { tool: 'bash', sessionID: 's', callID: 'c' },
        { args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --full' } },
      ),
    ).rejects.toThrow(/OAuth/)
  })

  test('passes on backgrounded gws auth login', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!(
        { tool: 'bash', sessionID: 's', callID: 'c' },
        { args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a nohup gws auth login --full > /tmp/log 2>&1 &' } },
      ),
    ).resolves.toBeUndefined()
  })

  test('passes on env-prefixed gws', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!(
        { tool: 'bash', sessionID: 's', callID: 'c' },
        { args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list' } },
      ),
    ).resolves.toBeUndefined()
  })

  test('ignores non-bash tools', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!({ tool: 'read', sessionID: 's', callID: 'c' }, { args: { filePath: '/tmp/x' } }),
    ).resolves.toBeUndefined()
  })

  test('ignores empty command', async () => {
    const hooks = await getHook()
    await expect(
      hooks['tool.execute.before']!({ tool: 'bash', sessionID: 's', callID: 'c' }, { args: {} }),
    ).resolves.toBeUndefined()
  })
})

describe('typeclaw plugin entry', () => {
  const { evaluateToolBefore } = typeclawModule
  const def = typeclawModule.default

  test('default export is a definePlugin envelope', () => {
    expect(Array.isArray(def.permissions)).toBe(true)
    expect(typeof def.plugin).toBe('function')
  })

  test('plugin factory contributes a tool.before hook and the bundled skills dir', async () => {
    const contrib = await def.plugin()
    expect(typeof contrib.hooks?.['tool.before']).toBe('function')
    const dirs = contrib.skillsDirs ?? []
    expect(dirs.length).toBe(1)
    expect(dirs[0]).toContain(path.join('skills', 'gws-multi-account'))
  })

  test('denies bare gws with reason', () => {
    const r = evaluateToolBefore({ tool: 'bash', args: { command: 'gws drive files list' } })
    expect((r as { block: boolean }).block).toBe(true)
    expect((r as { reason: string }).reason).toContain('typeclaw gws-multi-account plugin')
  })

  test('denies quoted literal tilde with $HOME hint', () => {
    const r = evaluateToolBefore({
      tool: 'bash',
      args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws drive files list' },
    })
    expect((r as { block: boolean }).block).toBe(true)
    expect((r as { reason: string }).reason).toContain('$HOME')
  })

  test('denies foreground gws auth login even with env var set', () => {
    const r = evaluateToolBefore({
      tool: 'bash',
      args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --full' },
    })
    expect((r as { block: boolean }).block).toBe(true)
    expect((r as { reason: string }).reason.toLowerCase()).toContain('oauth')
  })

  test('allows backgrounded gws auth login', () => {
    expect(
      evaluateToolBefore({
        tool: 'bash',
        args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a nohup gws auth login --full > /tmp/log 2>&1 &' },
      }),
    ).toBeUndefined()
  })

  test('allows env-prefixed gws', () => {
    expect(
      evaluateToolBefore({
        tool: 'bash',
        args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list' },
      }),
    ).toBeUndefined()
  })

  test('ignores non-bash tools', () => {
    expect(evaluateToolBefore({ tool: 'read', args: { command: 'gws x' } })).toBeUndefined()
  })

  test('ignores empty command', () => {
    expect(evaluateToolBefore({ tool: 'bash', args: {} })).toBeUndefined()
  })
})

describe('omo extension entry', () => {
  const { evaluateToolCall } = omoModule

  test('default export registers a tool_call handler that blocks bare gws', async () => {
    const handlers = new Map<string, (event: unknown) => unknown>()
    omoModule.default({ on: (name, handler) => handlers.set(name, handler as (event: unknown) => unknown) })
    const handler = handlers.get('tool_call')
    expect(typeof handler).toBe('function')
    const r = await handler!({ toolName: 'bash', input: { command: 'gws drive files list' } })
    expect((r as { block: boolean }).block).toBe(true)
  })

  test('denies bare gws with reason', () => {
    const r = evaluateToolCall({ toolName: 'bash', input: { command: 'gws drive files list' } })
    expect((r as { block: boolean }).block).toBe(true)
    expect((r as { reason: string }).reason).toContain('omo-gws-multi-account plugin')
  })

  test('denies quoted literal tilde with $HOME hint', () => {
    const r = evaluateToolCall({
      toolName: 'bash',
      input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws drive files list' },
    })
    expect((r as { reason: string }).reason).toContain('$HOME')
  })

  test('denies foreground gws auth login even with env var set', () => {
    const r = evaluateToolCall({
      toolName: 'bash',
      input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --full' },
    })
    expect((r as { reason: string }).reason.toLowerCase()).toContain('oauth')
  })

  test('allows backgrounded gws auth login', () => {
    expect(
      evaluateToolCall({
        toolName: 'bash',
        input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a nohup gws auth login --full > /tmp/log 2>&1 &' },
      }),
    ).toBeUndefined()
  })

  test('allows env-prefixed gws', () => {
    expect(
      evaluateToolCall({
        toolName: 'bash',
        input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list' },
      }),
    ).toBeUndefined()
  })

  test('ignores non-bash tools', () => {
    expect(evaluateToolCall({ toolName: 'read', input: { command: 'gws x' } })).toBeUndefined()
  })

  test('ignores empty command', () => {
    expect(evaluateToolCall({ toolName: 'bash', input: {} })).toBeUndefined()
  })
})

describe('published package manifests', () => {
  const opencodePkg = require('../packages/opencode/package.json') as {
    name: string
    main: string
    files: string[]
  }
  const typeclawPkg = require('../packages/typeclaw/package.json') as {
    name: string
    main: string
    files: string[]
  }

  test('opencode package name and entry', () => {
    expect(opencodePkg.name).toBe('opencode-gws-multi-account')
    expect(opencodePkg.main).toBe('./dist/plugin.js')
    expect(opencodePkg.files).toContain('skills')
  })

  test('omo package declares its extension and skills for the pi loader', () => {
    const omoPkg = require('../packages/omo/package.json') as {
      name: string
      keywords: string[]
      files: string[]
      pi: { extensions: string[]; skills: string[] }
    }
    expect(omoPkg.name).toBe('omo-gws-multi-account')
    expect(omoPkg.keywords).toContain('pi-package')
    expect(omoPkg.files).toEqual(expect.arrayContaining(['dist', 'skills']))
    expect(omoPkg.pi.extensions).toEqual(['./dist/extension.js'])
    expect(omoPkg.pi.skills).toEqual(['./skills'])
  })

  test('typeclaw package name and entry', () => {
    expect(typeclawPkg.name).toBe('typeclaw-gws-multi-account')
    expect(typeclawPkg.main).toBe('./dist/plugin.js')
    expect(typeclawPkg.files).toContain('skills')
  })
})

describe('opencode skill registration', () => {
  test('appends skills dir to in-memory config', () => {
    const config: { skills?: { paths?: string[] } } = {}
    addSkillsPath(config, '/bundled/skills')
    expect(config.skills?.paths).toEqual(['/bundled/skills'])
  })

  test('preserves existing paths and dedupes', () => {
    const config = { skills: { paths: ['/other', '/bundled/skills'] } }
    addSkillsPath(config, '/bundled/skills')
    expect(config.skills.paths).toEqual(['/other', '/bundled/skills'])
  })

  test('plugin exposes a config hook that never touches disk', async () => {
    const hooks = await opencodeModule.GwsMultiAccountPlugin({ directory: '/tmp', worktree: '/tmp' } as never)
    expect(typeof hooks.config).toBe('function')
    await expect(hooks.config!({})).resolves.toBeUndefined()
  })
})

describe('claude code hook (smoke)', () => {
  const hookPath = path.resolve(import.meta.dir, '..', 'hooks', 'hook.js')

  const nodePath = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim()

  function runHook(command: string, pathEnv: string) {
    return spawnSync(nodePath, [hookPath], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
      env: { ...process.env, PATH: pathEnv },
    })
  }

  test('denies bare gws', () => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gws x' } }),
      encoding: 'utf8',
    })
    const out = (result.stdout ?? '').trim()
    expect(out).toContain('"permissionDecision":"deny"')
    expect(out).toContain('gws-multi-account plugin')
  })

  test.each([
    ['LF', 'true\ngws x'],
    ['CRLF', 'true\r\ngws x'],
    ['leading continuation', '\\\ngws x'],
    ['leading CRLF continuation', '\\\r\ngws x'],
    ['continued comment', '# comment \\\ngws x'],
    ['continued trailing comment', 'true # c \\\ngws x'],
    ['continued CRLF comment', '# comment \\\r\ngws x'],
    ['PowerShell path ending in a backslash', 'cd C:\\Users\\; gws x'],
    [
      'continued login with a literal hash after a heredoc',
      'cat <<EOF\ndata\nEOF\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth --name="a #b" \\\nlogin',
    ],
    [
      'continued login after heredoc quote state and a continued comment',
      "cat <<'EOF'\nit's data\nEOF\n# c \\\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth \\\nlogin",
    ],
    [
      'continued login after a continued comment after a heredoc',
      'cat <<EOF\ndata\nEOF\n# c \\\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth \\\nlogin',
    ],
  ])('denies bare gws after %s', (_label, command) => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    })
    expect((result.stdout ?? '').trim()).toContain('"permissionDecision":"deny"')
  })

  test('allows env-prefixed gws', () => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws x' },
      }),
      encoding: 'utf8',
    })
    expect((result.stdout ?? '').trim()).toBe('')
  })

  test.skipIf(process.platform === 'win32')(
    'allows GWS_ACCOUNT shorthand when the hook process PATH finds the wrapper',
    () => {
      const wrapperDir = createGwsDir('#!/usr/bin/env bash\n# gws-accounts-wrapper: test\n')
      try {
        const result = runHook('GWS_ACCOUNT=work gws x', wrapperDir)
        expect(result.status).toBe(0)
        expect((result.stdout ?? '').trim()).toBe('')
      } finally {
        fs.rmSync(wrapperDir, { recursive: true, force: true })
      }
    },
  )

  test.each([
    'export PATH=/replacement; GWS_ACCOUNT=work gws x',
    'PATH=/replacement; GWS_ACCOUNT=work gws x',
    'source /tmp/gws-setup; GWS_ACCOUNT=work gws x',
    'gws(){ :; }; GWS_ACCOUNT=work gws x',
    'export PATH=/replacement\nGWS_ACCOUNT=work gws x',
  ])('denies shorthand after a same-shell segment can change gws resolution: %s', (command) => {
    const wrapperDir = createGwsDir('#!/usr/bin/env bash\n# gws-accounts-wrapper: test\n')
    try {
      const result = runHook(command, wrapperDir)
      expect(result.status).toBe(0)
      expect((result.stdout ?? '').trim()).toContain('"permissionDecision":"deny"')
      expect((result.stdout ?? '').trim()).toContain('an earlier command segment could change which `gws` will run')
    } finally {
      fs.rmSync(wrapperDir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === 'win32')('allows shorthand with a quoted newline argument', () => {
    const wrapperDir = createGwsDir('#!/usr/bin/env bash\n# gws-accounts-wrapper: test\n')
    try {
      const result = runHook('GWS_ACCOUNT=work gws x "line\nbreak"', wrapperDir)
      expect(result.status).toBe(0)
      expect((result.stdout ?? '').trim()).toBe('')
    } finally {
      fs.rmSync(wrapperDir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === 'win32')(
    'allows shorthand after cd when the hook PATH has only absolute entries',
    () => {
      const wrapperDir = createGwsDir('#!/usr/bin/env bash\n# gws-accounts-wrapper: test\n')
      try {
        const result = runHook('cd /repo && GWS_ACCOUNT=work gws x', wrapperDir)
        expect(result.status).toBe(0)
        expect((result.stdout ?? '').trim()).toBe('')
      } finally {
        fs.rmSync(wrapperDir, { recursive: true, force: true })
      }
    },
  )

  test('denies GWS_ACCOUNT shorthand when the hook process PATH lacks the wrapper', () => {
    const gwsDir = createGwsDir('#!/usr/bin/env node\n')
    try {
      const result = runHook('GWS_ACCOUNT=work gws x', gwsDir)
      const out = (result.stdout ?? '').trim()
      expect(result.status).toBe(0)
      expect(out).toContain('"permissionDecision":"deny"')
      expect(out).toContain("the first executable `gws` on the hook's PATH")
    } finally {
      fs.rmSync(gwsDir, { recursive: true, force: true })
    }
  })

  test('allows env-prefixed gws on a second line', () => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'true\nGOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws x' },
      }),
      encoding: 'utf8',
    })
    expect((result.stdout ?? '').trim()).toBe('')
  })

  test.each([
    ['hash inside a word', 'echo value#comment \\\ngws x'],
    ['hash inside double quotes', 'echo "# comment \\\ngws x"'],
    ['hash inside single quotes', "echo '# comment \\\ngws x'"],
  ])('allows a continued non-comment hash', (_label, command) => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    })
    expect((result.stdout ?? '').trim()).toBe('')
  })

  test('denies quoted literal tilde with $HOME hint', () => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/.config/gws/a@b.com" gws x' },
      }),
      encoding: 'utf8',
    })
    const out = (result.stdout ?? '').trim()
    expect(out).toContain('"permissionDecision":"deny"')
    expect(out).toContain('$HOME')
  })

  test('denies foreground gws auth login with OAuth explanation', () => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws auth login --full' },
      }),
      encoding: 'utf8',
    })
    const out = (result.stdout ?? '').trim()
    expect(out).toContain('"permissionDecision":"deny"')
    expect(out.toLowerCase()).toContain('oauth')
    expect(out).toContain('auth-login.md')
  })

  test('allows backgrounded gws auth login', () => {
    const result = spawnSync('node', [hookPath], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: {
          command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a nohup gws auth login --full > /tmp/log 2>&1 &',
        },
      }),
      encoding: 'utf8',
    })
    expect((result.stdout ?? '').trim()).toBe('')
  })
})
