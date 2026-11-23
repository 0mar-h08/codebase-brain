Build the first version of Codebase Brain



You are helping me build the first version of a developer tool called Codebase Brain. I am the builder. You write the code, explain decisions briefly, and stay inside this spec. If something is not specified here, choose the smallest option that satisfies the spec and tell me what you chose. Do not expand the product.



What it is



Codebase Brain sits between a coding agent and a git repo. The agent writes code. The brain decides whether that code is allowed to be called done.



It is not another model that reviews code. It does not call an LLM. It does not rewrite code. It does not trust the agent's report.



The artifact worth storing is not the code. The code is already in git. The artifact is intent: what must be true when a change is finished, and what must stay false. Generated code arrives as behavior with no memory of those decisions. Review and debugging fail because that memory was never written down. This tool forces that memory to be written, and it checks a few facts itself before a change can pass.



The first version is a local CLI that also speaks MCP, plus a GitHub Action that runs the same checks. It understands TypeScript only. It hosts nothing.



Hard rules



Never violate these:



No second AI model. Do not add an LLM reviewer, embeddings, or vector search. "Asking a model to check a model" is the failure this product exists to avoid.

The agent is an untrusted client. "Tests passed", "this matches the design", and "done" are claims. The gate re-runs checks itself.

Source of truth for intent, invariants, and patterns is files in the target repo under .brain/, committed to git. Derived indexes are never committed.

Local checks and CI run the same gate. Skipping the local tool must still fail the pull request.

Hard blocks in v1 are only: vague intent, undeclared files, a high-confidence copy of an existing function, intent missing from the commit, an invariant test that fails, and tests the brain itself did not run. Do not block on formatting, naming style, or lint taste.

Rejections are structured codes, not essays.

One language: TypeScript. Do not add multi-language support.

No server, no accounts, no hosted dashboard, no database service, no GitLab or Bitbucket.

Do not auto-fix code. Do not write the change for the agent.

If a check cannot be done deterministically, do not invent a model to do it. Leave it out.

Who uses it

Coding agent (Cursor, Claude Code, Codex, or anything that speaks MCP over stdio). It calls tools. It cannot stamp a change.

Engineer. Can write invariants and patterns by hand, and can read why a function exists.

GitHub Actions. Runs brain check on a pull request and posts a short note. This is the lock. Local MCP is only a convenience.

The story every design choice must serve



A developer says: "Make the billing webhook safe to retry."



The agent calls get\_task\_context with that sentence.

The brain returns a short pack, not the repo: the webhook file and what it calls, the invariant "the same event id never charges twice", the existing helper src/billing/retry.ts, the files that are out of bounds, and the test command npm test -- billing/webhook.

The agent calls declare\_intent with two lists before editing:

must be true: a second delivery of the same event id does not create a second charge.

must stay false: a new event id is ignored. Vague text is rejected. No edit session opens.

The agent edits. Writes outside the declared files are refused.

If it discovers it must touch another file, it calls widen\_scope. The brain allows the file only when that file is actually imported or called from the declared set, or the engineer has listed it as allowed.

The agent calls request\_done. The brain runs the gate. On failure it returns one code. On success it writes a stamp and the intent file is part of the change.

CI runs the same gate on the pull request and comments four lines: intent, files, copies, test result.



Build toward this story. A fixture repo that performs this story is the acceptance demo.



Use cases that must work



Before editing:



Start a task. One sentence in, context pack out.

Ask what already exists. The agent describes a helper. If a function already does that job, return its path and tell the agent to call it.

Declare intent. Accept concrete sentences. Reject vague ones. Do not open a session on rejection.

An engineer adds an invariant by hand, with no agent, as a YAML file, pointed at a test.

An engineer adds a pattern by hand: how this repo does errors or data access, with links to real functions.



While editing:



Refuse a write outside the declared file list. Enforcement point: the MCP tool the agent uses to record a write, and again at the gate on the real git diff. The git diff is the one that counts.

Widen scope only for a file connected to the declared set.



When the agent says done:



Diff may contain only declared files plus the intent file under .brain/intents/.

A new function that is a near-copy of an existing one fails with duplicate\_of and the original path.

The intent file must be in the same diff.

Each invariant whose scope overlaps the diff runs its test. Failure fails the gate.

The brain runs the configured test command itself and records commit SHA, command, and exit code.

Pass: write a stamp, emit the four-line summary.

Fail: one structured reason. The agent fixes that item and calls request\_done again.



On the pull request:



GitHub Action runs brain check. A green local claim is irrelevant.

