// Reads a plugin or a skills repo and lists what it holds. It never runs anything from the source.
import path from 'node:path'
import {Stop, field, firstParagraph, inside, isDir, isFile, listField, listFiles, parseDoc, readJson, readText, slash} from './lib.mjs'

const SOURCE_MANIFESTS = {claude: '.claude-plugin/plugin.json', codex: '.codex-plugin/plugin.json', antigravity: '.antigravity-plugin/plugin.json', grok: '.grok-plugin/plugin.json', cursor: '.cursor-plugin/plugin.json', root: 'plugin.json'}
const SCRIPT = /\.(?:m?[jt]s|cjs|py|sh|bash|zsh|ps1|cmd|bat|rb|pl|php|exe|dll|so|dylib|jar|wasm|mcpb|dxt)$/i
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

// Lists the plugins of a repo that holds several, so the user can pick one.
export function pluginFolders(root) {
  const file = path.join(root, '.claude-plugin/marketplace.json')
  if (!isFile(file)) return []
  return list(readJson(file).plugins).filter(item => item && typeof item === 'object').map(item => {
    const source = typeof item.source === 'string' ? item.source : item.source?.url || item.source?.repo ? null : item.source?.path ?? null
    return {name: item.name, folder: source === null ? null : inside(source), skills: item.skills}
  })
}

const textSize = (file, text) => ({bytes: Buffer.byteLength(text), lines: text.split('\n').length})

function findSkills(root, files, manifest, rootEntry) {
  const skillFiles = files.filter(file => base(file) === 'SKILL.md')
  const direct = dir => skillFiles.filter(file => parent(file) === dir || parent(parent(file)) === dir && parent(file) !== '')
  let chosen = []
  const declared = list(rootEntry?.skills ?? manifest?.skills).filter(item => typeof item === 'string').map(inside)
  for (const dir of declared) {
    const found = direct(dir)
    if (!found.length) throw new Stop(`The manifest lists the skills folder "${dir}", but it holds no SKILL.md.`, 1)
    chosen.push(...found)
  }
  chosen.push(...skillFiles.filter(file => /^skills\/[^/]+\/SKILL\.md$/.test(file)))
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
  const files = listFiles(root)
  const set = new Set(files)
  const read = file => readText(path.join(root, file))
  const manifests = sourceManifests(root)
  const manifest = manifests.claude ?? manifests.grok ?? manifests.codex ?? manifests.root ?? manifests.antigravity ?? manifests.cursor ?? {}
  const claude = manifests.claude ?? {}
  const problems = [], notes = []
  // Hidden agent folders hold the plugin content only in repos without a plugin manifest. Otherwise they are the authors' own settings.
  const loose = !Object.keys(manifests).length

  let skills = findSkills(root, files, claude, options.entry).map(file => {
    const text = read(file), doc = parseDoc(text), dir = parent(file)
    const name = field(doc, 'name') || (dir ? base(dir) : manifest.name ?? options.repo ?? 'skill')
    const size = textSize(file, text)
    return {name, dir, file, text, ...size, bodyBytes: Buffer.byteLength(doc.body), long: Buffer.byteLength(doc.body) > LIMITS.body || size.bytes > LIMITS.read || size.lines > LIMITS.lines}
  }).filter(skill => !(options.skipSkills ?? []).includes(skill.name))
  // Some repos keep a second copy of a skill. Equal copies are one skill, and the one in skills/ stays.
  const rank = skill => /^skills\//.test(skill.dir) ? 0 : skill.dir ? 1 : 2
  skills = skills.filter(skill => {
    const twin = skills.find(other => other !== skill && other.name === skill.name && other.text === skill.text && (rank(other) < rank(skill) || rank(other) === rank(skill) && other.file < skill.file))
    if (twin) notes.push(`${skill.file} is an exact copy of ${twin.file}, so only the second one is used.`)
    return !twin
  })
  const seen = new Map()
  for (const skill of skills) {
    if (seen.has(skill.name)) throw new Stop(`Two skills are named "${skill.name}": ${seen.get(skill.name)} and ${skill.file}. Choose a subfolder of the repo, or list one under skipSkills in the decisions file.`)
    seen.set(skill.name, skill.file)
  }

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
  const agentFiles = claude.agents ? list(claude.agents).map(inside) : mdIn('agents').length ? mdIn('agents') : loose ? mdIn('.claude/agents') : []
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
  const ownAntigravityHooks = set.has('hooks.json') && !readJson(path.join(root, 'hooks.json')).hooks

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

  for (const file of files) if (/\.(?:md|py|[jt]s|json|sh|txt)$/.test(file)) { if (read(file).startsWith('version https://git-lfs.github.com/spec')) problems.push(`${file} is stored with Git LFS and was not downloaded.`) }

  return {root, files, read, manifests, manifest, skills, commands, commandDirs, agents, hooks, hookFiles, cursorHooks, ownAntigravityHooks, servers, rules, styles, bin, lsp, claudeOnly, userConfig: claude.userConfig ?? null, problems, notes, scripts: files.filter(file => SCRIPT.test(file) || file.startsWith('bin/') || /^#!/.test(safeHead(root, file)))}
}

const mdOrJs = (files, dir) => files.some(file => new RegExp(`^${dir}/.+\\.m?js$`).test(file))
function safeHead(root, file) {
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|pdf|zip|mp4|md|json|ya?ml|txt)$/i.test(file)) return ''
  try { return readText(path.join(root, file)).slice(0, 2) } catch { return '' }
}
export {LIMITS, slug, base, parent, under}
