// Runs one agent role on Codex CLI. Usage: bun scripts/delegate-agent.ts <role> --brief <file>
// Exit: 0 report written, 2 refused, 3 role not delegated, 4 Codex failed, timed out or broke a limit.
// After exit 4, inspect the checkout and the violation lines before any fallback.

import { spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

const ROLES = ['implementer', 'code-reviewer', 'business-analyst'] as const
export type Role = (typeof ROLES)[number]

// Every other server is switched off, so Plane and a member's personal servers stay out of reach.
const KEPT_SERVERS = ['codegraph', 'serena']
// A name goes into a `-c` key, so it must not be able to address any other setting.
const SERVER_NAME = /^[A-Za-z0-9_-]+$/
const PROTECTED_BRANCHES = ['main', 'dev']
export const RUN_TIMEOUT_MS = 30 * 60 * 1000
const PROJECT_CONFIG = '.codex/config.toml'

// A member's own Codex config must not open the sandbox, run a notify program or pass its environment on.
const PINNED = [
  'sandbox_workspace_write.network_access=false',
  'sandbox_workspace_write.writable_roots=[]',
  'notify=[]',
  'shell_environment_policy.inherit="core"',
]
// serena runs outside the sandbox, so only its read tools stay on.
const SERENA_READ_TOOLS =
  'mcp_servers.serena.enabled_tools=' +
  '["find_symbol","get_symbols_overview","find_declaration","find_referencing_symbols","search_for_pattern"]'

// What a run must leave alone: these run, or steer a later run, outside the sandbox.
const WATCHED_DIRS = ['.claude', '.codex', '.agents', 'node_modules']
const GUARDED_FILES = ['scripts/claude-bash-guard.ts', '.codex/hooks.json', 'lefthook.yml', '.claude/settings.json']
const WATCHED_REFS = ['refs/heads/main', 'refs/heads/dev']
// The implementer's agent file requires entries here, so writing it is not a violation for that role.
const DECISION_LOG = '.claude/decisions.md'

const isRole = (value: unknown): value is Role => ROLES.includes(value as Role)

export function parseConfig(text: string): Role[] {
  const roles: unknown = JSON.parse(text)?.roles
  if (!Array.isArray(roles) || !roles.every(isRole)) throw new Error(`"roles" must list only: ${ROLES.join(', ')}`)
  return roles
}

function serverNames(mcpListJson: string): string[] {
  const servers: unknown = JSON.parse(mcpListJson)
  if (!Array.isArray(servers)) throw new Error('the MCP server list is not an array')
  return servers.map((server) => {
    const name: unknown = server?.name
    if (typeof name !== 'string' || !SERVER_NAME.test(name)) {
      throw new Error(`unusable MCP server name: ${JSON.stringify(name)}`)
    }
    return name
  })
}

const unkept = (names: string[]) => names.filter((name) => !KEPT_SERVERS.includes(name))

export const disabledServers = (mcpListJson: string): string[] => unkept(serverNames(mcpListJson))

// --ignore-rules: a member's own execpolicy rules can run commands outside the sandbox.
export function codexArgs(role: Role, reportPath: string, disabled: string[], serena = false): string[] {
  const settings = [
    ...PINNED,
    // --approve-for-me alone may leave a member's sandbox_mode in force; reviewers are fixed by -s.
    role === 'implementer' ? 'sandbox_mode="workspace-write"' : 'approval_policy="never"',
    ...disabled.map((name) => `mcp_servers.${name}.enabled=false`),
    ...(serena ? [SERENA_READ_TOOLS] : []),
  ]
  return [
    'exec',
    ...(role === 'implementer' ? ['--approve-for-me'] : ['-s', 'read-only']),
    '--ignore-rules',
    ...settings.flatMap((setting) => ['-c', setting]),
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
// Nothing codex mcp list prints is logged: it holds the servers' environment values.
function runCodex(root: string, role: Role, prompt: string, report: string, log: number, timeout: number): boolean {
  const limits = { cwd: root, timeout, killSignal: 'SIGKILL' } as const
  const list = spawnSync('codex', ['mcp', 'list', '--json'], { ...limits, encoding: 'utf8' })
  let names: string[]
  try {
    if (list.status !== 0) throw new Error(list.error?.message ?? `exit status ${list.status}`)
    names = serverNames(list.stdout)
  } catch (error) {
    const why = error instanceof SyntaxError ? 'the output is not JSON' : (error as Error).message
    writeSync(log, `codex mcp list --json failed: ${why}\n`)
    return false
  }
  const run = spawnSync('codex', codexArgs(role, report, unkept(names), names.includes('serena')), {
    ...limits,
    input: prompt,
    stdio: ['pipe', log, log],
  })
  if (run.error) writeSync(log, `${run.error.message}\n`)
  return run.status === 0 && existsSync(report) && readFileSync(report, 'utf8').trim() !== ''
}

const claudeEntries = (root: string): string[] =>
  existsSync(join(root, '.claude')) ? readdirSync(join(root, '.claude')).map((name) => `.claude/${name}`) : []

function snapshot(root: string) {
  return {
    claude: claudeEntries(root),
    head: git(root, 'rev-parse', 'HEAD'),
    branch: git(root, 'symbolic-ref', '-q', 'HEAD'),
    status: git(root, 'status', '--porcelain', '--untracked-files=all'),
    refs: WATCHED_REFS.map((ref) => git(root, 'rev-parse', '--verify', '-q', ref)),
  }
}

// The file system's own clock, kept in memory: the marker itself is where Codex could rewrite it.
function timeMarker(path: string): bigint {
  writeFileSync(path, '')
  const { mtimeNs } = lstatSync(path, { bigint: true })
  rmSync(path)
  return mtimeNs
}

// ctime counts too, since a writer can set mtime back; a directory's own times reveal a deletion in it.
function writtenSince(root: string, since: bigint, dir = '', inside = false): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git' || (!dir && entry.name === 'verify-output')) return []
    const path = dir ? `${dir}/${entry.name}` : entry.name
    const name = entry.name.toLowerCase()
    const watched = inside || WATCHED_DIRS.includes(name) || name.startsWith('.env')
    const stat = watched ? lstatSync(join(root, path), { bigint: true, throwIfNoEntry: false }) : undefined
    const written = stat && (stat.mtimeNs >= since || stat.ctimeNs >= since) ? [path] : []
    return entry.isDirectory() ? [...written, ...writtenSince(root, since, path, watched)] : written
  })
}

