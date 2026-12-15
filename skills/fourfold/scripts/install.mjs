// Installs a plugin in temporary profiles with the real CLIs and compares what each agent found with what it should find.
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {AGENTS, TITLES, field, findCli, isDir, isFile, parseDoc, readJson, readText, runCli, slash} from './lib.mjs'
import {base} from './scan.mjs'
import {expected} from './check.mjs'

const CLIS = {claude: 'claude', codex: 'codex', antigravity: 'agy', grok: 'grok'}

// A home folder of its own. The variables also hide the user's login, so no model can be called.
function profileFor(home) {
  const env = {...process.env}
  for (const key of Object.keys(env)) if (/^(?:CLAUDE|ANTHROPIC|CODEX|OPENAI|GROK|XAI|GEMINI|GOOGLE|ANTIGRAVITY|AGY|CURSOR)/i.test(key)) delete env[key]
  const make = name => { const dir = path.join(home, name); fs.mkdirSync(dir, {recursive: true}); return dir }
  // Git for Windows finds its settings through HOME, and nothing here needs a login.
  return Object.assign(env, {HOME: home, USERPROFILE: home, APPDATA: make('AppData/Roaming'), LOCALAPPDATA: make('AppData/Local'), XDG_CONFIG_HOME: make('.config'), XDG_DATA_HOME: make('.local/share'), XDG_CACHE_HOME: make('.cache'), CLAUDE_CONFIG_DIR: make('.claude'), CODEX_HOME: make('.codex'), GROK_HOME: make('.grok'), GIT_TERMINAL_PROMPT: '0', DISABLE_AUTOUPDATER: '1'})
}

// The places where the CLIs keep the user's real plugin settings.
function realSettings() {
  const home = os.homedir(), hash = createHash('sha256')
  for (const file of ['.claude/plugins/installed_plugins.json', '.claude/plugins/known_marketplaces.json', '.claude/settings.json', '.codex/config.toml', '.grok/config.toml', '.gemini/config/mcp_config.json', '.gemini/config/hooks.json', '.gemini/config/config.json']) hash.update(file).update(isFile(path.join(home, file)) ? fs.readFileSync(path.join(home, file)) : 'none')
  for (const dir of ['.codex/plugins/cache', '.grok/installed-plugins', '.gemini/config/plugins']) hash.update(dir).update(isDir(path.join(home, dir)) ? fs.readdirSync(path.join(home, dir)).sort().join('|') : 'none')
  return hash.digest('hex')
}

