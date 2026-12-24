# What each agent supports

Read this file only to settle a question about one agent. The script already applies all of it.

Checked on 2026-12-15 with the official docs and with test installs, and again on 2026-12-24 with newer versions of Claude Code, Codex and Grok Build. [versions.json](versions.json) holds the tested versions and the pages.

## Files and manifests

| | Claude Code | Codex | Antigravity | Grok Build CLI |
| --- | --- | --- | --- | --- |
| Manifest | `.claude-plugin/plugin.json` | `.codex-plugin/plugin.json` | `.antigravity-plugin/plugin.json` | `.grok-plugin/plugin.json` |
| Marketplace file | `.claude-plugin/marketplace.json` | `.agents/plugins/marketplace.json` | not needed | not needed |
| `skills` in the manifest | adds to `skills/` | replaces `skills/` | adds to `skills/` | replaces `skills/` |
| Search for `SKILL.md` | the folder and one level below | every level below, but not the folder itself in the main folder | the folder and one level below | every level below |
| Subagents | list of files in `agents` | none | `agents/*.md` only | one folder in `agents` |
| Commands | `commands/`, with subfolders | none | none | `commands/`, without subfolders |
| Hooks | `hooks/hooks.json` plus the manifest | the manifest replaces `hooks/hooks.json` | `hooks.json`, own format | the manifest replaces `hooks/hooks.json` |
| MCP servers | `.mcp.json` or the manifest | file in `mcpServers` | `mcp_config.json` | `.mcp.json` or the manifest |
| Rules | none | none | `rules/*.md` with a `trigger` | none |

All four copy the whole plugin folder, and all four accept the direct path of a skill folder in `skills`.

## Facts that cause mistakes

### Codex

- A `plugin.json` in the main folder takes over from `.codex-plugin/plugin.json`.
- Codex turns some files in `commands/` into extra skills named `source-command-NAME`. `"commands": []` in the manifest stops this.
- One unknown hook type, such as `http`, makes Codex reject the whole hooks file. It skips `prompt` and `agent` hooks with a warning. It ignores events it does not know.
- It limits a `SessionEnd` hook to 3 seconds and warns about a longer `timeout`.
- File edits arrive as one `apply_patch` call with the patch in `tool_input.command`, not with a `file_path`.
- Codex does not fill in `${CLAUDE_PLUGIN_ROOT}` for MCP servers. Use `"cwd": "."` and relative paths. Pass variables with `env_vars`, `bearer_token_env_var` or `env_http_headers`.
- It never finds a `SKILL.md` in the main folder of the plugin.
- `interface` in the manifest holds the display name, texts and logo. `websiteURL` and `websiteUrl` together make the manifest invalid.
- The user must trust plugin hooks before they run.
- `agents/openai.yaml` beside a skill holds `policy.allow_implicit_invocation`.

### Antigravity

- It skips a subagent whose `tools` is text instead of a list. Without `tools`, a subagent gets only a small read-only set.
- It cuts a skill body at 24,000 bytes when it loads it directly. One file read returns at most 800 lines or 46,080 bytes. A rule is cut at 24,000 bytes.
- Subagents run in the background. The main agent must wait for their messages.
- Hook input uses other names (`toolCall.args.CommandLine`), and a reply must be JSON with exit code 0. If a hook fails, the action goes ahead.
- Hook commands start in the plugin folder.
- MCP settings fill in `${PLUGIN_ROOT}` in `args`, `cwd` and `env`, but not in `command`. Other variables must be listed in `variables`. SSE is not supported.

### Grok Build

