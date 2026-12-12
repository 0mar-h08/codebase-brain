# Codebase Brain Reference

This document holds the full reference for [README.md](../README.md): optional configuration, patterns, intent file examples, MCP tools, Antigravity and client setup, CLI commands, error codes, gate order, baseline rules, and known limits.

## Optional config fields and patterns

The minimal `brain.config.yaml` in [README.md](../README.md) omits optional fields that fall back to defaults:

- `duplicate.ignore` (default `["**/*.test.ts", "**/*.spec.ts"]`) — globs excluded from duplicate detection.
- `scope.deny` (default `[]`) — globs that can never be edited or widened into a session (also returned as `do_not_touch` in task context packs).
- `compiler.tsconfig` (default `"tsconfig.json"`) — path to the target repo's `tsconfig.json`.

Full `brain.config.yaml` example with optional fields:

```yaml
language: typescript
test:
  command: ["npm", "test"]
duplicate:
  block_at: 0.9
  ignore:
    - "**/*.test.ts"
    - "**/*.spec.ts"
gate:
  block:
    - vague_intent
    - undeclared_file
    - duplicate_of
    - intent_missing
    - invariant_failed
    - tests_not_run
    - tests_failed
scope:
  deny:
    - "src/auth/**"
compiler:
  tsconfig: tsconfig.json
```

### Patterns

Add a pattern under `.brain/patterns/<id>.yaml` (the filename must match `id`). Patterns are returned in `get_task_context` packs when an exemplar file is in the task neighborhood; they do not block the gate in v1.

```yaml
id: errors
statement: Throw typed errors from src/lib/errors.ts instead of defining new error classes per feature.
exemplars:
  - src/lib/errors.ts
```

## Intent file example

Save an intent file at `.brain/intents/<id>.yaml` (the filename must match `id`). Scope entries are exact file paths with no patterns.

Example for the `test/fixtures/billing-webhook` sample (save as `.brain/intents/webhook-idempotency.yaml`):

```yaml
id: webhook-idempotency
scope:
  - src/billing/webhook.ts
must_be_true:
  - handleBillingWebhook returns charged false when event.id is already in processedEventIds.
must_remain_false:
  - Calling handleBillingWebhook twice with the same event.id invokes charge more than 1 time.
linked_invariants:
  - no-double-charge
status: active
```

### Intent rules in detail

- **Minimum length**: every sentence in `must_be_true` and `must_remain_false` must contain at least 6 words (whitespace-separated tokens with at least one letter or digit).
- **Three accepted anchors**: every sentence must include at least one of:
  1. A word (at least 3 characters, case-insensitive) matching an identifier — or a camelCase/snake_case word part of an identifier — parsed from a file listed in `scope`.
  2. A number (for example `0`, `1`, `404`).
  3. A quoted literal in double or single quotes containing non-whitespace text (for example `"intent_missing"` or `'POST'`).
- **Banned phrases**: a sentence cannot match (case-insensitive, ignoring trailing `.`, `!`, `?`) any of `"handle edge cases"`, `"handles edge cases"`, `"improve the code"`, `"fix the bug"`, `"make it work"`, `"clean up"`, `"refactor"`, `"add error handling"`, or `"make it better"`.
- **Exact paths**: `scope` entries must be exact repo-relative file paths with no glob patterns. An existing sibling test file (`*.test.ts` or `*.spec.ts` next to a listed `.ts` file) and the intent file itself are allowed automatically; every other changed, added, or deleted file must be listed in `scope`.
- **Non-TypeScript files**: identifiers are parsed from scoped files with the TypeScript parser, so non-TypeScript files (YAML, JSON, Markdown, workflows) may not provide usable identifiers — anchor those sentences with a quoted literal or a number.
- The vague-intent check verifies that sentences are concrete, not that they are true.

## MCP tools

The stdio MCP server (`brain mcp`) exposes six tools:

| Tool | When to call |
| --- | --- |
| `get_task_context` | Before editing, to get relevant files, callees, existing helpers, invariants, patterns, `do_not_touch` globs, and the test command. |
| `find_existing` | Before writing a helper, to search exported functions matching a short description. |
| `declare_intent` | Before editing, to write `.brain/intents/<id>.yaml` and open `.brain/cache/session.json` (rejects vague sentences). |
| `widen_scope` | During editing, to add a file that is not in `scope.deny` and is import-connected to declared files or is a sibling test. |
| `record_write` | Before writing a file (advisory check); refuses paths outside the active session's declared files and intent file. |
| `request_done` | When finished, to run the gate on the real git diff and execute invariant and repository tests. |

`request_done` takes no arguments. The agent's claims are never trusted: the gate reads git directly, checks every file and function itself, and runs the configured test commands before writing a pass stamp.

