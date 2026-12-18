# opencode-awf

Runs installed AWF workflows in a dedicated AWF worker subagent, launched
from the current OpenCode session. It turns every installed workflow into a
generated skill, starts the workflow from the conversation, and runs each
agent step in the worker session while the parent session waits for the
completion notice.

It also records workflow-like work that no workflow caught, as proposals only.

## What it does

1. **Workflows become skills.** At setup, the plugin reads
   `awf workflow list` and generates one auto-invoking skill per installed
   workflow. Each skill names the trigger, lists the inputs, and shows an
   `awf_run` example. The skills refresh when the workflow packs change.
2. **`awf_run` starts a workflow in a dedicated worker subagent.** The plugin
   registers a hidden `awf-worker` subagent and opens one worker session per
   run, using the same model as the parent session when it has one. It runs
   `awf run <workflow file>` in the background. AWF shell steps run normally.
   Each agent step calls the `opencode` shim, which asks a loopback broker to
   queue the prompt into the worker session. The worker model answers there;
   AWF reads the answer and continues. When the run ends, the plugin sends a
   `<background-result kind="subagent">` message to the parent session. The
   notice carries the run status, loop passes, the last result line, any posted
   URL, log commands and both session ids. It reads the result from AWF's
   state file under `$XDG_DATA_HOME/awf/states` and drops the state text when
   that file is missing.
3. **Agents are told when to use AWF.** While workflows are installed, the
   plugin adds a rule to the system prompt of every agent whose tools include
   `awf_run`: check the `awf-*` skills and prefer `awf_run` before manual
   `gh`/`git` work on a GitHub issue, pull request or CI check. The rule
   refreshes with the workflow catalog. Agents without `awf_run` and the
   worker itself do not receive it.
4. **Uncaught work is recorded.** Tool calls are classified (`gh pr view`,
   `gh pr create`, `git rebase`, and a few others). On idle, a session that did
   workflow-like work without `awf_run` gets a JSONL record in
   `~/.local/share/opencode/awf/gaps.jsonl`. `awf_gaps` summarises the records.
   The plugin never writes or installs a workflow.

The dashboard, queue, watcher and workers of `opencode-dots` are not used.
The plugin never guesses machine paths: set `dotsHome` and `stateDir` as
options, or set `DOTS_HOME` and `STATE_DIR` in the environment.

## Requirements

- OpenCode v2 plugin API.
- `awf` 0.13.1 or later with at least one installed workflow pack or global
  workflow.
- `gh`, `git`, `jq` and whatever the workflow prompts need.
- A `DOTS_HOME` directory when the workflows call `bin/` scripts. The dots
  packs call `$DOTS_HOME/bin/*` and read `$DOTS_HOME/model-presets.yaml`.
  Set the `dotsHome` option or the `DOTS_HOME` variable. A pack ships no
  `bin/`.

## Install

With the harness, add the plugin entry to `options.plugins.awf` and set
`disabled` to skip it. Without the harness:

```jsonc
{
  "plugins": [
    {
      "package": "@vasilvestre/opencode-awf",
      "options": {
        "pack": "my-pack",
        "dotsHome": "/path/to/opencode-dots",
        "stateDir": "/path/to/opencode-dots/state"
      }
    }
  ]
}
```

The plugin does nothing when `awf` cannot be found.

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Set `false` to keep the plugin inert. |
| `awfBin` | `awf` | AWF executable. |
| `opencodeBin` | resolved from `PATH` | Real `opencode` binary used for non-`run` AWF calls and preflight. |
| `pack` | `AWF_PACK` | Pack whose copy of a duplicated workflow name wins. |
| `packsDir` | `~/.local/share/awf/workflow-packs` | Installed workflow packs. |
| `workflowsDir` | `~/.config/awf/workflows` | Global workflows. |
| `dotsHome` | `DOTS_HOME` | Exported as `DOTS_HOME` to workflow shell steps. |
| `stateDir` | `STATE_DIR` | Exported as `STATE_DIR` and used as the run working directory. |
| `dataDir` | `~/.local/share/opencode/awf` | Run status, logs and gap records. |
| `shimDir` | `<dataDir>/bin` | Where the `opencode` shim is written. |
| `skills` | `true` | Generate and refresh workflow skills. |
| `gaps` | `true` | Record uncaught workflow-like work. |
| `stepTimeoutMs` | `1800000` | How long the broker waits for one queued step. |
| `log` | off | Opt in to plugin metrics. |

## Tools

| Tool | What it does |
| --- | --- |
| `awf_run` | Start a workflow with `{ workflow, inputs }` in a dedicated `awf-worker` subagent session. It returns immediately; a background-result arrives when the run ends. |
| `awf_status` | Show recent runs, their status, worker session and log path. Pass `run` for the log tail. |
| `awf_follow` | Show one run status and log tail. Set `waitMs` to wait up to 15 seconds for new output or a status change. |
| `awf_gaps` | Show uncovered signatures (with a suggested workflow name) and missed existing workflows. |

## Limits to know

- **Worker steps run with the user's tools and trust.** The worker session
  is a separate conversation, not a sandbox. It uses the same permission
  config, and a workflow that reads an untrusted pull request or issue puts
  that text in front of the model. Keep permissions tight and use
  `provider=opencode` only.
- **One model, one worker conversation.** AWF's model inputs are ignored for
  agent steps because the worker session's model answers. Reviewer and fixer
  steps share that worker session and model.
- **Only `provider=opencode` is bridged.** A workflow with `provider=claude` is
  rejected before it starts. The shim passes other `opencode` subcommands to the
  real CLI.
- **The run is in the plugin process.** Restarting the OpenCode service stops
  the broker and any workflow waiting for a step. Check `awf_status` after a
  restart.
- **`awf_follow` waits at most 15 seconds.** A longer wait in the same turn
  would block the queued agent step that the session must answer.
- **Gap detection is heuristic.** It classifies shell commands, not intent, and
  writes proposals only.
- **Each run opens a worker session.** The `awf-worker` subagent is hidden
  from the subagent picker and cannot call `awf_run`. The worker session stays
  in the session list for inspection.

## Test

```sh
npm test
```

Next: install the harness entry, restart OpenCode, then ask for a pull request
review and call `awf_status` to confirm the run.

```sh
opencode service restart
```
