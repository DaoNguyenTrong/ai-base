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
import { join } from 'node:path'
import { buildPrompt, codexArgs, disabledServers, parseConfig } from './delegate-agent'

// Hand-written in the shape of `codex mcp list --json` (0.172.0).
const MCP_LIST = JSON.stringify(
  ['codegraph', 'plane', 'serena', 'my-server_2'].map((name) => ({
    name,
    enabled: true,
    disabled_reason: null,
    transport: { type: 'stdio', command: 'npx', args: ['-y', name], env: null },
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
    expect(exec).toStartWith(
      'exec --approve-for-me --ignore-rules -c mcp_servers.plane.enabled=false -c mcp_servers.my-server_2.enabled=false ',
    )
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
