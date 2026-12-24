// Decides, for every hook and MCP server, what each agent gets.
import path from 'node:path'
import {Stop} from './lib.mjs'
import {matches} from './templates/hook-bridge.mjs'

// Events and tools come from the official hook pages. references/agents.md names the pages and versions.
const EVENTS = {
  codex: ['SessionStart', 'SessionEnd', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreCompact', 'PostCompact', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt'],
  grok: ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied', 'Stop', 'StopFailure', 'Notification', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact'],
}
// The Antigravity event that fires at the same moment as each Claude Code event.
const ANTIGRAVITY_EVENTS = {
  SessionStart: 'SessionStart', UserPromptSubmit: 'PreInvocation', PreToolUse: 'PreToolUse', PostToolUse: 'PostToolUse', PostToolUseFailure: 'PostToolUse',
  Stop: 'Stop', StopFailure: 'Stop', SubagentStart: 'PreInvocation', SubagentStop: 'Stop',
}
const ANTIGRAVITY_TOOLS = {Bash: 'run_command', Read: 'read_file', Edit: 'edit_file', MultiEdit: 'edit_file', Write: 'write_file', WebSearch: 'search_web', Task: 'invoke_subagent', Agent: 'invoke_subagent', AskUserQuestion: 'ask_question'}
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PermissionRequest', 'PostToolUseFailure', 'PermissionDenied'])
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit']
const CODEX_TOOLS = ['Bash', 'Edit', 'Write', 'Agent', 'apply_patch']
const CLAUDE_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'ExitPlanMode', 'AskUserQuestion', 'Skill', 'SlashCommand']
const wantsMcp = matcher => /mcp/.test(matcher ?? '')
const isStopCheck = ({event, hook}) => hook.type === 'prompt' && ['Stop', 'SubagentStop'].includes(event)
const STOP_CHECK = 'the agent checks the prompt itself once before it stops. No second model decides'
// Grok can ask a model on these events.
const GROK_PROMPTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit']
const CONDITION = 'a small script checks the "if" condition'