If you ran `npm link` in the cloned repository (supported by `"bin": { "brain": "./dist/src/cli.js" }` in `package.json`), your MCP config can use `"command": "brain"` and `"args": ["mcp"]` instead of invoking `node` with the full path to `dist/src/cli.js`.

## Antigravity

Codebase Brain's MCP server has been tested with the Antigravity App.

1. Open **Settings**, then **Customizations**, then **Installed MCP Servers**, then **Open MCP Config**.
2. Add the `codebase-brain` server entry:

```json
{
  "mcpServers": {
    "codebase-brain": {
      "command": "node",
      "args": ["/path/to/codebase-brain/dist/src/cli.js", "mcp"],
      "cwd": "/path/to/repo-to-guard",
      "timeoutSeconds": 600
    }
  }
}
```

- **`cwd`**: set this to the repo to guard — `brain mcp` uses its start folder as the repo root and has no `--repo` flag.
- **`timeoutSeconds: 600`**: `request_done` runs your tests and a tool call has a default time limit.
- **Ask mode**: tools run in Ask mode, so approve each call.

### Other clients (not tested by the authors)

- **Claude Code**: put the MCP JSON from [README.md](../README.md) in `.mcp.json` at the target repo root.
- **Cursor**: put that same JSON in `.cursor/mcp.json` at the target repo root.

### Codex (not tested)

```toml
[mcp_servers.codebase-brain]
command = "node"
args = ["/path/to/codebase-brain/dist/src/cli.js", "mcp"]
cwd = "/path/to/repo-to-guard"
```

## CLI commands and exit codes

- `brain index [--rebuild]` — Build or incrementally update `.brain/cache/index.sqlite` and print JSON counts (`indexed`, `skipped`, `removed`); `--rebuild` deletes and recreates the database first.
- `brain status` — Print JSON with working-tree status (`clean`), `changed_files`, active `session`, `intent_in_diff`, and `warnings` (`dirty_tree_no_intent`, `session_never_passed`, `corrupt_session`).
- `brain why <file-or-symbol>` — Print active intents and invariants attached to a file path or indexed function/method name.
- `brain check [--base <ref>]` — Run the gate, print JSON to stdout, and print a one-line `PASS` or `FAIL` summary to stderr. Uses `HEAD` locally, or the merge base with `--base <ref>` / `GITHUB_BASE_REF`.
- `brain mcp` — Start the stdio MCP server using the current working directory as the target repository root. Takes no flags.

Exit codes: `0` pass (or command succeeded), `1` gate failure (`brain check`), `2` bad config, invalid usage, or crash.

## Error and status codes

| Code | Meaning |
| --- | --- |
| `config_invalid` | Missing or invalid config, intent/invariant/pattern/session schema error, git failure, or invalid MCP tool arguments. Note: `declare_intent` also returns `config_invalid` when a scope path matches `scope.deny`, with the error text `"Path matches scope.deny"`. |
| `intent_missing` | No active session and not exactly one non-deleted intent file in the diff, or the session's intent file is missing from the diff. |
| `vague_intent` | An intent sentence has fewer than 6 words, matches a banned vague phrase, or lacks a concrete scope identifier, number, or quoted literal. |
| `undeclared_file` | A changed, added, or deleted file matches `scope.deny` or is outside the declared files and intent file (also returned by `record_write`). |
| `duplicate_of` | A new or changed function matches a baseline function by normalized hash (in another file) or token Jaccard overlap at or above `duplicate.block_at`. |
| `invariant_failed` | An overlapping invariant's test command ran and exited nonzero. |
| `tests_failed` | The repository's configured `test.command` ran and exited nonzero or timed out. |
| `tests_not_run` | An invariant command or `test.command` could not be spawned (or was refused as unsafe on Windows). |
| `widen_refused` | `widen_scope` rejected the file because it is invalid, denied by `scope.deny`, or neither import-connected to declared files nor a sibling test. |
| `no_context` | `get_task_context` found no valid hints and no indexed non-test files matching the task's keyword tokens. |

## Troubleshooting

One short fix per code:

