import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {after, before, test} from 'node:test'
import {check} from '../skills/fourfold/scripts/check.mjs'
import {convert} from '../skills/fourfold/scripts/convert.mjs'
import {parseUrl} from '../skills/fourfold/scripts/fetch.mjs'
import {field, listField, parseDoc, repairHeader, renderDoc} from '../skills/fourfold/scripts/lib.mjs'
import {classify} from '../skills/fourfold/scripts/license.mjs'
import {fingerprint, refusals} from '../skills/fourfold/scripts/publish.mjs'
import {origin, sampleFiles, writeSample} from './support/sample.mjs'

const made = []
const build = (changes, decisions) => { const sample = writeSample(changes); made.push(sample.dir); return {...sample, plugin: convert({repoDir: sample.source, origin, out: sample.out, decisions, date: '2026-01-01'})} }
const read = (sample, file) => fs.readFileSync(path.join(sample.out, file), 'utf8')
const json = (sample, file) => JSON.parse(read(sample, file))
const status = (plugin, feature, item) => { const {plan} = plugin.plans.find(entry => entry.feature === feature && entry.item === item); return Object.fromEntries(Object.entries(plan).map(([agent, value]) => [agent, value.status])) }
const full = {}
before(() => Object.assign(full, build()))
after(() => made.forEach(dir => fs.rmSync(dir, {recursive: true, force: true})))

test('the sample passes every check', () => {
  const result = check(full.out, {cli: false, licenses: ['LICENSE'], plans: full.plugin.plans})
  assert.deepEqual(result.errors, [])
  assert.deepEqual(full.plugin.problems, [])
})

test('each agent is decided on its own', () => {
  const {plugin} = full
  assert.deepEqual(status(plugin, 'Skills', 'plain'), {claude: 'native', codex: 'native', antigravity: 'native', grok: 'native'})
  assert.deepEqual(status(plugin, 'Subagents', 'writer'), {claude: 'native', codex: 'fallback', antigravity: 'native', grok: 'native'})
  assert.deepEqual(status(plugin, 'Commands', 'git:sync'), {claude: 'native', codex: 'fallback', antigravity: 'fallback', grok: 'fallback'})
  assert.deepEqual(status(plugin, 'Hooks', 'SessionStart'), {claude: 'native', codex: 'native', antigravity: 'fallback', grok: 'fallback'})
  assert.deepEqual(status(plugin, 'Hooks', 'PreToolUse on Bash|Edit|Write'), {claude: 'native', codex: 'fallback', antigravity: 'fallback', grok: 'native'})
  assert.deepEqual(status(plugin, 'Hooks', 'PreToolUse on WebSearch'), {claude: 'native', codex: 'dropped', antigravity: 'fallback', grok: 'native'})
  assert.deepEqual(status(plugin, 'Hooks', 'Notification'), {claude: 'native', codex: 'dropped', antigravity: 'dropped', grok: 'native'})
  assert.deepEqual(status(plugin, 'MCP servers', 'old'), {claude: 'native', codex: 'dropped', antigravity: 'dropped', grok: 'native'})
  assert.deepEqual(status(plugin, 'Always-on rules', 'always'), {claude: 'fallback', codex: 'fallback', antigravity: 'native', grok: 'fallback'})
  assert.deepEqual(status(plugin, 'Background monitors', 'Background monitors'), {claude: 'native', codex: 'dropped', antigravity: 'dropped', grok: 'dropped'})
})

test('a skill stops on agents that lack its server', () => {
  assert.deepEqual(status(full.plugin, 'Skills', 'needs-server'), {claude: 'native', codex: 'dropped', antigravity: 'dropped', grok: 'native'})
  assert.match(read(full, 'skills/needs-server/SKILL.md'), /In Codex, do not run this skill: it needs the MCP server old.*stop/)
})

