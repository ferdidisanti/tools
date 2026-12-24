// Builds one plugin folder that installs in all four agents.
import fs from 'node:fs'
import path from 'node:path'
import {AGENTS, Stop, TITLES, field, inside, isDir, isFile, parseDoc, readText, toJson, writeFile} from './lib.mjs'
import {TEXT, base, parent, scan, under} from './scan.mjs'
import {planHooks, planServers} from './events.mjs'
import {reviewLicenses} from './license.mjs'
import {buildAgents, buildCommands, buildHooks, buildRest, buildRules, buildServers, buildSkills, buildStyles} from './features.mjs'
import {addNotes} from './notes.mjs'
import {writeReadme} from './readme.mjs'

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
// Names that the validator of Claude Code refuses for a plugin of another author.
const RESERVED = /^(?:claude|anthropics?|cc-plugin)-|^(?:claude|anthropics?)$|official-(?:claude|anthropic)|(?:claude|anthropic)-official/
export function nameProblem(name) {
  if (!NAME.test(name)) return `The plugin name "${name}" is not accepted by all four agents. They need lowercase letters, digits and single hyphens. Ask the user for a name, and pass it with --name.`
  if (RESERVED.test(name)) return `Claude Code reserves the plugin name "${name}" for Anthropic. Ask the user for another name, for example "${name.replace(/\b(?:claude(?:-code)?|anthropics?|cc-plugin|official)\b/g, '').replace(/^-+|-+$|-(?=-)/g, '') || 'my-plugin'}", and pass it with --name.`
  return null
}
// Marketplace names that Claude Code accepts only from Anthropic's own repos, or uses itself.
const RESERVED_MARKETS = new Set(['agent-skills', 'life-sciences', 'knowledge-work-plugins', 'financial-services-plugins', 'first-party-plugins', 'healthcare', 'inline', 'builtin', 'skills-dir', 'synced', 'constructor'])
// Build services must not start running in the new repo. A root plugin.json would override the Codex manifest.
const LEFT_OUT = /^(?:\.github|\.gitlab|\.circleci|\.husky|\.devcontainer|\.vscode|\.idea|\.plugin)\/|^(?:\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|\.gitmodules|plugin\.json)$/

// The output folder, with a record of every file that was changed, added or moved.
function outputTree(out, plugin) {
  const tree = {
    has: file => isFile(path.join(out, file)),
    hasFolder: dir => isDir(path.join(out, dir)),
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
    remove(file) { fs.rmSync(path.join(out, file), {force: true}) },
    move(from, to) {
      if (tree.has(to)) throw new Stop(`Cannot move ${from} to ${to}, because that file exists.`, 1)
      fs.mkdirSync(path.dirname(path.join(out, to)), {recursive: true})
      fs.renameSync(path.join(out, from), path.join(out, to))
      plugin.moves.set(from, to)
    },
  }
  return tree
}

function repoFiles(root, dir = '', found = []) {
  for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
    if (['.git', 'node_modules'].includes(entry.name)) continue
    const file = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) repoFiles(root, file, found)
    else if (entry.isFile()) found.push(file)
  }
  return found
}

// Folders for other tools and test folders are dead weight in a plugin. They stay out unless a part of the plugin really uses them:
// by a path from the plugin folder, a path that leads up and down again, or path parts joined in a script.
function deadFolders(source) {
  const used = new Set([...source.skills, ...source.commands, ...source.agents, ...source.rules, ...source.styles].map(item => item.file.split('/')[0]))
  const manifests = new Set(['.claude-plugin', '.codex-plugin', '.antigravity-plugin', '.grok-plugin', '.cursor-plugin'])
  const folders = [...new Set(source.files.filter(file => file.includes('/')).map(file => file.split('/')[0]))].filter(dir => /^\.|^(?:tests?|__tests__)$/.test(dir) && !used.has(dir) && !manifests.has(dir))
  if (!folders.length) return []
  const own = JSON.stringify([source.manifests, source.hooks, source.servers]), named = folders.filter(dir => own.includes(dir + '/'))
  const homes = [...new Set([...used, 'hooks', 'bin'])].filter(dir => !folders.includes(dir))
  const parts = source.files.filter(file => TEXT.test(file) && homes.includes(file.split('/')[0])).map(source.read)
  return folders.filter(dir => {
    if (named.includes(dir)) return false
    const name = dir.replace(/[.]/g, '\\.'), used = new RegExp(`(?:PLUGIN_ROOT\\}?["']?|\\.\\.)[\\\\/]+${name}[\\\\/]|["']\\.\\.["'],\\s*["']${name}["'\\\\/]`)
    return !parts.some(text => text.includes(dir) && used.test(text))
  })
}

