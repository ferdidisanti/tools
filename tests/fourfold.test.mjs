import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {after, before, test} from 'node:test'
import {check, expected} from '../skills/fourfold/scripts/check.mjs'
import {convert} from '../skills/fourfold/scripts/convert.mjs'
import {parseUrl} from '../skills/fourfold/scripts/fetch.mjs'
import {field, listField, parseDoc, repairHeader, renderDoc} from '../skills/fourfold/scripts/lib.mjs'
import {classify} from '../skills/fourfold/scripts/license.mjs'
import {fingerprint, refusals} from '../skills/fourfold/scripts/publish.mjs'
import {pluginFolders} from '../skills/fourfold/scripts/scan.mjs'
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
  const result = check(full.out, {licenses: ['LICENSE'], plans: full.plugin.plans})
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
  assert.match(read(full, 'skills/needs-server/SKILL.md'), /> - Codex: do not run this skill: it needs the MCP server old.*stop/)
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
  assert.match(adapter, /Check the work\./)
})

test('Claude Code and Grok Build get the full text of a subagent, with links that work', () => {
  const sample = build({'agents/checker.md': '---\nname: checker\ndescription: d\ntools: Bash\n---\n\nCheck the work. See [the page](../templates/page.md).\n'})
  assert.match(read(sample, '.claude-plugin/agents/checker.md'), /Check the work\. See \[the page\]\(\.\.\/\.\.\/templates\/page\.md\)/)
  assert.deepEqual(check(sample.out).errors, [])
  fs.appendFileSync(path.join(sample.out, 'agents/checker.md'), 'More.\n')
  assert.match(check(sample.out).errors.join(), /different instructions/)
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
  assert.match(read(sample, 'adapters/notes/near.md'), /Antigravity: subagents run in the background/)
  assert.deepEqual(check(sample.out).errors, [])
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
  const file = 'skills/plain/SKILL.md', result = check(sample.out)
  assert.match(result.errors.join('\n'), /missing\.md/)
  assert.ok(!result.errors.join().includes('src/app.ts'))
  // The source never had this file, so it can be an example. Somebody has to look, but the plugin is as good as its source.
  assert.deepEqual(result.examples, [{file, refs: ['references/gone.md']}])
  // The conversion lost this one.
  assert.match(check(sample.out, {gone: ['skills/plain/references/gone.md']}).errors.join('\n'), /references\/gone\.md/)
  const explained = [{file, ref: 'references/gone.md', reason: 'example'}, {file, ref: 'missing.md', reason: 'example'}]
  assert.deepEqual([check(sample.out, {notBundled: explained}).ok, check(sample.out, {notBundled: explained}).examples], [true, []])
  assert.equal(check(sample.out, {notBundled: [{file, ref: '*', reason: 'examples'}]}).ok, true)
})

test('a missing hook script and a missing server script are failures', () => {
  const sample = build()
  fs.rmSync(path.join(sample.out, 'hooks/guard.mjs')); fs.rmSync(path.join(sample.out, 'scripts/deploy.mjs'))
  const errors = check(sample.out).errors.join('\n')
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
  assert.equal(build({'skills/plain/LICENSE.txt': sampleFiles.LICENSE.replace(/The above[^\n]*\n/, '')}).plugin.license.verdict, 'open')
  assert.equal(build({'skills/plain/LICENSE.txt': 'Mozilla Public License 2.0'}).plugin.license.verdict, 'review')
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
  const places = ['# Sample', 'Shows every feature.', 'Unofficial conversion of [someone/sample]', '## Installation', 'claude plugin marketplace add tester/sample', 'claude plugin install sample@sample', 'codex plugin add sample@sample', 'agy plugin install https://github.com/tester/sample', 'grok plugin install tester/sample --trust', '`--trust` lets', '## What each agent gets', '| Skills (4) |'].map(part => text.indexOf(part))
  assert.ok(places.every((place, index) => place >= 0 && (index === 0 || place > places[index - 1])), String(places))
  assert.ok(full.plugin.description.length <= 350)
  assert.match(full.plugin.description, /unofficial conversion for Claude Code, Codex, Antigravity and Grok Build/)
})

