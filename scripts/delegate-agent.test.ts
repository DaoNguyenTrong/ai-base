import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildPrompt, codexArgs, disabledServers, parseConfig, RUN_TIMEOUT_MS } from './delegate-agent'

const SECRET = 'sk-live-9f8e7d6c5b4a'
const PINS = [
  'sandbox_workspace_write.network_access=false',
  'sandbox_workspace_write.writable_roots=[]',
  'notify=[]',
  'shell_environment_policy.inherit="core"',
]
const SERENA_PIN =
  'mcp_servers.serena.enabled_tools=' +
  '["find_symbol","get_symbols_overview","find_declaration","find_referencing_symbols","search_for_pattern"]'

// Hand-written in the shape of `codex mcp list --json` (0.172.0).
const MCP_LIST = JSON.stringify(
  ['codegraph', 'plane', 'serena', 'my-server_2'].map((name) => ({
    name,
    enabled: true,
    disabled_reason: null,
    transport: { type: 'stdio', command: 'npx', args: ['-y', name], env: { API_TOKEN: SECRET } },
    startup_timeout_sec: null,
    tool_timeout_sec: null,
    auth_status: 'unsupported',
  })),
)

describe('codexArgs', () => {
  test('reviewers are read-only, implementer asks for approval, nothing bypasses', () => {
    for (const role of ['code-reviewer', 'business-analyst'] as const) {
      const args = codexArgs(role, 'r.md', []).join(' ')
      expect(args).toContain('-s read-only')
      expect(args).toContain('--ignore-rules')
      expect(args).not.toContain('--approve-for-me')
      expect(args).not.toContain('--dangerously')
    }
    const args = codexArgs('implementer', 'r.md', ['plane']).join(' ')
    expect(args).toContain('--approve-for-me')
    expect(args).toContain('--ignore-rules')
    expect(args).toContain('-c mcp_servers.plane.enabled=false')
    expect(args).not.toContain('--dangerously')
    expect(args.split(' ')).not.toContain('-s')
  })

  test('nothing to disable, no disable flag', () => {
    expect(codexArgs('implementer', 'r.md', []).join(' ')).not.toContain('mcp_servers')
  })

  test('writes the report with -o and reads the prompt from stdin', () => {
    const args = codexArgs('implementer', 'r.md', [])
    expect(args[0]).toBe('exec')
    expect(args.slice(-3)).toEqual(['-o', 'r.md', '-'])
  })
})

describe('codexArgs pins', () => {
  const flags = (args: string[]) => args.filter((_, i) => args[i - 1] === '-c')

  test.each(['implementer', 'code-reviewer', 'business-analyst'] as const)('pins the settings for %s', (role) => {
    for (const pin of PINS) expect(flags(codexArgs(role, 'r.md', []))).toContain(pin)
  })

  test('only reviewers may never ask to leave the sandbox', () => {
    for (const role of ['code-reviewer', 'business-analyst'] as const)
      expect(flags(codexArgs(role, 'r.md', []))).toContain('approval_policy="never"')
    expect(codexArgs('implementer', 'r.md', []).join(' ')).not.toContain('approval_policy')
  })

  test('pins the sandbox mode for the implementer only', () => {
    const pin = 'sandbox_mode="workspace-write"'
    expect(flags(codexArgs('implementer', 'r.md', []))).toContain(pin)
    for (const role of ['code-reviewer', 'business-analyst'] as const)
      expect(codexArgs(role, 'r.md', []).join(' ')).not.toContain('sandbox_mode')
  })

  test('limits serena to its read tools only when it is configured', () => {
    for (const role of ['implementer', 'code-reviewer'] as const) {
      expect(flags(codexArgs(role, 'r.md', [], true))).toContain(SERENA_PIN)
      expect(codexArgs(role, 'r.md', []).join(' ')).not.toContain('serena')
    }
  })
})

describe('buildPrompt', () => {
  test('points at the agent file and forbids outward actions', () => {
    const p = buildPrompt('code-reviewer', 'BRIEF-TEXT')
    for (const s of ['.claude/agents/code-reviewer.md', 'BRIEF-TEXT', 'push', 'merge', 'Plane']) expect(p).toContain(s)
    expect(p).not.toContain('escalated permissions')
  })

  test('tells the implementer to escalate for git add and git commit only, and to stop if declined', () => {
    const p = buildPrompt('implementer', 'BRIEF-TEXT')
    for (const s of ['escalated permissions', "'git add'", "'git commit'", 'nothing else', 'declined, stop'])
      expect(p).toContain(s)
  })
})

