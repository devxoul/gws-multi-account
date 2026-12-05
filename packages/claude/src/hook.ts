#!/usr/bin/env node
import { stdin } from 'node:process'

import { buildDenyMessage, findViolation, type Violation } from '@gws-multi-account/core'

const PLUGIN_NAME = 'gws-multi-account plugin'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function parsePayload(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function emitDeny(violation: Violation): void {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: buildDenyMessage(violation, PLUGIN_NAME, 'bash'),
      },
    })}\n`,
  )
}

async function main(): Promise<void> {
  const raw = await readStdin()
  const payload = parsePayload(raw)
  if (!payload) process.exit(0)

  const toolInput = payload.tool_input as { command?: unknown } | undefined
  const command = toolInput?.command
  if (payload.tool_name !== 'Bash' || typeof command !== 'string' || !command) {
    process.exit(0)
  }

  // Claude Code's Bash tool always runs Bash (Git Bash on Windows).
  const violation = findViolation(command, 'bash')
  if (violation) emitDeny(violation)
  process.exit(0)
}

// Fail open on crash: a broken hook must never brick the user's Bash.
main().catch((err: unknown) => {
  const stack = err instanceof Error ? (err.stack ?? err.message) : String(err)
  process.stderr.write(`${PLUGIN_NAME} hook error: ${stack}\n`)
  process.exit(0)
})
