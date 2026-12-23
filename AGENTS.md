# AGENTS.md

## What this repo ships

One OpenCode plugin, `@vasilvestre/opencode-awf`. It turns installed AWF
workflows into skills, runs a workflow from the current session in a dedicated
`awf-worker` subagent, tells agents when to prefer AWF, and records uncaught
workflow-like work as proposals.

## Layout

| Path | Role |
| --- | --- |
| `index.js` | Plugin setup: `awf-worker` agent, skills, tools, routing hook, broker, watchers |
| `lib/workflow-yaml.js` | Minimal workflow YAML reader for name, comments, inputs |
| `lib/catalog.js` | Runs `awf workflow list`, resolves active pack and paths |
| `lib/skills.js` | Builds one auto-invoke skill per workflow |
| `lib/delivery.js` | Pure helpers around queued prompt results |
| `lib/broker.js` | Loopback HTTP broker that queues prompts in the session and waits |
| `lib/run.js` | Input preparation, `awf-worker` session launch, `awf run` spawn, parent notice, completion wait |
| `lib/result.js` | Reads AWF state, finds failed agent steps and formats the parent completion notice |
| `lib/follow.js` | Run status formatting and bounded log follow |
| `lib/shim.js` | Writes the executable `opencode` shim |
| `shim/opencode.cjs` | Intercepts `opencode run`, passes other subcommands through |
| `lib/history.js` | Reads the OpenCode history, groups repeated shell work, formats the report |
| `lib/history-worker.js` | Runs that read in its own thread |
| `lib/verbs.js` | Turns a shell command into program and subcommand names |

## Hard rules

- **AWF owns the state machine.** The plugin never reimplements steps or edits
  workflow YAML. It starts `awf run <workflow file>` and bridges agent steps.
- **Agent steps run in a dedicated worker subagent.** The plugin registers a
  hidden `awf-worker` subagent, opens one worker session per run, and routes
  agent steps to it through the broker. The worker cannot call `awf_run`, and
  the parent session receives one background-result when the run ends. Only
  the `opencode` provider is bridged; other providers fail clearly instead of
  opening another session.
- **The routing rule is conditional.** A `session.context` hook adds the AWF
  rule to a session's system prompt only while workflows are installed, the
  session agent's tool map includes `awf_run` and the session has no parent.
  Never put it in static agent prompts; subagents and the worker never
  receive it.
- **A read-only subagent cannot start a workflow.** A subagent whose own rules
  deny every `edit` or every `shell` loses `awf_run` and the `awf-*` skills.
  The rule belongs here: agent packages must not know about AWF.
- **The worker session is minimal.** The `awf-worker` agent denies the AWF
  tools, nested subagents, questions, skill loading and the default
  `workerDeny` tool schemas. Keep worker steps self-contained and file-based;
  `workerSkills: true` restores skills. `workerSession: "run"` is the default
  and shares one conversation; `step` opens a fresh session per later step.
  The long suite measured `step` slightly cheaper for the worker but more
  expensive overall, so keep `run` unless a workflow has a large history.
- **`awf_run` can block for a headless caller.** With `wait: true` the call
  returns the final result, emits `progress` status updates and suppresses the
  `<background-result>` notice. Without `wait`, keep the background-result
  path. Bind the wait to the tool abort signal and `waitTimeoutMs`.
- **One broker token can open step sessions.** With `workerSession: "step"`,
  the first step uses the initial worker session and each later `/step` asks
  `sessionForStep` for a fresh `awf-worker` session. Track every session id,
  hold and release them together, and list them in the run record and notice.
- **Do not let AWF purge MCP registrations.** Spawn `awf` with
  `AWF_MCP_PROXY_NO_PURGE=1` by default. `opencode mcp list` boots a second
  location in the state directory, reloads the plugin and interrupts a waiting
  `awf_run` call.
- **The broker binds loopback only and requires a per-run token.** A request
  without a live token gets 403. Never accept a token from the model or args.
- **`awf_gaps` never shows a prompt, an argument or a path.** `lib/verbs.js`
  keeps program and subcommand names only. The report adds counts and session
  ids.
- **`awf_gaps` reads and proposes.** It opens the database read only, in a
  worker thread because the file can weigh gigabytes, and never creates or
  installs a workflow.
- **The shim stays CommonJS and never uses `fetch`.** It is installed without an
  extension and runs on the machine's own Node, so `import` breaks it before
  Node 20.19. `fetch` drops a step after 300 seconds.
- **A failed agent step is always reported.** AWF exits 0 when a workflow
  routes a failure to another state. `awf_run`, the notice, the run record and
  the metrics name every agent step whose last attempt failed.
- **Only `idle` ends a step that failed.** OpenCode retries a lost connection
  in a new assistant message, so an errored message is not the end. The `idle`
  message carries the final outcome.
- **No worker outlives its step.** When the broker stops waiting, on a timeout
  or because AWF closed the request, it interrupts the worker session. When the
  user stops an `awf_run` call made with `wait: true`, the plugin kills the run.
- **The shim never recurses.** It resolves the real `opencode` binary skipping
  its own directory and passes non-`run` calls through unchanged.
- **No guessed machine paths.** The plugin reads only AWF state and explicit
  options or environment variables. It never sniffs for a dots checkout.
- **Test the bridge without a real session.** `test/plugin.test.mjs` runs a
  fake `awf` that calls the shim and a fake session context that answers.

## Before you commit

```sh
npm test
```

## Release

The `Release` workflow publishes when the `package.json` version is absent
from npm. Bump first, push second.

```sh
npm version patch --no-git-tag-version
git add -A && git commit -m "chore: release X.Y.Z"
git push origin main
```

## Commits

Imperative subject, 72 characters or fewer, no trailing period.
