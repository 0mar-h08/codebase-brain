# Codebase Brain
Codebase Brain sits between a coding agent and a git repo: the agent writes code, and the brain decides whether it may be called done.
No LLM, TypeScript only — a local CLI, stdio MCP server, and GitHub Action that deterministically checks intent, scope, duplicates, invariants, and tests.
## Install
Requires Node.js 22.18+ (earlier 22.x releases are not tested) and `git`. Not published to npm:
```bash
git clone https://github.com/0mar-h08/codebase-brain.git
cd codebase-brain
npm ci
npm run build
```
Below, `brain` means `node <path>/dist/src/cli.js` (or run `npm link` for a global `brain` command).
## See it work in 2 minutes
Copy `test/fixtures/billing-webhook` to a new folder, run `git init -b main`, `git add -A`, `git commit -m baseline`, and run `brain check` — it exits `1` with `{"ok":false,"code":"intent_missing"}`.
Now save the [Intent file example](docs/REFERENCE.md#intent-file-example) under `.brain/intents/` (scoping `src/billing/webhook.ts`) and edit `src/auth/session.ts`.
Running `brain check` again exits `1` with `{"ok":false,"code":"undeclared_file","file":"src/auth/session.ts"}`.
Revert `src/auth/session.ts` so only the intent and scoped file change, and `brain check` exits `0` (`PASS`).
## Set up your repo
Minimal `brain.config.yaml` at the repo root (optional fields and patterns: [docs/REFERENCE.md](docs/REFERENCE.md)):
```yaml
language: typescript
test: { command: ["npm", "test"] }
duplicate: { block_at: 0.9 }
gate: { block: [vague_intent, undeclared_file, duplicate_of, intent_missing, invariant_failed, tests_not_run, tests_failed] }
```
Add to `.gitignore` (commit `.brain/intents/`, `.brain/invariants/`, `.brain/patterns/`; never the cache):
```gitignore
.brain/cache/
```
Example invariant at `.brain/invariants/no-double-charge.yaml` (filename must match `id`):
```yaml
id: no-double-charge
scope: ["src/billing/**"]
statement: The same webhook event id never charges twice.
test: { command: ["npm", "test", "--", "billing/webhook"] }
severity: block
```
## Connect an agent
```json
{"mcpServers":{"codebase-brain":{"command":"node","args":["/path/to/codebase-brain/dist/src/cli.js","mcp"]}}}
```
Tested with the Antigravity App (config in [docs/REFERENCE.md](docs/REFERENCE.md#antigravity)). Claude Code, Cursor and Codex: same server, not tested by the authors.
### Tell your agent
```text
Before editing code, call get_task_context, then declare_intent with a short id (lowercase words and hyphens), the exact files you will change, and concrete must_be_true and must_remain_false sentences.
Before writing a file, call record_write. If a tool refuses, stop; call widen_scope only for a file you truly need.
When finished, call request_done. Do not say the work is done until it returns ok:true; if it returns a code, fix only that and call again.
Never run the tests yourself as proof; the brain runs them.
```
Agents only use the tools if told to, so put this in your agent's rules or instructions. CI is the real lock; the local tools are a convenience.
## CI
```yaml
name: Codebase Brain
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  brain:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: 0mar-h08/codebase-brain@v1.0.0
```
- Never use `pull_request_target`; this Action runs repo tests from the PR and requires `pull_request`.
- Fork pull requests cannot post the comment, but the gate still runs and blocks.
- Pin `0mar-h08/codebase-brain@<full-commit-sha>` for production; config and invariants are read from the baseline.
- A red check blocks nothing unless you require it: in your repo go to Settings, then Rules, then Rulesets, and require a pull request and the status check named brain.
- Anyone who can edit .github/workflows in a pull request can change the workflow that runs the gate; protect that folder with required review.
## When it blocks you
| Code | Meaning |
| --- | --- |
| `config_invalid` | Missing or invalid config, schema, git state, or args. |
| `intent_missing` | No active intent file included in the diff. |
| `vague_intent` | Intent sentence too short, banned, or missing concrete anchor. |
| `undeclared_file` | Changed, added, or deleted file outside declared scope. |
| `duplicate_of` | Function copies an existing baseline function. |
| `invariant_failed` | An overlapping invariant test command exited nonzero. |
| `tests_failed` | Configured `test.command` exited nonzero or timed out. |
| `tests_not_run` | Test command could not be spawned or was refused. |

Fix that one thing and call request_done (or run brain check) again.
More: [docs/REFERENCE.md](docs/REFERENCE.md)
Security: see SECURITY.md.
License: MIT (see LICENSE).