- The desktop app is the former Cursor app and reads `.cursor-plugin/plugin.json`. The `grok` CLI is a separate program and reads `.grok-plugin/` or `.claude-plugin/`. Only the CLI is tested.
- Its hooks get Grok tool names in `tool_name`, such as `run_terminal_command` and `search_replace`. Only the matcher knows the Claude names.
- It ignores text that a `SessionStart` or `UserPromptSubmit` hook returns, but reads text from `PostToolUse` and `Stop`. It skips hooks with an `if` condition and hooks of type `agent`.
- It runs `prompt` hooks on tool events, `UserPromptSubmit`, `Stop` and `SubagentStop`.
- It reports an error for hook fields it does not know, such as `async`, `shell` and `statusMessage`. A hook without `timeout` stops after 5 seconds.
- `.mcp.json` needs `mcpServers` around the list of servers.
- It fills in `$ARGUMENTS` only when the user starts the skill as a command. It shows `clean_up` as `clean-up`.
- It does not run shell commands that are embedded in a skill or command.
- It searches the folders in `skills` with all their subfolders, so `./` finds every `SKILL.md` of the plugin.
- It fills in `${CLAUDE_PLUGIN_ROOT}` in skills, commands, subagents, hooks and MCP servers.

### Claude Code

- Some marketplace names are reserved for Anthropic, such as `agent-skills`. Fourfold then adds `-plugin`. Plugin names that start with `claude-` or `anthropic-` are refused by its validator.
- `$0` is the first word after the name of a command, `$1` the second.
- A marketplace entry can describe parts of the plugin itself, and several entries can share one folder.

## How Fourfold fills the gaps

| Gap | Fallback |
| --- | --- |
| Subagents in Codex | One skill lists them. Codex starts a generic subagent that reads `agents/NAME.md` first. |
| A skill in the main folder | It moves to `skills/NAME/`. If the plugin has other parts too, it stays, and a small skill points to it in Codex and Grok. |
| Commands in Codex and Antigravity, and in subfolders in Grok | One skill per command, with the text written out for that agent. |
| Always-on rules in Claude Code and Codex | A startup hook prints the rules. It needs Node.js. |
| Always-on rules in Grok | A skill with the rules asks Grok to read it first. Not enforced. |
| Other rules outside Antigravity | One skill per rule, with its text. |
| Claude hooks in Antigravity | `hook-bridge.mjs` translates them. The next section lists the events. It needs Node.js. |
| Hooks that read tool names in Grok | `hook-bridge.mjs` changes names such as `run_terminal_command` to `Bash`. |
| Text from `SessionStart` and `UserPromptSubmit` hooks in Grok | `hook-bridge.mjs` keeps the text and gives it to the model after the next tool call, or before the turn ends. |
| Hooks with an `if` condition outside Claude Code | `hook-bridge.mjs` checks the condition. |
| `prompt` hooks on `Stop` outside Claude Code | The agent checks the prompt itself once before it stops. |
| Hooks on file edits in Codex | `hook-bridge.mjs` splits the patch into one call per file. |
| Output styles outside Claude Code | A skill with the style that the user turns on. |
| Long skills in Antigravity | A note at the top names the last line and tells the agent to read the rest. |
| Background subagents in Antigravity | A note tells the main agent to wait for every result. |

## Hook events

| Claude Code | Codex | Antigravity | Grok Build CLI |
| --- | --- | --- | --- |
| `SessionStart` | same | `SessionStart`, only for a new chat | `SessionStart` with the sources `new` and `load`. `compact` is `PostCompact` |
| `UserPromptSubmit` | same | `PreInvocation` with `invocationNum` 0 | same |
| `PreToolUse` | same | same | same |
| `PostToolUse` | same | `PostToolUse` without an `error` | same |
| `PostToolUseFailure` | none | `PostToolUse` with an `error` | same |
| `Stop` | same | `Stop` in the main chat | same |
| `StopFailure` | none | `Stop` with the reason `ERROR` | same |
| `SubagentStart` | same | first `PreInvocation` in a subagent | same |
| `SubagentStop` | same | `Stop` in a subagent | same |
| `PreCompact`, `PostCompact` | same | none | same |
| `SessionEnd` | same | none | same |
| `PermissionRequest` | same | none | none |
| `PermissionDenied`, `Notification` | none | none | same |

A hook is dropped only if this table says "none", if the agent has no such tool, or if the script needs data that the agent does not send, such as the chat log.