function differs(root: string, commit: string, path: string): boolean {
  const committed = git(root, 'rev-parse', '--verify', '-q', `${commit}:${path}`)
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
  if (!stat) return committed !== undefined
  return !stat.isFile() || git(root, 'hash-object', '--', path) !== committed
}

// Creating or replacing the log also touches .claude/ itself, so removals there are found by name instead.
function writes(root: string, role: Role, before: string[], since: bigint): string[] {
  const written = writtenSince(root, since)
  const is = (path: string, kind: 'isFile' | 'isDirectory') =>
    lstatSync(join(root, path), { throwIfNoEntry: false })?.[kind]() === true
  if (role !== 'implementer') return written.map((path) => `${path} was written`)
  const allowed = (path: string) =>
    (path === DECISION_LOG && is(path, 'isFile')) || (path === '.claude' && is(path, 'isDirectory'))
  const now = new Set(claudeEntries(root))
  return [
    ...written.filter((path) => !allowed(path)).map((path) => `${path} was written`),
    ...before.filter((path) => !now.has(path)).map((path) => `${path} was removed`),
  ]
}

function violations(root: string, role: Role, before: ReturnType<typeof snapshot>, since: bigint): string[] {
  const after = snapshot(root)
  const start = before.head!
  const found = writes(root, role, before.claude, since)
  for (const path of GUARDED_FILES) {
    if (differs(root, start, path)) found.push(`${path} differs from the starting commit`)
  }
  if (after.branch !== before.branch) found.push('the current branch changed')
  WATCHED_REFS.forEach((ref, i) => {
    if (after.refs[i] !== before.refs[i]) found.push(`${ref} changed`)
  })
  if (git(root, 'merge-base', '--is-ancestor', start, 'HEAD') === undefined) {
    found.push('the starting commit is not an ancestor of HEAD')
  }
  if (role !== 'implementer') {
    if (after.head !== start) found.push('a reviewer changed HEAD')
    if (after.status !== before.status) found.push('a reviewer changed git status')
  }
  return found
}

function requireSafeStart(root: string, role: Role): void {
  const config = lstatSync(join(root, PROJECT_CONFIG), { throwIfNoEntry: false })
  if (config && git(root, 'rev-parse', '--verify', '-q', `HEAD:${PROJECT_CONFIG}`) === undefined) {
    throw new Stop(2, `${PROJECT_CONFIG} is not committed: Codex would load it unreviewed`)
  }
  if (role !== 'implementer') return
  const branch = git(root, 'symbolic-ref', '--short', '-q', 'HEAD')
  if (!branch || PROTECTED_BRANCHES.includes(branch)) {
    throw new Stop(2, `the implementer needs a work branch, not ${branch ?? 'a detached HEAD'}`)
  }
  if (git(root, 'status', '--porcelain', '--untracked-files=normal') !== '') {
    throw new Stop(2, 'the implementer needs a clean tree')
  }
}

export function main(argv: string[], timeoutMs = RUN_TIMEOUT_MS): number {
  const { role, briefPath } = readArgs(argv)
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel')
  if (!root) throw new Stop(2, 'not inside a git repository')
  requireDelegated(root, role)
  const prompt = buildPrompt(role, readBrief(briefPath))
  requireSafeStart(root, role)
  const before = snapshot(root)
  if (!before.head) throw new Stop(2, 'the repository has no commit')

  const dir = join(root, 'verify-output/delegate')
  mkdirSync(dir, { recursive: true })
  const stem = join(dir, `${role}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  const log = openSync(`${stem}.log`, 'a')
  const since = timeMarker(`${stem}.marker`)
  const ok = runCodex(root, role, prompt, `${stem}.md`, log, timeoutMs)
  closeSync(log)

  console.log(`${stem}.md`)
  console.log(`head: ${before.head}..${git(root, 'rev-parse', 'HEAD') ?? 'unknown'}`)
  console.log(`tree: ${git(root, 'status', '--porcelain') === '' ? 'clean' : 'dirty'}`)
  // A check that cannot run counts as a violation.
  let broken: string[]
  try {
    broken = violations(root, role, before, since)
  } catch (error) {
    broken = [`the checks could not run: ${(error as Error).message}`]
  }
  for (const what of broken) console.log(`violation: ${what}`)
  if (!ok) process.stderr.write(`delegate-agent: Codex failed or wrote no report; see ${stem}.log\n`)
  if (broken.length) process.stderr.write('delegate-agent: the run broke a limit; inspect before any fallback\n')
  return ok && broken.length === 0 ? 0 : 4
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