The Action posts the four-line summary as a pull request comment.



Lookup:



brain why <file-or-symbol> prints the intent and invariants attached to it.

brain status shows a dirty tree with no intent, or a session that never passed the gate.

First run indexes the TypeScript project. Later runs update from the latest commit. Deleting the index and rebuilding produces the same result.



Refusals:



Agent says tests passed, brain did not run them: tests\_not\_run.

Second copy of an existing helper: duplicate\_of.

Undeclared file in the diff: undeclared\_file.

No intent, or intent not in the commit: intent\_missing.

Vague intent at declare time: vague\_intent.

Invariant test fails: invariant\_failed.

Architecture



Five parts:



Part	Holds	Trusted	Where it lives

Symbol index	Functions, methods, exported types, imports, call edges between files	Derived. Rebuild any time.	SQLite, gitignored

Duplicate index	Normalized hash of each function body, plus tokens for near-copy scoring	Derived.	Same SQLite

Intent memory	Intents, invariants, patterns	Yes. Reviewed like code.	.brain/ in the target repo

Context compiler	A short pack for this task only	Built on demand.	Not stored

Gate	The only thing that may say done	Re-runs checks. Ignores the agent.	CLI, called by MCP and by CI



There is no daemon and no network service. MCP is stdio. The process starts when the agent or CI starts it, does the work, and exits. A session file may sit in the gitignored cache between calls.



Tech stack



Use this stack. Do not substitute.



Language and runtime: TypeScript on Node 22. The tool is TypeScript. The only repos it understands are TypeScript.

Module format: ESM. "type": "module".

CLI: The brain binary is the CLI and the MCP server. brain mcp starts stdio MCP. Other subcommands are the CLI.

MCP: @modelcontextprotocol/sdk, stdio transport.

Schemas: Zod. Validate every intent, invariant, pattern, and config file. Fail closed.

Code understanding: the typescript package, compiler API. Use the repo's tsconfig.json. Do not use tree-sitter in v1.

Copy detection: implemented by us, in process. No ML library.

Index: node:sqlite (built into Node 22). No better-sqlite3, no native addons.

Git: run the git binary. Do not add a git library unless subprocess git cannot do the job.

Tests of the target repo: spawn the command from config. Capture exit code and combined output tail. Do not build a test runner.

Our own tests: node:test and node:assert/strict. No Jest, no Vitest, unless the compiler API setup makes node:test unreasonable. Prefer node:test.

GitHub: a composite Action that installs Node 22, runs npx or the repo-local brain check, and posts a comment with the GitHub REST API via fetch and GITHUB\_TOKEN. No heavy Action toolkit unless comment posting needs it.

Config: brain.config.yaml at the target repo root. Parse YAML with a small dependency (yaml).

Logging: stderr only. Stdout is for MCP and for machine-readable command output.



Do not add: a database server, Redis, Docker as a requirement, an LLM SDK, a vector database, a web UI, auth, React, a cloud deploy.



Layout of this tool's repo

text

src/

&#x20; cli.ts                 # subcommand router

&#x20; mcp.ts                 # stdio server, maps tools onto the same functions as the CLI

&#x20; config.ts              # load and validate brain.config.yaml

&#x20; session.ts             # declared session in the cache

&#x20; index/

&#x20;   build.ts             # create or update the symbol and duplicate index

&#x20;   query.ts             # neighbors, exports, file connections

&#x20; intent/

&#x20;   load.ts              # read .brain/\*\*

&#x20;   vague.ts             # deterministic vague check

&#x20; dupes/

&#x20;   normalize.ts         # function body -> normalized text

&#x20;   score.ts             # hash match and token overlap

&#x20; context/

&#x20;   pack.ts              # get\_task\_context

&#x20; gate/

&#x20;   run.ts               # ordered checks

&#x20;   git.ts               # diff, sha, dirty files

&#x20;   tests.ts             # spawn test command, record attestation

&#x20; commands/

&#x20;   check.ts

&#x20;   status.ts

&#x20;   why.ts

&#x20;   index.ts

&#x20;   mcp.ts

&#x20; github/

&#x20;   comment.ts           # four-line note body

test/

&#x20; fixtures/

&#x20;   billing-webhook/     # tiny TS repo used by the acceptance demo

&#x20; gate.test.ts

&#x20; vague.test.ts

&#x20; dupes.test.ts

&#x20; context.test.ts

action.yml               # GitHub Action

README.md                # how to install, MCP snippet, CI snippet



The target repo (the one being checked) is not this layout. This layout is the tool.



