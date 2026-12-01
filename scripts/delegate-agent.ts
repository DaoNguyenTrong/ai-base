// Runs one agent role on Codex CLI. Usage: bun scripts/delegate-agent.ts <role> --brief <file>
// Exit: 0 report written, 2 refused, 3 role not delegated, 4 Codex failed, timed out or broke a limit.
// After exit 4, inspect the checkout and the violation and quarantined lines before any fallback.

import { spawnSync } from 'node:child_process'
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { HOOK_FILES } from './risk-tier'

const ROLES = ['implementer', 'code-reviewer', 'business-analyst'] as const
export type Role = (typeof ROLES)[number]

// Every other server is switched off, so Plane and a member's personal servers stay out of reach.
const KEPT_SERVERS = ['codegraph', 'serena']
// A name goes into a `-c` key, so it must not be able to address any other setting.
const SERVER_NAME = /^[A-Za-z0-9_-]+$/
const PROTECTED_BRANCHES = ['main', 'dev']
export const RUN_TIMEOUT_MS = 30 * 60 * 1000
export const MCP_LIST_TIMEOUT_MS = 60 * 1000
const PROJECT_CONFIG = '.codex/config.toml'

// A member's own Codex config must not open the sandbox, run a notify program or pass its environment on.
const PINNED = [
  'sandbox_workspace_write.network_access=false',
  'sandbox_workspace_write.writable_roots=[]',
  'notify=[]',
  'shell_environment_policy.inherit="core"',
  // Nothing may leave the sandbox, so no run can ask to.
  'approval_policy="never"',
]
// serena runs outside the sandbox, so only its read tools stay on.
const SERENA_READ_TOOLS =
  'mcp_servers.serena.enabled_tools=' +
  '["find_symbol","get_symbols_overview","find_declaration","find_referencing_symbols","search_for_pattern"]'

// These decide what a run is checked for and what the local gate runs.
const JUDGE_SCRIPTS = /^scripts\/(delegate-agent\.ts|risk-tier\.ts|test-gate\.sh)$/i
// What a run must leave alone, with the files above: these run, or steer a later run, outside the sandbox.
const WATCHED_DIRS = ['.claude', '.codex', '.agents', 'node_modules']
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
// --disable hooks: Codex hooks run outside the sandbox, so a planted one would escape it.
export function codexArgs(role: Role, reportPath: string, disabled: string[], serena = false): string[] {
  const settings = [
    ...PINNED,
    ...disabled.map((name) => `mcp_servers.${name}.enabled=false`),
    ...(serena ? [SERENA_READ_TOOLS] : []),
  ]
  return [
    'exec',
    '--disable',
    'hooks',
    '-s',
    role === 'implementer' ? 'workspace-write' : 'read-only',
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
          'Do not commit or stage anything and do not switch branches: the sandbox keeps .git read-only.',
          'Leave your changes in the working tree; the main session reviews and commits them.',
          'End your report with a "Files changed:" list and a proposed conventional commit message.',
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

function gitRaw(cwd: string, ...args: string[]): string | undefined {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 << 20 })
  return r.status === 0 ? r.stdout : undefined
}

const git = (cwd: string, ...args: string[]) => gitRaw(cwd, ...args)?.trim()

function mustGit(cwd: string, ...args: string[]): string {
  const out = git(cwd, ...args)
  if (out === undefined) throw new Error(`git ${args[0]} failed`)
  return out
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
function runCodex(
  root: string,
  role: Role,
  prompt: string,
  report: string,
  log: number,
  timeout: number,
  listTimeout: number,
): boolean {
  const limits = { cwd: root, timeout, killSignal: 'SIGKILL' } as const
  const list = spawnSync('codex', ['mcp', 'list', '--json'], { ...limits, timeout: listTimeout, encoding: 'utf8' })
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
  // Only a regular file is read: reading a pipe left in its place would never return.
  const written = lstatSync(report, { throwIfNoEntry: false })?.isFile() === true
  return run.status === 0 && written && readFileSync(report, 'utf8').trim() !== ''
}

const claudeEntries = (root: string): string[] =>
  existsSync(join(root, '.claude')) ? readdirSync(join(root, '.claude')).map((name) => `.claude/${name}`) : []

type States = Map<string, string>

const isGuarded = (path: string) => [...HOOK_FILES, JUDGE_SCRIPTS].some((pattern) => pattern.test(path))

// Reads `ls-tree -r -z` and `ls-files -s -z` alike: "<mode> [type] <hash> [stage]\t<path>".
function listed(root: string, ...args: string[]): States {
  const states: States = new Map()
  for (const entry of mustGit(root, ...args)
    .split('\0')
    .filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    if (!isGuarded(path)) continue
    const fields = entry.slice(0, tab).split(' ')
    const stage = args[0] === 'ls-files' ? fields[2] : '0'
    const state = `${fields[0]} ${args[0] === 'ls-files' ? fields[1] : fields[2]}${stage === '0' ? '' : ` stage ${stage}`}`
    states.set(path, states.has(path) ? `${states.get(path)}, ${state}` : state)
  }
  return states
}

const treeStates = (root: string, commit: string) => listed(root, 'ls-tree', '-r', '-z', '--full-tree', commit)
const indexStates = (root: string) => listed(root, 'ls-files', '-s', '-z')

// Whether the file system's executable bit and symlinks mean anything to git here.
function trusted(root: string) {
  const off = (key: string) => git(root, 'config', '--type=bool', key) === 'false'
  return { fileMode: !off('core.fileMode'), symlinks: !off('core.symlinks') }
}

type Trust = ReturnType<typeof trusted>

function fileMode(stat: Stats, trust: Trust, indexed = ''): string {
  if (!trust.symlinks && indexed.startsWith('120000 ')) return '120000'
  const executable = trust.fileMode ? stat.mode & 0o100 : indexed.startsWith('100755 ')
  return executable ? '100755' : '100644'
}

// The mode and blob git would record, so an untouched file equals its committed entry.
function fileState(root: string, path: string, trust: Trust, indexed?: string): string {
  const full = join(root, path)
  const stat = lstatSync(full)
  if (stat.isSymbolicLink()) {
    const input = readlinkSync(full, 'buffer')
    const link = spawnSync('git', ['hash-object', '--stdin'], { cwd: root, input, encoding: 'utf8' })
    if (link.status !== 0) throw new Error('git hash-object failed')
    return `120000 ${link.stdout.trim()}`
  }
  if (!stat.isFile()) return 'not a file'
  return `${fileMode(stat, trust, indexed)} ${mustGit(root, 'hash-object', '--', path)}`
}

// Walks the disk, not git, so ignored files count; node_modules is covered by writtenSince.
function treeFiles(root: string, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git' || entry.name === 'node_modules' || (!dir && entry.name === 'verify-output')) return []
    const path = dir ? `${dir}/${entry.name}` : entry.name
    return entry.isDirectory() ? treeFiles(root, path) : [path]
  })
}

