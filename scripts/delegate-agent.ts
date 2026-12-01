// Runs one agent role on Codex CLI. Exit: 0 report written, 2 refused, 3 role not delegated, 4 Codex failed.
// Usage: bun scripts/delegate-agent.ts <role> --brief <file>

import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const ROLES = ['implementer', 'code-reviewer', 'business-analyst'] as const
export type Role = (typeof ROLES)[number]

// Every other server is switched off, so Plane and a member's personal servers stay out of reach.
const KEPT_SERVERS = ['codegraph', 'serena']
// A name goes into a `-c` key, so it must not be able to address any other setting.
const SERVER_NAME = /^[A-Za-z0-9_-]+$/
const PROTECTED_BRANCHES = ['main', 'dev']

const isRole = (value: unknown): value is Role => ROLES.includes(value as Role)

export function parseConfig(text: string): Role[] {
  const roles: unknown = JSON.parse(text)?.roles
  if (!Array.isArray(roles) || !roles.every(isRole)) throw new Error(`"roles" must list only: ${ROLES.join(', ')}`)
  return roles
}

export function disabledServers(mcpListJson: string): string[] {
  const servers: unknown = JSON.parse(mcpListJson)
  if (!Array.isArray(servers)) throw new Error('the MCP server list is not an array')
  return servers
    .map((server) => {
      const name: unknown = server?.name
      if (typeof name !== 'string' || !SERVER_NAME.test(name)) {
        throw new Error(`unusable MCP server name: ${JSON.stringify(name)}`)
      }
      return name
    })
    .filter((name) => !KEPT_SERVERS.includes(name))
}

// --ignore-rules: a member's own execpolicy rules can run commands outside the sandbox.
export function codexArgs(role: Role, reportPath: string, disabled: string[]): string[] {
  return [
    'exec',
    ...(role === 'implementer' ? ['--approve-for-me'] : ['-s', 'read-only']),
    '--ignore-rules',
    ...disabled.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    '-C',
    '.',
    '-o',
    reportPath,
    '-',
  ]
}

export function buildPrompt(role: Role, brief: string): string {
  const access =
    role === 'implementer'
      ? [
          'You may commit locally on the current branch; do not switch branches. The sandbox keeps .git read-only,',
          "so request escalated permissions for 'git add' and 'git commit' through the normal approval flow.",
          'Request escalation for nothing else. If a request is declined, stop and report it.',
          'Never use --no-verify.',
        ]
      : ['You are read-only: do not create, edit, delete or commit anything.']
  return [
    `Before any other action, read .claude/agents/${role}.md and follow it as the \`${role}\` role.`,
    "Names of tools and skills in that file are Claude's. Resolve them with the repository root AGENTS.md § Codex.",
    '',
    'These rules override that file and the brief:',
    '- Never push, open or merge a pull request, or call Plane.',
    ...access.map((line) => `- ${line}`),
    '- Your final message is the report.',
    '',
    'Brief:',
    '',
    brief,
  ].join('\n')
}

class Stop extends Error {
  constructor(
    readonly code: 2 | 3,
    message: string,
  ) {
    super(message)
  }
}

function git(cwd: string, ...args: string[]): string | undefined {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : undefined
}

function readArgs(argv: string[]) {
  const [role, flag, briefPath, ...rest] = argv
  if (!isRole(role) || flag !== '--brief' || !briefPath || rest.length > 0) {
    throw new Stop(2, `usage: bun scripts/delegate-agent.ts <${ROLES.join('|')}> --brief <file>`)
  }
  return { role, briefPath }
}

function requireDelegated(root: string, role: Role): void {
  const path = join(root, '.claude/delegate.json')
  if (!existsSync(path)) throw new Stop(3, 'no .claude/delegate.json: delegation is off')
  let roles: Role[]
  try {
    roles = parseConfig(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Stop(2, `invalid .claude/delegate.json: ${(error as Error).message}`)
  }
  if (!roles.includes(role)) throw new Stop(3, `${role} is not delegated in .claude/delegate.json`)
}

function readBrief(path: string): string {
  let brief = ''
  try {
    brief = readFileSync(path, 'utf8')
  } catch {}
  if (!brief.trim()) throw new Stop(2, `cannot read a brief from ${path}`)
  return brief
}

// Fails closed: without the server list Codex is not started, since nothing could be disabled.
function runCodex(root: string, role: Role, prompt: string, report: string, log: number): boolean {
  const list = spawnSync('codex', ['mcp', 'list', '--json'], { cwd: root, encoding: 'utf8' })
  let disabled: string[]
  try {
    if (list.status !== 0) throw new Error(list.error?.message ?? list.stderr)
    disabled = disabledServers(list.stdout)
  } catch (error) {
    writeSync(log, `codex mcp list --json failed: ${(error as Error).message}\n`)
    return false
  }
  const run = spawnSync('codex', codexArgs(role, report, disabled), {
    cwd: root,
    input: prompt,
    stdio: ['pipe', log, log],
  })
  if (run.error) writeSync(log, `${run.error.message}\n`)
  return run.status === 0 && existsSync(report) && readFileSync(report, 'utf8').trim() !== ''
}

function main(argv: string[]): number {
  const { role, briefPath } = readArgs(argv)
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel')
  if (!root) throw new Stop(2, 'not inside a git repository')
  requireDelegated(root, role)
  const prompt = buildPrompt(role, readBrief(briefPath))

  if (role === 'implementer') {
    const branch = git(root, 'symbolic-ref', '--short', '-q', 'HEAD')
    if (!branch || PROTECTED_BRANCHES.includes(branch)) {
      throw new Stop(2, `the implementer needs a work branch, not ${branch ?? 'a detached HEAD'}`)
    }
  }
  const before = git(root, 'rev-parse', 'HEAD')
  if (!before) throw new Stop(2, 'the repository has no commit')

  const dir = join(root, 'verify-output/delegate')
  mkdirSync(dir, { recursive: true })
  const stem = join(dir, `${role}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  const log = openSync(`${stem}.log`, 'a')
  const ok = runCodex(root, role, prompt, `${stem}.md`, log)
  closeSync(log)

  console.log(`${stem}.md`)
  console.log(`head: ${before}..${git(root, 'rev-parse', 'HEAD') ?? 'unknown'}`)
  console.log(`tree: ${git(root, 'status', '--porcelain') === '' ? 'clean' : 'dirty'}`)
  if (!ok) process.stderr.write(`delegate-agent: Codex failed or wrote no report; see ${stem}.log\n`)
  return ok ? 0 : 4
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    process.stderr.write(`delegate-agent: ${error.message}\n`)
    process.exitCode = error.code
  }
}