Target repo files

text

brain.config.yaml

.brain/

&#x20; intents/<id>.yaml

&#x20; invariants/<id>.yaml

&#x20; patterns/<id>.yaml

.brain/cache/            # gitignored

&#x20; index.sqlite

&#x20; session.json

&#x20; stamps/<sha>.json



The tool must tell the user to gitignore .brain/cache/. Provide a line they can paste. Never write secrets.



brain.config.yaml

yaml

language: typescript

test:

&#x20; command: npm test -- billing/webhook

duplicate:

&#x20; block\_at: 0.9          # token overlap, 0 to 1

&#x20; ignore:

&#x20;   - "\*\*/\*.test.ts"

&#x20;   - "\*\*/\*.spec.ts"

gate:

&#x20; block:

&#x20;   - vague\_intent

&#x20;   - undeclared\_file

&#x20;   - duplicate\_of

&#x20;   - intent\_missing

&#x20;   - invariant\_failed

&#x20;   - tests\_not\_run



test.command is required. The gate runs it from the target repo root with shell: false by splitting on spaces only when the command has no quotes. Document that the command is a list of args in the real schema so we do not shell-inject. Use this shape instead of a string:



yaml

test:

&#x20; command: \["npm", "test", "--", "billing/webhook"]

Intent

yaml

id: pay-webhook-retry

scope:

&#x20; - src/billing/webhook.ts

must\_be\_true:

&#x20; - A second delivery of the same event id does not create a second charge.

must\_remain\_false:

&#x20; - A new event id is ignored.

linked\_invariants:

&#x20; - no-double-charge

status: active



declare\_intent writes this file. The id is a slug the agent or the tool generates from the task sentence. One active intent per session.



Invariant

yaml

id: no-double-charge

scope:

&#x20; - src/billing/\*\*

statement: The same webhook event id never charges twice.

test:

&#x20; command: \["npm", "test", "--", "billing/webhook"]

severity: block



severity in v1 is only block. If the scope glob overlaps the diff, the gate runs test.command.



Pattern

yaml

id: errors

statement: Throw typed errors from src/lib/errors.ts. Do not invent a new error class per feature.

exemplars:

&#x20; - src/lib/errors.ts



Patterns are returned in the context pack when an exemplar is in the neighborhood of the task. They are not a gate check in v1.



Stamp



Written only by the gate, under .brain/cache/stamps/<full-sha>.json:



json

{

&#x20; "sha": "full git sha",

&#x20; "intent\_id": "pay-webhook-retry",

&#x20; "files": \["src/billing/webhook.ts", ".brain/intents/pay-webhook-retry.yaml"],

&#x20; "duplicates": \[],

&#x20; "tests": \[

&#x20;   {

&#x20;     "command": \["npm", "test", "--", "billing/webhook"],

&#x20;     "exit\_code": 0,

&#x20;     "ran\_at": "ISO-8601"

&#x20;   }

&#x20; ],

&#x20; "result": "pass"

}

Vague-intent rule



Deterministic. No model. Reject declare\_intent when any sentence:



is shorter than 8 words, or

matches a banned phrase, case-insensitive, as the whole sentence or as the only content: "handle edge cases", "handles edge cases", "improve the code", "fix the bug", "make it work", "clean up", "refactor", "add error handling", "make it better", or

does not contain a concrete noun from the task or from a symbol in scope (the tool checks that at least one identifier in the declared scope files, or a number, or a quoted literal, appears in the sentence).



On rejection return vague\_intent and the sentence that failed. Do not open a session.



This rule will have false positives. That is acceptable in v1. Document it.



Duplicate rule



For every function and method in the TypeScript program:



Print the body with typescript (not the original text).

Normalize: strip comments, string contents, and numeric literals to placeholders; drop whitespace; rename local bindings to positional placeholders (p0, p1, …) so renamed copies still match. Keep operator tokens, keywords, and property names that are member access on imports.

Store SHA-256 of the normalized body.

Store the multiset of tokens of the normalized body.



A new or changed function fails duplicate\_of when:



its hash equals another function's hash in a different file, or

token overlap (Jaccard on the multisets, or overlap coefficient: intersection over the smaller set) is greater than or equal to duplicate.block\_at and the function is at least 8 tokens long.



Ignore functions in the duplicate.ignore globs. Ignore functions shorter than 8 tokens. Compare against the index from HEAD, not against the function just written, so a function is not a duplicate of itself.



Return the path and the function name of the best match.



Context pack



get\_task\_context input:



json

