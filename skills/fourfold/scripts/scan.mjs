// Reads a plugin or a skills repo and lists what it holds. It never runs anything from the source.
import fs from 'node:fs'
import path from 'node:path'
import {Stop, field, firstParagraph, inside, isDir, isFile, listField, listFiles, parseDoc, readJson, readText, slash} from './lib.mjs'

const SOURCE_MANIFESTS = {claude: '.claude-plugin/plugin.json', codex: '.codex-plugin/plugin.json', antigravity: '.antigravity-plugin/plugin.json', grok: '.grok-plugin/plugin.json', cursor: '.cursor-plugin/plugin.json', root: 'plugin.json'}
const SCRIPT = /\.(?:m?[jt]s|cjs|py|sh|bash|zsh|ps1|cmd|bat|rb|pl|php|exe|dll|so|dylib|jar|wasm|mcpb|dxt)$/i
const TEXT = /\.(?:mdc?|txt|json|ya?ml|toml|py|[cm]?[jt]s|sh|bash|ps1|rb|cmd|bat)$|(?:^|\/)[^.]+$/i
const LIMITS = {body: 24000, read: 46080, lines: 800}
const list = value => value === undefined ? [] : Array.isArray(value) ? value : [value]
const under = (file, dir) => !dir || file === dir || file.startsWith(dir + '/')
const base = file => path.posix.basename(file)
const parent = file => { const dir = path.posix.dirname(file); return dir === '.' ? '' : dir }
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

export function sourceManifests(root) {
  const found = {}
  for (const [name, file] of Object.entries(SOURCE_MANIFESTS)) if (isFile(path.join(root, file))) found[name] = readJson(path.join(root, file))
  return found
}

