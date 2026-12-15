// Builds one plugin folder that installs in all four agents.
import fs from 'node:fs'
import path from 'node:path'
import {AGENTS, Stop, TITLES, inside, isFile, readText, toJson, writeFile} from './lib.mjs'
import {base, parent, scan, under} from './scan.mjs'
import {planHooks, planServers} from './events.mjs'
import {reviewLicenses} from './license.mjs'
import {buildAgents, buildCommands, buildHooks, buildRest, buildRules, buildServers, buildSkills, buildStyles} from './features.mjs'
import {addNotes} from './notes.mjs'
import {writeReadme} from './readme.mjs'

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
// Build services must not start running in the new repo. A root plugin.json would override the Codex manifest.
const LEFT_OUT = /^(?:\.github|\.gitlab|\.circleci|\.husky|\.devcontainer|\.vscode|\.idea|\.plugin)\/|^(?:\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|\.gitmodules|plugin\.json)$/

// The output folder, with a record of every file that was changed, added or moved.
function outputTree(out, plugin) {
  const tree = {
    has: file => isFile(path.join(out, file)),
    read: file => readText(path.join(out, file)),
    change(file, text, reason) {
      writeFile(out, file, text)
      plugin.changed.set(file, [...new Set([...(plugin.changed.get(file) ?? []), reason])])
    },
    make(file, text, reason) {
      if (tree.has(file) && !plugin.made.has(file)) return tree.change(file, text, reason)
      writeFile(out, file, text)
      plugin.made.set(file, reason)
    },
    move(from, to) {
      if (tree.has(to)) throw new Stop(`Cannot move ${from} to ${to}, because that file exists.`, 1)
      fs.mkdirSync(path.dirname(path.join(out, to)), {recursive: true})
      fs.renameSync(path.join(out, from), path.join(out, to))
      plugin.moves.set(from, to)
    },
  }
  return tree
}

function repoFiles(root, dir = '') {
  return fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(entry => {
    const file = dir ? `${dir}/${entry.name}` : entry.name
    if (['.git', 'node_modules'].includes(entry.name)) return []
    return entry.isDirectory() ? repoFiles(root, file) : entry.isFile() ? [file] : []
  })
}

export function inspect({repoDir, sub = '', origin, decisions = {}}) {
  const source = scan(path.join(repoDir, sub), {skipSkills: decisions.skipSkills, repo: origin.repo})
  const license = reviewLicenses(repoFiles(repoDir), file => readText(path.join(repoDir, file)), sub, source.skills)
  return {source, license}
}