test('the table is compared with what each agent gets', () => {
  const sample = build()
  fs.writeFileSync(path.join(sample.out, 'mcp_config.json'), '{"mcpServers":{}}')
  assert.match(check(sample.out, {plans: sample.plugin.plans}).errors.join('\n'), /Antigravity: the table says that the MCP server local is native/)
})

test('a plugin made only for Cursor reaches every agent', () => {
  const sample = build({'.claude-plugin/plugin.json': null, '.mcp.json': null, 'hooks/hooks.json': '{"version":1,"hooks":{"beforeShellExecution":[{"command":"x"}]}}', '.cursor-plugin/plugin.json': '{"name":"sample"}', 'mcp.json': '{"mcpServers":{"docs":{"type":"http","url":"https://example.com/mcp"}}}', 'rules/cursor.mdc': '---\ndescription: d\nalwaysApply: true\n---\nText\n'})
  assert.deepEqual(check(sample.out, {plans: sample.plugin.plans}).errors, [])
  assert.ok(json(sample, '.mcp.json').mcpServers.docs)
  assert.deepEqual(status(sample.plugin, 'Hooks', 'beforeShellExecution'), {claude: 'dropped', codex: 'dropped', antigravity: 'dropped', grok: 'dropped'})
  assert.ok(fs.existsSync(path.join(sample.out, 'rules/cursor.mdc')) && fs.existsSync(path.join(sample.out, 'rules/cursor.md')))
})

test('loose skills and project folders become a plugin without moving skills', () => {
  const files = Object.fromEntries(Object.keys(sampleFiles).filter(file => file !== 'LICENSE').map(file => [file, null]))
  const sample = build({...files, 'writing/edit/SKILL.md': '---\nname: edit\ndescription: d\n---\nText\n', '.claude/commands/go.md': 'Go.\n', '.claude/agents/helper.md': '---\nname: helper\ndescription: d\n---\nHelp.\n'})
  assert.deepEqual(check(sample.out, {plans: sample.plugin.plans}).errors, [])
  assert.ok(fs.existsSync(path.join(sample.out, 'writing/edit/SKILL.md')))
  assert.deepEqual(json(sample, '.claude-plugin/plugin.json').skills, ['./writing/edit/'])
  assert.match(read(sample, 'agents/helper.md'), /Help\./)
})

test('this repo is a valid plugin itself', () => {
  const examples = {'agents.md': ['hooks/hooks.json', 'agents/openai.yaml', 'agents/NAME.md'], 'decisions.md': ['references/steps.md', 'scripts/build.sh']}
  const notBundled = Object.entries(examples).flatMap(([file, refs]) => refs.map(ref => ({file: `skills/fourfold/references/${file}`, ref, reason: 'an example in the text'})))
  assert.deepEqual(check(path.resolve(import.meta.dirname, '..'), {notBundled}).errors, [])
})

test('the marketplace can have another name than the plugin', () => {
  const sample = build({}, {marketplace: 'sample-market'})
  assert.deepEqual(check(sample.out).errors, [])
  assert.match(read(sample, 'README.md'), /claude plugin install sample@sample-market/)
})

const nothing = Object.fromEntries(Object.keys(sampleFiles).filter(file => file !== 'LICENSE').map(file => [file, null]))
test('a repo that is one skill gets the folder that every agent searches', () => {
  const solo = {...nothing, 'SKILL.md': '---\nname: solo\ndescription: One skill\n---\n\nRead [x](references/x.md) and [the readme](README.md).\n', 'references/x.md': '# X\n', 'README.md': '# Solo\n'}
  const sample = build(solo)
  assert.deepEqual(check(sample.out, {plans: sample.plugin.plans}).errors, [])
  assert.ok(fs.existsSync(path.join(sample.out, 'skills/solo/references/x.md')) && fs.existsSync(path.join(sample.out, 'LICENSE')))
  assert.match(read(sample, 'skills/solo/SKILL.md'), /\]\(\.\.\/\.\.\/UPSTREAM_README\.md\)/)
  assert.equal(json(sample, '.claude-plugin/plugin.json').skills, undefined)
  assert.equal(sample.plugin.plans.every(({plan}) => Object.values(plan).every(value => value.status === 'native')), true)
  // Beside other parts the skill stays, and Codex and Grok get a small skill that points to it.
  const mixed = build({...solo, 'commands/go.md': 'Go.\n'})
  assert.deepEqual(check(mixed.out, {plans: mixed.plugin.plans}).errors, [])
  assert.deepEqual(json(mixed, '.grok-plugin/plugin.json').skills, ['./adapters/grok/skills/'])
  assert.deepEqual(json(mixed, '.claude-plugin/plugin.json').skills, ['./'])
})