const fileStates = (root: string, trust: Trust, index: States): States =>
  new Map(
    treeFiles(root)
      .filter(isGuarded)
      .map((path) => [path, fileState(root, path, trust, index.get(path))]),
  )

type Change = { path: string; tree: boolean; tracked: boolean }

// A file of the starting commit must still match it everywhere; any other must be as it was before the run.
function guardedChanges(root: string, before: ReturnType<typeof snapshot>): Change[] {
  const start = treeStates(root, before.head!)
  const head = treeStates(root, 'HEAD')
  const index = indexStates(root)
  const files = fileStates(root, before.trust, index)
  const paths = new Set([start, head, index, files, before.index, before.files].flatMap((m) => [...m.keys()]))
  return [...paths].flatMap((path) => {
    const committed = start.get(path)
    const tree = files.get(path) !== (committed ?? before.files.get(path))
    const other = head.get(path) !== committed || index.get(path) !== (committed ?? before.index.get(path))
    return tree || other ? [{ path, tree, tracked: committed !== undefined }] : []
  })
}

const changedGuardedFiles = (root: string, before: ReturnType<typeof snapshot>) =>
  guardedChanges(root, before).map((change) => change.path)

// Runs before control returns, so a planted preload or config never reaches the main session's own hooks.
function quarantine(root: string, stem: string, before: ReturnType<typeof snapshot>): string[] {
  const moved: string[] = []
  for (const { path, tree, tracked } of guardedChanges(root, before)) {
    if (!tree) continue
    const from = join(root, path)
    if (lstatSync(from, { throwIfNoEntry: false })) {
      const to = join(`${stem}.quarantine`, path)
      mkdirSync(dirname(to), { recursive: true })
      try {
        renameSync(from, to)
      } catch {
        cpSync(from, to, { recursive: true, verbatimSymlinks: true })
        rmSync(from, { recursive: true, force: true })
      }
    }
    if (tracked) mustGit(root, 'restore', '--source', before.head!, '--worktree', '--', path)
    moved.push(path)
  }
  return moved
}

// Every path the working tree now differs in, ignored files left out.
function changedPaths(root: string): string[] {
  const out = gitRaw(root, 'status', '--porcelain', '--untracked-files=all', '-z') ?? ''
  return out
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.slice(3))
}

const status = (root: string) => git(root, 'status', '--porcelain', '--untracked-files=all')