export function convert({repoDir, sub = '', origin, out, decisions = {}, date}) {
  const {source, license} = inspect({repoDir, sub, origin, decisions})
  const name = decisions.name ?? source.manifest.name ?? (sub ? base(sub) : origin.repo)
  if (!NAME.test(name)) throw new Stop(`The plugin name "${name}" is not accepted by all four agents. They need lowercase letters, digits and single hyphens. Ask the user for a name.`)
  const marketplace = decisions.marketplace ?? name
  if (!NAME.test(marketplace)) throw new Stop(`The marketplace name "${marketplace}" is not valid.`, 1)
  if (!['skills', 'commands', 'agents', 'rules', 'styles'].some(kind => source[kind].length) && !Object.keys(source.hooks).length && !Object.keys(source.servers).length) throw new Stop('The source holds nothing that a plugin can use.')
  if (fs.existsSync(out)) throw new Stop(`${out} already exists. Remove it or choose another folder.`, 1)

  const plugin = {name, date, origin, sub, source, license, decisions, problems: [...source.problems], notes: [...source.notes], changed: new Map(), made: new Map(), moves: new Map(), removed: [], plans: []}
  const tree = outputTree(out, plugin)
  fs.mkdirSync(out, {recursive: true})
  for (const file of source.files) {
    if (LEFT_OUT.test(file)) { plugin.removed.push(file); continue }
    fs.mkdirSync(path.dirname(path.join(out, file)), {recursive: true})
    fs.copyFileSync(path.join(source.root, file), path.join(out, file))
  }
  applyEdits(decisions.edits ?? [], tree)
  moveFiles(source, tree, plugin)

  const hookPlan = planHooks(source, decisions.items)
  plugin.problems.push(...hookPlan.problems)
  const context = {
    plugin, source, tree, name, marketplace, out, hooks: hookPlan.entries, servers: planServers(source, decisions.items),
    skillDirs: Object.fromEntries(AGENTS.map(agent => [agent, []])), extraHooks: {claude: {}, codex: {}},
  }
  for (const build of [buildSkills, buildAgents, buildCommands, buildRules, buildStyles, buildHooks, buildServers, buildRest]) build(context)

  // License texts that sit above the plugin folder.
  if (sub) for (const file of [...license.texts, ...license.notices]) {
    if (!under(file, sub) && under(sub, parent(file)) && !tree.has(base(file))) tree.make(base(file), readText(path.join(repoDir, file)), 'license text of the source repo')
  }
  // Some licenses ask for a notice in every changed file. Formats without comments are covered by CHANGES.md.
  for (const file of plugin.changed.keys()) {
    const text = tree.has(file) ? tree.read(file) : ''
    if (/\.mdc?$/.test(file) && !text.includes('Changed by the Fourfold conversion')) writeFile(out, file, addNotes(text, [], date))
    if (/\.ya?ml$/.test(file) && !text.includes('Changed by the Fourfold conversion')) writeFile(out, file, `# Changed by the Fourfold conversion on ${date}. See CHANGES.md.\n${text}`)
  }
  writeManifests(context)
  plugin.codeRunners = codeRunners(context)
  tree.make('SOURCE.json', toJson({repository: `https://github.com/${origin.owner}/${origin.repo}`, folder: sub || undefined, commit: origin.commit, converted: date}), 'where this plugin comes from')
  writeReadme(context)
  writeChanges(context)
  return plugin
}

function applyEdits(edits, tree) {
  for (const edit of edits) {
    if (!edit.reason) throw new Stop(`The edit of ${edit.file} needs a reason.`, 1)
    const file = inside(edit.file)
    if (edit.content !== undefined) { tree.change(file, edit.content, edit.reason); continue }
    const text = tree.read(file)
    if (!edit.find || !text.includes(edit.find)) throw new Stop(`The edit of ${file} does not match its text.`, 1)
    tree.change(file, text.replaceAll(edit.find, () => edit.replace ?? ''), edit.reason)
  }
}