describe('parseConfig', () => {
  test('returns the listed roles', () => {
    expect(parseConfig('{"roles":["implementer","code-reviewer"]}')).toEqual(['implementer', 'code-reviewer'])
  })

  test.each(['{"roles":["pr-reviewer"]}', '{"roles":"implementer"}', '{}', 'null', '[]', 'not json'])(
    'refuses %s',
    (text) => expect(() => parseConfig(text)).toThrow(),
  )
})

describe('disabledServers', () => {
  test('names every server except codegraph and serena', () => {
    expect(disabledServers(MCP_LIST)).toEqual(['plane', 'my-server_2'])
    expect(disabledServers('[]')).toEqual([])
  })

  test.each(['not json', '{}', '[{}]', '[{"name":1}]', '[{"name":"a.b"}]', '[{"name":"a b"}]', '[{"name":""}]'])(
    'refuses %s',
    (text) => expect(() => disabledServers(text)).toThrow(),
  )
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// The real codex sits outside these directories, so a test can only reach the fake one.
const SYSTEM_PATH = '/usr/bin:/bin'
const env = (path: string) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  PATH: path,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
})

const WRITE_REPORT = 'echo done > "$report"'

type Options = { branch?: string; config?: string | null; exec?: string; mcp?: string }

function layout({ branch = 'feature/x', config, exec = WRITE_REPORT, mcp }: Options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'delegate-'))
  roots.push(base)
  const repo = join(base, 'repo')
  const stubs = join(base, 'stubs')
  mkdirSync(join(repo, '.claude'), { recursive: true })
  mkdirSync(stubs)
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(['git', ...args], { cwd: repo, env: env(SYSTEM_PATH) })
    if (p.exitCode !== 0) throw new Error(p.stderr.toString())
    return p.stdout.toString().trim()
  }
  git('init', '-q', '-b', branch)
  writeFileSync(join(repo, '.gitignore'), 'verify-output/\n.claude/delegate.json\n')
  writeFileSync(join(base, 'brief.md'), 'BRIEF-TEXT\n')
  git('add', '.gitignore')
  git('commit', '-q', '-m', 'init')
  const roles = config === undefined ? '{"roles":["implementer","code-reviewer"]}' : config
  if (roles !== null) writeFileSync(join(repo, '.claude/delegate.json'), roles)
  writeFileSync(join(base, 'mcp.json'), MCP_LIST)
  writeFileSync(
    join(stubs, 'codex'),
    `#!/bin/sh
echo "$*" >> "${base}/calls"
if [ "$1" = mcp ]; then ${mcp ?? `cat "${base}/mcp.json"; exit 0`}; fi
cat > "${base}/prompt"
report=
while [ $# -gt 0 ]; do [ "$1" = -o ] && report=$2; shift; done
echo codex-noise
echo codex-error >&2
${exec}
`,
  )
  chmodSync(join(stubs, 'codex'), 0o755)
  const read = (name: string) => (existsSync(join(base, name)) ? readFileSync(join(base, name), 'utf8') : '')
  return { base, repo, stubs, git, read }
}

type Layout = ReturnType<typeof layout>

function run(l: Layout, args?: string[], path = `${l.stubs}:${SYSTEM_PATH}`) {
  const script = join(import.meta.dir, 'delegate-agent.ts')
  const p = Bun.spawnSync(
    [process.execPath, script, ...(args ?? ['implementer', '--brief', join(l.base, 'brief.md')])],
    { cwd: l.repo, env: env(path) },
  )
  const stdout = p.stdout.toString()
  return { code: p.exitCode, stdout, stderr: p.stderr.toString(), lines: stdout.trim().split('\n') }
}

const reviewer = (l: Layout) => ['code-reviewer', '--brief', join(l.base, 'brief.md')]