{

&#x20; "task": "Make the billing webhook safe to retry.",

&#x20; "hints": \["src/billing/webhook.ts"]

}



hints is optional. If present, those files are the seed. If absent, seed from files whose path or exported names share a token with the task sentence (webhook, billing, retry). If nothing matches, return no\_context and an empty pack. Do not guess by embedding.



Output, and nothing else that is large:



json

{

&#x20; "files": \["src/billing/webhook.ts"],

&#x20; "callees": \["src/billing/charge.ts"],

&#x20; "existing": \[

&#x20;   { "name": "retry", "file": "src/billing/retry.ts", "why": "name and tokens overlap the task" }

&#x20; ],

&#x20; "invariants": \[

&#x20;   { "id": "no-double-charge", "statement": "The same webhook event id never charges twice." }

&#x20; ],

&#x20; "patterns": \[

&#x20;   { "id": "errors", "statement": "Throw typed errors from src/lib/errors.ts." }

&#x20; ],

&#x20; "do\_not\_touch": \["src/auth/\*\*"],

&#x20; "test": { "command": \["npm", "test", "--", "billing/webhook"] }

}



do\_not\_touch comes from config, optional:



yaml

scope:

&#x20; deny:

&#x20;   - "src/auth/\*\*"



Neighborhood: seed files, plus files they import, plus files that import them, one hop only. Cap the pack at 15 files. Prefer files mentioned in hints, then files named by task tokens, then callees.



Session



declare\_intent creates .brain/cache/session.json:



json

{

&#x20; "id": "pay-webhook-retry",

&#x20; "declared\_files": \["src/billing/webhook.ts", "src/billing/webhook.test.ts"],

&#x20; "intent\_path": ".brain/intents/pay-webhook-retry.yaml",

&#x20; "opened\_at": "ISO-8601"

}



The declared files start as the intent scope plus a sibling test file if one exists (\*.test.ts or \*.spec.ts next to a scoped file). The intent path is always allowed in the diff.



widen\_scope adds a file only if:



it is not under scope.deny, and

it imports a declared file, or a declared file imports it, or it is the sibling test file.



Otherwise return widen\_refused.



One open session. A new declare\_intent replaces it.



Gate order



request\_done and brain check call the same function.



Load config. Missing or invalid config: config\_invalid.

Require a clean enough git state: run against the diff from the merge base when in CI (GITHUB\_BASE\_REF or an explicit --base), and against git diff HEAD plus unstaged and staged when local. Include untracked files that are not gitignored.

Load the session if present. In CI there may be no session. Then the declared files are the intent file's scope, the intent file itself, and sibling tests. If there is no intent file in the diff and no session, fail intent\_missing.

Vague-check the intent on disk. Fail vague\_intent.

Every added, modified, or deleted path must be declared or the intent file. Extra path: undeclared\_file with the path. Deleting a file still counts.

Run duplicate detection on functions added or changed in the diff. Fail duplicate\_of.

The intent file must be part of the diff when the session exists or when any non-.brain file changed. Fail intent\_missing.

For each invariant whose scope overlaps the diff, spawn its test command. Nonzero: invariant\_failed with the invariant id and the last 40 lines of output.

Spawn test.command from config. Nonzero: tests\_failed with the last 40 lines. This code is a failure but it is not in the "style" set; it blocks. If the command cannot be spawned: tests\_not\_run.

On full success, write the stamp and return the summary.



Stop at the first failure. Do not stack errors in v1. One code, so the agent has one thing to fix.



tests\_failed means the brain ran the tests and they failed. tests\_not\_run means the brain did not run them. Both block. Only tests\_not\_run is in the original block list; tests\_failed blocks too. Add it to the config block list in the template.



MCP tools



Expose exactly these tools:



Tool	Purpose	Notes

get\_task\_context	Context pack	Read-only.

find\_existing	{ "description": "retry a webhook without double charge" }	Returns up to 5 functions by token overlap with the description.

declare\_intent	Writes the intent file and opens the session	Rejects vague.

widen\_scope	{ "file": "src/billing/charge.ts" }	Connected files only.

record\_write	{ "file": "src/billing/webhook.ts" }	Advisory. Refuses a file outside the session so a polite agent stops. The gate still checks the real diff.

request\_done	Runs the gate	Returns pass summary or one error code.



Each error is:



json

{

&#x20; "ok": false,

&#x20; "code": "duplicate\_of",

&#x20; "file": "src/billing/webhook.ts",

&#x20; "match": { "file": "src/billing/retry.ts", "name": "retry" }

}



