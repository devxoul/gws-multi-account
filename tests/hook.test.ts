import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const { findViolation, buildDenyMessage } = await import('@gws-multi-account/core')
const { addSkillsPath } = await import('../packages/opencode/src/skill-registration.js')
const opencodeModule = await import('../packages/opencode/src/plugin.js')
const typeclawModule = await import('../packages/typeclaw/src/plugin.js')
const omoModule = await import('../packages/omo/src/extension.js')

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

  test.each([
    ['cmd quoted set', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=$HOME/.config/gws/a@b.com" && gws drive files list'],
    ['cmd unquoted set', 'set GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a; gws drive files list'],
    ['PowerShell assignment', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "/tmp/a"; gws drive files list'],
  ])('denies (missing-env) in bash: %s', (_label, cmd) => {
    expect(findViolation(cmd, 'bash')?.kind).toBe('missing-env')
  })

  test.each([
    ['env prefix', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list'],
    ['env builtin', 'env GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a gws drive files list'],
  ])('allows in bash: %s', (_label, cmd) => {
    expect(findViolation(cmd, 'bash')).toBeNull()
  })

  const configHome = '/agent/workspace/.config/gws'
  test.each([
    ['$HOME', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$HOME/.config/gws/a@b.com" gws drive files list'],
    ['${HOME}', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=${HOME}/.config/gws/a@b.com gws drive files list'],
    ['unquoted ~', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws/a@b.com gws drive files list'],
    ['quoted "$HOME"', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$HOME"/.config/gws/a@b.com gws drive files list'],
    ['quoted "${HOME}"', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="${HOME}"/.config/gws/a@b.com gws drive files list'],
  ])('with a config home, denies a %s value', (_label, cmd) => {
    expect(findViolation(cmd, 'bash', configHome)?.kind).toBe('wrong-config-home')
  })

  test('with a config home, allows the config home value', () => {
    const cmd = `GOOGLE_WORKSPACE_CLI_CONFIG_DIR="${configHome}/a@b.com" gws drive files list`
    expect(findViolation(cmd, 'bash', configHome)).toBeNull()
  })

  test('without a config home, allows a $HOME value', () => {
    const cmd = 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$HOME/.config/gws/a@b.com" gws drive files list'
    expect(findViolation(cmd, 'bash')).toBeNull()
  })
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
  test.each([
    ['missing-env', 'gws drive files list'],
    ['literal-tilde', 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="~/a" gws drive files list'],
  ] as const)('%s in bash: omits the PowerShell and cmd forms bash rejects', (kind, segment) => {
    const message = buildDenyMessage({ kind, segment }, 'test-plugin', 'bash')
    expect(message).toContain('$HOME/.config/gws/<email>')
    expect(message).not.toContain('$env:')
    expect(message).not.toContain('set "')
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

  test.each(['missing-env', 'literal-tilde', 'wrong-config-home'] as const)(
    '%s with a config home: points at the config home, not $HOME',
    (kind) => {
      const message = buildDenyMessage(
        { kind, segment: 'gws x' },
        'test-plugin',
        'bash',
        '/agent/workspace/.config/gws',
      )
      expect(message).toContain('GOOGLE_WORKSPACE_CLI_CONFIG_DIR="/agent/workspace/.config/gws/<email>"')
      expect(message).toContain('/agent/workspace/.config/gws/accounts.json')
      expect(message).not.toContain('="$HOME/.config/gws')
    },
  )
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

  test.each([
    ['cmd set', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a" && gws drive files list'],
    ['PowerShell assignment', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "/tmp/a"; gws drive files list'],
  ])('denies gws after a %s, which does not export the var in bash', (_label, command) => {
    const r = evaluateToolBefore({ tool: 'bash', args: { command } })
    expect((r as { block: boolean }).block).toBe(true)
    expect((r as { reason: string }).reason).not.toContain('set "')
  })

  describe('with GWS_CONFIG_HOME set by the TypeClaw container', () => {
    const configHome = '/agent/workspace/.config/gws'
    const previous = process.env.GWS_CONFIG_HOME
    beforeEach(() => {
      process.env.GWS_CONFIG_HOME = configHome
    })
    afterEach(() => {
      if (previous === undefined) delete process.env.GWS_CONFIG_HOME
      else process.env.GWS_CONFIG_HOME = previous
    })

    test('denies bare gws and names the config home', () => {
      const r = evaluateToolBefore({ tool: 'bash', args: { command: 'gws gmail users messages list' } })
      expect((r as { reason: string }).reason).toContain(`GOOGLE_WORKSPACE_CLI_CONFIG_DIR="${configHome}/<email>"`)
    })

    test('denies a $HOME/.config/gws value, which is empty in agent bash', () => {
      const r = evaluateToolBefore({
        tool: 'bash',
        args: { command: 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$HOME/.config/gws/a@b.com" gws drive files list' },
      })
      expect((r as { block: boolean }).block).toBe(true)
      expect((r as { reason: string }).reason).toContain(configHome)
    })

    test('allows the config home value', () => {
      expect(
        evaluateToolBefore({
          tool: 'bash',
          args: { command: `GOOGLE_WORKSPACE_CLI_CONFIG_DIR="${configHome}/a@b.com" gws drive files list` },
        }),
      ).toBeUndefined()
    })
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

  test.each([
    ['cmd set', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a" && gws drive files list'],
    ['PowerShell assignment', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "/tmp/a"; gws drive files list'],
  ])('allows gws after a %s, since a configured shell may be PowerShell or cmd', (_label, command) => {
    expect(evaluateToolCall({ toolName: 'bash', input: { command } })).toBeUndefined()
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
    ['cmd set, which does not export the var in bash', 'set "GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/tmp/a" && gws x'],
    ['PowerShell assignment', '$env:GOOGLE_WORKSPACE_CLI_CONFIG_DIR = "/tmp/a"; gws x'],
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