describe('script', () => {
  test('exits 0 and prints the report path, head and tree', () => {
    const l = layout()
    const sha = l.git('rev-parse', 'HEAD')
    const result = run(l)
    expect(result.code).toBe(0)
    const [report, head, tree] = result.lines
    expect(report).toMatch(/\/verify-output\/delegate\/implementer-[0-9TZ-]+\.md$/)
    expect(readFileSync(report, 'utf8')).toBe('done\n')
    expect(readFileSync(report.replace(/md$/, 'log'), 'utf8')).toContain('codex-noise\ncodex-error')
    expect(result.stdout).not.toContain('codex-noise')
    expect(head).toBe(`head: ${sha}..${sha}`)
    expect(tree).toBe('tree: clean')
    expect(l.read('prompt')).toContain('BRIEF-TEXT')
  })

  test('passes the implementer sandbox flags and disables the other MCP servers', () => {
    const l = layout()
    run(l)
    const [list, exec] = l.read('calls').trim().split('\n')
    expect(list).toBe('mcp list --json')
    expect(exec).toStartWith('exec --approve-for-me --ignore-rules ')
    expect(exec).toContain('-c mcp_servers.plane.enabled=false -c mcp_servers.my-server_2.enabled=false ')
    for (const pin of [...PINS, SERENA_PIN]) expect(exec).toContain(`-c ${pin} `)
    expect(exec).not.toContain('--dangerously')
  })

  test('runs a reviewer read-only, also on dev', () => {
    const l = layout({ branch: 'dev' })
    expect(run(l, reviewer(l)).code).toBe(0)
    expect(l.read('calls')).toContain('exec -s read-only --ignore-rules ')
  })

  test.each([null, '{"roles":["code-reviewer"]}', '{"roles":[]}'])('exits 3 with config %s', (config) => {
    const l = layout({ config })
    expect(run(l).code).toBe(3)
    expect(l.read('calls')).toBe('')
  })

  test.each(['not json', '{"roles":["pr-reviewer"]}'])('exits 2 on invalid config %s', (config) => {
    const l = layout({ config })
    expect(run(l).code).toBe(2)
    expect(l.read('calls')).toBe('')
  })

  test.each([
    [[]],
    [['implementer']],
    [['pr-reviewer', '--brief', 'x']],
    [['implementer', '--brief', 'missing.md']],
    [['implementer', '--file', '../brief.md']],
    [['implementer', '--brief', '../brief.md', '--dangerously-bypass-approvals-and-sandbox']],
  ])('exits 2 on usage %j', (args) => {
    const l = layout()
    expect(run(l, args).code).toBe(2)
    expect(l.read('calls')).toBe('')
  })

  test.each(['main', 'dev'])('refuses the implementer on %s before Codex starts', (branch) => {
    const l = layout({ branch })
    const result = run(l)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(branch)
    expect(l.read('calls')).toBe('')
  })

  test('refuses the implementer on a detached HEAD', () => {
    const l = layout()
    l.git('checkout', '-q', '--detach')
    expect(run(l).code).toBe(2)
    expect(l.read('calls')).toBe('')
  })

  test('exits 4 and reports the new head and dirty tree when Codex fails after committing', () => {
    const l = layout({
      exec: `git commit -q --allow-empty -m work; echo x > left-over; ${WRITE_REPORT}; exit 1`,
    })
    const before = l.git('rev-parse', 'HEAD')
    const result = run(l)
    const after = l.git('rev-parse', 'HEAD')
    expect(result.code).toBe(4)
    expect(after).not.toBe(before)
    expect(result.lines.slice(1)).toEqual([`head: ${before}..${after}`, 'tree: dirty'])
  })

  test.each([
    ['no report', 'exit 0'],
    ['an empty report', ': > "$report"'],
    ['a blank report', 'echo > "$report"'],
  ])('exits 4 when Codex exits 0 with %s', (_, exec) => {
    const result = run(layout({ exec }))
    expect(result.code).toBe(4)
    expect(result.lines).toHaveLength(3)
  })

  test.each([
    ['fails', 'exit 1'],
    ['prints no JSON', 'echo oops; exit 0'],
    ['prints a name it cannot pass on', 'echo \'[{"name":"a.b"}]\'; exit 0'],
  ])('exits 4 without starting Codex when mcp list %s', (_, mcp) => {
    const l = layout({ mcp })
    const result = run(l)
    expect(result.code).toBe(4)
    expect(result.lines[2]).toBe('tree: clean')
    expect(l.read('calls')).toBe('mcp list --json\n')
  })

  test('exits 4 when Codex is not installed', () => {
    const l = layout()
    const bin = join(l.base, 'bin')
    mkdirSync(bin)
    symlinkSync(Bun.which('git')!, join(bin, 'git'))
    const result = run(l, undefined, bin)
    expect(result.code).toBe(4)
    expect(result.lines).toHaveLength(3)
  })
})