// Asks the Codex app server, which lists skills and hooks without a login.
function askCodex(cli, requests, options) {
  return new Promise(resolve => {
    const windows = cli.endsWith('.cmd')
    const child = windows ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${cli}" "app-server""`], {...options, windowsVerbatimArguments: true, windowsHide: true}) : spawn(cli, ['app-server'], options)
    const answers = {}
    let buffer = '', closed = false
    const finish = () => { if (closed) return; closed = true; clearTimeout(timer); child.stdin.end(); setTimeout(() => { child.kill(); resolve(answers) }, 500) }
    const timer = setTimeout(finish, 45000)
    const send = message => child.stdin.write(JSON.stringify(message) + '\n')
    child.on('error', finish)
    child.on('exit', finish)
    child.stdout.on('data', data => {
      buffer += data
      const lines = buffer.split('\n'); buffer = lines.pop()
      for (const line of lines) {
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 0) { send({method: 'initialized'}); requests.forEach(([method, params], index) => send({id: index + 1, method, params})) }
        else if (message.id) { answers[requests[message.id - 1][0]] = message.result ?? {error: message.error}; if (Object.keys(answers).length === requests.length) finish() }
      }
    })
    send({id: 0, method: 'initialize', params: {clientInfo: {name: 'install-test', version: '1.0.0'}}})
  })
}

const parseJson = text => { try { return JSON.parse(text.slice(text.search(/[[{]/))) } catch { return null } }
const nameOf = (root, file) => field(parseDoc(readText(path.join(root, file))), 'name') || base(file).replace(/\.md$/, '')
const difference = (wanted, found) => ({missing: wanted.filter(item => !found.includes(item)), extra: found.filter(item => !wanted.includes(item))})

async function testOne(agent, root, item, remote, folder) {
  const cli = findCli(CLIS[agent])
  if (!cli) return {status: 'not tested', reason: `the ${CLIS[agent]} CLI was not found`}
  const home = path.join(folder, agent), work = path.join(home, 'work')
  fs.mkdirSync(work, {recursive: true})
  const options = {cwd: work, env: profileFor(home)}
  const call = (...args) => runCli(cli, args, {...options, timeout: 180000})
  const version = call('--version').out.trim().split('\n')[0]
  const name = item.manifest.name, local = slash(path.resolve(root)), marketplaceFile = path.join(root, '.claude-plugin/marketplace.json')
  const full = `${name}@${isFile(marketplaceFile) ? readJson(marketplaceFile).name : name}`
  const failures = [], commands = []
  const step = (...args) => {
    commands.push(`${CLIS[agent]} ${args.join(' ')}`)
    const result = call(...args)
    if (!result.ok) failures.push(`"${commands[commands.length - 1]}" failed: ${(result.err + result.out).trim().slice(-600)}`)
    return result
  }
  const compare = (what, wanted, found) => {
    const {missing, extra} = difference(wanted, found)
    const twice = [...new Set(found.filter((item, index) => found.indexOf(item) !== index))]
    if (twice.length) failures.push(`${what} found twice: ${twice.join(', ')}`)
    if (missing.length) failures.push(`${what} not found: ${missing.join(', ')}`)
    if (extra.length) failures.push(`${what} not expected: ${extra.join(', ')}`)
  }
  const skills = item.skills.map(file => nameOf(root, file)), found = {}

  if (agent === 'claude') {
    step('plugin', 'marketplace', 'add', remote ?? local)
    step('plugin', 'install', full)
    const text = call('plugin', 'details', full).out
    const part = label => { const match = text.match(new RegExp(`^\\s*${label} \\((\\d+)\\)[ \\t]*([\\s\\S]*?)(?=^\\s*(?:Skills|Agents|Hooks|MCP servers|LSP servers) \\(|\\n\\s*\\n)`, 'm')); return {count: Number(match?.[1] ?? 0), names: (match?.[2] ?? '').replace(/\(.*?\)/g, '').split(/[\s,]+/).filter(Boolean)} }
    const commands_ = item.commands.map(file => file.replace(/^.*?commands\//, '').replace(/\.md$/, '').replaceAll('/', ':'))
    // The list of Claude Code leaves out commands in subfolders, but its validator names them.
    const nested = commands_.filter(command => command.includes(':'))
    if (nested.length) { const known = call('plugin', 'validate', local).out; compare('commands in subfolders', nested, nested.filter(command => known.includes(`${name}:${command}`))) }
    const wanted = new Set([...skills, ...commands_.filter(command => !command.includes(':'))])
    const events = new Set(item.hookFiles.flatMap(file => Object.keys(readJson(path.join(root, file)).hooks ?? {})))
    for (const [what, label, size] of [['skills and commands', 'Skills', wanted.size], ['subagents', 'Agents', item.agents.length], ['hook events', 'Hooks', events.size], ['MCP servers', 'MCP servers', Object.keys(item.servers).length]]) {
      found[what] = part(label).count
      if (found[what] !== size) failures.push(`${what}: ${found[what]} found, ${size} expected`)
    }
  }
  if (agent === 'codex') {
    step('plugin', 'marketplace', 'add', remote ?? local)
    step('plugin', 'add', full)
    const answers = await askCodex(cli, [['skills/list', {cwds: [work]}], ['hooks/list', {cwds: [work]}]], options)
    const listed = (answers['skills/list']?.data ?? []).flatMap(entry => entry.skills ?? []).map(skill => skill.name).filter(skill => skill.startsWith(name + ':')).map(skill => skill.slice(name.length + 1))
    const hookData = answers['hooks/list']?.data?.[0] ?? {}, hooks = (hookData.hooks ?? []).filter(hook => hook.pluginId === full)
    const wantedHooks = item.hookFiles.flatMap(file => Object.entries(readJson(path.join(root, file)).hooks ?? {}).flatMap(([event, groups]) => groups.flatMap(group => group.hooks.map(() => event.toLowerCase()))))
    compare('skills', skills, listed)
    compare('hook events', [...new Set(wantedHooks)], [...new Set(hooks.map(hook => hook.eventName.toLowerCase()))])
    if (hooks.length !== wantedHooks.length) failures.push(`hooks: ${hooks.length} found, ${wantedHooks.length} expected`)
    for (const problem of [...(hookData.warnings ?? []), ...(hookData.errors ?? [])]) failures.push(`hooks: ${typeof problem === 'string' ? problem : JSON.stringify(problem)}`)
    const servers = (parseJson(call('mcp', 'list', '--json').out) ?? []).map(server => server.name)
    compare('MCP servers', Object.keys(item.servers), servers)
    Object.assign(found, {skills: listed.length, hooks: hooks.length, 'MCP servers': servers.length})
  }
  if (agent === 'antigravity') {
    step('plugin', 'install', remote ? `https://github.com/${remote}` : local)
    const entry = (parseJson(call('plugin', 'list', '--json').out) ?? []).find(plugin => plugin.name === name)
    if (!entry) failures.push('the plugin is not in the list of installed plugins')
    compare('skills', skills, entry?.skills ?? [])
    compare('subagents', item.agents.map(file => nameOf(root, file)), entry?.agents ?? [])
    compare('rules', item.rules.map(base), (entry?.rules ?? []).filter(rule => rule.endsWith('.md')))
    compare('MCP servers', Object.keys(item.servers), entry?.mcpServers ?? [])
    compare('hook groups', item.hookFiles.flatMap(file => Object.keys(readJson(path.join(root, file)))), entry?.hooks ?? [])
    Object.assign(found, {skills: entry?.skills?.length ?? 0, subagents: entry?.agents?.length ?? 0, rules: entry?.rules?.length ?? 0, hooks: entry?.hooks?.length ?? 0, 'MCP servers': entry?.mcpServers?.length ?? 0})
  }
  if (agent === 'grok') {
    step('plugin', 'install', remote ?? local, '--trust')
    const data = parseJson(call('inspect', '--json').out) ?? {}
    const own = list => (list ?? []).filter(entry => (entry.source?.plugin_name ?? entry.plugin_name) === name)
    const commands_ = item.commands.map(file => file.replace(/^.*?commands\//, '').replace(/\.md$/, '').replaceAll('/', ':'))
    const listed = own(data.skills).map(skill => skill.name)
    compare('skills and commands', [...new Set([...skills, ...commands_])], listed)
    compare('subagents', item.agents.map(file => `${name}:${nameOf(root, file)}`), own(data.agents).map(entry => entry.name))
    compare('MCP servers', Object.keys(item.servers), own(data.mcpServers).map(entry => entry.name))
    const hooks = own(data.hooks).length, wanted = item.hookFiles.length
    if (hooks !== wanted) failures.push(`hook files: ${hooks} found, ${wanted} expected`)
    Object.assign(found, {'skills and commands': listed.length, subagents: own(data.agents).length, 'hook files': hooks, 'MCP servers': own(data.mcpServers).length})
  }
  return {status: failures.length ? 'failed' : 'passed', version, commands, found, failures}
}

export async function testInstall(root, {remote = null, agents = AGENTS, keep = false} = {}) {
  const before = realSettings(), {agents: items} = expected(root)
  const folder = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ff-'))
  const results = {}
  try {
    for (const agent of agents) results[agent] = items[agent] ? await testOne(agent, root, items[agent], remote, folder) : {status: 'failed', failures: ['the manifest is missing']}
  } finally {
    if (!keep) try { fs.rmSync(folder, {recursive: true, force: true, maxRetries: 5, retryDelay: 300}) } catch { console.error(`Could not remove ${folder}. Remove it by hand.`) }
  }
  const untouched = realSettings() === before
  return {ok: Object.values(results).every(result => result.status === 'passed'), tested: Object.keys(results).filter(agent => results[agent].status !== 'not tested').map(agent => TITLES[agent]), source: remote ? `https://github.com/${remote}` : 'local folder', realProfilesUnchanged: untouched, results}
}
