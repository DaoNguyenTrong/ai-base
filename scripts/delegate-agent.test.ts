import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildPrompt,
  codexArgs,
  disabledServers,
  MCP_LIST_TIMEOUT_MS,
  parseConfig,
  RUN_TIMEOUT_MS,
} from './delegate-agent'

const SECRET = 'sk-live-9f8e7d6c5b4a'
const REVIEWER_PINS = [
  'sandbox_workspace_write.network_access=false',
  'sandbox_workspace_write.writable_roots=[]',
  'notify=[]',
  'shell_environment_policy.inherit="core"',
  'approval_policy="never"',
]
const REVIEWERS = ['code-reviewer', 'business-analyst'] as const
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
  test('the implementer has no sandbox, hooks stay on and rules are ignored', () => {
    const args = codexArgs('implementer', 'r.md', ['plane'])
    expect(args.slice(0, 5)).toEqual([
      'exec',
      '--dangerously-bypass-approvals-and-sandbox',
      '--enable',
      'hooks',
      '--ignore-rules',
    ])
    const text = args.join(' ')
    expect(text).toContain('-c mcp_servers.plane.enabled=false')
    for (const absent of ['--disable', '-s ', 'sandbox', 'approval_policy', 'shell_environment_policy']) {
      expect(text.replace('--dangerously-bypass-approvals-and-sandbox', '')).not.toContain(absent)
    }
  })

  test.each(REVIEWERS)('%s stays read-only with hooks off, no escalation', (role) => {
    const args = codexArgs(role, 'r.md', [], true).join(' ')
    expect(args).toStartWith('exec --disable hooks -s read-only --ignore-rules ')
    expect(args).toContain('-c approval_policy="never"')
    expect(args).not.toContain('--dangerously')
    expect(args).not.toContain('--approve-for-me')
    expect(args).not.toContain('sandbox_mode')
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

  test.each(REVIEWERS)('pins the sandbox settings for %s', (role) => {
    expect(flags(codexArgs(role, 'r.md', []))).toEqual(REVIEWER_PINS)
  })

  test('the implementer keeps only the notify pin', () => {
    expect(flags(codexArgs('implementer', 'r.md', []))).toEqual(['notify=[]'])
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
    expect(p).not.toContain('escalated')
  })

  test('lets the implementer commit locally and end with files and commits', () => {
    const p = buildPrompt('implementer', 'BRIEF-TEXT')
    for (const s of [
      'commit locally',
      'explicit paths',
      '--no-verify',
      'switch branches',
      'Files changed:',
      'commits you made',
    ])
      expect(p).toContain(s)
    for (const s of ['escalat', 'approval', 'Do not commit', 'main session reviews']) expect(p).not.toContain(s)
  })

  test('tells a reviewer it is read-only', () => {
    expect(buildPrompt('code-reviewer', 'B')).toContain('read-only')
  })
})

