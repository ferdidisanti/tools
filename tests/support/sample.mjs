// Writes a small made-up plugin that uses every feature, including awkward ones.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MIT = `MIT License

Copyright (c) 2026 Sample Author

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
`

// Blocks "rm -rf", and any file edit of a path with "secret" in it.
const GUARD = `let text = ''
process.stdin.on('data', part => { text += part }).on('end', () => {
  const event = JSON.parse(text)
  const bad = /rm -rf/.test(event.tool_input.command ?? '') || /secret/.test(event.tool_input.file_path ?? '')
  if (bad) { console.error('blocked: ' + (event.tool_input.command ?? event.tool_input.file_path)); process.exit(2) }
})
`

export const sampleFiles = {
  LICENSE: MIT,
  NOTICE: 'Sample notice\n',
  'README.md': '# Sample\n\nThe original text.\n',
  '.github/workflows/release.yml': 'on: push\n',
  '.claude-plugin/plugin.json': JSON.stringify({name: 'sample', version: '2.1.0', description: 'Shows every feature. It is made up.', author: {name: 'Sample Author'}, license: 'MIT', userConfig: {SAMPLE_TOKEN: {type: 'string', title: 'Token', description: 'A token'}}, monitors: [{name: 'm', command: 'true', description: 'd'}]}),
  'skills/plain/SKILL.md': '---\nname: plain\ndescription: A plain skill\nmetadata:\n  version: "1.0.0"\n---\n\n# Plain\n\nSee [the guide](references/guide.md), [the start](../../README.md) and [the workflow](../../.github/workflows/release.yml).\n',
  'skills/plain/references/guide.md': '# Guide\n',
  'skills/manual/SKILL.md': '---\nname: manual\ndescription: Deploy: only by hand\ndisable-model-invocation: true\n---\n\nRun `node ${CLAUDE_PLUGIN_ROOT}/scripts/deploy.mjs $ARGUMENTS`, then start the checker subagent.\n',
  'skills/long/SKILL.md': `---\nname: long\ndescription: A long skill\n---\n\n${'This line fills the file.\n'.repeat(1000)}`,
  'skills/needs-server/SKILL.md': '---\nname: needs-server\ndescription: Needs the old server\n---\n\nCall `mcp__old__search`.\n',
  'scripts/deploy.mjs': 'console.log("deploy")\n',
  'agents/checker.md': '---\nname: checker\ndescription: Checks things\ntools: Read, Grep, Bash(git diff:*)\nmodel: haiku\n---\n\nCheck the work.\n',
  'agents/writer.md': '---\nname: writer\ndescription: Writes things\n---\n\nWrite the text. Templates are in ${CLAUDE_PLUGIN_ROOT}/templates/page.md.\n',
  'templates/page.md': '# Page\n',
  'commands/status.md': '---\ndescription: Shows the status\nargument-hint: [a] [b]\n---\n\nState: !`git status`\n\nUse $ARGUMENTS.\n',
  'commands/git/sync.md': '---\ndescription: Syncs\n---\n\nSync it.\n',
  'hooks/hooks.json': JSON.stringify({hooks: {
    SessionStart: [{hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/start.mjs"'}]}],
    PreToolUse: [{matcher: 'Bash|Edit|Write', hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"', timeout: 10}]}, {matcher: 'WebSearch', hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"'}]}],
    Stop: [{hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/stop.mjs"'}, {type: 'prompt', prompt: 'Is it done?'}]}],
    Notification: [{hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/start.mjs"'}]}],
  }}),
  'hooks/start.mjs': 'console.log(JSON.stringify({hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: "hello from start"}}))\n',
  'hooks/guard.mjs': GUARD,
  'hooks/stop.mjs': 'let t = ""\nprocess.stdin.on("data", d => { t += d }).on("end", () => { if (!JSON.parse(t).stop_hook_active) console.log(JSON.stringify({decision: "block", reason: "run the tests"})) })\n',
  '.mcp.json': JSON.stringify({mcpServers: {
    local: {command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/deploy.mjs'], env: {SAMPLE_TOKEN: '${user_config.SAMPLE_TOKEN}', PATH_KEY: '${PATH_KEY}'}},
    remote: {type: 'http', url: 'https://example.com/mcp', headers: {Authorization: 'Bearer ${REMOTE_KEY}'}},
    old: {type: 'sse', url: 'https://example.com/sse'},
  }}),
  'rules/always.md': '# Always\n\nBe brief.\n',
  'rules/tests.md': '---\ndescription: Test rules\nglobs: "**/*.test.js, tests/**"\n---\n\nName tests well.\n',
  'output-styles/terse.md': '---\nname: Terse\ndescription: Few words\n---\n\nUse few words.\n',
  'bin/sample-tool': '#!/bin/sh\necho tool\n',
}

export function writeSample(changes = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'fft-'))
  for (const [file, text] of Object.entries({...sampleFiles, ...changes})) {
    if (text === null) continue
    fs.mkdirSync(path.dirname(path.join(dir, 'source', file)), {recursive: true})
    fs.writeFileSync(path.join(dir, 'source', file), text)
  }
  return {dir, source: path.join(dir, 'source'), out: path.join(dir, 'out')}
}
export const origin = {owner: 'someone', repo: 'sample', commit: 'a'.repeat(40), publisher: 'tester', target: 'sample'}