- `config_invalid`: read the error message and fix YAML or schema errors in `brain.config.yaml` (`test.command` must be an array of strings, such as `["npm", "test"]`, not a single string), `.brain/` YAML files, or `scope.deny` conflicts, and verify `git` is initialized.
- `intent_missing`: add one active `.brain/intents/<id>.yaml` in the diff (or call `declare_intent`) and ensure it is not deleted or gitignored.
- `vague_intent`: rewrite the rejected sentence to at least 6 words without a banned phrase, and include one of the three accepted anchors — a word from an identifier in a scope file, a number, or a quoted literal.
- `undeclared_file`: add the file to `scope` in `.brain/intents/<id>.yaml` (or call `widen_scope` if import-connected), or revert the edit.
- `duplicate_of`: call the existing baseline function named in `match.file` / `match.name` instead of duplicating it.
- `invariant_failed`: check the last 40 lines of output for the failing invariant `id`, fix the code so its test passes, and re-run.
- `tests_failed`: check the last 40 lines of `test.command` output, fix the failing test or code (or timeout), and re-run.
- `tests_not_run`: make sure `test.command` (or the invariant's `test.command`) is an array whose executable is on `PATH`, avoids shell operators and Windows-unsafe characters (`&|<>^%"`), and can spawn from the repo root.
- `widen_refused`: only non-denied files that are import-connected to declared files or sibling tests can be widened; re-declare intent with the file in `scope` if needed.
- `no_context`: pass explicit `hints` file paths to `get_task_context`, or include words from target file paths or exported symbols in `task`.

Note: a test command that runs zero tests typically exits `0` and passes the gate — verify your configured `test.command` actually runs tests and exits non-zero when tests fail or none run.

## How the gate decides

`request_done` and `brain check` run the same checks in order and stop at the first failure:

1. Compute the git diff (against `HEAD` locally, or the merge base when `--base` or `GITHUB_BASE_REF` is set), including non-ignored untracked files.
2. Load and validate `brain.config.yaml` from the baseline ref (`config_invalid`).
3. Locate the intent from `.brain/cache/session.json` if present, or require exactly one non-deleted `.brain/intents/<id>.yaml` in the diff (`intent_missing`).
4. Load, validate, and vague-check the intent file on disk (`intent_missing`, `config_invalid`, or `vague_intent`).
5. Reject any changed, added, or deleted path matching `scope.deny` or outside declared files and the intent file (`undeclared_file`).
6. Index a baseline snapshot and compare new or changed TypeScript functions (8+ tokens, outside `duplicate.ignore`) against it (`duplicate_of`).
7. Verify the intent file itself is present and not deleted in the diff (`intent_missing`).
8. Run every baseline invariant whose `scope` overlaps the diff (`tests_not_run` or `invariant_failed`).
9. Run `test.command` from config (`tests_not_run` or `tests_failed`).
10. Write `.brain/cache/stamps/<head-sha>.json` and return the four-line pass summary.

### Baseline rules

The gate reads `brain.config.yaml`, `.brain/invariants/*.yaml`, and `scope.deny` from the baseline (`HEAD` locally, the merge base in CI), so a diff cannot weaken its own rules; changes to config, invariants, or deny globs take effect after they are merged. The one exception is the first pull request that adopts Codebase Brain, where the baseline has no `brain.config.yaml` and the gate falls back to the working-tree config and invariants.

### CI notes

In GitHub Actions, set `persist-credentials: false` on `actions/checkout` so the checkout token is not left in `.git/config` where a pull request's own test command could read it. The Action runs `brain check` with `GITHUB_TOKEN` unset, then posts or updates the PR comment (identified by `<!-- codebase-brain -->`) using `GITHUB_TOKEN`. On fork pull requests, GitHub's read-only token returns HTTP 403 when commenting; the Action logs one stderr line and still exits with the gate's exit code.

## Known limits

- The vague-intent check is deterministic and has false positives (for example, valid short sentences under 6 words or sentences without a matching identifier, number, or quoted literal).
- The vague-intent check tests that sentences are concrete, not that they are true.
- The local tools only work if the agent calls them; the CI gate does not depend on that.
- Context retrieval (`get_task_context` and `find_existing`) uses exact keyword token matching with no stemming, so `no_context` can happen when wording does not share stems with file paths or exports.
- Duplicate detection collapses property names on non-imported objects to a placeholder and only compares changed functions against the baseline, not two newly added functions in the same diff against each other.
- Depends on TypeScript 6 (`typescript` ^6.0.3) because TypeScript 7 has no programmatic compiler API.
- `node:sqlite` is experimental in Node 22 and can print an `ExperimentalWarning` to stderr (stdout remains clean JSON / JSON-RPC).
- On Windows, `npm`, `npx`, `pnpm`, `yarn`, `.cmd`, and `.bat` test commands run through `cmd.exe` after rejecting arguments containing unsafe characters (`&|<>^%"\r\n`).
- Pass stamps are keyed to the `HEAD` commit SHA (`.brain/cache/stamps/<sha>.json`), so local uncommitted edits at the same `HEAD` overwrite the same stamp file.
- CI runs the full test suite on Ubuntu, Windows and macOS with Node 22.18.0 and the latest Node 22, and the Action has run on ubuntu-latest in real pull requests. Other Node versions (including earlier 22.x releases) are untested.
- Self-hosted runners must be recent enough to run Node 24 JavaScript actions (runner v2.327.1 or newer).