// The local files a script loads: relative imports in JavaScript, packages in Python, and any path of the plugin in its text.
function loads(file, source, known) {
  const text = source.read(file), dir = path.posix.dirname(file), found = new Set()
  const add = target => { if (target !== file && known.has(target)) found.add(target) }
  for (const [, name] of text.matchAll(/(?:from\s+|import\s*\(?\s*|require\s*\(\s*|source\s+|\.\s+)["']?(\.{1,2}\/[\w./-]+)/g)) for (const end of ['', '.js', '.mjs', '.cjs', '.ts', '/index.js']) add(path.posix.normalize(path.posix.join(dir, name + end)))
  if (file.endsWith('.py')) for (const [, name, names] of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import\s+([\w, ]+)|import\s+[\w.]+)/gm)) {
    const parts = (name ?? '').split('.').filter(Boolean)
    for (const tail of [parts, ...(names ?? '').split(',').map(item => [...parts, item.trim()])]) for (let start = 0; start < tail.length; start++) {
      const end = tail.slice(start).join('/')
      add(`${end}.py`); add(path.posix.join(dir, `${end}.py`))
    }
  }
  for (const other of source.scripts) if (/\.(?:py|[cm]?js|sh|ps1|rb)$/.test(other) && other.includes('/') && text.includes(other)) add(other)
  return found
}

// The scripts a command starts and everything they load, so we can see which parts of the event they read.
export function scriptText(command, args, source) {
  const line = [command, ...(args ?? [])].join(' ')
  const direct = [], missing = [], known = new Set(source.files)
  for (const [, file] of line.matchAll(/\$\{?CLAUDE_(?:PLUGIN_ROOT|PROJECT_DIR)\}?["']?[\\/]+([^\s"'`;|&)]+)/g)) {
    const name = path.posix.normalize(file.replaceAll('\\', '/'))
    if (known.has(name)) direct.push(name)
    else if (!name.startsWith('..')) missing.push(name)
  }
  // A command can also build the path in steps. Then the file still stands in it by its name in the plugin.
  if (!direct.length && /CLAUDE_PLUGIN_ROOT/.test(line)) for (const file of source.scripts) if (file.includes('/') && line.includes('/' + file)) direct.push(file)
  const files = [...direct]
  for (let index = 0; index < files.length; index++) for (const other of loads(files[index], source, known)) if (!files.includes(other)) files.push(other)
  return {files, missing, text: files.map(source.read).join('\n') + '\n' + line, directText: direct.map(source.read).join('\n') + '\n' + line}
}

const native = () => ({status: 'native'})
// `target` lists the events and matchers that start the hook in that agent. Without it, they stay as they are.
const fallback = (reason, bridge = false, target) => ({status: 'fallback', reason, bridge, ...(target ? {target} : {})})
const dropped = reason => ({status: 'dropped', reason})

function codexHook(entry, uses) {
  const {event, matcher, hook} = entry
  if (!EVENTS.codex.includes(event)) return dropped(`Codex has no ${event} event`)
  if (isStopCheck(entry)) return fallback(STOP_CHECK, true)
  if (!['command', 'mcp_tool'].includes(hook.type ?? 'command')) return dropped(`Codex skips ${hook.type} hooks`)
  if (uses.transcript === 'direct') return dropped('the script reads the chat log, which has another format in Codex')
  if (uses.envFile) return dropped('the script sets variables through CLAUDE_ENV_FILE, which Codex does not have')
  const command = (hook.type ?? 'command') === 'command'
  if (hook.if && !command) return dropped('Codex has no "if" condition, so the hook would run too often')
  const reasons = []
  if (TOOL_EVENTS.has(event)) {
    const usable = CODEX_TOOLS.filter(tool => matches(matcher, tool))
    if (!usable.length && !wantsMcp(matcher)) return dropped(`Codex hooks never see the tools in "${matcher}"`)
    if ((uses.fileInput || uses.toolName || hook.if) && EDIT_TOOLS.some(tool => matches(matcher, tool))) reasons.push('a small script turns the Codex patch into the file paths the hook expects')
  }
  if (hook.if) reasons.push(CONDITION)
  if (Array.isArray(hook.args)) reasons.push('a small script passes the argument list on')
  if (uses.projectDir) reasons.push('a small script supplies the project folder')
  return reasons.length ? fallback(reasons.join(', and '), true) : native()
}

// Grok has no moment "session was cleared". A cleared session starts as a new one.
function grokSources(matcher) {
  const target = []
  const sources = [['startup', 'new'], ['clear', 'new'], ['resume', 'load']].filter(([name]) => matches(matcher, name)).map(([, name]) => name)
  if (sources.length) target.push({event: 'SessionStart', matcher: [...new Set(sources)].join('|')})
  if (matches(matcher, 'compact')) target.push({event: 'PostCompact'})
  return target
}

function grokHook(entry, uses) {
  const {event, matcher, hook} = entry
  if (!EVENTS.grok.includes(event)) return dropped(`Grok has no ${event} event`)
  if (isStopCheck(entry)) return fallback(STOP_CHECK, true)
  if (hook.type === 'prompt' && !hook.if && GROK_PROMPTS.includes(event)) return native()
  if (!['command', 'http'].includes(hook.type ?? 'command')) return dropped(`Grok does not run ${hook.type} hooks${hook.type === 'prompt' ? ' on this event' : ''}`)
  if (uses.transcript === 'direct') return dropped('the script reads the chat log, which has another format in Grok')
  if (uses.envFile) return dropped('the script sets variables through CLAUDE_ENV_FILE, which Grok does not have')
  const command = (hook.type ?? 'command') === 'command', late = 'Grok ignores text from this event, so a small script gives it to the model with the next tool result, or before the turn ends'
  if (hook.if && !command) return dropped('Grok skips hooks that have an "if" condition')
  if (event === 'SessionStart') {
    const target = grokSources(matcher)
    if (!target.length) return dropped(`Grok has no session start of the kind "${matcher}"`)
    if (uses.context) return command ? {...fallback(late, true, target), waits: true} : dropped('Grok ignores text that a startup hook returns')
    return matcher && matcher !== '*' ? command ? fallback('a small script translates the kinds of session start', true, target) : fallback('the kinds of session start have other names there', false, target) : native()
  }
  if (event === 'UserPromptSubmit' && uses.context) return command ? {...fallback(late, true), waits: true} : dropped('Grok ignores text that a prompt hook returns')
  if (TOOL_EVENTS.has(event) && command) {
    const reasons = []
    // Grok sends its own tool names. A script that compares them with "Bash" would never act.
    if (uses.toolName && !uses.grokNames || uses.hidden || uses.fileInput && matches(matcher, 'Read') || wantsMcp(matcher)) reasons.push('a small script translates the Grok tool names and inputs')
    if (hook.if) reasons.push(CONDITION)
    // Grok compares MCP tools under other names, so the script applies the matcher there.
    if (reasons.length) return fallback(reasons.join(', and '), true, wantsMcp(matcher) ? [{event}] : undefined)
  }
  return native()
}

function antigravityHook(entry, uses) {
  const {event, matcher, hook} = entry, target = ANTIGRAVITY_EVENTS[event]
  if (!target) return dropped(`Antigravity has no hook event for the moment of ${event}`)
  if ((hook.type ?? 'command') !== 'command' && !isStopCheck(entry)) return dropped(`Antigravity does not run ${hook.type} hooks`)
  if (isStopCheck(entry)) return fallback(STOP_CHECK, true, [{event: target}])
  if (uses.transcript === 'direct') return dropped('the script reads the chat log, which has another format in Antigravity')
  if (uses.envFile) return dropped('the script sets variables through CLAUDE_ENV_FILE, which Antigravity does not have')
  if (uses.options) return dropped('the script reads plugin settings that Antigravity does not pass to hooks')
  if (/Stop/.test(event) && uses.lastMessage) return dropped('the script reads the last answer, which Antigravity does not send')
  if (/^Subagent/.test(event) && matcher && matcher !== '*') return dropped('Antigravity does not tell hooks the type of the subagent')
  if (event === 'StopFailure' && matcher && matcher !== '*') return dropped('Antigravity does not tell hooks the kind of error')
  if (event === 'SessionStart') return matches(matcher, 'startup') || matches(matcher, 'clear') ? fallback('a small script passes the startup text on', true, [{event: target}]) : dropped(`Antigravity starts no hook for "${matcher}", only for a new chat`)
  if (TOOL_EVENTS.has(event)) {
    const all = !matcher || matcher === '*'
    const wanted = CLAUDE_TOOLS.filter(tool => matches(matcher, tool)), absent = wanted.filter(tool => !ANTIGRAVITY_TOOLS[tool])
    const tools = [...new Set(wanted.map(tool => ANTIGRAVITY_TOOLS[tool]).filter(Boolean)), ...(wantsMcp(matcher) ? ['call_mcp_tool', 'mcp_.*'] : [])]
    if (!all && !tools.length) return dropped(`Antigravity has no tool like "${matcher}"`)
    const missing = !all && absent.length && absent.length < 6 ? `. There is no tool like ${absent.join(' or ')}` : ''
    const before = event === 'PreToolUse' ? '. Not enforced: if the hook cannot start, Antigravity runs the tool anyway' : ''
    return {...fallback(`a small script translates the tool calls${missing}${before}`, true, [{event: target, matcher: all ? '*' : tools.join('|')}]), waits: true}
  }
  return fallback({UserPromptSubmit: 'a small script runs it before the first model call of each turn', Stop: 'a small script translates the stop decision', StopFailure: 'a small script runs it when a turn ends with an error', SubagentStart: 'a small script runs it before the first model call of a subagent', SubagentStop: 'a small script runs it when a subagent stops'}[event], true, [{event: target}])
}

export function planHooks(source, decisions = {}) {
  const entries = [], problems = []
  for (const [event, groups] of Object.entries(source.hooks)) groups.forEach((group, g) => (group.hooks ?? []).forEach((hook, h) => {
    const id = `${event}.${g}.${h}`
    const script = scriptText(hook.command ?? '', hook.args, source)
    for (const file of script.missing) if (/\.\w+$/.test(file)) problems.push(`The ${event} hook starts ${file}, which does not exist in the source.`)
    const text = script.text
    const uses = {
      fileInput: /file_path|old_string|new_string|notebook_path/.test(text),
      // A script that also works with the prompt or the tool call still does that part.
      transcript: /transcript_path/.test(script.directText) && !/\b(?:prompt|tool_input|tool_name)\b/.test(script.directText) ? 'direct' : /transcript_path/.test(text) ? 'partly' : false,
      projectDir: /CLAUDE_PROJECT_DIR/.test(text),
      envFile: /CLAUDE_ENV_FILE/.test(text),
      options: /CLAUDE_PLUGIN_OPTION_/.test(text),
      toolName: /\btool_name\b|\btoolName\b/.test(text),
      grokNames: /run_terminal_command/.test(text),
      lastMessage: /last_assistant_message/.test(text),
      toolResult: /tool_response/.test(text),
      // A program outside the plugin may read any part of the event.
      hidden: !script.files.length && !/^\s*(?:echo|printf|true|exit)\b/.test(hook.command ?? ''),
      context: /additionalContext|additional_context/.test(text) || (event === 'SessionStart' || event === 'UserPromptSubmit') && /\b(?:echo|cat|printf|print|console\.log|stdout)\b/.test(text),
    }
    const entry = {id, event, group: g, handler: h, matcher: group.matcher, hook, uses, scripts: script.files}
    entry.plan = {claude: native(), codex: codexHook(entry, uses), antigravity: source.ownAntigravityHooks ? dropped('the plugin ships its own Antigravity hooks, which are used instead') : antigravityHook(entry, uses), grok: grokHook(entry, uses)}
    // A shared module that can read the chat log does not stop the rest of the hook from working.
    if (uses.transcript === 'partly') for (const agent of ['codex', 'antigravity', 'grok']) if (entry.plan[agent].status !== 'dropped') entry.plan[agent].note = 'the parts of the script that read the chat log do not work there'
    if (uses.toolResult) for (const agent of ['antigravity', 'grok']) if (entry.plan[agent].status !== 'dropped') entry.plan[agent].note = [entry.plan[agent].note, 'the tool result has another format there'].filter(Boolean).join(', and ')
    applyDecision(entry.plan, decisions[`hook:${id}`], `hook:${id}`)
    entries.push(entry)
  }))
  return {entries, problems}
}

export function applyDecision(plan, decision, id) {
  for (const [agent, value] of Object.entries(decision ?? {})) {
    if (!plan[agent] || !['native', 'fallback', 'dropped'].includes(value.status)) throw new Stop(`The decision for ${id} and ${agent} is not valid.`, 1)
    if (value.status !== 'native' && !value.reason) throw new Stop(`The decision for ${id} and ${agent} needs a reason.`, 1)
    const {bridge, target, waits} = plan[agent]
    plan[agent] = {...(bridge ? {bridge, waits} : {}), ...(target ? {target} : {}), ...value}
  }
}

// --- MCP servers -------------------------------------------------------------------------------------------------

const VARIABLE = /\$\{(?!CLAUDE_|PLUGIN_)(?:user_config\.)?([A-Za-z_]\w*)(?::-([^}]*))?\}/g
const ROOT = /\$\{CLAUDE_PLUGIN_ROOT\}/g
const DATA = /\$\{CLAUDE_PLUGIN_DATA\}/g
const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
const mapStrings = (value, change) => typeof value === 'string' ? change(value) : Array.isArray(value) ? value.map(item => mapStrings(item, change)) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, change)])) : value