test('unchanged files stay byte for byte, and changed files say so', () => {
  for (const file of ['LICENSE', 'NOTICE', 'scripts/deploy.mjs', 'hooks/hooks.json', '.mcp.json', 'skills/plain/references/guide.md', 'commands/git/sync.md']) assert.equal(read(full, file), sampleFiles[file], file)
  for (const file of [...full.plugin.changed.keys()].filter(file => file.endsWith('.md'))) assert.match(read(full, file), /Changed by the Fourfold conversion on 2026-01-01/, file)
  assert.ok(!fs.existsSync(path.join(full.out, '.github')))
  assert.match(read(full, 'CHANGES.md'), /Left out[\s\S]*release\.yml/)
})

test('links follow files that moved or were left out', () => {
  const text = read(full, 'skills/plain/SKILL.md')
  assert.match(text, /\]\(\.\.\/\.\.\/UPSTREAM_README\.md\)/)
  assert.match(text, /\]\(https:\/\/github\.com\/someone\/sample\/blob\/a{40}\/\.github\/workflows\/release\.yml\)/)
})

test('subagents keep their limits or say that they cannot', () => {
  assert.match(read(full, 'agents/checker.md'), /tools: \[read_file, run_command, manage_task\]/)
  assert.match(read(full, 'agents/checker.md'), /Keep to these limits: use Bash only for git diff:\*/)
  assert.match(read(full, 'agents/writer.md'), /tools: \[read_file, edit_file, write_file, run_command, manage_task, search_web\]/)
  const adapter = read(full, '.claude-plugin/agents/checker.md')
  assert.match(adapter, /tools: Read, Grep, Bash\(git diff:\*\)\nmodel: haiku/)
  assert.match(adapter, /\$\{CLAUDE_PLUGIN_ROOT\}\/agents\/checker\.md/)
})

test('a subagent without the Read tool gets its full text in the adapter', () => {
  const sample = build({'agents/checker.md': '---\nname: checker\ndescription: d\ntools: Bash\n---\n\nCheck the work.\n'})
  assert.match(read(sample, '.claude-plugin/agents/checker.md'), /Check the work\./)
  assert.deepEqual(check(sample.out, {cli: false}).errors, [])
  fs.appendFileSync(path.join(sample.out, 'agents/checker.md'), 'More.\n')
  assert.match(check(sample.out, {cli: false}).errors.join(), /different instructions/)
})

test('long skills carry a note and an end line', () => {
  const text = read(full, 'skills/long/SKILL.md')
  assert.match(text, /ends with the line "End of skill long"/)
  assert.ok(text.trimEnd().endsWith('End of skill long'))
})

test('notes never push a skill over the limit', () => {
  const body = 'Start a subagent. ' + 'x'.repeat(23900)
  const sample = build({'skills/near/SKILL.md': `---\nname: near\ndescription: d\n---\n\n${body}\n`})
  assert.ok(Buffer.byteLength(parseDoc(read(sample, 'skills/near/SKILL.md')).body) <= 24000 || /End of skill near/.test(read(sample, 'skills/near/SKILL.md')))
  assert.match(read(sample, 'adapters/notes/near.md'), /Antigravity, subagents run in the background/)
  assert.deepEqual(check(sample.out, {cli: false}).errors, [])
})

test('MCP servers use the settings of each agent', () => {
  const codex = json(full, 'adapters/codex/mcp.json').mcpServers, antigravity = json(full, 'mcp_config.json').mcpServers, grok = json(full, 'adapters/grok/mcp.json').mcpServers
  assert.deepEqual(codex.local, {command: 'node', args: ['./scripts/deploy.mjs'], cwd: '.', env_vars: ['SAMPLE_TOKEN', 'PATH_KEY']})
  assert.deepEqual(codex.remote, {url: 'https://example.com/mcp', bearer_token_env_var: 'REMOTE_KEY'})
  assert.deepEqual(antigravity.local.args, ['${PLUGIN_ROOT}/scripts/deploy.mjs'])
  assert.deepEqual(antigravity.remote.variables.map(item => item.name), ['REMOTE_KEY'])
  assert.ok(!codex.old && !antigravity.old && grok.old)
})