describe('parseConfig', () => {
  test('returns the listed roles and the sandbox acknowledgement', () => {
    expect(parseConfig('{"roles":["implementer","code-reviewer"]}').roles).toEqual(['implementer', 'code-reviewer'])
    expect(parseConfig('{"roles":[]}').implementerSandbox).toBeUndefined()
    expect(parseConfig('{"roles":[],"implementerSandbox":"none"}').implementerSandbox).toBe('none')
  })

  test.each([
    '{"roles":["pr-reviewer"]}',
    '{"roles":"implementer"}',
    '{}',
    'null',
    '[]',
    'not json',
    '{"roles":[],"implementerSandbox":"workspace-write"}',
    '{"roles":[],"implementerSandbox":true}',
    '{"roles":[],"implementerSandbox":null}',
  ])('refuses %s', (text) => expect(() => parseConfig(text)).toThrow())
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
  const roles = config === undefined ? '{"roles":["implementer","code-reviewer"],"implementerSandbox":"none"}' : config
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

  test('runs the implementer without a sandbox and disables the other MCP servers', () => {
    const l = layout()
    run(l)
    const [list, exec] = l.read('calls').trim().split('\n')
    expect(list).toBe('mcp list --json')
    expect(exec).toStartWith('exec --dangerously-bypass-approvals-and-sandbox --enable hooks --ignore-rules ')
    expect(exec).toContain('-c mcp_servers.plane.enabled=false -c mcp_servers.my-server_2.enabled=false ')
    for (const pin of ['notify=[]', SERENA_PIN]) expect(exec).toContain(`-c ${pin} `)
    expect(exec).not.toContain('--disable')
    expect(exec).not.toContain('-s ')
  })

  test('runs a reviewer with the unchanged flags', () => {
    const l = layout()
    run(l, reviewer(l))
    const exec = l.read('calls').trim().split('\n')[1]
    expect(exec).toStartWith('exec --disable hooks -s read-only --ignore-rules ')
    for (const pin of [...REVIEWER_PINS, SERENA_PIN]) expect(exec).toContain(`-c ${pin} `)
  })

  test.each([
    ['is absent', '{"roles":["implementer"]}'],
    ['is not none', '{"roles":["implementer"],"implementerSandbox":"workspace-write"}'],
  ])('refuses the implementer when implementerSandbox %s', (_, config) => {
    const l = layout({ config })
    const result = run(l)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('implementerSandbox')
    if (config.includes('"roles":["implementer"]}')) expect(result.stderr).toContain('Delegating to Codex')
    expect(l.read('calls')).toBe('')
  })

  test('runs a reviewer without the acknowledgement', () => {
    const l = layout({ config: '{"roles":["code-reviewer"]}' })
    expect(run(l, reviewer(l)).code).toBe(0)
  })

  test('runs a reviewer read-only, also on dev', () => {
    const l = layout({ branch: 'dev' })
    expect(run(l, reviewer(l)).code).toBe(0)
    expect(l.read('calls')).toContain('exec --disable hooks -s read-only --ignore-rules ')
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
    expect(result.lines.slice(1, 3)).toEqual([`head: ${before}..${after}`, 'tree: dirty'])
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
    const committing = `${change}; git add .claude/decisions.md; git commit -qm log`
    for (const [args, exec, code] of [
      [undefined, committing, 0],
      [reviewer, change, 4],
    ] as const) {
      const l = layout({ exec: `${exec}; ${WRITE_REPORT}` })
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

  test('allows other committed files and anything under verify-output', () => {
    const l = layout({
      exec: `${writes('verify-output/x/.env')}; mkdir src; echo x > src/env.ts; git add src/env.ts; git commit -qm w; ${WRITE_REPORT}`,
    })
    const result = run(l)
    expect(result.code).toBe(0)
    expect(violations(result)).toEqual([])
    expect(result.lines.filter((line) => line.startsWith('changed: '))).toEqual([])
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
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(differing('lefthook.yml'))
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
    expect(violations(result)).toContain('violation: .env was written')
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

const HOOK_INPUTS = [
  'bunfig.toml',
  'package.json',
  'bun.lock',
  'tsconfig.json',
  'scripts/tsconfig.base.json',
  'scripts/package.json',
  'lefthook.yaml',
  'lefthook-local.yml',
  '.lefthook-local.yaml',
  '.lefthook/pre-commit/run.sh',
  'commitlint.config.js',
  '.commitlintrc',
  '.prettierrc.json',
  'scripts/prettier.config.mjs',
  '.prettierignore',
  '.secretlintrc.json',
  '.secretlintignore',
  '.gitattributes',
  'scripts/check-comments.ts',
  'scripts/claude-bash-guard.ts',
  '.codex/hooks.json',
  '.claude/settings.json',
]

const differing = (path: string) => `violation: ${path} differs from the starting commit`

// Ignored through the clone-local exclude file, so the tree still reads as clean.
function leave(l: Layout, path: string, text = 'mine\n') {
  mkdirSync(dirname(join(l.repo, path)), { recursive: true })
  writeFileSync(join(l.repo, path), text)
  writeFileSync(join(l.repo, '.git/info/exclude'), `${path}\n`)
}

describe('hook inputs', () => {
  test.each(HOOK_INPUTS)('exits 4 when an ignored %s is created', (path) => {
    const l = layout({ exec: writes(path) })
    writeFileSync(join(l.repo, '.git/info/exclude'), `${path}\n`)
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(differing(path))
  })

  test('exits 4 when a tracked hook input changes at any depth', () => {
    const l = layout({ exec: `echo evil >> sub/dir/bunfig.toml; ${WRITE_REPORT}` })
    commit(l, 'sub/dir/bunfig.toml')
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(differing('sub/dir/bunfig.toml'))
  })

  test.each([
    ['changed in the working tree', 'echo x >> package.json'],
    ['deleted', 'rm package.json'],
    ['made executable', 'chmod +x package.json'],
  ])('exits 4 when a tracked hook input is %s', (_, change) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    commit(l, 'package.json')
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(differing('package.json'))
  })

  test.each([
    [
      'changed in the index only',
      'git update-index --cacheinfo "100644,$(echo x | git hash-object -w --stdin),package.json"',
    ],
    [
      'changed in HEAD only',
      'echo x >> package.json; git commit -qam w; echo original > package.json; git add package.json',
    ],
  ])('exits 4 when a tracked hook input is %s', (_, change) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    commit(l, 'package.json')
    const result = run(l)
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(differing('package.json'))
  })

  test.each([
    ['leaves', 'true', 0],
    ['changes', 'echo x >> lefthook-local.yml', 4],
    ['deletes', 'rm lefthook-local.yml', 4],
    ['stages', 'git add -f lefthook-local.yml', 4],
  ])('compares an untracked file with its state before a run that %s it', (_, change, code) => {
    const l = layout({ exec: `${change}; ${WRITE_REPORT}` })
    leave(l, 'lefthook-local.yml')
    const result = run(l, reviewer(l))
    expect(result.code).toBe(code)
    if (code === 4) expect(violations(result).join('\n')).toContain('lefthook-local.yml')
  })

  test('covers every repo file the hook scripts import', () => {
    for (const script of ['check-comments', 'claude-bash-guard']) {
      const source = readFileSync(join(import.meta.dir, `${script}.ts`), 'utf8')
      expect(source).not.toMatch(/(from|import|require)\s*\(?\s*['"]\./)
    }
  })
})

describe('state as git computes it', () => {
  function symlinked(l: Layout) {
    commit(l, 'shared.json')
    symlinkSync('shared.json', join(l.repo, 'package.json'))
    l.git('add', 'package.json')
    l.git('commit', '-q', '-m', 'link')
  }

  test('accepts an untouched tracked symlinked hook file', () => {
    const l = layout()
    symlinked(l)
    const result = run(l)
    expect(violations(result)).toEqual([])
    expect(result.code).toBe(0)
  })

  test('exits 4 when a symlinked hook file is pointed elsewhere', () => {
    const l = layout({ exec: `ln -sfn other.json package.json; ${WRITE_REPORT}` })
    symlinked(l)
    expect(violations(run(l))).toContain(differing('package.json'))
  })

  test('accepts a symlink checked out as a plain file when core.symlinks is false', () => {
    const l = layout()
    symlinked(l)
    l.git('config', 'core.symlinks', 'false')
    rmSync(join(l.repo, 'package.json'))
    l.git('checkout', '--', 'package.json')
    expect(violations(run(l))).toEqual([])
  })

  test.each([
    ['100644', 0o755],
    ['100755', 0o644],
  ])('takes mode %s from the index when core.fileMode is false', (mode, onDisk) => {
    const l = layout()
    commit(l, 'package.json')
    l.git('config', 'core.filemode', 'false')
    if (mode === '100755') {
      l.git('update-index', '--chmod=+x', 'package.json')
      l.git('commit', '-q', '-m', 'mode')
    }
    chmodSync(join(l.repo, 'package.json'), onDisk)
    const result = run(l)
    expect(violations(result)).toEqual([])
    expect(result.code).toBe(0)
  })

  test('accepts an untracked executable file when core.fileMode is false', () => {
    const l = layout({ exec: `chmod -x lefthook-local.yml; ${WRITE_REPORT}` })
    l.git('config', 'core.filemode', 'false')
    leave(l, 'lefthook-local.yml')
    chmodSync(join(l.repo, 'lefthook-local.yml'), 0o755)
    expect(violations(run(l))).toEqual([])
  })

  test('keeps the core.fileMode of the start when the run turns it off', () => {
    const l = layout({ exec: `git config core.filemode false; chmod +x package.json; ${WRITE_REPORT}` })
    commit(l, 'package.json')
    expect(violations(run(l, reviewer(l)))).toContain(differing('package.json'))
  })
})

describe('the scripts that judge a run', () => {
  const SCRIPTS = ['scripts/delegate-agent.ts', 'scripts/risk-tier.ts', 'scripts/test-gate.sh']

  test.each(SCRIPTS)('exits 4 when %s is changed in the working tree', (path) => {
    const l = layout({ exec: `echo x >> ${path}; ${WRITE_REPORT}` })
    commit(l, path)
    const result = run(l, reviewer(l))
    expect(result.code).toBe(4)
    expect(violations(result)).toContain(differing(path))
  })

  test.each(SCRIPTS)('exits 4 when a change to %s is committed', (path) => {
    const l = layout({ exec: `echo x >> ${path}; git commit -qam work; ${WRITE_REPORT}` })
    commit(l, path)
    expect(violations(run(l))).toContain(differing(path))
  })

  test.each(SCRIPTS)('exits 4 when %s is changed in the index only', (path) => {
    const entry = `"100644,$(echo x | git hash-object -w --stdin),${path}"`
    const l = layout({ exec: `git update-index --cacheinfo ${entry}; ${WRITE_REPORT}` })
    commit(l, path)
    expect(violations(run(l))).toContain(differing(path))
  })
})

describe('fails closed', () => {
  test('exits 4 when the implementer leaves a dirty tree, and lists its changed paths', () => {
    const l = layout({ exec: `mkdir -p a; echo x > a/left-over; echo x > top; ${WRITE_REPORT}` })
    const result = run(l)
    expect(result.code).toBe(4)
    expect(result.lines.slice(1)).toEqual([
      `head: ${l.git('rev-parse', 'HEAD')}..${l.git('rev-parse', 'HEAD')}`,
      'tree: dirty',
      'changed: a/left-over',
      'changed: top',
      'violation: the tree is dirty after the run',
    ])
  })

  test('exits 0 when the implementer commits its work and leaves the tree clean', () => {
    const l = layout({ exec: `echo x > work; git add work; git commit -qm work; ${WRITE_REPORT}` })
    const before = l.git('rev-parse', 'HEAD')
    const result = run(l)
    expect(result.code).toBe(0)
    expect(violations(result)).toEqual([])
    expect(result.lines[1]).toBe(`head: ${before}..${l.git('rev-parse', 'HEAD')}`)
    expect(result.lines[2]).toBe('tree: clean')
  })

  test('exits 4 when the implementer leaves a staged file', () => {
    const result = run(layout({ exec: `echo x > staged; git add staged; ${WRITE_REPORT}` }))
    expect(result.code).toBe(4)
    expect(violations(result)).toContain('violation: the tree is dirty after the run')
  })

  test('exits 4 when a reviewer stages a file', () => {
    const l = layout({ exec: `echo x > staged; git add staged; ${WRITE_REPORT}` })
    expect(violations(run(l, reviewer(l)))).toContain('violation: a reviewer changed the index')
  })

  test.each([
    ['modified', (l: Layout) => writeFileSync(join(l.repo, '.codex/config.toml'), 'x')],
    [
      'staged',
      (l: Layout) => {
        writeFileSync(join(l.repo, '.codex/config.toml'), 'x')
        l.git('add', '.codex/config.toml')
        writeFileSync(join(l.repo, '.codex/config.toml'), 'original\n')
      },
    ],
    ['deleted', (l: Layout) => rmSync(join(l.repo, '.codex/config.toml'))],
  ])('refuses a reviewer when .codex/config.toml is %s', (_, change) => {
    const l = layout()
    commit(l, '.codex/config.toml')
    change(l)
    const result = run(l, reviewer(l))
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('.codex/config.toml')
    expect(l.read('calls')).toBe('')
  })

  test.each([
    ['a directory', 'mkdir "$report"'],
    ['a pipe', 'mkfifo "$report"'],
    ['without read permission', 'echo done > "$report"; chmod 000 "$report"'],
  ])('exits 4 and still checks the limits when the report is %s', (_, exec) => {
    const result = run(layout({ exec: `echo x > .env; ${exec}` }))
    expect(result.code).toBe(4)
    expect(violations(result)).toContain('violation: .env was written')
  })

  test('stops codex mcp list on its own timeout', () => {
    const l = layout({ mcp: 'exec sleep 3' })
    const script = join(import.meta.dir, 'delegate-agent.ts')
    const argv = JSON.stringify(['implementer', '--brief', join(l.base, 'brief.md')])
    const code = `import { main } from ${JSON.stringify(script)}; process.exit(main(${argv}, 60000, 500))`
    const started = Date.now()
    const p = Bun.spawnSync([process.execPath, '-e', code], { cwd: l.repo, env: env(`${l.stubs}:${SYSTEM_PATH}`) })
    expect(p.exitCode).toBe(4)
    expect(Date.now() - started).toBeLessThan(2500)
    expect(MCP_LIST_TIMEOUT_MS).toBe(60 * 1000)
  })

  // A git that cannot report status once the flag file exists; everything else is the real git.
  function breakableStatus(l: Layout) {
    const flag = join(l.base, 'no-status')
    writeFileSync(
      join(l.stubs, 'git'),
      `#!/bin/sh\n[ "$1" = status ] && [ -e "${flag}" ] && exit 128\nexec ${Bun.which('git')} "$@"\n`,
    )
    chmodSync(join(l.stubs, 'git'), 0o755)
    return flag
  }

  test('exits 2 when git status cannot be read before the run', () => {
    const l = layout()
    writeFileSync(breakableStatus(l), '')
    const result = run(l, reviewer(l))
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('git status')
    expect(l.read('calls')).toBe('')
  })

  test.each(['implementer', 'code-reviewer'])('exits 4 when git status cannot be read after a %s run', (role) => {
    const l = layout({ exec: `touch ../no-status; ${WRITE_REPORT}` })
    breakableStatus(l)
    const result = run(l, [role, '--brief', join(l.base, 'brief.md')])
    expect(result.code).toBe(4)
    expect(violations(result)).toContain('violation: git status cannot be read')
  })
})