// Antigravity reads subagents and rules from one fixed folder each. Everything else keeps its path.
function moveFiles(source, tree, plugin) {
  if (tree.has('README.md')) tree.move('README.md', 'UPSTREAM_README.md')
  for (const agent of source.agents) if (!agent.adapter && agent.file !== agent.shared) tree.move(agent.file, agent.shared)
  for (const rule of source.rules) {
    rule.shared = /^rules\/[^/]+\.md$/.test(rule.file) ? rule.file : `rules/${rule.name}.md`
    if (rule.shared === rule.file) continue
    // The desktop app of Grok Build needs the .mdc file, so a plugin made for it keeps both.
    if (source.manifests.cursor && rule.file.endsWith('.mdc')) rule.copy = true
    else tree.move(rule.file, rule.shared)
  }
  const {moves, origin, sub} = plugin, removed = new Set(plugin.removed)
  for (const original of source.files) {
    const file = moves.get(original) ?? original
    if (!/\.mdc?$/.test(file) || !tree.has(file)) continue
    const text = tree.read(file), oldDir = parent(original), newDir = parent(file)
    let next = text.replace(/(\]\(\s*<?)([^)\s>#]+)/g, (whole, start, link) => {
      if (/^[a-z][\w+.-]*:|^[/#$]/i.test(link)) return whole
      const target = path.posix.normalize(path.posix.join(oldDir, link)).replace(/\/$/, '')
      // Files that were left out stay reachable in the source repo.
      if (removed.has(target) || (!source.files.includes(target) && plugin.removed.some(item => item.startsWith(target + '/')))) return `${start}https://github.com/${origin.owner}/${origin.repo}/blob/${origin.commit}/${sub ? sub + '/' : ''}${target}`
      if (!moves.has(target) && (oldDir === newDir || !source.files.includes(target))) return whole
      return start + path.posix.relative(newDir || '.', moves.get(target) ?? target)
    })
    for (const [from, to] of moves) {
      if (from === 'README.md') continue
      next = next.replace(new RegExp(`(?<![\\w./-])(\\$\\{CLAUDE_PLUGIN_ROOT\\}/)?${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`, 'g'), (_, start = '') => start + to)
    }
    if (next !== text) tree.change(file, next, 'links to files that moved or were left out')
  }
}

function writeManifests(context) {
  const {source, tree, plugin, name, marketplace, skillDirs, hooks, servers} = context, {origin, decisions} = plugin
  const first = source.manifest
  const author = typeof first.author === 'string' ? {name: first.author} : first.author?.name ? first.author : {name: origin.author ?? origin.owner}
  const meta = {name, version: /^\d+\.\d+\.\d+/.test(first.version ?? '') ? first.version : '1.0.0', description: first.description || decisions.summary || `Skills from ${origin.owner}/${origin.repo}.`, author}
  for (const key of ['homepage', 'license', 'keywords']) if (first[key]) meta[key] = first[key]
  if (!meta.license && plugin.license.verdict === 'open') meta.license = plugin.license.items[0].id
  meta.repository = `https://github.com/${origin.owner}/${origin.repo}`
  context.meta = meta
  context.summary = decisions.summary ?? meta.description
  context.displayName = first.displayName ?? source.manifests.codex?.interface?.displayName ?? name

  const dirs = agent => [...new Set(skillDirs[agent])].map(dir => dir ? `./${dir}/` : './')
  const extra = agent => dirs(agent).filter(dir => dir !== './skills/')
  const commands = source.commandDirs.length && source.commandDirs[0] !== 'commands' ? source.commandDirs.map(dir => `./${dir}/`) : null

  const claude = {...source.manifests.claude, ...meta}
  for (const key of ['skills', 'agents', 'hooks', 'rules']) delete claude[key]
  if (extra('claude').length) claude.skills = extra('claude')
  if (source.agents.length) claude.agents = source.agents.map(agent => `./.claude-plugin/agents/${base(agent.shared)}`)
  if (commands && !claude.commands) claude.commands = commands
  if (tree.has('adapters/claude/hooks.json')) claude.hooks = './adapters/claude/hooks.json'
  tree.make('.claude-plugin/plugin.json', toJson(claude), 'the Claude Code manifest')
  tree.make('.claude-plugin/marketplace.json', toJson({name: marketplace, description: `Installs the ${name} plugin.`, owner: {name: origin.publisher ?? origin.owner}, plugins: [{name, source: './', description: meta.description}]}), 'the Claude Code marketplace entry')

  const codex = {...meta}
  if (source.manifests.codex?.interface) codex.interface = source.manifests.codex.interface
  if (dirs('codex').length) codex.skills = dirs('codex')
  // Without this, Codex turns some command files into extra skills named source-command-NAME.
  if (source.commands.length) codex.commands = []
  if (tree.has('adapters/codex/hooks.json')) codex.hooks = './adapters/codex/hooks.json'
  if (servers.length) codex.mcpServers = './adapters/codex/mcp.json'
  tree.make('.codex-plugin/plugin.json', toJson(codex), 'the Codex manifest')
  tree.make('.agents/plugins/marketplace.json', toJson({name: marketplace, interface: {displayName: context.displayName}, plugins: [{name, source: './', policy: {installation: 'AVAILABLE', authentication: 'ON_INSTALL'}, category: 'Developer Tools'}]}), 'the Codex marketplace entry')

  // Antigravity rejects keys it does not know.
  const antigravity = {$schema: 'https://antigravity.google/schemas/v1/plugin.json', ...meta, author: Object.fromEntries(['name', 'email', 'url'].filter(key => author[key]).map(key => [key, author[key]]))}
  if (context.displayName !== name) antigravity.displayName = context.displayName
  for (const key of ['logo', 'suggestedPrompts']) if (source.manifests.antigravity?.[key]) antigravity[key] = source.manifests.antigravity[key]
  if (extra('antigravity').length) antigravity.skills = extra('antigravity')
  tree.make('.antigravity-plugin/plugin.json', toJson(antigravity), 'the Antigravity manifest')

  const grok = {...meta}
  if (dirs('grok').length) grok.skills = dirs('grok')
  if (source.agents.length) grok.agents = './.claude-plugin/agents/'
  if (commands) grok.commands = commands
  if (hooks.length) grok.hooks = './adapters/grok/hooks.json'
  if (context.grokServers) grok.mcpServers = './adapters/grok/mcp.json'
  tree.make('.grok-plugin/plugin.json', toJson(grok), 'the Grok Build manifest')
  if (!source.manifests.cursor) tree.make('.cursor-plugin/plugin.json', toJson(meta), 'a manifest for the Grok Build desktop app, which was not tested')
}

// Everything in the plugin that can run code on the user's machine.
function codeRunners({source, tree, hooks, servers, extraHooks}) {
  const agentsWith = plan => AGENTS.filter(agent => plan[agent].status !== 'dropped').map(agent => TITLES[agent])
  const started = [...hooks.map(entry => entry.hook.command ?? ''), ...servers.map(({server}) => JSON.stringify(server))].join('\n')
  const instructions = [started, ...source.files.filter(file => /\.md$/.test(file) && (source.skills.some(skill => skill.dir && file.startsWith(skill.dir + '/')) || /^(?:agents|commands|resources|references)\//.test(file))).map(source.read), ...source.skills.map(skill => skill.text), ...source.agents.map(agent => agent.text), ...source.commands.map(command => command.text)].join('\n')
  const scripts = source.scripts.filter(file => !LEFT_OUT.test(file))
  const used = scripts.filter(file => hooks.some(entry => entry.scripts.includes(file)) || source.skills.some(skill => skill.dir && file.startsWith(skill.dir + '/')) || instructions.includes(base(file)))
  const texts = [...source.skills.map(skill => [skill.file, skill.text]), ...source.commands.map(command => [command.file, command.text])]
  return {
    added: [
      ...(tree.has('adapters/run/load-rules.mjs') ? [{runs: extraHooks.claude.SessionStart[0].hooks[0].command, why: 'loads the always-on rules at startup', agents: ['Claude Code', 'Codex']}] : []),
      ...(tree.has('adapters/run/hook-bridge.mjs') ? [{runs: 'node adapters/run/hook-bridge.mjs', why: "translates the plugin's own hooks", agents: ['codex', 'antigravity', 'grok'].filter(agent => hooks.some(entry => entry.plan[agent].bridge && entry.plan[agent].status !== 'dropped')).map(agent => TITLES[agent])}] : []),
    ],
    hooks: hooks.map(entry => ({event: entry.event, matcher: entry.matcher ?? null, runs: entry.hook.command ?? entry.hook.url ?? entry.hook.prompt ?? entry.hook.type, scripts: entry.scripts, agents: agentsWith(entry.plan)})),
    servers: servers.map(({name, server, plan}) => ({name, runs: server.url ?? server.bundle ?? [server.command, ...(server.args ?? [])].join(' '), remote: Boolean(server.url), agents: agentsWith(plan)})),
    scripts: used,
    otherScripts: scripts.filter(file => !used.includes(file)),
    embedded: texts.flatMap(([file, text]) => [...text.matchAll(/!`([^`]+)`/g)].map(match => ({file, runs: match[1]}))),
  }
}

function writeChanges({plugin, tree}) {
  const lines = ['# Changes', '', `This plugin was converted from https://github.com/${plugin.origin.owner}/${plugin.origin.repo} at commit ${plugin.origin.commit} on ${plugin.date}. Files that are not listed here are unchanged.`, '']
  const section = (title, rows) => { if (rows.length) lines.push(`## ${title}`, '', ...rows, '') }
  section('Changed files', [...plugin.changed].map(([file, reasons]) => `- \`${file}\`: ${reasons.join('; ')}`))
  section('Moved files', [...plugin.moves].map(([from, to]) => `- \`${from}\` is now \`${to}\``))
  section('Added files', [...plugin.made].map(([file, reason]) => `- \`${file}\`: ${reason}`))
  section('Left out', plugin.removed.map(file => `- \`${file}\``))
  tree.make('CHANGES.md', lines.join('\n').trimEnd() + '\n', 'this list')
}
