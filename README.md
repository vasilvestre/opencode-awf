# opencode-awf

Runs installed AWF workflows in the current OpenCode session. It turns every
installed workflow into a generated skill, starts the workflow from the
conversation, and keeps each agent step in the same conversation instead of
launching a second OpenCode session.

It also records workflow-like work that no workflow caught, as proposals only.

## What it does

1. **Workflows become skills.** At setup, the plugin reads
   `awf workflow list` and generates one auto-invoking skill per installed
   workflow. Each skill names the trigger, lists the inputs, and shows an
   `awf_run` example. The skills refresh when the workflow packs change.
2. **`awf_run` starts a workflow in this session.** The plugin runs
   `awf run <workflow file>` in the background. AWF shell steps run normally.
   Each agent step calls the `opencode` shim, which asks a loopback broker to
   queue the prompt into the current session. The model answers in the same
   conversation; AWF reads the answer and continues.
3. **Uncaught work is recorded.** Tool calls are classified (`gh pr view`,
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
| `awf_run` | Start a workflow with `{ workflow, inputs }`. It returns immediately; end your turn so the queued step can run. |
| `awf_status` | Show recent runs, their status and log path. Pass `run` for the log tail. |
| `awf_follow` | Show one run status and log tail. Set `waitMs` to wait up to 15 seconds for new output or a status change. |
| `awf_gaps` | Show uncovered signatures (with a suggested workflow name) and missed existing workflows. |

## Limits to know

- **In-session steps run with the session's tools and trust.** A workflow that
  reads an untrusted pull request or issue puts that text in your own session.
  The separate dots worker session is more isolated. Keep permissions tight
  and use `provider=opencode` only.
- **One model, one conversation.** AWF's model inputs are ignored for agent
  steps because the current session's model answers. Reviewer and fixer steps
  therefore share the same model and the full conversation history.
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

## Test

```sh
npm test
```

Next: install the harness entry, restart OpenCode, then ask for a pull request
review and call `awf_status` to confirm the run.

```sh
opencode service restart
```
