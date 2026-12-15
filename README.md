# Tools

Converts a GitHub repo with skills, hooks, MCPs, subagents, etc., into one plugin for Claude Code, Codex, Antigravity and Grok Build.

## Installation

### Claude Code

```sh
claude plugin marketplace add ferdidisanti/tools
claude plugin install tools@tools
```

### Codex CLI

```sh
codex plugin marketplace add ferdidisanti/tools
codex plugin add tools@tools
```

### Antigravity

```sh
agy plugin install https://github.com/ferdidisanti/tools
```

### Grok Build CLI

```sh
grok plugin install ferdidisanti/tools --trust
```

`--trust` lets the plugin's hooks and MCP servers run. This plugin has neither.

## What each agent gets

| Feature | Claude Code | Codex | Antigravity | Grok Build |
| --- | --- | --- | --- | --- |
| Skills (1) | Native | Native | Native | Native |

## Skills

| Skill | What it does | How to start it |
| --- | --- | --- |
| [fourfold](skills/fourfold/SKILL.md) | Converts a repo, checks it, installs it in temporary profiles and reports what each agent gets. It publishes only after you agree. | Ask for it with a GitHub link. In Claude Code, `/tools:fourfold LINK` also works. |

Fourfold needs Node.js 22 or newer and Git. Publishing needs the GitHub CLI.

## Development

Run the tests with `node --test`. To add a skill, create `skills/NAME/SKILL.md` and add a row to the table above. The manifests find it by themselves.