function forCodex(name, server) {
  const reasons = []
  if (server.url) {
    if (server.type === 'sse' || /\/sse\/?$/.test(server.url)) return {plan: dropped('Codex does not support the older SSE connection type')}
    if (/\$\{/.test(server.url)) return {plan: dropped('Codex cannot fill in a variable inside a server address')}
    const out = {url: server.url}
    for (const [header, value] of Object.entries(server.headers ?? {})) {
      const whole = value.match(/^\$\{(?:user_config\.)?(\w+)\}$/), bearer = value.match(/^Bearer \$\{(?:user_config\.)?(\w+)\}$/i)
      if (bearer && /^authorization$/i.test(header)) { out.bearer_token_env_var = bearer[1]; reasons.push(`set ${bearer[1]} as an environment variable`) }
      else if (whole) { (out.env_http_headers ??= {})[header] = whole[1]; reasons.push(`set ${whole[1]} as an environment variable`) }
      else if (/\$\{/.test(value)) return {plan: dropped(`Codex cannot build the header ${header} from a variable`)}
      else (out.http_headers ??= {})[header] = value
    }
    return {config: out, plan: server.headersHelper ? dropped('Codex has no script that supplies headers') : /user_config/.test(JSON.stringify(server)) ? fallback(reasons.join(', ')) : native()}
  }
  const all = strings({command: server.command, args: server.args, cwd: server.cwd})
  if (all.some(value => value.includes('${CLAUDE_PLUGIN_DATA}'))) return {plan: dropped('Codex gives MCP servers no data folder')}
  const usesRoot = [...all, ...strings(server.env)].some(value => value.includes('${CLAUDE_PLUGIN_ROOT}'))
  const out = {command: server.command, args: server.args ?? []}
  if (all.some(value => value.replace(ROOT, '').match(VARIABLE))) return {plan: dropped('Codex cannot fill in a variable inside a server command')}
  const relative = value => value.replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/?/g, () => './')
  if (usesRoot) { out.command = relative(out.command); out.args = out.args.map(relative); out.cwd = '.' } else if (server.cwd) out.cwd = server.cwd
  for (const [key, value] of Object.entries(server.env ?? {})) {
    const whole = value.match(/^\$\{(user_config\.)?(\w+)(?::-[^}]*)?\}$/)
    if (whole && whole[2] === key) { (out.env_vars ??= []).push(key); if (whole[1]) reasons.push(`set ${key} as an environment variable`) }
    else if (/\$\{(?!CLAUDE_PLUGIN_ROOT)/.test(value)) return {plan: dropped(`Codex cannot fill in the variable for ${key}`)}
    else (out.env ??= {})[key] = relative(value)
  }
  return {config: out, plan: reasons.length ? fallback(reasons.join(', ')) : native()}
}

function forAntigravity(name, server, userConfig) {
  if (server.type === 'sse' || /\/sse\/?$/.test(server.url ?? '')) return {plan: dropped('Antigravity does not support the older SSE connection type')}
  if (server.headersHelper) return {plan: dropped('Antigravity has no script that supplies headers')}
  const asked = new Map()
  const out = structuredClone(server)
  delete out.type
  for (const [key, value] of Object.entries(out.env ?? {})) if (new RegExp(`^\\$\\{${key}(?::-[^}]*)?\\}$`).test(value)) delete out.env[key]
  if (out.env && !Object.keys(out.env).length) delete out.env
  const config = mapStrings(out, value => value.replace(ROOT, () => '${PLUGIN_ROOT}').replace(DATA, () => '${PLUGIN_DATA}').replace(VARIABLE, (_, variable) => {
    const setting = userConfig?.[variable]
    asked.set(variable, {name: variable, title: setting?.title ?? variable, description: setting?.description ?? `Value for ${variable}`})
    return '${' + variable + '}'
  }))
  if (/\$\{PLUGIN_(?:ROOT|DATA)\}/.test(config.command ?? '')) return {plan: dropped('Antigravity cannot fill in the plugin folder in the program name')}
  if (asked.size) config.variables = [...asked.values()]
  return {config, plan: native()}
}

export function planServers(source, decisions = {}) {
  const out = []
  for (const [name, server] of Object.entries(source.servers)) {
    const entry = {name, server, config: {}, plan: {claude: native(), grok: native()}}
    if (server.bundle) {
      for (const agent of ['codex', 'antigravity', 'grok']) entry.plan[agent] = dropped('MCP bundles are a Claude format')
    } else {
      const codex = forCodex(name, server), antigravity = forAntigravity(name, server, source.userConfig)
      entry.plan.codex = codex.plan; entry.config.codex = codex.config
      entry.plan.antigravity = antigravity.plan; entry.config.antigravity = antigravity.config
      if (/\$\{user_config\./.test(JSON.stringify(server))) {
        entry.plan.grok = fallback('set the values as environment variables')
        entry.config.grok = mapStrings(server, value => value.replace(/\$\{user_config\.(\w+)\}/g, '${$1}'))
      }
    }
    applyDecision(entry.plan, decisions[`mcp:${name}`], `mcp:${name}`)
    out.push(entry)
  }
  return out
}