// The trust settings are read once, before the run, so Codex cannot change how its own files are judged.
function snapshot(root: string, trust = trusted(root)) {
  const index = indexStates(root)
  return {
    trust,
    claude: claudeEntries(root),
    head: git(root, 'rev-parse', 'HEAD'),
    indexListing: gitRaw(root, 'ls-files', '-s', '-z'),
    branch: git(root, 'symbolic-ref', '-q', 'HEAD'),
    status: status(root),
    refs: WATCHED_REFS.map((ref) => git(root, 'rev-parse', '--verify', '-q', ref)),
    index,
    files: fileStates(root, trust, index),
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
  for (const path of changedGuardedFiles(root, before)) found.push(`${path} differs from the starting commit`)
  if (after.status === undefined) found.push('git status cannot be read')

  if (after.indexListing !== before.indexListing) {
    found.push(role === 'implementer' ? 'the implementer changed the index' : 'a reviewer changed the index')
  }
  if (after.branch !== before.branch) found.push('the current branch changed')
  WATCHED_REFS.forEach((ref, i) => {
    if (after.refs[i] !== before.refs[i]) found.push(`${ref} changed`)
  })
  if (git(root, 'merge-base', '--is-ancestor', start, 'HEAD') === undefined) {
    found.push('the starting commit is not an ancestor of HEAD')
  }
  if (after.head !== start)
    found.push(role === 'implementer' ? 'the implementer changed HEAD' : 'a reviewer changed HEAD')
  if (role !== 'implementer' && after.status !== before.status) found.push('a reviewer changed git status')
  return found
}

// Codex loads this file, so its working tree and index copies must both be the committed one.
function requireCommittedConfig(root: string): void {
  const stat = lstatSync(join(root, PROJECT_CONFIG), { throwIfNoEntry: false })
  const entry = (...args: string[]) => mustGit(root, ...args, '--', PROJECT_CONFIG).split(/\s+/)
  const [mode, , hash] = entry('ls-tree', 'HEAD')
  const [indexMode, indexHash] = entry('ls-files', '-s')
  const onDisk = stat ? stat.isFile() && git(root, 'hash-object', '--', PROJECT_CONFIG) === hash : !hash
  if (!onDisk || indexMode !== mode || indexHash !== hash) {
    throw new Stop(2, `${PROJECT_CONFIG} differs from HEAD: Codex would load it unreviewed`)
  }
}

function requireSafeStart(root: string, role: Role): void {
  if (git(root, 'rev-parse', '--verify', '-q', 'HEAD') === undefined) {
    throw new Stop(2, 'the repository has no commit')
  }
  if (status(root) === undefined) throw new Stop(2, 'git status cannot be read')
  requireCommittedConfig(root)
  if (role !== 'implementer') return
  const branch = git(root, 'symbolic-ref', '--short', '-q', 'HEAD')
  if (!branch || PROTECTED_BRANCHES.includes(branch)) {
    throw new Stop(2, `the implementer needs a work branch, not ${branch ?? 'a detached HEAD'}`)
  }
  if (git(root, 'status', '--porcelain', '--untracked-files=normal') !== '') {
    throw new Stop(2, 'the implementer needs a clean tree')
  }
}

// Everything after Codex starts: it must end in 0 or 4, never in an unhandled error.
function runAndCheck(
  root: string,
  role: Role,
  before: ReturnType<typeof snapshot>,
  prompt: string,
  stem: string,
  timeouts: [run: number, list: number],
): number {
  const log = openSync(`${stem}.log`, 'a')
  const since = timeMarker(`${stem}.marker`)
  let ok = false
  try {
    ok = runCodex(root, role, prompt, `${stem}.md`, log, ...timeouts)
  } catch (error) {
    writeSync(log, `${(error as Error).message}\n`)
  }
  closeSync(log)

  let quarantined: string[] = []
  const broken: string[] = []
  try {
    quarantined = quarantine(root, stem, before)
  } catch (error) {
    broken.push(`could not quarantine hook inputs: ${(error as Error).message}`)
  }
  console.log(`${stem}.md`)
  console.log(`head: ${before.head}..${git(root, 'rev-parse', 'HEAD') ?? 'unknown'}`)
  const left = git(root, 'status', '--porcelain')
  console.log(`tree: ${left === undefined ? 'unknown' : left === '' ? 'clean' : 'dirty'}`)
  for (const path of quarantined) console.log(`quarantined: ${path}`)
  // A check that cannot run counts as a violation.
  try {
    broken.push(...violations(root, role, before, since))
  } catch (error) {
    broken.push(`the checks could not run: ${(error as Error).message}`)
  }
  if (role === 'implementer') for (const path of changedPaths(root)) console.log(`changed: ${path}`)
  for (const what of broken) console.log(`violation: ${what}`)
  if (!ok) process.stderr.write(`delegate-agent: Codex failed or wrote no report; see ${stem}.log\n`)
  if (broken.length || quarantined.length) {
    process.stderr.write('delegate-agent: the run broke a limit; inspect before any fallback\n')
  }
  return ok && broken.length === 0 && quarantined.length === 0 ? 0 : 4
}

export function main(argv: string[], timeoutMs = RUN_TIMEOUT_MS, listTimeoutMs = MCP_LIST_TIMEOUT_MS): number {
  const { role, briefPath } = readArgs(argv)
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel')
  if (!root) throw new Stop(2, 'not inside a git repository')
  requireDelegated(root, role)
  const prompt = buildPrompt(role, readBrief(briefPath))
  requireSafeStart(root, role)
  const before = snapshot(root)

  const dir = join(root, 'verify-output/delegate')
  mkdirSync(dir, { recursive: true })
  const stem = join(dir, `${role}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  try {
    return runAndCheck(root, role, before, prompt, stem, [timeoutMs, listTimeoutMs])
  } catch (error) {
    process.stderr.write(`delegate-agent: ${(error as Error).message}; inspect before any fallback\n`)
    return 4
  }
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
