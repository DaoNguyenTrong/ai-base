# Delegate some agent roles to Codex CLI

Status: **Approved** (2026-12-01, user)

Updated 2026-12-01 to match the built script; every change tightens the limits.

## Intent

Claude Code stays the orchestrator. Some roles run on Codex CLI to (1) use less Claude quota and (2) have code written and reviewed by different models.

## Goals, non-goals, anti-goals

- **Goals:** tier 0–1 code written by Codex and reviewed by Claude; a second, independent review on tier 2; PRD and release-plan review on Codex.
- **Non-goals:** Cursor CLI; delegating `pr-reviewer`, `appsec`, `solution-architect`, `product-manager`, `tech-lead`, `ui-designer`, `qa-app`, `sdet`; running Codex as the orchestrator (already supported).
- **Anti-goals:** any gate getting weaker; Codex pushing, merging or calling Plane; a team without Codex being unable to use the template.

## Approaches

| Approach | Gain | Cost |
| --- | --- | --- |
| **A. Swap roles by tier (chosen)** | Saves on the largest consumer, writer and reviewer differ | Needs Codex to commit safely; its mistakes surface at the phase review |
| B. Read-only roles only | Safe and quick | Saves almost nothing |
| C. Everything except merge and security gates | Saves the most | Canvas roles cannot run on Codex; weak documents cost quota later |

## Design

### Who does what

| Work | Runs on | Reviewed by |
| --- | --- | --- |
| Tier 0–1 plan task or S fix | Codex `implementer` | `pr-reviewer` on Claude Sonnet, as today |
| Tier 2 task | Claude `implementer` | Claude Opus as today, **plus** Codex `code-reviewer` |
| PRD, persona, release-plan review, feature request | Codex `business-analyst` | the main session reads the report |

If `scripts/risk-tier.ts` reports tier 2 for commits Codex made, the tier 2 reviews apply to them. The Codex review on tier 2 adds findings; it never replaces the Opus verdict.

### How it is called

One script, `scripts/delegate-agent.ts <role> --brief <file>`, called by the main session directly (no Claude subagent around it). It:

- tells Codex to read `.claude/agents/<role>.md` and follow it, with the names mapped by `AGENTS.md` § Codex;
- uses `-s read-only` with `approval_policy="never"` for reviewers, and `--approve-for-me` with `sandbox_mode="workspace-write"` (automatic review of requests to leave it) for `implementer`, never a `--dangerously-*` flag;
- pins over the member's Codex config: no sandbox network access, no extra writable roots, no `notify` program, only core environment variables for shell commands;
- always passes `--ignore-rules`, because a member's own execpolicy rules can run commands outside the sandbox;
- disables every MCP server except `codegraph` and `serena` (`-c mcp_servers.<name>.enabled=false`; Codex fails to start when the flag names a server that does not exist, so it is passed only for servers found by `codex mcp list --json`), so Plane and a member's personal servers are unavailable; `serena` keeps only its read tools, and an unreadable server list stops the run;
- writes the final report to a file with `-o`, the only thing the main session reads;
- refuses before Codex starts (exit 2) a `.codex/config.toml` differing from `HEAD` in the working tree or index, an unreadable `git status`, and for `implementer` a dirty tree, `main`, `dev` or a detached HEAD;
- stops a run after 30 minutes, and `codex mcp list` after 60 seconds;
- checks the checkout after the run, whether or not Codex succeeded, and prints a `violation:` line for each broken limit: a write under `.claude/`, `.codex/`, `.agents/`, `node_modules/` or to `.env*` (`implementer` may write `.claude/decisions.md`), a hook file (`HOOK_FILES` in `scripts/risk-tier.ts`), `scripts/delegate-agent.ts`, `scripts/risk-tier.ts` or `scripts/test-gate.sh` created, deleted or changed in the working tree, index or `HEAD`, a changed branch, `main` or `dev`, rewritten history, an `implementer` leaving a dirty tree, a reviewer changing `HEAD` or `git status`, or an unreadable `git status` (`.env*` writes under `verify-output/` are not checked);
- exits 3 when the role is not delegated, and 4 when Codex is missing, fails, is out of quota, writes no readable report or breaks a limit, and on any other error once Codex has started. On 3 the main session uses the Claude agent and says so; on 4 it inspects the checkout and the violations first.

Codex only commits locally, by requesting to run `git commit` outside the sandbox; the prompt tells it to, or it does not ask. Push and PR stay with the main session.

What this does and does not protect (spike, 2026-12-01): `.git` and the network stay closed inside the sandbox and the bash guard still refuses forbidden `git` commands. Approval of a request to leave the sandbox is a model's judgment, not a rule, and was only tested with a commit. Any config or script a hook runs is code run outside the sandbox: an approved commit runs it, including what the same run edited, before the checks after the run. Those checks only detect; the full list of residual risks is in `docs/process/lifecycle.md` § Delegating to Codex.

### Opt-in

Delegation is on only when `.claude/delegate.json` exists (which roles go to Codex). Without it the template behaves as today.

### Gates and documents

- The script and `.claude/delegate.json` are tier 2 in `scripts/risk-tier.ts` and human-gated. The hook files are tier 2.
- The main session runs the script in the background and waits, since a killed script runs no checks. After a violation it reads the changed files before running anything that goes through a hook.
- Update `AGENTS.md`, `docs/process/lifecycle.md` (§ Risk Tiers, § Gates Between Stages), `docs/process/decisions.md`. The project rule must say it overrides a member's "implementer runs on Sonnet" default.
- Code is sent to OpenAI; adopting teams enable this knowingly.

### First step: spike (throwaway)

In a separate clone, let Codex do one small task through the intended flags. All must hold:

1. it can commit in `workspace-write`;
2. `scripts/claude-bash-guard.ts` blocks a forbidden command inside `codex exec`;
3. Plane tools are unavailable;
4. it can run the tests without network access.

If any fails, stop and revisit this design; do not loosen the sandbox to get past it.

### Measuring

Compare Claude quota and review findings on one real phase before and after. The saving is not measured yet, and the main session remains the largest cost.

## Left to the builder

Script internals, the shape of `delegate.json`, the Codex model (default: the member's own Codex config), report format.