// Lists the plugins that a marketplace file names. `folder` is null for a plugin that lives in another repo.
export function pluginFolders(root, {owner = '', repo = ''} = {}) {
  const file = path.join(root, '.claude-plugin/marketplace.json')
  if (!isFile(file)) return []
  const market = readJson(file), own = `${owner}/${repo}`.toLowerCase()
  return list(market.plugins).filter(item => item && typeof item === 'object').map(entry => {
    const {source = './'} = entry
    if (typeof source === 'string') return {name: entry.name, entry, folder: inside(/^\.{0,2}\//.test(source) || !market.metadata?.pluginRoot ? source : path.posix.join(market.metadata.pluginRoot, source))}
    // Some repos name themselves as the source, by address instead of by path.
    const place = String(source.repo ?? source.url ?? '').replace(/^(?:https?:\/\/github\.com\/|git@github\.com:)|(?:\.git)?\/?$/g, '')
    if (!place || place.toLowerCase() === own) return {name: entry.name, entry, folder: inside(source.path ?? './')}
    return {name: entry.name, entry, folder: null, elsewhere: `https://github.com/${place}${source.path ? `/tree/${source.ref ?? 'HEAD'}/${inside(source.path)}` : ''}`}
  })
}

// A marketplace entry can describe parts of the plugin itself. The plugin's own manifest wins.
const ENTRY_KEYS = ['version', 'description', 'author', 'homepage', 'license', 'keywords', 'commands', 'agents', 'hooks', 'mcpServers', 'lspServers', 'outputStyles', 'skills']
const fromEntry = entry => Object.fromEntries(ENTRY_KEYS.filter(key => entry?.[key] !== undefined).map(key => [key, entry[key]]))

const textSize = (file, text) => ({bytes: Buffer.byteLength(text), lines: text.split('\n').length})

function findSkills(root, files, manifest, onlyListed) {
  const skillFiles = files.filter(file => base(file) === 'SKILL.md')
  const direct = dir => skillFiles.filter(file => parent(file) === dir || parent(parent(file)) === dir && parent(file) !== '')
  let chosen = []
  const declared = list(manifest?.skills).filter(item => typeof item === 'string').map(inside)
  for (const dir of declared) {
    const found = direct(dir)
    if (!found.length) throw new Stop(`The manifest lists the skills folder "${dir}", but it holds no SKILL.md.`, 1)
    chosen.push(...found)
  }
  if (!onlyListed) chosen.push(...skillFiles.filter(file => /^skills\/[^/]+\/SKILL\.md$/.test(file)))
  if (!chosen.length) {
    // A repo of loose skills: every SKILL.md outside test folders and outside another skill.
    const usable = skillFiles.filter(file => !/(^|\/)(?:tests?|fixtures?|examples?|templates?|evals?)\//i.test(file))
    chosen = usable.filter(file => !usable.some(other => other !== file && parent(other) !== '' && under(file, parent(other))))
    if (chosen.length > 1) chosen = chosen.filter(file => parent(file) !== '')
  }
  return [...new Set(chosen)].sort()
}

function ruleMode(doc, file) {
  const trigger = field(doc, 'trigger'), always = field(doc, 'alwaysApply')
  const globs = listField(doc, 'globs') ?? listField(doc, 'paths')
  const description = field(doc, 'description') || ''
  if (trigger === 'always_on' || String(always) === 'true' || /^(?:AGENTS|GEMINI)\.md$/.test(base(file))) return {mode: 'always', globs, description}
  if (trigger === 'manual') return {mode: 'manual', globs, description}
  if (trigger || globs?.length || (description && doc.hasHeader)) return {mode: globs?.length && trigger !== 'model_decision' ? 'files' : 'task', globs, description}
  // A Cursor rule without settings is only used on request. A plain rule file applies always.
  return {mode: file.endsWith('.mdc') ? 'manual' : 'always', globs, description}
}

export function scan(root, options = {}) {
  root = path.resolve(root)
  if (!isDir(root)) throw new Stop(`${slash(root)} is not a folder.`, 1)
  let files = listFiles(root)
  const set = new Set(files), texts = new Map()
  let disk = file => path.join(root, file)
  const read = file => { if (!texts.has(file)) texts.set(file, readText(disk(file))); return texts.get(file) }
  const manifests = sourceManifests(root), entry = fromEntry(options.entry)
  // Several plugins can share one folder. Then the marketplace entry says which skills belong to this one.
  const shared = Boolean(options.shared && entry.skills)
  if (options.entry) manifests.claude = shared ? {...manifests.claude, ...entry, name: options.entry.name} : {name: options.entry.name, ...entry, ...manifests.claude}
  const manifest = manifests.claude ?? manifests.grok ?? manifests.codex ?? manifests.root ?? manifests.antigravity ?? manifests.cursor ?? {}
  const claude = manifests.claude ?? {}
  const problems = [], notes = []
  // Hidden agent folders hold the plugin content only in repos without a plugin manifest. Otherwise they are the authors' own settings.
  const loose = !Object.keys(manifests).length || Object.keys(manifests).length === 1 && Boolean(options.entry) && !isFile(path.join(root, SOURCE_MANIFESTS.claude))

  let skills = findSkills(root, files, claude, shared).map(file => {
    const text = read(file), doc = parseDoc(text), dir = parent(file)
    const name = field(doc, 'name') || (dir ? base(dir) : manifest.name ?? options.repo ?? 'skill')
    const size = textSize(file, text)
    return {name, dir, file, text, ...size, bodyBytes: Buffer.byteLength(doc.body), long: Buffer.byteLength(doc.body) > LIMITS.body || size.bytes > LIMITS.read || size.lines > LIMITS.lines}
  })
  const unused = new Set(), leave = skill => { if (skill.dir) unused.add(skill.dir) }
  skills = skills.filter(skill => { const skip = (options.skipSkills ?? []).includes(skill.name); if (skip) leave(skill); return !skip })
  // Some repos keep copies of a skill, often one per agent. The one in skills/ stays, then the one for Claude Code.
  const rank = skill => skill.dir.startsWith('skills/') ? 0 : skill.dir.startsWith('.claude/') ? 1 : skill.dir.startsWith('.agents/') ? 2 : !skill.dir ? 4 : skill.dir.startsWith('.') ? 5 : 3
  const kept = new Map()
  for (const skill of [...skills].sort((one, two) => rank(one) - rank(two) || (one.file < two.file ? -1 : 1))) {
    const first = kept.get(skill.name)
    if (!first) { kept.set(skill.name, skill); continue }
    const same = first.text === skill.text
    if (!same && rank(first) === rank(skill)) throw new Stop(`Two skills are named "${skill.name}": ${first.file} and ${skill.file}. Choose a subfolder of the repo, or list one under skipSkills in the decisions file.`)
    notes.push(`${skill.file} is ${same ? 'an exact copy' : 'another version'} of ${first.file}, so only the second one is used.`)
    leave(skill)
  }
  skills = skills.filter(skill => kept.get(skill.name) === skill)
  if (shared) for (const file of files) if (base(file) === 'SKILL.md' && parent(file) && !skills.some(skill => skill.dir && under(file, skill.dir))) unused.add(parent(file))

  // Commands: the manifest replaces the default folder, as in Claude Code.
  const mdIn = dir => files.filter(file => file.endsWith('.md') && under(file, dir) && base(file) !== 'README.md')
  const commands = []
  const addCommand = (file, dir, extra = {}) => {
    const doc = parseDoc(read(file))
    const name = extra.name ?? file.slice(dir ? dir.length + 1 : 0, -3).replaceAll('/', ':')
    commands.push({name, slug: slug(name), file, description: extra.description || field(doc, 'description') || firstParagraph(doc.body) || `Runs the ${name} command.`, manual: String(field(doc, 'disable-model-invocation')) === 'true', shell: /!`[^`]+`|^```!/m.test(doc.body), text: doc.body})
  }
  let commandDirs = ['commands', '.claude/commands'].filter(dir => (loose || !dir.startsWith('.')) && mdIn(dir).length).slice(0, 1)
  if (claude.commands && typeof claude.commands === 'object' && !Array.isArray(claude.commands)) {
    commandDirs = []
    for (const [name, value] of Object.entries(claude.commands)) {
      if (value.source && set.has(inside(value.source))) addCommand(inside(value.source), '', {name, description: value.description})
      else problems.push(`The command "${name}" is written inside the manifest. Move its text to commands/${name}.md with an edit in the decisions file.`)
    }
  } else for (const item of list(claude.commands).map(inside)) {
    if (item.endsWith('.md')) { if (set.has(item)) addCommand(item, parent(item)); else problems.push(`The manifest lists ${item}, which does not exist.`) }
    else if (!commandDirs.includes(item)) commandDirs = list(claude.commands).map(inside).filter(entry => !entry.endsWith('.md'))
  }
  if (claude.commands && Array.isArray(claude.commands) && claude.commands.every(item => item.endsWith('.md'))) commandDirs = []
  for (const dir of commandDirs) for (const file of mdIn(dir)) if (!commands.some(item => item.file === file)) addCommand(file, dir)

  // Subagents: either plain files, or EGM-style adapters that point to a shared persona.
  const agents = []
  const agentFiles = claude.agents ? list(claude.agents).map(inside).flatMap(item => item.endsWith('.md') ? [item] : mdIn(item)) : mdIn('agents').length ? mdIn('agents') : loose ? mdIn('.claude/agents') : []
  for (const file of agentFiles) {
    if (!set.has(file)) { problems.push(`The manifest lists the subagent ${file}, which does not exist.`); continue }
    const doc = parseDoc(read(file))
    if (!field(doc, 'description') && !field(doc, 'name')) { notes.push(`${file} has no name or description, so it is not a subagent. It stays in the plugin as a normal file.`); continue }
    const shared = `agents/${base(file)}`
    const adapter = file !== shared && set.has(shared) && doc.body.includes(shared)
    agents.push({name: field(doc, 'name') || base(file).slice(0, -3), file, shared, adapter, tools: listField(doc, 'tools'), blocked: listField(doc, 'disallowedTools'), model: field(doc, 'model'), description: field(doc, 'description') || firstParagraph(doc.body), bytes: Buffer.byteLength(doc.body), text: doc.body})
  }
  const bases = agents.map(agent => base(agent.file))
  if (new Set(bases).size !== bases.length) problems.push('Two subagent files have the same file name in different folders. Antigravity reads one folder only, so rename one with an edit in the decisions file.')

  // Hooks, in the Claude Code format, joined into one map of events.
  const hooks = {}, hookFiles = []
  const addHooks = value => { for (const [event, groups] of Object.entries(value ?? {})) (hooks[event] ??= []).push(...list(groups)) }
  const isClaudeHooks = value => value && typeof value === 'object' && value.hooks && !Array.isArray(value.hooks)
  if (set.has('hooks/hooks.json')) { const value = readJson(path.join(root, 'hooks/hooks.json')); if (isClaudeHooks(value)) { addHooks(value.hooks); hookFiles.push('hooks/hooks.json') } }
  for (const item of list(claude.hooks)) {
    if (typeof item === 'object') { addHooks(item.hooks ?? item); continue }
    const file = inside(item)
    if (hookFiles.includes(file)) continue
    if (!set.has(file)) { problems.push(`The manifest lists the hooks file ${file}, which does not exist.`); continue }
    addHooks(readJson(path.join(root, file)).hooks); hookFiles.push(file)
  }
  for (const file of ['.claude/settings.json', '.claude/hooks.json']) if (loose && !hookFiles.length && set.has(file)) {
    const value = readJson(path.join(root, file)).hooks
    if (value) { addHooks(value); hookFiles.push(file) }
  }
  // Cursor names its events in another way, such as beforeShellExecution, and sends other input.
  const cursorHooks = Object.keys(hooks).filter(event => /^[a-z]/.test(event))
  for (const event of cursorHooks) delete hooks[event]

  // A root hooks.json in the Antigravity format: named groups instead of one "hooks" key.
  const rootHooks = set.has('hooks.json') ? readJson(path.join(root, 'hooks.json')) : {}, named = Object.entries(rootHooks)
  const ownAntigravityHooks = !rootHooks.hooks && named.length > 0 && named.every(([, group]) => group && typeof group === 'object' && !Array.isArray(group))

  // MCP servers.
  const servers = {}
  const addServers = value => Object.assign(servers, value?.mcpServers ?? value ?? {})
  if (set.has('.mcp.json')) addServers(readJson(path.join(root, '.mcp.json')))
  for (const item of list(claude.mcpServers)) {
    if (typeof item === 'object') addServers(item)
    else if (/\.json$/i.test(item) && set.has(inside(item))) addServers(readJson(path.join(root, inside(item))))
    else servers[base(String(item))] = {bundle: item}
  }
  if (typeof manifests.cursor?.mcpServers === 'string' && !manifests.claude && set.has(inside(manifests.cursor.mcpServers))) addServers(readJson(path.join(root, inside(manifests.cursor.mcpServers))))
  if (!Object.keys(servers).length && set.has('mcp.json') && (manifests.root || manifests.cursor)) addServers(readJson(path.join(root, 'mcp.json')))

  const ruleDirs = ['rules', '.claude/rules', '.cursor/rules', '.cursor-plugin/rules'].filter(dir => (loose || !/^\.(?:claude|cursor)\//.test(dir)) && files.some(file => under(file, dir) && /\.mdc?$/.test(file)))
  if (typeof manifests.cursor?.rules === 'string' && !ruleDirs.includes(inside(manifests.cursor.rules))) ruleDirs.push(inside(manifests.cursor.rules))
  // Rules inside .cursor-plugin explain the plugin to Cursor. They are plugin content only if the plugin was made for Cursor alone.
  const cursorOnly = Object.keys(manifests).every(key => key === 'cursor')
  for (const dir of ruleDirs.filter(dir => dir.startsWith('.cursor-plugin') && !cursorOnly)) { ruleDirs.splice(ruleDirs.indexOf(dir), 1); notes.push(`The rules in ${dir} only serve the source's own Cursor version, so they are not converted.`) }
  const rules = [], ruleNames = new Set()
  for (const dir of ruleDirs) for (const file of files.filter(item => under(item, dir) && /\.mdc?$/.test(item) && !/README/i.test(item))) {
    const name = slug(file.slice(dir.length + 1).replace(/\.mdc?$/, ''))
    if (ruleNames.has(name)) continue
    ruleNames.add(name)
    const doc = parseDoc(read(file))
    rules.push({name, file, ...ruleMode(doc, file), bytes: Buffer.byteLength(doc.body), body: doc.body})
  }

  const styleDir = claude.outputStyles ? list(claude.outputStyles).map(inside) : ['output-styles']
  const styles = styleDir.flatMap(dir => dir.endsWith('.md') ? [dir] : mdIn(dir)).filter(file => set.has(file)).map(file => {
    const doc = parseDoc(read(file)), name = field(doc, 'name') || base(file).slice(0, -3)
    return {name, slug: slug(name), file, description: field(doc, 'description') || ''}
  })
  const bin = files.filter(file => /^bin\/[^/]+$/.test(file)).map(file => ({name: base(file), file}))
  const lsp = set.has('.lsp.json') || claude.lspServers !== undefined
  const claudeOnly = []
  for (const [label, test] of [['Background monitors', claude.experimental?.monitors ?? claude.monitors ?? set.has('monitors/monitors.json')], ['Message channels', claude.channels], ['Workflows', claude.workflows ?? mdOrJs(files, 'workflows')], ['Themes', claude.experimental?.themes ?? claude.themes ?? files.some(file => file.startsWith('themes/'))]]) if (test && !(Array.isArray(test) && !test.length)) claudeOnly.push(label)

  // A Git LFS pointer is a text file of about 130 bytes, so larger files need no look.
  for (const file of files) if (fs.statSync(path.join(root, file)).size < 300 && read(file).startsWith('version https://git-lfs.github.com/spec')) problems.push(`${file} is stored with Git LFS and was not downloaded.`)

  // A repo that is one skill gets the standard folder skills/NAME, so every agent finds it without a detour.
  let aliases = new Map(), relocated = false
  const alone = skills.length === 1 && !skills[0].dir && ![commands, agents, rules, styles, bin, claudeOnly, cursorHooks].some(part => part.length) && !Object.keys(hooks).length && !Object.keys(servers).length && !lsp && !ownAntigravityHooks
  if (alone && /^[\w.-]+$/.test(skills[0].name) && !files.some(file => file.startsWith('skills/') || TEXT.test(file) && read(file).includes('CLAUDE_PLUGIN_ROOT'))) {
    const dir = `skills/${skills[0].name}`, stays = file => file.startsWith('.') || file === 'plugin.json' || /^(?:licen[sc]e|copying|unlicense|notice|readme|changelog|contributing|code_of_conduct|security|authors|citation)[\w.-]*$/i.test(file)
    const back = new Map(files.map(file => [stays(file) ? file : `${dir}/${file}`, file]))
    aliases = new Map(files.filter(stays).map(file => [`${dir}/${file}`, file]))
    files = [...back.keys()].sort()
    texts.clear()
    disk = file => path.join(root, back.get(file) ?? file)
    Object.assign(skills[0], {dir, file: `${dir}/SKILL.md`})
    relocated = true
  }

  return {root, files, read, disk: file => disk(file), aliases, relocated, unused, loose, manifests, manifest, skills, commands, commandDirs, agents, hooks, hookFiles, cursorHooks, ownAntigravityHooks, servers, rules, styles, bin, lsp, claudeOnly, userConfig: claude.userConfig ?? null, problems, notes, scripts: files.filter(file => SCRIPT.test(file) || file.startsWith('bin/') || safeHead(disk(file)) === '#!')}
}

const mdOrJs = (files, dir) => files.some(file => new RegExp(`^${dir}/.+\\.m?js$`).test(file))
function safeHead(file) {
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|pdf|zip|mp4|md|json|ya?ml|txt|html|css|toml|csv)$/i.test(file)) return ''
  const head = Buffer.alloc(2), handle = fs.openSync(file)
  try { fs.readSync(handle, head, 0, 2, 0) } finally { fs.closeSync(handle) }
  return head.toString('latin1')
}
export {LIMITS, TEXT, slug, base, parent, under}
