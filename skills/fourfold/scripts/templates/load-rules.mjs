// Prints this plugin's always-on rules as startup context. Claude Code and Codex run it from a SessionStart hook.
// Part of Fourfold. MIT License, Copyright (c) 2026 ferdidisanti.
import fs from 'node:fs'

const root = new URL('../../', import.meta.url)
const strip = text => text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
const rules = process.argv.slice(2).map(file => strip(fs.readFileSync(new URL(file, root), 'utf8')))
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {hookEventName: 'SessionStart', additionalContext: 'Follow these rules for the whole session.\n\n' + rules.join('\n\n')},
}))
