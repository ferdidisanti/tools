// Checks a finished plugin folder. Every broken reference is a failure.
import path from 'node:path'
import {AGENTS, Stop, TITLES, field, findCli, inside, isDir, isFile, listField, listFiles, parseDoc, readJson, readText, startCli} from './lib.mjs'
import {LIMITS, base, parent, slug} from './scan.mjs'
import {installBlocks} from './readme.mjs'

export const MANIFESTS = {claude: '.claude-plugin/plugin.json', codex: '.codex-plugin/plugin.json', antigravity: '.antigravity-plugin/plugin.json', grok: '.grok-plugin/plugin.json'}
const list = value => value === undefined ? [] : Array.isArray(value) ? value : [value]
// Folders that hold a skill's own files. A missing file in one of them is a broken reference, not a file of the user's project.
const OWN_FOLDERS = new Set(['scripts', 'references', 'reference', 'assets', 'resources', 'templates', 'agents', 'hooks', 'adapters'])

// What each agent finds, worked out from its manifest. The install test compares this with what the agent reports.
export function expected(root) {
  if (!isDir(root)) throw new Stop(`${root} is not a folder.`, 1)
  const files = listFiles(root), out = {}
  const skillFiles = files.filter(file => base(file) === 'SKILL.md')
  const skillsIn = dir => skillFiles.filter(file => parent(file) === dir || (parent(parent(file)) === dir && parent(file) !== ''))
  // Codex and Grok search every level below a folder.
  const skillsBelow = dir => skillFiles.filter(file => file.startsWith(dir + '/'))
  const commandsIn = dir => files.filter(file => file.endsWith('.md') && file.startsWith(dir + '/') && base(file) !== 'README.md')
  for (const agent of AGENTS) {
    if (!isFile(path.join(root, MANIFESTS[agent]))) { out[agent] = null; continue }
    const manifest = readJson(path.join(root, MANIFESTS[agent]))
    const dirs = list(manifest.skills).map(inside)
    if (['claude', 'antigravity'].includes(agent) || !dirs.length) dirs.push('skills')
    const skills = [...new Set(dirs.flatMap(['codex', 'grok'].includes(agent) ? skillsBelow : skillsIn))]
    const item = {manifest, skills, commands: [], agents: [], rules: [], servers: {}, hooks: {}, hooksFile: null}
    if (agent === 'claude' || agent === 'grok') {
      const commands = manifest.commands
      if (commands && typeof commands === 'object' && !Array.isArray(commands)) item.commands = Object.values(commands).map(value => value.source && inside(value.source)).filter(Boolean)
      else item.commands = [...new Set((commands ? list(commands).map(inside) : ['commands']).flatMap(entry => entry.endsWith('.md') ? [entry] : commandsIn(entry)))]
      // Grok skips commands in subfolders.
      if (agent === 'grok') item.commands = item.commands.filter(file => !/(?:^|\/)commands\/.+\//.test(file))
    }
    if (agent === 'claude') item.agents = manifest.agents ? list(manifest.agents).map(inside) : files.filter(file => /^agents\/.+\.md$/.test(file))
    if (agent === 'grok') item.agents = files.filter(file => parent(file) === (manifest.agents ? inside(list(manifest.agents)[0]) : 'agents') && file.endsWith('.md'))
    if (agent === 'antigravity') {
      item.agents = files.filter(file => /^agents\/[^/]+\.md$/.test(file))
      item.rules = files.filter(file => /^rules\/[^/]+\.md$/.test(file))
    }
    const hookFiles = agent === 'antigravity' ? ['hooks.json'] : agent === 'claude' ? ['hooks/hooks.json', ...list(manifest.hooks).filter(value => typeof value === 'string').map(inside)] : [manifest.hooks ? inside(manifest.hooks) : 'hooks/hooks.json']
    item.hookFiles = hookFiles.filter(file => files.includes(file))
    const serverFile = agent === 'antigravity' ? 'mcp_config.json' : manifest.mcpServers && typeof manifest.mcpServers === 'string' ? inside(manifest.mcpServers) : '.mcp.json'
    const own = files.includes(serverFile) ? readJson(path.join(root, serverFile)) : {}
    item.servers = {...(own.mcpServers ?? own), ...(manifest.mcpServers && typeof manifest.mcpServers === 'object' && !Array.isArray(manifest.mcpServers) ? manifest.mcpServers : {})}
    out[agent] = item
  }
  return {files, agents: out}
}

const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []

export function references(text) {
  const found = []
  const prose = text.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1.*$/gm, '').replace(/`[^`\n]*`/g, '')
  for (const [, target] of prose.matchAll(/\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g)) found.push({kind: 'link', ref: target})
  for (const [, target] of prose.matchAll(/^\s*\[[^\]]+\]:\s+<?(\S+?)>?\s*$/gm)) found.push({kind: 'link', ref: target})
  // A path behind [ -f only asks whether the file is there.
  for (const [, variable, target] of text.matchAll(/(?<!\s-[defrsx] *\\?["']?)\$\{?(CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR)\}?["']?\/([\w./@+-]+)/g)) found.push({kind: variable === 'CLAUDE_SKILL_DIR' ? 'skill' : 'root', ref: target.replace(/[.,:;]+$/, '')})
  for (const [, target] of text.matchAll(/(?<![\w:/.@$}~*<>{-])((?:\.{1,2}\/)*(?:[\w.@+-]+\/)+[\w.@+-]*\.[A-Za-z]\w{0,7})(?![\w/*{<(-]|:\d)/g)) found.push({kind: 'path', ref: target})
  const seen = new Set()
  return found.filter(item => !seen.has(item.kind + item.ref) && seen.add(item.kind + item.ref))
}

// `gone` lists the files that the source had and that have another place now, or none. Text that names one of them was broken by the conversion.
export function check(root, {notBundled = [], licenses = [], plans = [], gone = []} = {}) {
  const lostFiles = new Set(gone), lostFolders = new Set(gone.map(parent))
  const errors = [], warnings = [], accepted = [], lost = new Map(), examples = new Map()
  const texts = new Map(), text = file => { if (!texts.has(file)) texts.set(file, readText(path.join(root, file))); return texts.get(file) }
  const docs = new Map(), docOf = file => { if (!docs.has(file)) docs.set(file, parseDoc(text(file))); return docs.get(file) }
  const collect = (map, file, ref) => map.set(file, (map.get(file) ?? new Set()).add(ref))
  const {files, agents} = expected(root)
  const set = new Set(files), folders = new Set(files.flatMap(file => { const out = []; for (let dir = parent(file); dir; dir = parent(dir)) out.push(dir); return out }))
  const exists = target => target === '' || set.has(target) || folders.has(target)
  const error = (agent, message) => errors.push(agent ? `${TITLES[agent]}: ${message}` : message)
  const guard = (agent, action) => { try { return action() } catch (problem) { if (!(problem instanceof Stop)) throw problem; error(agent, problem.message) } }

  for (const file of files.filter(item => /(?:^|\/)(?:plugin|marketplace|hooks|mcp|\.mcp|mcp_config)\.json$/.test(item))) guard(null, () => readJson(path.join(root, file)))
  if (errors.length) return {ok: false, errors, warnings, accepted}

  const names = new Set()
  const entries = new Map()
  for (const agent of AGENTS) {
    const item = agents[agent]
    if (!item) { error(agent, `${MANIFESTS[agent]} is missing.`); continue }
    const {manifest} = item
    names.add(manifest.name)
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name ?? '')) error(agent, `the plugin name "${manifest.name}" is not valid.`)
    for (const key of ['version', 'description']) if (!manifest[key]) error(agent, `the manifest has no ${key}.`)
    for (const key of ['skills', 'commands', 'agents', 'hooks', 'mcpServers', 'lspServers', 'outputStyles', 'logo', 'icon']) for (const value of list(manifest[key])) {
      if (typeof value !== 'string' || /^https?:/.test(value)) continue
      if (['claude', 'codex', 'grok'].includes(agent) && !value.startsWith('./') && !['logo', 'icon'].includes(key)) error(agent, `the path "${value}" in "${key}" must start with "./".`)
      guard(agent, () => { if (!exists(inside(value))) error(agent, `"${key}" names ${value}, which does not exist.`) })
    }
    for (const value of strings(manifest.interface)) if (/^\.\//.test(value) && !exists(inside(value))) error(agent, `"interface" names ${value}, which does not exist.`)

    const seen = new Map()
    for (const file of item.skills) {
      const doc = docOf(file), name = field(doc, 'name')
      if (!name || !field(doc, 'description')) error(agent, `${file} has no name or no description.`)
      if (seen.has(name)) error(agent, `the skill name ${name} is used by ${seen.get(name)} and ${file}.`)
      seen.set(name, file)
      if (String(field(doc, 'description')).length > 1024) warnings.push(`${file} has a description over 1,024 characters.`)
    }
    for (const file of item.agents) {
      const doc = docOf(file)
      if (!field(doc, 'name') || !field(doc, 'description')) error(agent, `${file} has no name or no description.`)
      if (agent === 'antigravity' && !/^\s*\[.*\]\s*$/.test(doc.keys.find(key => key.key === 'tools')?.raw ?? '[]')) error(agent, `${file} needs its tools as a list, or Antigravity skips the subagent.`)
    }
    for (const file of [...item.skills, ...item.agents, ...item.commands, ...item.rules]) { if (!entries.has(file)) entries.set(file, new Set()); entries.get(file).add(agent) }
    for (const file of item.hookFiles) checkHooks(agent, file)
    for (const [name, server] of Object.entries(item.servers)) {
      const words = [server.command, ...(server.args ?? [])].filter(value => typeof value === 'string')
      for (const value of words) {
        const own = value.match(/^\$\{(?:CLAUDE_)?PLUGIN_ROOT\}\/(.+)$/)?.[1] ?? (server.cwd === '.' ? value.match(/^\.\/(.+)$/)?.[1] : undefined)
        if (own && !/[*$]/.test(own) && !exists(path.posix.normalize(own))) error(agent, `the MCP server ${name} starts ${own}, which does not exist.`)
      }
    }
  }
  if (names.size > 1) error(null, `The manifests use different plugin names: ${[...names].join(', ')}.`)
  const [pluginName] = names
  for (const [agent, file] of [['claude', '.claude-plugin/marketplace.json'], ['codex', '.agents/plugins/marketplace.json']]) {
    if (!set.has(file)) { error(agent, `${file} is missing.`); continue }
    const market = readJson(path.join(root, file))
    if (!market.plugins?.some(item => item.name === pluginName && item.source === './')) error(agent, `${file} does not list the plugin ${pluginName}.`)
    if (agent === 'codex' && set.has('.claude-plugin/marketplace.json') && market.name !== readJson(path.join(root, '.claude-plugin/marketplace.json')).name) error(agent, 'the two marketplace files have different names.')
  }

  function checkHooks(agent, file) {
    const value = readJson(path.join(root, file))
    const groups = agent === 'antigravity' ? Object.values(value) : [value.hooks ?? {}]
    for (const command of strings(groups)) {
      for (const [, target] of command.matchAll(/(?:\$\{?CLAUDE_PLUGIN_ROOT\}?["']?|(?<![\w.])\.)\/([\w./-]+\.\w+)/g)) if (!exists(path.posix.normalize(target))) error(agent, `${file} starts ${target}, which does not exist.`)
      for (const [, target] of command.matchAll(/load-rules\.mjs" (.+)$/g)) for (const rule of target.match(/"[^"]+"/g) ?? []) if (!exists(rule.slice(1, -1))) error(agent, `${file} loads the rule ${rule}, which does not exist.`)
      const bridge = command.match(/hook-bridge\.mjs"? (\w+) (\w+) (\d+) (\d+)/)
      if (bridge) {
        const all = set.has('hooks/hooks.json') ? readJson(path.join(root, 'hooks/hooks.json')).hooks : {}
        if (bridge[1] !== agent || !all?.[bridge[2]]?.[bridge[3]]?.hooks?.[bridge[4]]) error(agent, `${file} points the bridge at a hook that does not exist: ${command}`)
      }
    }
  }

  // Read every skill, command, subagent and rule, and the Markdown files they name. Files named by those must exist too, but are not read further.
  const usedIgnores = new Set(), visited = new Map()
  const queue = [...entries].map(([file, who]) => ({file, who, home: file.endsWith('/SKILL.md') ? parent(file) : null, depth: 0}))
  for (const skill of [...entries.keys()].filter(file => base(file) === 'SKILL.md' && parent(file))) for (const file of files) if (file !== skill && file.startsWith(parent(skill) + '/') && file.endsWith('.md')) queue.push({file, who: entries.get(skill), home: parent(skill), depth: 0})
  while (queue.length) {
    const {file, who, home, depth} = queue.shift()
    if (visited.has(file)) { for (const agent of who) visited.get(file).add(agent); continue }
    visited.set(file, new Set(who))
    const dir = parent(file)
    for (const {kind, ref} of references(text(file))) {
      if (kind === 'link' && /^(?:[a-z][\w+.-]*:|#|\/|\$)/i.test(ref)) continue
      if (/[<>{}*|]|\.\.\.|…/.test(ref)) continue
      let clean = ref.replace(/[#?].*$/, '')
      try { clean = decodeURIComponent(clean) } catch { /* keep the text as it is */ }
      if (!clean) continue
      const places = kind === 'root' ? [''] : kind === 'skill' ? [home ?? dir] : kind === 'link' ? [dir] : [dir, home, ''].filter(item => item !== null)
      const targets = places.map(place => path.posix.normalize(path.posix.join(place, clean)).replace(/\/$/, '').replace(/^\.$/, '')).filter(target => !target.startsWith('..'))
      const hit = targets.find(exists)
      if (hit !== undefined) { if (/\.md$/.test(hit) && depth < 1) queue.push({file: hit, who, home, depth: depth + 1}); continue }
      // A path in running text can be a file of the user's project. It counts as ours only if it names one of our folders.
      if (kind === 'path') {
        const first = clean.replace(/^(?:\.{1,2}\/)+/, '').split('/')[0]
        if (!OWN_FOLDERS.has(first) || /^(?:https?|www\.)/.test(clean)) continue
      }
      // The same text can stand in a source file and in the adapters made from it, so a decision counts for both.
      const ignore = notBundled.find(item => item.file === '*' && [ref, clean].includes(item.ref) || (item.file === file || file.startsWith('adapters/')) && (item.ref === '*' ? item.file === file : [ref, clean].includes(item.ref) || targets.includes(path.posix.join(parent(item.file), item.ref))))
      if (ignore?.reason) { usedIgnores.add(ignore); if (!accepted.some(item => item.file === file && item.ref === ref)) accepted.push({file, ref, reason: ignore.reason}); continue }
      // A real link must work. Any other path that the source did not have either is an example, a file of the user's project or an old mistake, so somebody has to look.
      collect(kind === 'link' || targets.some(target => lostFiles.has(target) || lostFolders.has(target)) ? lost : examples, file, clean)
    }
  }
  for (const [file, refs] of lost) error(null, `${file} names files that do not exist: ${[...refs].join(', ')}.`)
  for (const item of notBundled) if (!usedIgnores.has(item)) warnings.push(`The decision on ${item.ref} in ${item.file} is not needed.`)

  // The feature table is a promise. Compare it with what each agent really gets.
  const eventsOf = (agent, item) => new Set(item.hookFiles.flatMap(file => { const value = readJson(path.join(root, file)); return agent === 'antigravity' ? Object.values(value).flatMap(Object.keys) : Object.keys(value.hooks ?? {}) }))
  for (const {feature, item: name, plan} of plans) for (const agent of AGENTS) {
    const item = agents[agent], promised = plan[agent].status !== 'dropped'
    if (!item) continue
    const named = list => list.some(file => field(docOf(file), 'name') === name)
    const command = file => file.replace(/\.md$/, '').replaceAll('/', ':').endsWith(name)
    if (feature === 'MCP servers' && promised !== name in item.servers) error(agent, `the table says that the MCP server ${name} is ${plan[agent].status}, but the plugin ${promised ? 'does not have it' : 'has it'} there.`)
    if (feature === 'Skills' && !named(item.skills)) error(agent, `the skill ${name} is missing.`)
    if (feature === 'Subagents' && agent !== 'codex' && promised && !named(item.agents)) error(agent, `the subagent ${name} is missing.`)
    // A translated hook can start on another event, so look for its command too.
    const event = name.split(' on ')[0], translated = () => item.hookFiles.some(file => strings(readJson(path.join(root, file))).some(command => new RegExp(`hook-bridge\\.mjs"? ${agent} ${event} `).test(command)))
    if (feature === 'Hooks' && promised && !translated() && !eventsOf(agent, item).has(event)) error(agent, `the hook ${name} is missing.`)
    if (feature === 'Commands' && promised && !item.commands.some(command) && !named([...item.skills].filter(file => parent(file).endsWith('/' + slug(name)))) && !item.skills.some(file => base(parent(file)) === slug(name))) error(agent, `the command ${name} is missing.`)
  }

  // Subagent adapters and their shared files.
  for (const file of agents.claude?.agents ?? []) {
    const doc = docOf(file), shared = `agents/${base(file)}`
    if (!file.startsWith('.claude-plugin/agents/')) continue
    if (!set.has(shared)) error('claude', `${file} has no shared file ${shared}.`)
    else if (!doc.body.includes(shared)) {
      const strip = part => part.replace(/\]\(\s*<?[^)]*\)/g, ']').replace(/<!-- Changed by the Fourfold[\s\S]*?-->\n(?:>.*\n)*/, '').trim()
      if (strip(doc.body) !== strip(docOf(shared).body)) error('claude', `${file} and ${shared} have different instructions.`)
    }
    const tools = listField(doc, 'tools')
    if (doc.body.includes(`/${shared}`) && tools && !tools.includes('*') && !tools.some(tool => /^Read\b/.test(tool))) error('claude', `${file} tells the subagent to read a file, but the subagent may not use Read.`)
  }

  // Sizes. Antigravity cuts long skills off, so a long skill needs its end line and its note.
  for (const file of agents.antigravity?.skills ?? []) {
    const full = text(file), name = field(docOf(file), 'name')
    const long = Buffer.byteLength(docOf(file).body) > LIMITS.body || Buffer.byteLength(full) > LIMITS.read || full.split('\n').length > LIMITS.lines
    if (long && !(full.includes(`ends with the line "End of skill ${name}"`) && full.trimEnd().endsWith(`End of skill ${name}`))) error('antigravity', `${file} is over the size limit and has no note about it.`)
  }

  if (set.has('README.md') && agents.claude) {
    const readme = readText(path.join(root, 'README.md'))
    const place = readme.match(/claude plugin marketplace add ([\w.-]+)\/([\w.-]+)/)
    if (!place) error(null, 'README.md has no install command for Claude Code.')
    else for (const [title, commands] of installBlocks(place[1], place[2], pluginName, set.has('.claude-plugin/marketplace.json') ? readJson(path.join(root, '.claude-plugin/marketplace.json')).name : pluginName)) for (const command of commands) if (!readme.includes(command)) error(null, `README.md does not have the ${title} command "${command}".`)
    for (const {kind, ref} of references(readme)) if (kind === 'link' && !/^(?:https?:|#)/.test(ref) && !exists(path.posix.normalize(ref))) error(null, `README.md links to ${ref}, which does not exist.`)
  } else error(null, 'README.md is missing.')
  for (const file of licenses) if (!set.has(file)) error(null, `The license file ${file} is missing.`)
  for (const file of files) if (file.startsWith('.github/workflows/')) warnings.push(`${file} will run on GitHub after publishing.`)
  if (set.has('plugin.json')) error('codex', 'a plugin.json in the main folder overrides the Codex manifest.')

  return {ok: !errors.length, errors: [...new Set(errors)], warnings: [...new Set(warnings)], accepted, examples: [...examples].map(([file, refs]) => ({file, refs: [...refs]})), files: files.length, checkedReferencesIn: visited.size}
}

// The agents' own validators only read files. They run side by side.
export async function validate(root) {
  const errors = [], warnings = [], validators = {codex: 'has none, the install test covers it'}
  const calls = [['claude', 'claude', ['plugin', 'validate', '--json', root]], ['antigravity', 'agy', ['plugin', 'validate', '--json', root]], ['grok', 'grok', ['plugin', 'validate', root]]]
  await Promise.all(calls.map(async ([agent, name, args]) => {
    const cli = findCli(name)
    if (!cli) { validators[agent] = 'CLI not found'; return }
    const result = await startCli(cli, args)
    validators[agent] = result.ok ? 'passed' : 'failed'
    if (!result.ok) errors.push(`${TITLES[agent]}: its validator failed: ${messages(result.out) ?? (result.out + result.err).trim().slice(0, 800)}`)
    else if (agent === 'antigravity') try { for (const item of JSON.parse(result.out).findings ?? []) if (item.severity === 'warning' && !/never loaded|shadowed|ignored|only the first \d+ are loaded/.test(item.message ?? '')) warnings.push(`Antigravity validator: ${item.file}: ${item.message}`) } catch { /* only extra detail */ }
  }))
  return {errors, warnings, validators}
}
// The error texts in a JSON report, without the rest of it.
function messages(text) {
  const found = new Set()
  const walk = value => { if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) if (key === 'errors' && Array.isArray(item)) item.forEach(entry => found.add(entry.message ?? String(entry))); else if (item?.severity === 'error') found.add(`${item.file}: ${item.message}`); else walk(item) }
  try { walk(JSON.parse(text)) } catch { return null }
  return found.size ? [...found].join(' ') : null
}
