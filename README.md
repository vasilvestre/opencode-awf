# opencode-awf

Runs installed AWF workflows in a dedicated AWF worker subagent, launched
from the current OpenCode session. It turns every installed workflow into a
generated skill, starts the workflow from the conversation, and runs each
agent step in the worker session while the parent session waits for the
completion notice.

This project is not built by the OpenCode team and is not affiliated with it in any way.

Only OpenCode v2 is supported. OpenCode v1 is not.

It also records workflow-like work that no workflow caught, as proposals only.

## What it does

1. **Workflows become skills.** At setup, the plugin reads
   `awf workflow list` and generates one auto-invoking skill per installed
   workflow. Each skill names the trigger, lists the inputs, and shows an
   `awf_run` example. The skills refresh when the workflow packs change.
2. **`awf_run` starts a workflow in a dedicated worker subagent.** The plugin
   registers a hidden `awf-worker` subagent and opens one worker session per
   run, using the same model as the parent session when it has one. All agent
   steps share that worker conversation by default. Set
   `workerSession: "step"` to open a fresh worker session for each later agent
   step; measure it first, because a fresh review session can save context and
   re-read files in extra requests. It runs
   `awf run <workflow file>` in the background. AWF shell steps run normally.
   Each agent step calls the `opencode` shim, which asks a loopback broker to
   queue the prompt into the worker session. The worker model answers there;
   AWF reads the answer and continues. When the run ends, the plugin sends a
   `<background-result kind="subagent">` message to the parent session. The
   notice carries the run status, loop passes, the last result line, any posted
   URL, log commands and both session ids. It reads the result from AWF's
   state file under `$XDG_DATA_HOME/awf/states` and drops the state text when
   that file is missing. Pass `wait: true` to `awf_run` when the caller cannot
   receive a background result, such as a headless `opencode run`: the tool
   call blocks until the run ends and returns the same result in the tool
   response. No duplicate `<background-result>` notice is sent for that run.
   When an agent step failed, the result names it, even if AWF exits 0 because
   the workflow routed the failure to another state.
   The worker session is minimal: it denies AWF tools, nested subagents,
   questions and, unless `workerSkills` is true, skill loading.
3. **Agents are told when to use AWF.** While workflows are installed, the
   plugin adds a rule to the system prompt of every main session whose tools
   include `awf_run`: check the `awf-*` skill descriptions before manual `gh`/`git`
   work on a GitHub issue, pull request or CI check, and call `awf_run` only
   when one matches; otherwise say no workflow covers it and do the work
   directly, without reading workflow files. The rule refreshes with the
   workflow catalog. Agents without `awf_run`, subagent sessions and the worker
   itself do not receive it.
   A subagent that may not edit files or use the shell cannot call `awf_run` and
   does not see the `awf-*` skills, because the worker could do both for it.
   Load this plugin after the packages that register agents. In the other order
   the agent still sees the tool, and the call is refused. A global
   `edit` and `shell` allow in your config overrides an agent's own denies, so
   that agent is no longer read-only and the late check lets it through.
4. **Repeated work is found on demand.** `awf_gaps` reads the local OpenCode
   history and groups the runs of requests that only used the shell. It ranks
   the groups by the tokens one workflow call would save at best, with the
   sessions as evidence. It keeps no record, shows no prompt or argument, and
   never writes or installs a workflow.

The dashboard, queue, watcher and workers of `opencode-dots` are not used.
The plugin never guesses machine paths: set `dotsHome` and `stateDir` as
options, or set `DOTS_HOME` and `STATE_DIR` in the environment.

## Requirements