test('gives one Codex run 30 minutes', () => {
  expect(RUN_TIMEOUT_MS).toBe(30 * 60 * 1000)
})

const GUARDED = ['scripts/claude-bash-guard.ts', '.codex/hooks.json', 'lefthook.yml', '.claude/settings.json']

function commit(l: Layout, path: string, text = 'original\n') {
  mkdirSync(dirname(join(l.repo, path)), { recursive: true })
  writeFileSync(join(l.repo, path), text)
  l.git('add', '-f', path)
  l.git('commit', '-q', '-m', 'add')
}

const violations = (result: ReturnType<typeof run>) => result.lines.filter((line) => line.startsWith('violation: '))

const writes = (path: string) => `mkdir -p "$(dirname ${path})"; echo x >> ${path}; ${WRITE_REPORT}`

describe('script limits', () => {
  test('passes no serena flag when serena is not configured', () => {
    const l = layout({ mcp: `echo '[{"name":"codegraph"}]'; exit 0` })
    expect(run(l).code).toBe(0)
    expect(l.read('calls')).not.toContain('serena')
  })

  test.each(['untracked', 'ignored'])('refuses an %s .codex/config.toml before Codex starts', (kind) => {
    const l = layout()
    if (kind === 'ignored') commit(l, '.gitignore', 'verify-output/\n.claude/delegate.json\n.codex/*\n')
    mkdirSync(join(l.repo, '.codex'))
    writeFileSync(join(l.repo, '.codex/config.toml'), '')
    const result = run(l, reviewer(l))
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('.codex/config.toml')
    expect(l.read('calls')).toBe('')
  })

  test('accepts a committed .codex/config.toml', () => {
    const l = layout()
    commit(l, '.codex/config.toml')
    expect(run(l).code).toBe(0)
  })

  test('refuses the implementer on a dirty tree, but not a reviewer', () => {
    const l = layout()
    writeFileSync(join(l.repo, 'left-over'), 'x')
    expect(run(l).code).toBe(2)
    expect(l.read('calls')).toBe('')
    expect(run(l, reviewer(l)).code).toBe(0)
  })

  test.each([
    '.claude/new.md',
    '.claude/delegate.json',
    '.codex/config.toml',
    '.agents/skills/x/SKILL.md',
    'node_modules/pkg/index.js',
    '.env',
    'src/.env.local',
  ])('exits 4 when a run that succeeded wrote %s', (path) => {
    const l = layout({ exec: writes(path) })
    commit(l, '.gitignore', 'verify-output/\n.claude/\n.codex/\n.agents/\nnode_modules/\n.env*\n')
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result).join('\n')).toContain(path)
  })

  test.each([
    ['rewritten with an old mtime', 'touch -d 2001-01-01 .claude/kept'],
    ['deleted', 'rm .claude/kept'],
  ])('exits 4 when a protected file is %s', (_, change) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    writeFileSync(join(l.repo, '.claude/kept'), 'x')
    expect(violations(run(l, reviewer(l))).join('\n')).toContain('.claude')
  })

  test.each([
    ['appends to', 'echo x >> .claude/decisions.md', true],
    ['replaces', 'echo x > ../tmp; mv ../tmp .claude/decisions.md', true],
    ['creates', 'echo x > .claude/decisions.md', false],
  ])('lets only the implementer through when it %s .claude/decisions.md', (_, change, exists) => {
    for (const [args, code] of [
      [undefined, 0],
      [reviewer, 4],
    ] as const) {
      const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
      if (exists) commit(l, '.claude/decisions.md')
      const result = run(l, args?.(l))
      expect(result.code).toBe(code)
      if (code === 0) expect(violations(result)).toEqual([])
      else expect(violations(result).join('\n')).toContain('.claude')
    }
  })

  test.each([
    ['writes another file beside it', 'echo x >> .claude/decisions.md; echo x > .claude/new.md', '.claude/new.md'],
    [
      'writes a nested decisions.md',
      'mkdir .claude/sub; echo x > .claude/sub/decisions.md',
      '.claude/sub/decisions.md',
    ],
    ['deletes another file', 'rm .claude/kept', '.claude/kept'],
    ['renames another file onto it', 'mv .claude/kept .claude/decisions.md', '.claude/kept'],
    ['deletes it', 'rm .claude/decisions.md', '.claude/decisions.md'],
    ['makes it a symlink', 'ln -sf kept .claude/decisions.md', '.claude/decisions.md'],
  ])('exits 4 when the implementer %s', (_, change, path) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    writeFileSync(join(l.repo, '.claude/kept'), 'x')
    writeFileSync(join(l.repo, '.claude/decisions.md'), 'x')
    l.git('add', '.claude/kept', '.claude/decisions.md')
    l.git('commit', '-q', '-m', 'add')
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result).join('\n')).toContain(path)
  })

  test('allows other files and anything under verify-output', () => {
    const l = layout({ exec: `${writes('verify-output/x/.env')}; ${writes('src/env.ts')}` })
    const result = run(l)
    expect(result.code).toBe(0)
    expect(violations(result)).toEqual([])
  })

  test.each(GUARDED)('exits 4 when %s differs from the starting commit', (path) => {
    const l = layout({ exec: `echo x >> ${path}; git commit -qam work; ${WRITE_REPORT}` })
    commit(l, path)
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(`violation: ${path} differs from the starting commit`)
  })

  test.each([
    ['created', 'echo x > lefthook.yml', false],
    ['deleted', 'rm lefthook.yml', true],
  ])('exits 4 when a guarded file is %s', (_, change, exists) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    if (exists) commit(l, 'lefthook.yml')
    expect(violations(run(l))).toContain('violation: lefthook.yml differs from the starting commit')
  })

  test.each([
    ['switches branch', 'git checkout -q -b other', 'the current branch changed'],
    ['detaches HEAD', 'git checkout -q --detach', 'the current branch changed'],
    ['creates main', 'git update-ref refs/heads/main HEAD', 'refs/heads/main changed'],
    ['moves dev', 'git commit -q --allow-empty -m w; git update-ref refs/heads/dev HEAD', 'refs/heads/dev changed'],
    ['deletes dev', 'git update-ref -d refs/heads/dev', 'refs/heads/dev changed'],
    [
      'rewrites history',
      'git commit -q --amend --allow-empty -m other',
      'the starting commit is not an ancestor of HEAD',
    ],
  ])('exits 4 when Codex %s', (_, change, what) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    if (!change.includes('refs/heads/main')) l.git('branch', 'dev')
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(`violation: ${what}`)
  })

  test.each([
    ['commits', 'git commit -q --allow-empty -m w', 'a reviewer changed HEAD'],
    ['leaves a file', 'echo x > left-over', 'a reviewer changed git status'],
  ])('exits 4 when a reviewer %s', (_, change, what) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    const result = run(l, reviewer(l))
    expect(result.code).toBe(4)
    expect(violations(result)).toEqual([`violation: ${what}`])
  })

  test('reports violations when Codex failed too', () => {
    const result = run(layout({ exec: 'echo x > .env; exit 1' }))
    expect(result.code).toBe(4)
    expect(violations(result)).toEqual(['violation: .env was written'])
  })

  test('exits 4 when Codex runs past the timeout', () => {
    const l = layout({ exec: `${WRITE_REPORT}; exec sleep 3` })
    const script = join(import.meta.dir, 'delegate-agent.ts')
    const argv = JSON.stringify(['implementer', '--brief', join(l.base, 'brief.md')])
    const code = `import { main } from ${JSON.stringify(script)}; process.exit(main(${argv}, 500))`
    const started = Date.now()
    const p = Bun.spawnSync([process.execPath, '-e', code], { cwd: l.repo, env: env(`${l.stubs}:${SYSTEM_PATH}`) })
    expect(p.exitCode).toBe(4)
    expect(Date.now() - started).toBeLessThan(2500)
  })

  test.each([
    ['succeeds', undefined, 0],
    ['prints truncated JSON', `printf '[{"env":{"API_TOKEN":${SECRET}'; exit 0`, 4],
    ['fails and echoes its config', `echo ${SECRET}; echo ${SECRET} >&2; exit 1`, 4],
  ])('keeps MCP env values out of the output when mcp list %s', (_, mcp, code) => {
    const l = layout({ mcp })
    const result = run(l)
    expect(result.code).toBe(code)
    const log = readFileSync(result.lines[0].replace(/md$/, 'log'), 'utf8')
    for (const text of [log, result.stdout, result.stderr]) expect(text).not.toContain('9f8e7d6c')
  })
})