export function inspect({repoDir, sub = '', origin, decisions = {}, entry, shared}) {
  const source = scan(path.join(repoDir, sub), {skipSkills: decisions.skipSkills, repo: origin.repo, entry, shared})
  const license = reviewLicenses(repoFiles(repoDir), file => readText(path.join(repoDir, file)), sub, source.skills)
  return {source, license}
}

export function convert({repoDir, sub = '', origin, out, decisions = {}, date, entry, shared, inspected}) {
  const {source, license} = inspected ?? inspect({repoDir, sub, origin, decisions, entry, shared})
  const name = decisions.name ?? source.manifest.name ?? (sub ? base(sub) : origin.repo)
  const refused = nameProblem(name)
  if (refused) throw new Stop(refused)
  const marketplace = decisions.marketplace ?? (RESERVED_MARKETS.has(name) ? `${name}-plugin` : name)
  if (!NAME.test(marketplace)) throw new Stop(`The marketplace name "${marketplace}" is not valid.`, 1)
  if (!['skills', 'commands', 'agents', 'rules', 'styles'].some(kind => source[kind].length) && !Object.keys(source.hooks).length && !Object.keys(source.servers).length && !source.lsp) throw new Stop(source.claudeOnly.length ? `The source holds only parts that no other agent has: ${source.claudeOnly.join(', ')}.` : 'The source holds nothing that a plugin can use.')
  if (fs.existsSync(out)) throw new Stop(`${out} already exists. Remove it or choose another folder.`, 1)

  const plugin = {name, date, origin, sub, source, license, decisions, problems: [...source.problems], notes: [...source.notes], changed: new Map(), made: new Map(), moves: new Map(), removed: [], plans: []}
  const tree = outputTree(out, plugin)
  fs.mkdirSync(out, {recursive: true})
  const dead = new Set(deadFolders(source)), unused = [...source.unused], folders = new Set()
  for (const file of source.files) {
    if (LEFT_OUT.test(file) || dead.has(file.split('/')[0]) || unused.some(dir => under(file, dir))) { plugin.removed.push(file); continue }
    const target = path.join(out, file), folder = path.dirname(target)
    if (!folders.has(folder)) { fs.mkdirSync(folder, {recursive: true}); folders.add(folder) }
    fs.copyFileSync(source.disk(file), target)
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
  plugin.review = reviewList(context)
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
  const {moves, origin, sub} = plugin, removed = new Set(plugin.removed), known = new Set(source.files)
  const removedFolders = new Set()
  for (const file of removed) for (let dir = parent(file); dir; dir = parent(dir)) removedFolders.add(dir)
  // Files beside a relocated skill keep their place, so links from the skill have to follow.
  const placed = new Map([...moves, ...[...source.aliases].map(([from, to]) => [from, moves.get(to) ?? to])])
  const mentions = [...moves].filter(([from]) => from !== 'README.md').map(([from, to]) => [from, to, new RegExp(`(?<![\\w./-])(\\$\\{CLAUDE_PLUGIN_ROOT\\}/)?${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`, 'g')])
  for (const original of source.files) {
    const file = moves.get(original) ?? original
    if (!/\.mdc?$/.test(file) || !tree.has(file)) continue
    const text = tree.read(file), oldDir = parent(original), newDir = parent(file)
    let next = text.replace(/(\]\(\s*<?)([^)\s>#]+)/g, (whole, start, link) => {
      if (/^[a-z][\w+.-]*:|^[/#$]/i.test(link)) return whole
      const target = path.posix.normalize(path.posix.join(oldDir, link)).replace(/\/$/, '')
      // Files that were left out stay reachable in the source repo.
      if (removed.has(target) || !known.has(target) && removedFolders.has(target) && !tree.hasFolder(target)) return `${start}https://github.com/${origin.owner}/${origin.repo}/blob/${origin.commit}/${sub ? sub + '/' : ''}${target}`
      if (!placed.has(target) && (oldDir === newDir || !known.has(target))) return whole
      return start + path.posix.relative(newDir || '.', placed.get(target) ?? target)
    })
    for (const [from, to, pattern] of mentions) if (next.includes(from)) next = next.replace(pattern, (_, start = '') => start + to)
    if (next !== text) tree.change(file, next, 'links to files that moved or were left out')
  }
}

// A plugin with one skill and no text of its own is described by that skill.
const onlySkill = source => source.skills.length === 1 ? String(field(parseDoc(source.skills[0].text), 'description') ?? '') : ''
const short = text => { const flat = text.replace(/\s+/g, ' ').trim(), first = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat; return first.length > 128 ? first.slice(0, 125).trimEnd() + '...' : first.replace(/\.$/, '') }
const SHORT = new Set(['ai', 'api', 'aws', 'cli', 'css', 'gcp', 'html', 'ios', 'js', 'llm', 'mcp', 'pdf', 'pr', 'qa', 'sdk', 'seo', 'sql', 'tdd', 'ui', 'ux'])
const title = name => name.split('-').map(word => SHORT.has(word) ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)).join(' ')

function writeManifests(context) {
  const {source, tree, plugin, name, marketplace, skillDirs, hooks, servers} = context, {origin, decisions} = plugin
  const first = source.manifest
  const author = typeof first.author === 'string' ? {name: first.author} : first.author?.name ? first.author : {name: origin.author ?? origin.owner}
  const meta = {name, version: /^\d+\.\d+\.\d+/.test(first.version ?? '') ? first.version : '1.0.0', description: decisions.summary || first.description || onlySkill(source) || `Skills from ${origin.owner}/${origin.repo}.`, author}
  for (const key of ['homepage', 'license', 'keywords']) if (first[key]) meta[key] = first[key]
  if (!meta.license && plugin.license.verdict === 'open') meta.license = plugin.license.items[0].id.replaceAll(' or ', ' OR ')
  meta.repository = `https://github.com/${origin.owner}/${origin.repo}`
  context.meta = meta
  context.summary = decisions.summary ?? meta.description
  context.displayName = first.displayName ?? source.manifests.codex?.interface?.displayName ?? title(name)

  // Codex and Grok search a folder with its subfolders, so one entry covers all adapters.
  const dirs = agent => [...new Set(skillDirs[agent].map(dir => ['codex', 'grok'].includes(agent) && dir.startsWith(`adapters/${agent}/skills/`) ? `adapters/${agent}/skills` : dir))].map(dir => dir ? `./${dir}/` : './')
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

  // Codex reads websiteUrl as another spelling of websiteURL, and refuses a manifest that has both.
  const {websiteUrl, ...ownInterface} = source.manifests.codex?.interface ?? {}, codex = {...meta}
  codex.interface = {
    displayName: context.displayName, shortDescription: short(meta.description), developerName: author.name, category: 'Developer Tools', websiteURL: websiteUrl ?? meta.homepage ?? meta.repository, ...ownInterface,
  }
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
  // The authors' logo and example prompts often stand only in the files for another agent.
  const shown = codex.interface, images = [source.manifests.antigravity?.logo, shown.logo, shown.composerIcon, first.logo, first.icon].filter(file => typeof file === 'string' && !/^https?:/.test(file) && /\.(?:svg|png|jpe?g|webp)$/i.test(file)).map(inside)
  const logo = images.find(tree.has), prompts = [source.manifests.antigravity?.suggestedPrompts ?? shown.defaultPrompt ?? []].flat().filter(prompt => typeof prompt === 'string' && prompt.trim())
  // The Antigravity marketplace leaves out folders that start with a dot.
  const hidden = logo && /(?:^|\/)\./.test(logo), visible = hidden ? `assets/${base(logo)}` : logo
  if (hidden && !tree.has(visible)) tree.make(visible, fs.readFileSync(path.join(context.out, logo)), 'the logo, where Antigravity finds it')
  if (logo) antigravity.logo = visible
  if (prompts.length) antigravity.suggestedPrompts = prompts.slice(0, 3)
  if (extra('antigravity').length) antigravity.skills = extra('antigravity')
  tree.make('.antigravity-plugin/plugin.json', toJson(antigravity), 'the Antigravity manifest')

  const grok = {...meta}
  if (dirs('grok').length) grok.skills = dirs('grok')
  if (source.agents.length) grok.agents = './.claude-plugin/agents/'
  if (commands) grok.commands = commands
  if (claude.lspServers) grok.lspServers = claude.lspServers
  if (hooks.length) grok.hooks = './adapters/grok/hooks.json'
  if (context.grokServers) grok.mcpServers = './adapters/grok/mcp.json'
  tree.make('.grok-plugin/plugin.json', toJson(grok), 'the Grok Build manifest')
  if (!source.manifests.cursor) tree.make('.cursor-plugin/plugin.json', toJson(meta), 'a manifest for the Grok Build desktop app, which was not tested')
}

// What the conversion could not decide from the files. An agent or a person has to look at these places, and only at these.
function reviewList({source, plugin, hooks}) {
  const out = [], dropped = AGENTS.filter(agent => hooks.some(entry => entry.plan[agent].status === 'dropped')).map(agent => TITLES[agent])
  const about = dropped.length ? [...source.skills, ...source.commands].filter(item => /\bhooks?\b/i.test(item.text)).map(item => item.file) : []
  if (about.length) out.push(`${dropped.join(' and ')} ${dropped.length > 1 ? 'do' : 'does'} not get every hook. These files mention hooks: ${about.join(', ')}. Do they still work there?`)
  const outside = new Map()
  for (const entry of hooks) if (entry.uses.hidden && !entry.hook.prompt && !entry.hook.url) { const program = entry.hook.command ?? entry.hook.type; outside.set(program, [...(outside.get(program) ?? []), entry.event]) }
  for (const [program, events] of outside) out.push(`${[...new Set(events)].join(', ')} hook: "${program.length > 100 ? program.slice(0, 97) + '...' : program}" is a program from outside the plugin. Which event data does it read?`)
  if (!plugin.decisions.summary && !source.manifest.description && source.skills.length !== 1) out.push('The source has no description. Write one sentence as "summary".')
  return out
}

// Everything in the plugin that can run code on the user's machine.
function codeRunners({source, plugin, tree, hooks, servers, extraHooks}) {
  const agentsWith = plan => AGENTS.filter(agent => plan[agent].status !== 'dropped').map(agent => TITLES[agent])
  const started = [...hooks.map(entry => entry.hook.command ?? ''), ...servers.map(({server}) => JSON.stringify(server))].join('\n')
  const instructions = [started, ...source.files.filter(file => /\.md$/.test(file) && (source.skills.some(skill => skill.dir && file.startsWith(skill.dir + '/')) || /^(?:agents|commands|resources|references)\//.test(file))).map(source.read), ...source.skills.map(skill => skill.text), ...source.agents.map(agent => agent.text), ...source.commands.map(command => command.text)].join('\n')
  const gone = new Set(plugin.removed), scripts = source.scripts.filter(file => !gone.has(file))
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
  if (plugin.source.relocated) plugin.notes.push(`The skill was in the main folder. It is now in ${plugin.source.skills[0].dir}, where all four agents look.`)
  const lines = ['# Changes', '', `This plugin was converted from https://github.com/${plugin.origin.owner}/${plugin.origin.repo} at commit ${plugin.origin.commit} on ${plugin.date}. Files that are not listed here are unchanged.`, '', ...(plugin.source.relocated ? [`All files of the skill moved from the main folder to \`${plugin.source.skills[0].dir}/\`.`, ''] : [])]
  const section = (title, rows) => { if (rows.length) lines.push(`## ${title}`, '', ...rows, '') }
  section('Changed files', [...plugin.changed].map(([file, reasons]) => `- \`${file}\`: ${reasons.join('; ')}`))
  section('Moved files', [...plugin.moves].map(([from, to]) => `- \`${from}\` is now \`${to}\``))
  section('Added files', [...plugin.made].map(([file, reason]) => `- \`${file}\`: ${reason}`))
  // Whole folders are named once.
  const groups = new Map()
  for (const file of plugin.removed) { const top = file.includes('/') ? file.split('/').slice(0, /^\.|^tests?\//.test(file) ? 1 : 2).join('/') : file; groups.set(top, [...(groups.get(top) ?? []), file]) }
  section('Left out', [...groups].map(([top, files]) => files.length === 1 ? `- \`${files[0]}\`` : `- \`${top}/\` (${files.length} files)`))
  tree.make('CHANGES.md', lines.join('\n').trimEnd() + '\n', 'this list')
}