const runHook = (command, input) => {
  const [program, ...args] = command.replace(/"/g, '').replace('${CLAUDE_PLUGIN_ROOT}', full.out).split(' ')
  return spawnSync(program, args, {cwd: full.out, input: JSON.stringify(input), encoding: 'utf8'})
}

test('the Antigravity hooks translate real decisions', () => {
  const {sample: hooks} = json(full, 'hooks.json')
  const guard = hooks.PreToolUse[0].hooks[0].command
  const call = text => JSON.parse(runHook(guard, {toolCall: {name: 'run_command', args: {CommandLine: text}}, cwd: full.out}).stdout)
  assert.deepEqual(call('rm -rf /'), {decision: 'deny', reason: 'blocked: rm -rf /'})
  assert.deepEqual(call('ls'), {})
  assert.deepEqual(JSON.parse(runHook(hooks.SessionStart[0].command, {cwd: full.out}).stdout), {injectSteps: [{systemMessage: {systemMessage: 'hello from start'}}]})
  assert.deepEqual(JSON.parse(runHook(hooks.Stop[0].command, {terminationReason: 'NO_TOOL_CALL', continuationActive: false, cwd: full.out}).stdout), {decision: 'continue', reason: 'run the tests'})
  assert.deepEqual(JSON.parse(runHook(hooks.Stop[0].command, {terminationReason: 'NO_TOOL_CALL', continuationActive: true, cwd: full.out}).stdout), {})
})

test('a broken Antigravity guard asks the user instead of allowing the command', () => {
  const result = runHook('node ./adapters/run/hook-bridge.mjs antigravity PreToolUse 9 9', {toolCall: {args: {CommandLine: 'ls'}}})
  assert.equal(result.status, 0)
  assert.equal(JSON.parse(result.stdout).decision, 'ask')
})

test('the Codex hook sees each file of a patch', () => {
  const {hooks} = json(full, 'adapters/codex/hooks.json')
  const command = hooks.PreToolUse[0].hooks[0].command
  const patch = file => ({tool_name: 'apply_patch', cwd: full.out, tool_input: {command: `*** Begin Patch\n*** Update File: ok.txt\n@@\n-a\n+b\n*** Add File: ${file}\n+x\n*** End Patch`}})
  assert.equal(JSON.parse(runHook(command, patch('secret.txt')).stdout).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(runHook(command, patch('fine.txt')).stdout, '')
  const shell = runHook(command, {tool_name: 'Bash', cwd: full.out, tool_input: {command: 'rm -rf /'}})
  assert.equal(shell.status, 2)
  assert.match(shell.stderr, /blocked/)
})

test('the startup hook loads the always-on rule', () => {
  const {hooks} = json(full, 'adapters/claude/hooks.json')
  const reply = JSON.parse(runHook(hooks.SessionStart[0].hooks[0].command, {}).stdout)
  assert.match(reply.hookSpecificOutput.additionalContext, /Be brief\./)
  assert.ok(!reply.hookSpecificOutput.additionalContext.includes('trigger:'))
})

test('broken references are failures until someone explains them', () => {
  const sample = build({'skills/plain/SKILL.md': '---\nname: plain\ndescription: d\n---\n\nRead `references/gone.md`, [this](missing.md) and `src/app.ts`.\n'})
  const errors = check(sample.out, {cli: false}).errors.join('\n')
  assert.match(errors, /references\/gone\.md/)
  assert.match(errors, /missing\.md/)
  assert.ok(!errors.includes('src/app.ts'))
  const explained = [{file: 'skills/plain/SKILL.md', ref: 'references/gone.md', reason: 'example'}, {file: 'skills/plain/SKILL.md', ref: 'missing.md', reason: 'example'}]
  assert.equal(check(sample.out, {cli: false, notBundled: explained}).ok, true)
})

test('a missing hook script and a missing server script are failures', () => {
  const sample = build()
  fs.rmSync(path.join(sample.out, 'hooks/guard.mjs')); fs.rmSync(path.join(sample.out, 'scripts/deploy.mjs'))
  const errors = check(sample.out, {cli: false}).errors.join('\n')
  for (const agent of ['Claude Code', 'Codex', 'Antigravity', 'Grok Build']) assert.match(errors, new RegExp(`${agent}: the MCP server local starts scripts/deploy\\.mjs`))
  assert.match(errors, /Claude Code: hooks\/hooks\.json starts hooks\/guard\.mjs/)
})

test('licenses decide what may be published', () => {
  const mit = sampleFiles.LICENSE
  assert.equal(classify(mit).id, 'MIT')
  assert.equal(classify('"Commons Clause" License Condition v1.0\n' + mit).state, 'custom')
  assert.equal(classify('Creative Commons Attribution-NonCommercial 4.0').state, 'noncommercial')
  assert.equal(classify('Creative Commons Attribution-NoDerivatives 4.0').state, 'noderivatives')
  assert.equal(full.plugin.license.verdict, 'open')
  const none = build({LICENSE: null, '.claude-plugin/plugin.json': '{"name":"sample"}'}).plugin.license
  assert.equal(none.verdict, 'local-only')
  assert.equal(build({LICENSE: null}).plugin.license.verdict, 'review')
  assert.equal(build({'skills/plain/LICENSE.txt': 'Copyright Example. All rights reserved.'}).plugin.license.verdict, 'review')
})

test('publishing is refused until every condition is met', () => {
  const now = fingerprint(full.out)
  const report = {publisher: 'tester', origin, license: {verdict: 'open'}, check: {ok: true, fingerprint: now}, install: {ok: true, fingerprint: now}}
  assert.deepEqual(refusals(full.out, report, {approved: 'tester/sample'}), [])
  assert.match(refusals(full.out, report, {}).join(), /must approve/)
  assert.match(refusals(full.out, {...report, install: {ok: false, fingerprint: now}}, {approved: 'tester/sample'}).join(), /install test/)
  assert.match(refusals(full.out, {...report, check: {ok: true, fingerprint: 'old'}}, {approved: 'tester/sample'}).join(), /files changed/)
  const closed = {...report, license: {verdict: 'local-only', localOnly: true, reason: 'No license.'}}
  assert.match(refusals(full.out, closed, {approved: 'tester/sample'}).join(), /permission/)
  assert.deepEqual(refusals(full.out, closed, {approved: 'tester/sample', permission: 'the author agreed by email'}), [])
})

test('the README has the fixed order and the real commands', () => {
  const text = read(full, 'README.md')
  const places = ['# sample', 'Shows every feature.', 'Unofficial conversion of [someone/sample]', '## Installation', 'claude plugin marketplace add tester/sample', 'claude plugin install sample@sample', 'codex plugin add sample@sample', 'agy plugin install https://github.com/tester/sample', 'grok plugin install tester/sample --trust', '`--trust` lets', '## What each agent gets', '| Skills (4) |'].map(part => text.indexOf(part))
  assert.ok(places.every((place, index) => place >= 0 && (index === 0 || place > places[index - 1])), String(places))
  assert.ok(full.plugin.description.length <= 350)
  assert.match(full.plugin.description, /unofficial conversion for Claude Code, Codex, Antigravity and Grok Build/)
})

test('the table is compared with what each agent gets', () => {
  const sample = build()
  fs.writeFileSync(path.join(sample.out, 'mcp_config.json'), '{"mcpServers":{}}')
  assert.match(check(sample.out, {cli: false, plans: sample.plugin.plans}).errors.join('\n'), /Antigravity: the table says that the MCP server local is native/)
})

test('a plugin made only for Cursor reaches every agent', () => {
  const sample = build({'.claude-plugin/plugin.json': null, '.mcp.json': null, 'hooks/hooks.json': '{"version":1,"hooks":{"beforeShellExecution":[{"command":"x"}]}}', '.cursor-plugin/plugin.json': '{"name":"sample"}', 'mcp.json': '{"mcpServers":{"docs":{"type":"http","url":"https://example.com/mcp"}}}', 'rules/cursor.mdc': '---\ndescription: d\nalwaysApply: true\n---\nText\n'})
  assert.deepEqual(check(sample.out, {cli: false, plans: sample.plugin.plans}).errors, [])
  assert.ok(json(sample, '.mcp.json').mcpServers.docs)
  assert.deepEqual(status(sample.plugin, 'Hooks', 'beforeShellExecution'), {claude: 'dropped', codex: 'dropped', antigravity: 'dropped', grok: 'dropped'})
  assert.ok(fs.existsSync(path.join(sample.out, 'rules/cursor.mdc')) && fs.existsSync(path.join(sample.out, 'rules/cursor.md')))
})

test('loose skills and project folders become a plugin without moving skills', () => {
  const files = Object.fromEntries(Object.keys(sampleFiles).filter(file => file !== 'LICENSE').map(file => [file, null]))
  const sample = build({...files, 'writing/edit/SKILL.md': '---\nname: edit\ndescription: d\n---\nText\n', '.claude/commands/go.md': 'Go.\n', '.claude/agents/helper.md': '---\nname: helper\ndescription: d\n---\nHelp.\n'})
  assert.deepEqual(check(sample.out, {cli: false, plans: sample.plugin.plans}).errors, [])
  assert.ok(fs.existsSync(path.join(sample.out, 'writing/edit/SKILL.md')))
  assert.deepEqual(json(sample, '.claude-plugin/plugin.json').skills, ['./writing/edit/'])
  assert.match(read(sample, 'agents/helper.md'), /Help\./)
})

test('this repo is a valid plugin itself', () => {
  const examples = {'agents.md': ['hooks/hooks.json', 'agents/openai.yaml', 'agents/NAME.md'], 'decisions.md': ['references/steps.md', 'scripts/build.sh']}
  const notBundled = Object.entries(examples).flatMap(([file, refs]) => refs.map(ref => ({file: `skills/fourfold/references/${file}`, ref, reason: 'an example in the text'})))
  assert.deepEqual(check(path.resolve(import.meta.dirname, '..'), {cli: false, notBundled}).errors, [])
})

test('the marketplace can have another name than the plugin', () => {
  const sample = build({}, {marketplace: 'sample-market'})
  assert.deepEqual(check(sample.out, {cli: false}).errors, [])
  assert.match(read(sample, 'README.md'), /claude plugin install sample@sample-market/)
})

test('a repo that is one skill works in Codex and Grok through a pointer', () => {
  const files = Object.fromEntries(Object.keys(sampleFiles).filter(file => file !== 'LICENSE').map(file => [file, null]))
  const sample = build({...files, 'SKILL.md': '---\nname: solo\ndescription: One skill\n---\n\nRead [x](references/x.md).\n', 'references/x.md': '# X\n'})
  assert.deepEqual(check(sample.out, {cli: false, plans: sample.plugin.plans}).errors, [])
  assert.deepEqual(json(sample, '.codex-plugin/plugin.json').skills, ['./adapters/skills/main/solo/'])
  assert.deepEqual(json(sample, '.grok-plugin/plugin.json').skills, ['./adapters/skills/main/solo/'])
  assert.deepEqual(json(sample, '.claude-plugin/plugin.json').skills, ['./'])
})

test('names, links and headers are read safely', () => {
  assert.deepEqual(parseUrl('https://github.com/a/b.git'), {owner: 'a', repo: 'b', rest: ''})
  assert.deepEqual(parseUrl('https://github.com/a/b/tree/main/x/y'), {owner: 'a', repo: 'b', rest: 'main/x/y'})
  assert.throws(() => parseUrl('https://example.com/a/b'))
  assert.throws(() => build({'.claude-plugin/plugin.json': '{"name":"Bad_Name"}'}), /not accepted/)
  assert.throws(() => build({'.claude-plugin/plugin.json': '{"name":"sample","skills":["../outside"]}'}), /outside the plugin/)
  const doc = parseDoc('---\nname: x\ndescription: >-\n  two\n  lines\ntools: Read, Bash(a:*, b:*)\nhint: [a] [b]\nmeta:\n  k: "v"\n---\nbody')
  assert.equal(field(doc, 'description'), 'two lines')
  assert.deepEqual(listField(doc, 'tools'), ['Read', 'Bash(a:*, b:*)'])
  assert.deepEqual(repairHeader(doc), ['hint'])
  assert.match(renderDoc(doc), /hint: "\[a\] \[b\]"\nmeta:\n  k: "v"/)
})