- OpenCode v2 plugin API.
- Node 18 or later on `PATH`: the `opencode` shim runs on it.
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
| `packsDir` | `~/.local/share/awf/workflow-packs` | Installed workflow packs. When set, its packs are used even if `awf workflow list` does not name them. |
| `workflowsDir` | `~/.config/awf/workflows` | Global workflows. |
| `dotsHome` | `DOTS_HOME` | Exported as `DOTS_HOME` to workflow shell steps. |
| `stateDir` | `STATE_DIR` | Exported as `STATE_DIR` and used as the run working directory. |
| `dataDir` | `~/.local/share/opencode/awf` | Run status and logs. |
| `shimDir` | `<dataDir>/bin` | Where the `opencode` shim is written. |
| `skills` | `true` | Generate and refresh workflow skills. |
| `gaps` | `true` | Add the `awf_gaps` tool. |
| `historyDb` | `opencode/opencode.db` in `XDG_DATA_HOME` or `~/.local/share` | The history `awf_gaps` reads, never writes. |
| `gapsIgnore` | `[]` | Directories to leave out, for automations and benches. An absolute path covers its content, other text matches any path that contains it. The temporary directory and `stateDir` are always left out. |
| `stepTimeoutMs` | `1800000` | How long the broker waits for one queued step. |
| `waitTimeoutMs` | `1800000` | Maximum time `awf_run` with `wait: true` blocks before returning the running status. |
| `progressIntervalMs` | `5000` | Minimum interval for `progress` status updates while `awf_run` waits. Set `0` to disable them. |
| `workerSession` | `run` | `run` shares one session across all agent steps; `step` opens a fresh worker session for each later step. On the long suite `step` cut worker input 3.6 percent but raised total input 4.3 percent because review re-read the files in more requests. |
| `workerSkills` | `false` | Allow skill loading in the `awf-worker` session. The default keeps skill metadata out of every worker request. |
| `workerDeny` | `hashline_edit`, `lsp_diagnostics`, `php_diagnostics`, `php_definition`, `php_references`, `php_hover`, `todowrite` | Extra tool actions denied in the worker. Set `false` or `[]` to keep them. |
| `log` | off | Opt in to plugin metrics. |

## Tools

| Tool | What it does |
| --- | --- |
| `awf_run` | Start a workflow with `{ workflow, inputs }` in a dedicated `awf-worker` subagent session. It returns immediately and a background-result arrives when the run ends. Add `wait: true` (and optional `waitMs`) to block the call, send `progress` status updates and get the final result in the tool response instead. When a step printed `SKIP: reason`, the result gives that reason. A clean run leaves log paths and session ids out. |
| `awf_status` | Show recent runs, their status, worker session and log path. Pass `run` for the log tail. |
| `awf_follow` | Show one run status and log tail. Set `waitMs` to wait up to 15 seconds for new output or a status change. |
| `awf_gaps` | Rank the shell work that comes back in your OpenCode history, by the tokens a workflow would save at best. `days` (30) and `limit` (5) are optional. |

## Limits to know

- **Worker steps run with the user's tools and trust.** The worker session
  is a separate conversation, not a sandbox. It uses the same permission
  config, and a workflow that reads an untrusted pull request or issue puts
  that text in front of the model. Keep permissions tight and use
  `provider=opencode` only.
- **One model, one worker conversation by default.** AWF's model inputs are
  ignored for agent steps because the worker session's model answers. The
  fixer and reviewer share that session and model. With `workerSession: "step"`,
  each later step gets a fresh worker session and conversation; measure it
  first, because the fresh review re-reads the files and can cost more total.
- **Only `provider=opencode` is bridged.** A workflow with `provider=claude` is
  rejected before it starts. The shim passes other `opencode` subcommands to the
  real CLI.
- **The run is in the plugin process.** Restarting the OpenCode service stops
  the broker and any workflow waiting for a step. Check `awf_status` after a
  restart.
- **Stopping `awf_run` stops the workflow.** This holds for a call with
  `wait: true`: interrupting it ends the AWF run and its worker. A run started
  without `wait` goes on after the turn ends.
- **`awf_follow` waits at most 15 seconds.** Use `awf_run` with `wait: true`
  when the caller must stay in the turn until the run ends. `wait` blocks up
  to `waitTimeoutMs` (30 minutes by default) and returns the current status
  when that limit expires; call `awf_follow` to keep waiting.
- **AWF's MCP proxy and purge are off.** The plugin starts `awf` with
  `AWF_MCP_PROXY_NO_PURGE=1` unless you set that variable yourself. Agent
  steps go through the in-session broker, and letting AWF call
  `opencode mcp list` boots a second OpenCode location in the state directory,
  which reloads plugins and interrupts a blocked `awf_run` tool call.
- **A global wildcard allow removes the worker's limits.** A top-level
  `{ "action": "*", "resource": "*", "effect": "allow" }` permission wins over
  the denies of every agent. The worker then sees the AWF tools and skills.
  Allow named actions instead.
- **`awf_gaps` counts commands, not intent.** It groups runs of requests that
  only used the shell, so work done through other tools is missing. The saving
  is an upper bound: it assumes one workflow call replaces the whole run.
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
