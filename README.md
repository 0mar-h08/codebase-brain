# Codebase Brain
Codebase Brain sits between a coding agent and a git repo: the agent writes code, and the brain decides whether it may be called done.
No LLM, TypeScript only — a local CLI, stdio MCP server, and GitHub Action that deterministically checks intent, scope, duplicates, invariants, and tests.
## Is this for you?
- TypeScript repo on GitHub with `tsconfig.json` at the repo root.
- One test command with no prompts that exits non-zero on failure (a command that runs no tests also exits `0` and would pass).
- Repo admin rights to turn on the lock.
- Node.js 22.18+ and `git` for local use; the CI lock alone needs no local install.
## 1. Install
Not published to npm:
```bash
git clone https://github.com/0mar-h08/codebase-brain.git
cd codebase-brain
npm ci
npm run build
```
PowerShell (once per window): `function brain { node C:\path\to\codebase-brain\dist\src\cli.js @args }`; macOS/Linux: `alias brain='node /path/to/codebase-brain/dist/src/cli.js'` (macOS and Linux not tested locally by the authors); or run `npm link` for a global brain command (tested on Windows).
## 2. Try it on the sample
Copy `test/fixtures/billing-webhook` to a new folder, run `git init -b main`, `git add -A`, `git commit -m baseline`, and run `brain check` — it exits `1` with `{"ok":false,"code":"intent_missing"}`.
Now save the [Intent file example](docs/REFERENCE.md#intent-file-example) under `.brain/intents/` (scoping `src/billing/webhook.ts`) and edit `src/auth/session.ts`.
Running `brain check` again exits `1` with `{"ok":false,"code":"undeclared_file","file":"src/auth/session.ts"}`.
Now revert `src/auth/session.ts` and add a comment line to `src/billing/webhook.ts`; only the intent and `src/billing/webhook.ts` differ, and `brain check` exits `0` (`PASS`).
## 3. Adopt it in your repo
1. Minimal `brain.config.yaml` at repo root (more: [docs/REFERENCE.md](docs/REFERENCE.md)):
```yaml
language: typescript
test: { command: ["npm", "test"] }
duplicate: { block_at: 0.9 }
gate: { block: [vague_intent, undeclared_file, duplicate_of, intent_missing, invariant_failed, tests_not_run, tests_failed] }
```
2. Add to `.gitignore` (commit `.brain/intents/`, `.brain/invariants/`, `.brain/patterns/`; never the cache):
```gitignore
.brain/cache/
```
3. Optional invariant at `.brain/invariants/no-double-charge.yaml` (filename matches `id`; the gate works without any invariant):
```yaml
id: no-double-charge
scope: ["src/billing/**"]
statement: The same webhook event id never charges twice.
test: { command: ["npm", "test", "--", "billing/webhook"] }
severity: block
```
4. Run a dry run from your repo: `brain check`; `{"ok":false,"code":"intent_missing"}` means valid config; `config_invalid` means read its error text.
5. Commit these files straight to your default branch, not via pull request (an adoption PR needs an intent file).
## 4. Turn on the lock
1. Save as `.github/workflows/codebase-brain.yml` and commit straight to the default branch:
```yaml
name: Codebase Brain
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  brain:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: 0mar-h08/codebase-brain@v1.0.0
```
2. Settings, Rules, Rulesets, New branch ruleset: Active, empty bypass list, target the default branch, require a pull request with `0` approvals, require status check `brain` (a red check blocks nothing unless required).
3. Notes:
- Never use `pull_request_target`; this Action runs repo tests from the PR and requires `pull_request`.
- Fork pull requests cannot post the comment, but the gate still runs and blocks.
- Pin `0mar-h08/codebase-brain@<full-commit-sha>` for production; config and invariants are read from the baseline.
- Anyone who can edit `.github/workflows` in a pull request can change the workflow that runs the gate; protect that folder with required review.
## 5. Your first change
Create a branch and edit. Add `.brain/intents/<id>.yaml` ([Intent file example](docs/REFERENCE.md#intent-file-example)) listing every file you changed in `scope` as exact paths, no patterns (an existing `x.test.ts` next to `x.ts` is allowed automatically). Each sentence needs 6+ words with a scope identifier word, a number, or a quoted literal (use a quoted literal or number for non-TypeScript files). Commit code and intent together, push, and open a PR. The Action posts one comment (pass summary or `Blocked: <code>` with one path); fix only that, push again, and it updates. Before merging, read the intent sentences: the gate checks they are concrete, not that they are true.
## 6. Connect an agent (optional)
```json
{"mcpServers":{"codebase-brain":{"command":"node","args":["/path/to/codebase-brain/dist/src/cli.js","mcp"],"cwd":"/path/to/your-repo","timeoutSeconds":600}}}
```
`cwd` and `timeoutSeconds` are the keys the Antigravity config uses; other clients may name them differently or not support them.
The server uses its start folder as the repo root and has no `--repo` flag, so set `cwd` to the repo. Tested with the Antigravity App (config in [docs/REFERENCE.md](docs/REFERENCE.md#antigravity)). Claude Code, Cursor and Codex: same server, not tested by the authors.
To test: ask the agent to list the tools from codebase-brain; you should see `get_task_context`, `find_existing`, `declare_intent`, `widen_scope`, `record_write` and `request_done`.
### Tell your agent
```text
Before editing code, call get_task_context, then declare_intent with a short id (lowercase words and hyphens), the exact files you will change, and concrete must_be_true and must_remain_false sentences.
Before writing a file, call record_write. If a tool refuses, stop; call widen_scope only for a file you truly need.
When finished, call request_done. Do not say the work is done until it returns ok:true; if it returns a code, fix only that and call again.
Never run the tests yourself as proof; the brain runs them.
```
Agents only use the tools if told to, so put this in your agent's rules or instructions. CI is the real lock; the local tools are a convenience.
## 7. When it blocks you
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
