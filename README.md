# Codebase Brain

## What it is

Codebase Brain sits between a coding agent and a git repository.
The agent writes code; Codebase Brain decides whether that change may be called done.
It uses no LLM, understands TypeScript only, and checks intent, scope, duplicates, invariants, and tests deterministically.
It ships as a local CLI, a stdio MCP server, and a GitHub Action that runs the same gate in CI.

## Requirements and install

- Node.js 22.13 or newer (Node 22 LTS recommended; the GitHub Action uses Node 22)
- `git` on `PATH`

Codebase Brain is not published to npm. Install it from source:

```bash
git clone https://github.com/0mar-h08/codebase-brain.git
cd codebase-brain
npm ci
npm run build
```

In the commands below, `brain` means `node <path-to-codebase-brain>/dist/src/cli.js`.
Because `package.json` defines `"bin": { "brain": "./dist/src/cli.js" }`, you can also run `npm link` in the cloned repository to expose `brain` globally.

## Set up a target repo

Create `brain.config.yaml` at the root of the TypeScript repository you want to guard.
`test.command` must be an argument array (no shell string). `scope.deny` and `compiler.tsconfig` (default `tsconfig.json`) are optional.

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
```

Add the derived cache directory to `.gitignore` (commit `.brain/intents/`, `.brain/invariants/`, and `.brain/patterns/`, never the cache):

```gitignore
.brain/cache/
```

Add an invariant under `.brain/invariants/<id>.yaml` (the filename must match `id`):

```yaml
id: no-double-charge
scope:
  - src/billing/**
statement: The same webhook event id never charges twice.
test:
  command: ["npm", "test", "--", "billing/webhook"]
severity: block
```

Add a pattern under `.brain/patterns/<id>.yaml` (the filename must match `id`; patterns are returned in context packs and do not block the gate):

```yaml
id: errors
statement: Throw typed errors from src/lib/errors.ts instead of defining new error classes per feature.
exemplars:
  - src/lib/errors.ts
```

## Working with an agent

The MCP server exposes six tools:

| Tool | When to call |
| --- | --- |
| `get_task_context` | Before editing, to get relevant files, callees, existing helpers, invariants, patterns, `do_not_touch` globs, and the test command. |
| `find_existing` | Before writing a helper, to search exported functions matching a short description. |
| `declare_intent` | Before editing, to write `.brain/intents/<id>.yaml` and open `.brain/cache/session.json` (rejects vague sentences). |
| `widen_scope` | During editing, to add a file that is not in `scope.deny` and is import-connected to declared files or is a sibling test. |
| `record_write` | Before writing a file (advisory check); refuses paths outside the active session's declared files and intent file. |
| `request_done` | When finished, to run the gate on the real git diff and execute invariant and repository tests. |

`request_done` takes no arguments. The agent's claims are never trusted: the gate reads git directly, checks every file and function itself, and runs the configured test commands before writing a pass stamp.

## MCP config for Claude Code and Cursor

`brain mcp` uses its current working directory as the target repository root and has no `--repo` flag. Always start it from the target repository root.

### Claude Code

Not tested by the authors of this tool. Add `.mcp.json` at the target repository root:

```json
{
  "mcpServers": {
    "codebase-brain": {
      "command": "node",
      "args": ["/path/to/codebase-brain/dist/src/cli.js", "mcp"]
    }
  }
}
```

### Cursor

Not tested by the authors of this tool. Add `.cursor/mcp.json` at the target repository root:

```json
{
  "mcpServers": {
    "codebase-brain": {
      "command": "node",
      "args": ["/path/to/codebase-brain/dist/src/cli.js", "mcp"]
    }
  }
}
```

If you installed a global command with `npm link`, you can replace `"command"` and `"args"` with `"command": "brain"` and `"args": ["mcp"]`.

## GitHub Action

Add a pull request workflow (for example `.github/workflows/codebase-brain.yml`):

```yaml
name: Codebase Brain
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  brain:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: 0mar-h08/codebase-brain@master
```

Notes:
- Never use `pull_request_target`; this Action runs repository test commands from the pull request and enforces `GITHUB_BASE_REF` from `pull_request` events only.
- Fork pull requests receive a read-only token and cannot post or update the pull request comment, but the gate still runs and blocks the check on failure.
- For production repositories, pin `0mar-h08/codebase-brain@<full-commit-sha>` instead of `@master`.

## Commands and exit codes

- `brain index [--rebuild]` — Build or incrementally update `.brain/cache/index.sqlite` and print JSON counts; `--rebuild` recreates the file from scratch.
- `brain status` — Print JSON with working-tree status, changed files, active session, whether an intent is in the diff, and warnings.
- `brain why <file-or-symbol>` — Print active intents and invariants attached to a file path or indexed function/method name.
- `brain check [--base <ref>]` — Run the gate, print JSON to stdout, and print a one-line `PASS` or `FAIL` summary to stderr.
- `brain mcp` — Start the stdio MCP server in the current directory.

Exit codes: `0` pass (or command succeeded), `1` gate failure, `2` bad config, invalid usage, or crash.

| Code | Meaning |
| --- | --- |
| `config_invalid` | Missing or invalid config, intent/invariant/pattern/session schema error, git failure, or invalid MCP tool arguments. |
| `intent_missing` | No active session and not exactly one non-deleted intent file in the diff, or the session's intent file is missing from the diff. |
| `vague_intent` | An intent sentence has fewer than 6 words, matches a banned vague phrase, or lacks a concrete scope identifier, number, or quoted literal. |
| `undeclared_file` | A changed, added, or deleted file matches `scope.deny` or is outside the declared files and intent file. |
| `duplicate_of` | A new or changed function matches a baseline function by normalized hash (in another file) or token Jaccard overlap at or above `duplicate.block_at`. |
| `invariant_failed` | An overlapping invariant's test command ran and exited nonzero. |
| `tests_failed` | The repository's configured `test.command` ran and exited nonzero or timed out. |
| `tests_not_run` | An invariant command or `test.command` could not be spawned (or was refused as unsafe on Windows). |
| `widen_refused` | `widen_scope` rejected the file because it is invalid, denied by `scope.deny`, or neither import-connected to declared files nor a sibling test. |
| `no_context` | `get_task_context` found no valid hints and no indexed non-test files matching the task's keyword tokens. |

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

The gate reads `brain.config.yaml`, `.brain/invariants/*.yaml`, and `scope.deny` from the baseline (`HEAD` locally, the merge base in CI), so a diff cannot weaken its own rules; changes to config, invariants, or deny globs take effect after they are merged. The one exception is the first pull request that adopts Codebase Brain, where the baseline has no `brain.config.yaml` and the gate falls back to the working-tree config and invariants.

## Known limits

- The vague-intent check is deterministic and has false positives (for example, valid short sentences under 6 words or sentences without a matching identifier, number, or quoted literal).
- Context retrieval (`get_task_context` and `find_existing`) uses exact keyword token matching with no stemming, so `no_context` can happen when wording does not share stems with file paths or exports.
- Duplicate detection collapses property names on non-imported objects to a placeholder and only compares changed functions against the baseline, not two newly added functions in the same diff against each other.
- Depends on TypeScript 6 (`typescript` ^6.0.3) because TypeScript 7 has no programmatic compiler API.
- `node:sqlite` is experimental in Node 22 and can print an `ExperimentalWarning` to stderr (stdout remains clean JSON / JSON-RPC).
- On Windows, `npm`, `npx`, `pnpm`, `yarn`, `.cmd`, and `.bat` test commands run through `cmd.exe` after rejecting arguments containing unsafe characters (`&|<>^%"\r\n`).
- Pass stamps are keyed to the `HEAD` commit SHA (`.brain/cache/stamps/<sha>.json`), so local uncommitted edits at the same `HEAD` overwrite the same stamp file.
- Targeted at Windows and Linux; the automated test suite has been run on Windows (Node 22), Linux/bash execution in `action.yml` is only verified structurally by unit tests, and macOS has not been tested.