Include only the fields that code needs. Pass:



json

{

&#x20; "ok": true,

&#x20; "summary": {

&#x20;   "intent": "A second delivery of the same event id does not create a second charge.",

&#x20;   "files": \["src/billing/webhook.ts", ".brain/intents/pay-webhook-retry.yaml"],

&#x20;   "copies": "none",

&#x20;   "tests": "npm test -- billing/webhook passed"

&#x20; }

}

CLI

text

brain index              # build or update the index

brain status             # session and whether the tree would pass

brain why <file>         # intent and invariants for a file

brain check \[--base ref] # the gate, exit 0 on pass, exit 1 on fail, print the JSON result

brain mcp                # stdio MCP



brain check prints the JSON to stdout. Human-readable lines go to stderr. Exit codes: 0 pass, 1 gate failure, 2 bad config or crash.



Pull request comment



Exactly this shape, plain text:



text

Codebase Brain



Intent: A second delivery of the same event id does not create a second charge.

Files: src/billing/webhook.ts, .brain/intents/pay-webhook-retry.yaml

Copies: none

Tests: npm test -- billing/webhook passed on <short sha>



On failure, comment the code and the one relevant path, and fail the Action. Update an existing comment from this Action rather than posting a new one every push. Identify it with an HTML comment marker <!-- codebase-brain -->.



Index build

Find the target tsconfig.json. If several exist, use the one named by compiler.tsconfig in config, default tsconfig.json at the root.

Create a TypeScript program. Walk source files, skip node\_modules, .brain/cache, and declaration files.

Record for each function and method: file, name, exported or not, start line, normalized hash, tokens.

Record imports between files.

Store a content hash of each indexed file. On the next index, re-index only files whose content changed, and drop files that disappeared.

brain index --rebuild deletes the sqlite file first.



No watcher in v1. The MCP server runs index update at the start of get\_task\_context and request\_done if the index is missing or stale relative to HEAD. Do not watch the filesystem.



Acceptance demo



Ship test/fixtures/billing-webhook/, a tiny TypeScript project, no real npm install required beyond typescript if possible. It contains:



src/billing/retry.ts with a real function retry

src/billing/webhook.ts that calls a charge function

src/billing/charge.ts

a test file that the spawned command can run. The fixture's test command can be node --test on a small test, so CI of this tool does not need the fixture to npm install.

brain.config.yaml and one invariant no-double-charge



Tests of this tool must show:



Context pack for the retry task names webhook.ts and retry.ts and the invariant.

declare\_intent rejects "handle edge cases".

declare\_intent accepts the two real sentences and writes the YAML.

A diff that adds a near-copy of retry fails duplicate\_of.

A diff that edits src/auth/session.ts fails undeclared\_file.

A diff with no intent file fails intent\_missing.

A passing fixture diff, with intent file and a test command that exits 0, passes and writes a stamp.

If the test command is replaced with one that cannot run, the code is tests\_not\_run.

brain why src/billing/webhook.ts prints the invariant statement after the intent exists.



These tests are the definition of the first version. Do not call the version done until they pass.



Build order

Config loader and Zod schemas, with tests.

Fixture repo.

Index build and query.

Vague check and intent load/save.

Duplicate normalize and score, with tests on two copies of retry.

Gate in the order above, without MCP.

CLI: index, check, status, why.

Session, declare\_intent, widen\_scope.

MCP tools mapped onto the same functions. No second implementation.

GitHub Action and comment body.

README: install, config template, MCP config snippet for Claude Code and Cursor, Action snippet, gitignore line.



Do not start with the MCP server. The gate and the fixture tests come first.



How to work with me

Implement the next step in the build order. Do not scaffold later steps "while you are here".

After each step, say what works now and which acceptance test it covers.

If the spec and a platform limit conflict, stop and tell me. Do not silently drop a gate check.

If you want to add a feature that is not in this document, do not. Propose it in one sentence and wait.

Prefer a wrong-but-deterministic check over a smart-but-opaque one. The product is the gate, not a clever ranking.

Name error codes exactly as written here. Do not rename them.

Keep the README shorter than this spec. The README is for a user of the tool. This document is the spec.

Done



The first version is done when:



an agent can ask for context, declare a concrete intent, and be blocked from a duplicate or an undeclared file,

the agent cannot get a pass unless the brain itself ran the tests and the intent file is in the diff,

brain check in CI uses that same function,

the nine acceptance tests pass,

README explains install, MCP, and the GitHub Action.



Not done means not done. A partial gate that trusts the agent is a failed build.

