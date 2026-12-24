# Decisions file

A JSON file with the choices for one conversion. Every key is optional. Keep the file next to the output folder, not inside it.

```json
{
  "name": "plugin-name",
  "marketplace": "marketplace-name",
  "summary": "One sentence that says what the plugin does.",
  "skipSkills": ["old-copy"],
  "items": {
    "hook:PreToolUse.0.0": {"codex": {"status": "dropped", "reason": "the script needs the Claude chat log"}},
    "skill:deploy": {"antigravity": {"status": "dropped", "reason": "it needs the hook that checks each edit"}}
  },
  "edits": [
    {"file": "skills/deploy/SKILL.md", "find": "refs/steps.md", "replace": "references/steps.md", "reason": "the link was wrong in the source"}
  ],
  "notBundled": [
    {"file": "skills/deploy/SKILL.md", "ref": "scripts/build.sh", "reason": "a file of the user's project"}
  ]
}
```

- `name` and `marketplace`: only after the user chose them. `--name` does the same without a file.
- `items`: changes the plan of one item for one agent. The status is `native`, `fallback` or `dropped`. Everything except `native` needs a reason. The keys are `skill:NAME`, `agent:NAME`, `command:NAME`, `rule:NAME`, `style:NAME`, `mcp:NAME` and `hook:EVENT.GROUP.HANDLER`, where the numbers count from 0 in the hooks file.
- `skipSkills`: names of skills to leave out.
- `edits`: replaces text in a source file before the conversion. Use `content` instead of `find` and `replace` to write a whole file. `CHANGES.md` lists the reason.
- `notBundled`: a path that the check reports, but that is not a file of the plugin. Copy `file` and `ref` from the text of the file. Give the true reason, because the report shows it. `"ref": "*"` covers every path in one file, for texts that only teach with made-up paths. Never use this for a file that the plugin needs.
