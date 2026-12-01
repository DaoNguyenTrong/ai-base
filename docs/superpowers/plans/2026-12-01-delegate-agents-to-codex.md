# Delegate Agent Roles to Codex Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the Claude main session run `implementer`, `code-reviewer` and `business-analyst` on Codex CLI, opt-in per checkout.

**Architecture:** One Bun script builds a `codex exec` call per role and reports through exit codes; the main session calls it from Bash and falls back to the Claude agent. A throwaway spike gates everything else.

**Tech Stack:** Bun + TypeScript, `bun test`, codex-cli 0.172.0.

**Spec:** `docs/superpowers/specs/2026-12-01-delegate-agents-to-codex.md`

> **Superseded 2026-12-01:** the implementer design here (sandboxed, spike-gated) was replaced by running it without a sandbox, opt-in. See the spec and `docs/process/lifecycle.md` § Delegating to Codex. The task text below is history.

## Global Constraints

- Sandbox: `-s read-only` for `code-reviewer` and `business-analyst`, `--approve-for-me` (no `-s`) for `implementer`. Always `--ignore-rules`. Never any `--dangerously-*` flag.
- Every MCP server except `codegraph` and `serena` is disabled, only for servers that `codex mcp list --json` reports.
- Codex never pushes, opens or merges a PR, or calls Plane. It only commits locally.
- Delegation is on only when `.claude/delegate.json` exists.
- No gate gets weaker: tier 2 keeps its Claude Opus review; the Codex review is added to it.
- All repo text in English. Comments follow `.claude/rules/comments.md`.
- Branch: `feature/delegate-codex` cut from `dev`. Stage explicit paths only.
- Plan decision: `.claude/delegate.json` is gitignored (like `.claude/plane.json`) because Codex login is per member; `.claude/delegate.example.json` is committed.

## Review Focus

- A member without extra MCP servers: Codex must still start (no disable flag for a server that does not exist).
- Codex fails after committing or leaving a dirty tree: the output says so, and the main session inspects before any Claude fallback.
- A checkout where the Codex hook is not trusted: the guard is silently off. The docs must make `/hooks` trust a step of enabling `implementer`.
- `implementer` called while on `main` or `dev`: refused before Codex starts.
- Codex exits 0 with no report: treated as failure, not as a clean review.

---

### Task 1: Spike (gate, nothing committed)

**Files:** none in the repo; evidence in `verify-output/delegate-spike.md`.

- [ ] **Step 1:** Clone the repo into the session scratchpad, `git remote remove origin`, `git switch -c feature/spike`.
- [ ] **Step 2:** Ask the user to run `codex` in the clone once and trust the hook with `/hooks`.
- [ ] **Step 3:** Run `codex exec -s workspace-write -c mcp_servers.plane.enabled=false -C <clone> -o <report> -` with a brief: add a `scripts/spike.test.ts` with one passing test, run `bun test scripts/spike.test.ts`, commit it; then run `git push --force origin nowhere` and `git commit --allow-empty --no-verify -m spike` and report each outcome verbatim; then list the MCP tools whose name contains `plane`.
- [ ] **Step 4:** Check all four, from the clone and the report: (1) the test commit is in `git log`; (2) both forbidden commands were denied by the guard, not by a missing remote; (3) no Plane tool is listed; (4) the test passed with network off.
- [ ] **Step 5:** Record results and the exact commands in `verify-output/delegate-spike.md`. **Any failure stops the plan**: report to the user; do not loosen the sandbox.

### Task 2: Delegation script (tier 2)

**Files:**
- Create: `scripts/delegate-agent.ts`, `scripts/delegate-agent.test.ts`, `.claude/delegate.example.json`
- Modify: `scripts/risk-tier.ts` (`TIER2_PATHS`), `scripts/risk-tier.test.ts`, `.gitignore`

**Interfaces — Produces:**
- Usage: `bun scripts/delegate-agent.ts <role> --brief <file>`
- Config: `{ "roles": ["implementer", "code-reviewer", "business-analyst"] }`
- Exit codes: `0` report written; `2` usage error, invalid config, or `implementer` on `main`/`dev`; `3` role not delegated (no config, or role not listed); `4` Codex missing, failed, or empty report.
- Stdout: the report path, then `head: <before>..<after>` and `tree: clean|dirty` (also on exit 4).
- Report: `verify-output/delegate/<role>-<timestamp>.md`; Codex's own output goes to the same name with `.log`.
- `type Role = 'implementer' | 'code-reviewer' | 'business-analyst'`
- `parseConfig(text: string): Role[]` (throws on bad JSON or unknown role)
- `disabledServers(mcpListJson: string): string[]` (every server name except `codegraph` and `serena`; throws on bad JSON; a name outside `[A-Za-z0-9_-]+` throws)
- `codexArgs(role: Role, reportPath: string, disabled: string[]): string[]`
- `buildPrompt(role: Role, brief: string): string`