test('commands, rules and styles are written out for the agent that reads them', () => {
  const sample = build({'commands/status.md': '---\ndescription: d\n---\n\nState: !`git status`\n\nPlan with TodoWrite, then read [the page](../templates/page.md) for $ARGUMENTS.\n'})
  const text = agent => read(sample, `adapters/${agent}/skills/status/SKILL.md`)
  assert.match(text('codex'), /State: `git status` \(run this first[\s\S]*Plan with update_plan, then read \[the page\]\(\.\.\/\.\.\/\.\.\/\.\.\/templates\/page\.md\)/)
  assert.match(text('antigravity'), /`TodoWrite` is a task list/)
  assert.ok(!text('codex').includes('Antigravity'))
  assert.ok(!fs.existsSync(path.join(sample.out, 'adapters/grok/skills/status')))
  assert.match(read(sample, 'adapters/codex/skills/rule-tests/SKILL.md'), /Name tests well\./)
  assert.match(read(sample, 'adapters/grok/skills/style-terse/SKILL.md'), /disable-model-invocation: true[\s\S]*Use few words\./)
  assert.match(read(sample, 'adapters/grok/skills/sample-rules/SKILL.md'), /Be brief\./)
  assert.deepEqual(check(sample.out, {plans: sample.plugin.plans}).errors, [])
})

test('Codex and Grok get no extra skills from deeper folders', () => {
  const skill = name => `---\nname: ${name}\ndescription: d\n---\nText\n`
  const sample = build({'skills/plain/SKILL.md': skill('plain'), 'skills/i18n/plain-de/SKILL.md': skill('plain-de')})
  for (const agent of ['codex', 'grok']) assert.ok(json(sample, `.${agent}-plugin/plugin.json`).skills.includes('./skills/plain/') && !json(sample, `.${agent}-plugin/plugin.json`).skills.includes('./skills/'))
  assert.deepEqual(check(sample.out, {plans: sample.plugin.plans}).errors, [])
  const {agents} = expected(sample.out)
  for (const agent of ['claude', 'codex', 'antigravity', 'grok']) assert.ok(!agents[agent].skills.some(file => file.includes('i18n')), agent)
})

test('a marketplace entry describes its plugin and may share a folder', () => {
  const skill = name => `---\nname: ${name}\ndescription: d\n---\nText\n`
  const market = {name: 'm', metadata: {pluginRoot: './sets'}, plugins: [
    {name: 'docs', source: './', strict: false, description: 'Documents', skills: ['./skills/pdf']}, {name: 'art', source: './', strict: false, skills: ['./skills/draw']},
    {name: 'own', source: {source: 'github', repo: 'Someone/Sample', path: 'extra'}}, {name: 'other', source: {source: 'url', url: 'https://github.com/x/y.git'}}, {name: 'short', source: 'tools'},
  ]}
  const sample = writeSample({...nothing, 'skills/pdf/SKILL.md': skill('pdf'), 'skills/draw/SKILL.md': skill('draw'), '.claude-plugin/marketplace.json': JSON.stringify(market)})
  made.push(sample.dir)
  const found = pluginFolders(sample.source, origin)
  assert.deepEqual(found.map(item => item.folder), ['', '', 'extra', null, 'sets/tools'])
  assert.equal(found[3].elsewhere, 'https://github.com/x/y')
  const plugin = convert({repoDir: sample.source, origin, out: sample.out, date: '2026-01-01', entry: found[0].entry, shared: true})
  assert.deepEqual([plugin.name, plugin.source.skills.map(item => item.name)], ['docs', ['pdf']])
  assert.ok(!fs.existsSync(path.join(sample.out, 'skills/draw')))
  assert.equal(json(sample, '.codex-plugin/plugin.json').description, 'Documents')
  assert.deepEqual(check(sample.out, {plans: plugin.plans}).errors, [])
})

test('folders for other tools stay out unless the plugin uses them', () => {
  const sample = build({'.cursor/skills/x/run.sh': 'x\n', '.kiro/a.md': 'x\n', 'tests/a.test.js': 'x\n', 'hooks/start.mjs': 'import "../.kiro/a.md"\n'})
  assert.deepEqual(['.cursor', '.kiro', 'tests'].map(dir => fs.existsSync(path.join(sample.out, dir))), [false, true, false])
  assert.match(read(sample, 'CHANGES.md'), /Left out[\s\S]*`\.cursor\//)
})

test('Codex gets one spelling of the website, and Grok a server list it can read', () => {
  const sample = build({'.codex-plugin/plugin.json': JSON.stringify({name: 'sample', interface: {websiteUrl: 'https://a.example', logo: './LICENSE'}}), '.mcp.json': JSON.stringify({docs: {type: 'http', url: 'https://example.com/mcp'}})})
  const {interface: shown} = json(sample, '.codex-plugin/plugin.json')
  assert.deepEqual([shown.websiteURL, shown.websiteUrl, shown.logo], ['https://a.example', undefined, './LICENSE'])
  assert.ok(json(sample, 'adapters/grok/mcp.json').mcpServers.docs)
  assert.equal(json(sample, '.grok-plugin/plugin.json').mcpServers, './adapters/grok/mcp.json')
})

test('names, links and headers are read safely', () => {
  assert.deepEqual(parseUrl('https://github.com/a/b.git'), {owner: 'a', repo: 'b', rest: ''})
  assert.deepEqual(parseUrl('https://github.com/a/b/tree/main/x/y'), {owner: 'a', repo: 'b', rest: 'main/x/y'})
  assert.throws(() => parseUrl('https://example.com/a/b'))
  assert.throws(() => build({'.claude-plugin/plugin.json': '{"name":"Bad_Name"}'}), /not accepted/)
  assert.throws(() => build({'.claude-plugin/plugin.json': '{"name":"claude-notes"}'}), /reserves the plugin name[\s\S]*"notes"/)
  assert.equal(build({'.claude-plugin/plugin.json': '{"name":"claude-notes"}'}, {name: 'notes'}).plugin.name, 'notes')
  const market = build({'.claude-plugin/plugin.json': '{"name":"agent-skills"}'})
  assert.equal(json(market, '.claude-plugin/marketplace.json').name, 'agent-skills-plugin')
  assert.throws(() => build({'.claude-plugin/plugin.json': '{"name":"sample","skills":["../outside"]}'}), /outside the plugin/)
  const doc = parseDoc('---\nname: x\ndescription: >-\n  two\n  lines\ntools: Read, Bash(a:*, b:*)\nhint: [a] [b]\nmeta:\n  k: "v"\n---\nbody')
  assert.equal(field(doc, 'description'), 'two lines')
  assert.deepEqual(listField(doc, 'tools'), ['Read', 'Bash(a:*, b:*)'])
  assert.deepEqual(repairHeader(doc), ['hint'])
  assert.match(renderDoc(doc), /hint: "\[a\] \[b\]"\nmeta:\n  k: "v"/)
})

test('Antigravity gets the logo and prompts of the source, and a hooks file for another tool does not count as its own', () => {
  const sample = build({'.codex-plugin/plugin.json': JSON.stringify({name: 'sample', interface: {logo: './.codex-plugin/logo.svg', defaultPrompt: ['one', 'two', 'three', 'four']}}), '.codex-plugin/logo.svg': '<svg/>', 'hooks.json': '{"SessionStart":[{"command":"x"}]}'})
  const manifest = json(sample, '.antigravity-plugin/plugin.json')
  assert.deepEqual([manifest.logo, manifest.suggestedPrompts, read(sample, 'assets/logo.svg')], ['assets/logo.svg', ['one', 'two', 'three'], '<svg/>'])
  assert.ok(json(sample, 'hooks.json').sample.PreToolUse)
  const own = build({'hooks.json': '{"guard":{"Stop":[{"command":"x"}]}}'})
  assert.deepEqual([json(own, 'hooks.json'), status(own.plugin, 'Hooks', 'SessionStart').antigravity], [{guard: {Stop: [{command: 'x'}]}}, 'dropped'])
})
