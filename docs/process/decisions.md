# Process Decisions

Log of AI-BASE process decisions, newest on top. The rules currently in force live in `lifecycle.md`; this file records why they changed.

### 2026-12-01 - Reconcile main into dev by a guarded push

Supersedes: 2026-11-16 "Reconcile `main` into `dev` through a PR". User decision (2026-12-01): "Only merge commits may be pushed; the CHANGELOG still goes through a PR, but it may be merged without me." Why: the user did not want to merge two PRs per release, and the reconcile PR often had an empty diff.

Now: the Bash guard lets a push to `dev` through only as `git push <remote> dev` (or `HEAD:dev` and equivalents) with no force flag and no other refspec, when every commit it adds (`S --not <remote>/dev <remote>/main`) is a two-parent merge, its second parent is an ancestor of `<remote>/main`, its first parent is `<remote>/dev` or another added commit, and its tree equals `git merge-tree --write-tree` of the parents, except `CHANGELOG.md`. Any git error denies. GitHub already allows it: the `dev: require PR and checks` ruleset has an admin bypass, and `dev: keep history` forbids only non-fast-forward and deletion. `release-kit.json`: `devWrites: "push"`, no `devMergeCommand`.

What stays: the CHANGELOG reaches `dev` through a PR. The guard refuses the quick release's push, so `release-kit` falls back to a `chore/release-vX.Y.Z-changelog` PR it merges itself once the required checks pass (never `--admin` or `--auto`, branch deleted with `git push origin --delete`).

Rejected: opening `dev` to all pushes (an agent could skip review and CI).

Hardening (fix round 1): the push must be the only command of its Bash call (no `&&`, `;`, pipe, subshell, `bash -c`, `eval`, `env` or `cd` wrapper); `-C` and `GIT_DIR`, `GIT_WORK_TREE`, `GIT_NAMESPACE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES` and `GIT_REPLACE_REF_BASE` deny it; only `dev`/`refs/heads/dev` (and `HEAD` as source) are accepted; every check runs with `--no-replace-objects`; the remote's `main` and `dev` (`git ls-remote`, 5 s) must equal the local tracking refs; a `pushurl`, a `pushInsteadOf` rule or a non-default fetch refspec denies it.

Fix round 2: a `-c` or `--config-env` option, or a second `remote.<r>.url`, denies the push; a dev that only fast-forwards to `<remote>/main` (nothing of its own) is allowed.

Residual: a merge can still carry arbitrary `CHANGELOG.md` content, which the guard does not read; anyone with the admin bypass can push to `dev` outside the guard; git aliases are not resolved (pre-existing). The guard is not a defence against deliberate obfuscation (`.claude/decisions.md` gaps). `.claude/agents/pr-reviewer.md` still mentions a `chore/reconcile-main-*` PR (harmless, outside this task's files).

### 2026-12-01 - Some roles may run on Codex CLI, opt-in

User's order. Two aims: use less Claude quota, and have code written and reviewed by different models. Tier 0-1 code goes to Codex and is reviewed by Claude; tier 2 keeps its Claude writer and Opus review and gains a Codex review; `business-analyst` reviews can go to Codex. No gate gets weaker, and a team without Codex is unaffected. Rules and residual risks: `lifecycle.md` § Delegating to Codex. Applied outside a retro because no module is running (`progress.md` is empty).

Cost accepted: code is sent to OpenAI and Codex's mistakes in tier 0-1 surface only at the phase review. User decision (2026-12-01): "accept the risk, run the implementer in yolo mode". The implementer runs with `--dangerously-bypass-approvals-and-sandbox`, hooks on, and may commit locally; reviewers stay read-only with hooks off. It is opt-in per member (`"implementerSandbox": "none"` in `.claude/delegate.json`, left out of the example file); the user accepted the risk for the template, and each adopting member decides for themselves.

Why no sandbox (spike, 2026-12-01): with a sandbox, Codex hooks still run outside it, so a planted `bunfig.toml` or edited guard ran with `.git` writable and the network open. Containing that needed a quarantine that reviews kept breaking, so the decision went to no sandbox rather than more guards. The Bash guard hook (to be trusted with `/hooks`) and post-run detection are what remain.

Residual: the implementer has the member's full permissions, secrets in `~`, git and `gh` credentials and network, limited only by the guard for the commands it parses; detection happens after the run; Codex inherits environment variables; plugin and connector tools are unchecked.

Rejected: delegating read-only roles only (saves almost nothing); delegating everything except the merge and security gates (canvas roles cannot run on Codex, and weak documents cost quota later).

Not yet proven: the saving is not yet measured, and the main session remains the largest cost.

### 2026-11-25 - Plan after the PRD in releases and sprints, with Plane optional

Ported from DAONT-BASE (user's order). The old flow was a waterfall inside each module: nothing was delivered by value before the whole module was designed. Now a PRD is followed by a release plan and an architecture runway, then design, technical design and code go release by release in half-month sprints with DoR/DoD, a PO review and a retro. Rules: `lifecycle.md`. Applied outside a retro because no module is running (`progress.md` is empty).

Team choices:
- The PO approves the release plan, release order, sprint goal, committed stories and the sprint review; the Design lead still approves UI with the PO; the Tech lead approves each release's tech doc and each sprint plan file and grants push/PR.
- The Security owner is called when a release or the common part touches a security area, judged per change rather than by labelling a module.
- Only the session of a module's Owner writes Plane and `progress.md`; subagents never call Plane. Each sprint names one Sprint owner, so a Cycle shared by several modules has one writer.
- Plane is optional. Without `.claude/plane.json` the points and story status live in `progress.md`.
- The language of Plane content and the layer labels belong to the adopting team.

Rejected: only adding release planning (UI and tech would still cover the whole module up front); full Scrum with no module gates (it would drop PRD approval, `check-prd-approval.ts` and traceability).

Not yet proven: no module has run through this flow, and `plane-sync` has not written to a real Plane.

### 2026-11-20 - Keep `main` as the GitHub default branch

The default branch is what a visitor, "Use this template" and a fresh clone see, so it holds the released state. Cost accepted: GitHub's compare button, a bare `gh pr create` and `isolation: "worktree"` all start from `main`, so PRs always pass `--base dev` and a worktree agent is handed its branch explicitly.

### 2026-11-16 - Reconcile `main` into `dev` through a PR (`devWrites: "pr"`)

DAONT-BASE pushes the post-release `main → dev` merge straight to `dev` because a single maintainer has no branch protection. A team protects `dev` (required PR, required checks), so a direct push is refused by GitHub and by the Bash guard. The reconcile and quick release's CHANGELOG become PRs that the Release manager merges. Cost accepted: one extra PR per release, sometimes with an empty diff.

### 2026-11-16 - Adopt the workflow from DAONT-BASE v1.6.5

Reuse a proven process (lifecycle, agents, rules, skills, command guard, risk tiers, document gates and release flow) instead of designing one from scratch. Scope changed from the source: AI-BASE is a stack-agnostic template with no product code, it adds team mode (human roles, CODEOWNERS, shared merge queue; `workflow-setup-guide.md` §15), everything is in English, `qa-frontend` becomes `qa-app`, and GitLab support is dropped. Only mechanisms and templates are carried over; no source history, approvals or metrics.

Rejected alternative: copy only `AGENTS.md` or `.claude/` (without the scripts and generators the process cannot be enforced).