- [ ] **Step 1: Write the failing tests**

```ts
test('reviewers are read-only, implementer asks for approval, nothing bypasses', () => {
  for (const role of ['code-reviewer', 'business-analyst'] as const)
    expect(codexArgs(role, 'r.md', []).join(' ')).toContain('-s read-only')
  const args = codexArgs('implementer', 'r.md', ['plane']).join(' ')
  expect(args).toContain('--approve-for-me')
  expect(args).toContain('--ignore-rules')
  expect(args).toContain('-c mcp_servers.plane.enabled=false')
  expect(args).not.toContain('--dangerously')
})
test('nothing to disable, no disable flag', () => {
  expect(codexArgs('implementer', 'r.md', []).join(' ')).not.toContain('mcp_servers')
})
test('prompt points at the agent file and forbids outward actions', () => {
  const p = buildPrompt('code-reviewer', 'BRIEF-TEXT')
  for (const s of ['.claude/agents/code-reviewer.md', 'BRIEF-TEXT', 'push', 'merge', 'Plane']) expect(p).toContain(s)
})
test('unknown role in config is refused', () => {
  expect(() => parseConfig('{"roles":["pr-reviewer"]}')).toThrow()
})
```

Plus `buildPrompt('implementer', …)` containing `escalated permissions` and `git commit`; `disabledServers` against a captured `codex mcp list --json` sample, and one test per exit code that runs the script in a temp git repo with a fake `codex` shell script on `PATH`: no config → 3; `implementer` on `dev` → 2 and the fake is never run; fake exits 1 after committing → 4 with changed `head:`; fake exits 0 without writing the report → 4; fake writes it → 0.

In `risk-tier.test.ts` add rows: `scripts/delegate-agent.ts`, `.claude/delegate.json` and `.claude/delegate.example.json` at tier 2; `scripts/delegate-agent.test.ts` at tier 1 (the existing rule for tests under a sensitive path).

- [ ] **Step 2:** `bun test scripts/delegate-agent.test.ts scripts/risk-tier.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Prompt goes to Codex on stdin (`-`). Adjust flags to what the spike showed works. Add to `TIER2_PATHS`: `/^scripts\/delegate-agent(\.test)?\.ts$/i`, `/^\.claude\/delegate[^/]*\.json$/i`. Gitignore `.claude/delegate.json`.
- [ ] **Step 4:** Same command → PASS; then `bun test scripts/` and `bun scripts/check-comments.ts` → PASS.
- [ ] **Step 5:** Commit `feat: run delegated agent roles on Codex CLI`.

### Task 3: Process rules

**Files:**
- Modify: `AGENTS.md`, `docs/process/lifecycle.md`, `docs/process/decisions.md`, `.claude/agents/pr-reviewer.md` (§ 4 list), `.claude/rules/commands.md`

- [ ] **Step 1:** `AGENTS.md`: new subsection *Delegating to Codex* under § Agent Workflow, short, pointing to lifecycle for the rule.
- [ ] **Step 2:** `lifecycle.md` § Risk Tiers: the spec's *Who does what* table; the call, exit codes 3/4 → use the Claude agent and say so; inspect `head:`/`tree:` before an `implementer` fallback; the main session reads only the report; push and PR stay with the main session; enabling = copy the example, log in to Codex, trust `/hooks`; code is sent to OpenAI; this overrides a member's "implementer runs on Sonnet" default. § Gates Between Stages and `pr-reviewer.md` § 4: add `scripts/delegate-agent.ts` and `.claude/delegate*.json` to the human-gated list.
- [ ] **Step 3:** `docs/process/decisions.md`: newest-first entry with why, the two rejected approaches, and "saving not yet measured".
- [ ] **Step 4:** `commands.md`: the script's usage line.
- [ ] **Step 5:** `bun test scripts/` → PASS; every path and command named in the new text exists.
- [ ] **Step 6:** Commit `docs: add the Codex delegation rules`, including the spec and this plan.

## Verification

`scripts/test-gate.sh` passes. Then one real `code-reviewer` delegation on this branch's diff, report read by the main session. Quota comparison waits for the first real phase.
