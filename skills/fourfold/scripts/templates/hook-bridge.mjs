// Runs a Claude Code hook in Antigravity, Codex or Grok Build. It translates the event, runs the original command and translates the reply.
// Usage: node hook-bridge.mjs AGENT EVENT GROUP HANDLER   (the last three locate the command in hooks/hooks.json)
//        node hook-bridge.mjs AGENT deliver               (gives the model the text that earlier hooks returned)
// Part of Fourfold. MIT License, Copyright (c) 2026 ferdidisanti.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash, randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'

const [agent, event, group, handler] = process.argv.slice(2)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const done = (reply, code = 0) => { if (reply) fs.writeSync(1, JSON.stringify(reply)); process.exit(code) }

// Antigravity lets a tool call through when a hook fails, so a failure of this script asks the user instead.
function failed(message) {
  process.stderr.write(`hook-bridge: ${message}\n`)
  if (agent === 'antigravity') done(event === 'PreToolUse' ? {decision: 'ask', reason: `A safety hook of this plugin could not run: ${message}`} : {})
  process.exit(1)
}

// --- Which calls a hook wants -----------------------------------------------------------------------------------

// Claude Code compares plain names exactly and treats everything else as a regular expression.
export function matches(matcher, name) {
  if (!matcher || matcher === '*') return true
  if (/^[\w|, -]*$/.test(matcher)) return matcher.split(/[|,]/).map(item => item.trim()).includes(name)
  try { return new RegExp(matcher).test(name) } catch { return true }
}

const glob = (pattern, star) => new RegExp('^' + pattern.split(/(\*\*\/|\*\*|\*)/).map(part => part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? star : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('') + '$')

// The "if" condition of a hook, such as Bash(git push *) or Edit(*.ts). When in doubt, the hook runs.
export function conditionMet(condition, name, input, cwd) {
  const parts = condition?.match(/^([\w*-]+)(?:\(([\s\S]*)\))?$/)
  if (!parts) return true
  const [, tool, pattern] = parts
  const edits = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
  if (!glob(tool, '.*').test(name) && !(tool === 'Edit' && edits.includes(name)) && !(['Agent', 'Task'].includes(tool) && ['Agent', 'Task'].includes(name))) return false
  if (!pattern || pattern === '*') return true
  if (name === 'Bash') {
    const command = input.command ?? ''
    if (/\$\(|`|<\(/.test(command)) return true
    const wanted = pattern.replace(/:\*$/, ' *'), test = glob(wanted, '[\\s\\S]*')
    return [command, ...command.split(/&&|\|\||[;|&\n]/)].map(item => item.trim().replace(/^(?:\w+=\S*\s+)+/, '')).some(item => test.test(item) || wanted.endsWith(' *') && item === wanted.slice(0, -2))
  }
  if (input.file_path) {
    const slash = text => text.replaceAll('\\', '/')
    const file = slash(path.resolve(cwd, input.file_path)), inside = slash(path.relative(cwd, file))
    if (pattern.startsWith('//')) return glob(pattern.slice(1), '[^/]*').test(file)
    if (pattern.startsWith('~/')) return glob(slash(os.homedir()) + pattern.slice(1), '[^/]*').test(file)
    const test = glob(pattern.replace(/^\.?\//, ''), '[^/]*')
    return test.test(inside) || !pattern.includes('/') && test.test(path.posix.basename(file))
  }
  return true
}

// --- Running the original command -------------------------------------------------------------------------------

function findBash() {
  if (process.platform !== 'win32') return '/bin/sh'
  const places = [process.env.CLAUDE_CODE_GIT_BASH_PATH]
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(';')) if (/[\\/]git[\\/]cmd[\\/]?$/i.test(dir)) places.push(path.join(dir, '..', 'bin', 'bash.exe'))
  places.push('C:\\Program Files\\Git\\bin\\bash.exe', path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe'))
  return places.find(file => file && fs.existsSync(file))
}

function runOriginal(hook, input, cwd) {
  if (hook.type === 'prompt') {
    // No agent here can ask a second model, so the agent checks its own work once before it stops.
    const text = String(hook.prompt ?? '').replaceAll('$ARGUMENTS', '').trim()
    return {code: 0, text: '', err: '', json: input.stop_hook_active ? {} : {decision: 'block', reason: `Before you finish, check this and do what is still missing. If nothing is missing, finish.\n\n${text}`}}
  }
  const shown = root.replaceAll('\\', '/')
  const fill = text => text.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, () => shown)
  const data = process.env.CLAUDE_PLUGIN_DATA ?? process.env.PLUGIN_DATA
  const options = {
    cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(), encoding: 'utf8', input: JSON.stringify(input), windowsHide: true,
    timeout: (hook.timeout ?? 60) * 1000, env: {...process.env, CLAUDE_PLUGIN_ROOT: shown, CLAUDE_PROJECT_DIR: cwd || process.cwd(), ...(data ? {CLAUDE_PLUGIN_DATA: data} : {})},
  }
  const shell = findBash()
  const result = Array.isArray(hook.args) ? spawnSync(fill(hook.command), hook.args.map(fill), options)
    : shell ? spawnSync(shell, ['-c', fill(hook.command)], options) : spawnSync(fill(hook.command), {...options, shell: true})
  if (result.error) failed(result.error.message)
  let json = null
  const text = (result.stdout ?? '').trim()
  if (text.startsWith('{')) try { json = JSON.parse(text) } catch { /* plain text */ }
  return {code: result.status, text, json, err: (result.stderr ?? '').trim()}
}

// What a Claude Code hook decided, in one shape.
function readReply(result, name) {
  const json = result.json ?? {}, nested = json.hookSpecificOutput ?? {}, shown = json.systemMessage
  const word = nested.permissionDecision ?? json.decision
  const plain = ['SessionStart', 'UserPromptSubmit', 'SubagentStart'].includes(name) && !result.json && result.code === 0 ? result.text : ''
  const reply = {kind: 'none', context: nested.additionalContext ?? json.additionalContext ?? plain, shown, changed: nested.updatedInput, output: nested.updatedToolOutput ?? nested.updatedMCPToolOutput}
  const why = nested.permissionDecisionReason ?? json.reason ?? shown
  if (json.continue === false) return {...reply, kind: 'deny', stop: true, reason: json.stopReason ?? why ?? 'Stopped by a plugin hook.'}
  if (result.code === 2) return {...reply, kind: 'deny', reason: result.err || why || 'Blocked by a plugin hook.'}
  if (word === 'deny' || word === 'block') return {...reply, kind: 'deny', reason: why ?? 'Blocked by a plugin hook.'}
  if (word === 'ask') return {...reply, kind: 'ask', reason: why ?? 'A plugin hook asks you to confirm.'}
  return reply
}

// --- Text that waits for the model ------------------------------------------------------------------------------
// Some events cannot give text to the model. Their text waits in small files until an event that can.

function waitingDir(input) {
  if (agent === 'antigravity' && input.artifactDirectoryPath) return path.join(input.artifactDirectoryPath.replace(/^~(?=[\\/])/, os.homedir()), 'scratch', `.hooks-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`)
  const id = createHash('sha256').update(`${root}\n${input.session_id ?? input.sessionId ?? input.conversationId ?? ''}`).digest('hex').slice(0, 24)
  return path.join(process.env.GROK_PLUGIN_DATA ?? process.env.PLUGIN_DATA ?? path.join(os.tmpdir(), `fourfold-${os.userInfo().username}`), 'hook-text', id)
}

function wait(input, text, stop = false) {
  if (!text && !stop) return
  const dir = waitingDir(input)
  fs.mkdirSync(dir, {recursive: true, mode: 0o700})
  const name = `${String(Date.now()).padStart(15, '0')}-${randomUUID()}`
  fs.writeFileSync(path.join(dir, `${name}.tmp`), JSON.stringify({text, stop}), {mode: 0o600})
  fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, `${name}.json`))
}

function takeWaiting(input) {
  const dir = waitingDir(input), items = []
  if (!fs.existsSync(dir)) return items
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort()) {
    const from = path.join(dir, file), mine = `${from}.taken`
    // Two calls can finish at the same time. Only the one that renames the file delivers it.
    try { fs.renameSync(from, mine) } catch { continue }
    items.push(JSON.parse(fs.readFileSync(mine, 'utf8')))
    fs.rmSync(mine)
  }
  return items
}

// True only for the first call with this name in a conversation.
function firstTime(input, name) {
  const dir = waitingDir(input)
  fs.mkdirSync(dir, {recursive: true, mode: 0o700})
  try { fs.writeFileSync(path.join(dir, name), '', {flag: 'wx', mode: 0o600}); return true } catch (error) { if (error.code === 'EEXIST') return false; throw error }
}

const forUser = text => text ? `Tell the user this message from a plugin hook: ${text}` : ''
const joined = (...texts) => texts.filter(Boolean).join('\n\n')

// --- Antigravity ------------------------------------------------------------------------------------------------

const absolute = (file, cwd) => file ? path.resolve(cwd || '.', String(file).replace(/^file:\/\/(?:\/(?=[A-Za-z]:))?/, '')) : ''
const plugin = () => { try { return JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name } catch { return '' } }
// Claude Code puts the plugin name into the tool names of the plugin's own servers, so both spellings are tried.
const mcpNames = (server, tool) => [`mcp__${server}__${tool}`, `mcp__plugin_${plugin()}_${server}__${tool}`]

// One Antigravity tool call as Claude Code calls. `names` lists every Claude Code name that fits.
export function antigravityCalls({name = '', args = {}} = {}, cwd = '') {
  const file = absolute(args.Path, cwd)
  if (name === 'run_command') return [{names: ['Bash'], input: {command: args.CommandLine ?? ''}, back: {command: 'CommandLine'}}]
  if (name === 'write_file') return [{names: ['Write'], input: {file_path: file, content: args.Content ?? ''}, back: {file_path: 'Path', content: 'Content'}}]
  if (name === 'edit_file') return [{names: ['Edit', 'MultiEdit'], input: {file_path: file, old_string: args.Target ?? '', new_string: args.Replacement ?? ''}, back: {file_path: 'Path', old_string: 'Target', new_string: 'Replacement'}}]
  if (name === 'read_file') return [{names: ['Read'], input: {file_path: file, ...(args.StartLine ? {offset: args.StartLine} : {}), ...(args.EndLine ? {limit: args.EndLine - (args.StartLine ?? 1) + 1} : {})}, back: {file_path: 'Path'}}]
  if (name === 'search_web') return [{names: ['WebSearch'], input: {query: args.query ?? ''}, back: {query: 'query'}}]
  if (name === 'ask_question') return [{names: ['AskUserQuestion'], input: {questions: args.questions ?? []}, back: {}}]
  if (name === 'invoke_subagent' && Array.isArray(args.Subagents)) return args.Subagents.map(item => ({names: ['Agent', 'Task'], input: {prompt: item.Prompt ?? '', description: item.Role ?? '', subagent_type: item.TypeName ?? ''}, back: {}}))
  if (name === 'call_mcp_tool') return [{names: mcpNames(args.ServerName, args.ToolName), input: args.Arguments ?? {}, back: null}]
  const eager = name.match(/^mcp_([^_]+)_(.+)$/)
  if (eager) return [{names: mcpNames(eager[1], eager[2]), input: args, back: {}}]
  return [{names: [name], input: args, back: {}}]
}

function antigravity(hook, input) {
  const cwd = input.cwd || input.workspacePaths?.[0] || ''
  const subagent = Boolean(input.rootConversationId) && input.rootConversationId !== input.conversationId
  const base = {session_id: input.rootConversationId || input.conversationId || '', transcript_path: input.transcriptPath ?? '', cwd, hook_event_name: event, permission_mode: 'default'}
  const inject = text => text ? {injectSteps: [{systemMessage: {systemMessage: text}}]} : {}
  const blocked = reason => ({injectSteps: [{errorMessage: {userMessage: reason}}], terminationBehavior: 'terminate'})

  if (event === 'deliver') {
    const items = takeWaiting(input), stop = items.find(item => item.stop)
    done(stop ? blocked(stop.text) : inject(joined(...items.map(item => item.text))))
  }
  if (event === 'SessionStart' || event === 'UserPromptSubmit' || event === 'SubagentStart') {
    if (subagent !== (event === 'SubagentStart')) done({})
    // PreInvocation fires before every model call. Number 0 is the first call after the user's prompt.
    if (event === 'UserPromptSubmit' && (input.invocationNum ?? 0) !== 0) done({})
    if (event === 'SubagentStart' && !firstTime(input, `started-${group}-${handler}`)) done({})
    const extra = {SessionStart: {source: 'startup'}, UserPromptSubmit: {prompt: input.lastUserInput ?? ''}, SubagentStart: {agent_id: input.conversationId ?? '', agent_type: ''}}[event]
    const reply = readReply(runOriginal(hook, {...base, ...extra}, cwd), event)
    if (reply.stop || event === 'UserPromptSubmit' && reply.kind === 'deny') done(blocked(reply.reason))
    done(inject(joined(reply.context, forUser(reply.shown))))
  }
  if (event === 'PreToolUse' || event === 'PostToolUse' || event === 'PostToolUseFailure') {
    const after = event !== 'PreToolUse'
    if (after && Boolean(input.error) !== (event === 'PostToolUseFailure')) done({})
    let overwrite, overwriteResult
    for (const call of antigravityCalls(input.toolCall, cwd)) {
      const name = call.names.find(item => matches(hook.matcher, item))
      if (!name || !conditionMet(hook.if, name, call.input, cwd)) continue
      const result = after && (event === 'PostToolUse' ? {tool_response: input.result ?? ''} : {error: input.error, is_interrupt: false})
      const reply = readReply(runOriginal(hook, {...base, tool_name: name, tool_use_id: input.toolCall?.id ?? '', tool_input: call.input, ...(result || {})}, cwd), event)
      if (!after && reply.kind !== 'none') done({decision: reply.kind, reason: reply.reason})
      if (after && reply.kind === 'deny') wait(input, reply.reason, reply.stop)
      wait(input, joined(reply.context, reply.kind === 'deny' ? '' : forUser(reply.shown)))
      if (!after && reply.changed) {
        if (!call.back) overwrite = {Arguments: {...call.input, ...reply.changed}}
        else for (const [key, value] of Object.entries(reply.changed)) if (value !== call.input[key]) (overwrite ??= {})[call.back[key] ?? key] = value
      }
      if (after && reply.output !== undefined) overwriteResult = typeof reply.output === 'string' ? reply.output : JSON.stringify(reply.output)
    }
    done({...(overwrite ? {overwrite} : {}), ...(overwriteResult !== undefined ? {overwriteResult} : {})})
  }
  if (event === 'StopFailure') {
    if (input.terminationReason !== 'ERROR' || subagent) done({})
    runOriginal(hook, {...base, error: 'unknown', error_details: input.error ?? ''}, cwd)
    done({})
  }
  if (event === 'Stop' || event === 'SubagentStop') {
    if (subagent !== (event === 'SubagentStop') || input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') done({})
    const reply = readReply(runOriginal(hook, {...base, stop_hook_active: input.continuationActive === true, ...(subagent ? {agent_id: input.conversationId, agent_type: ''} : {})}, cwd), event)
    const reason = reply.stop ? '' : reply.kind === 'deny' ? reply.reason : reply.context
    done(reason ? {decision: 'continue', reason} : {})
  }
  failed(`the event ${event} has no translation`)
}

// --- Grok Build -------------------------------------------------------------------------------------------------

const GROK_NAMES = {
  run_terminal_command: ['Bash'], read_file: ['Read'], search_replace: ['Edit', 'Write', 'MultiEdit'], hashline_edit: ['Edit', 'Write', 'MultiEdit'], write: ['Write'], grep: ['Grep'],
  list_dir: ['Glob', 'LS'], web_search: ['WebSearch'], web_fetch: ['WebFetch'], spawn_subagent: ['Agent', 'Task'], todo_write: ['TodoWrite'],
}

// A Grok tool call as a Claude Code call.
export function grokCall(tool, args = {}) {
  const input = {...args}, back = {}
  const also = (claude, grok) => { if (input[claude] === undefined && input[grok] !== undefined) { input[claude] = input[grok]; back[claude] = grok } }
  if (tool === 'read_file') also('file_path', 'target_file')
  if (tool === 'list_dir') also('path', 'target_directory')
  if (tool === 'search_replace') also('content', 'new_string')
  const mcp = !tool.startsWith('mcp__') && tool.match(/^(.+?)__(.+)$/)
  return {names: GROK_NAMES[tool] ?? (mcp ? mcpNames(mcp[1], mcp[2]) : [tool]), input, back}
}

function grok(hook, input) {
  const cwd = input.cwd || process.cwd(), now = input.hook_event_name ?? event
  const pass = (result, json = result.json) => { fs.writeSync(1, json ? JSON.stringify(json) : result.text); fs.writeSync(2, result.err); process.exit(result.code ?? 1) }

  if (event === 'deliver') {
    // The text belongs to the main conversation. A session that closes cannot read it.
    if (input.subagentType || now === 'Stop' && input.reason && input.reason !== 'end_turn') done(null)
    let text = joined(...takeWaiting(input).map(item => item.text))
    if (!text) done(null)
    // Grok cuts this text at 10,000 characters, so a longer one stays in a file.
    if (text.length > 9000) {
      const file = path.join(waitingDir(input), `${randomUUID()}.txt`)
      fs.writeFileSync(file, text, {mode: 0o600})
      text = `Read the file ${file} completely. It holds text from a plugin hook that applies to this conversation.`
    }
    const intro = now === 'Stop' ? 'A plugin hook returned this text before your answer, and you could not see it until now. If it changes your answer, correct the answer. If not, finish without repeating it.' : 'A plugin hook returned this text at the start of the session or with the last prompt.'
    done({hookSpecificOutput: {hookEventName: now, additionalContext: `${intro}\n\n${text}`}})
  }
  if (event === 'SessionStart' || event === 'UserPromptSubmit') {
    const source = now === 'PostCompact' ? 'compact' : {new: 'startup', load: 'resume'}[input.source] ?? input.source ?? 'startup'
    const wanted = event === 'UserPromptSubmit' || matches(hook.matcher, source) || source === 'startup' && matches(hook.matcher, 'clear')
    if (!wanted) done(null)
    const result = runOriginal(hook, {...input, hook_event_name: event, ...(event === 'SessionStart' ? {source} : {})}, cwd)
    const reply = readReply(result, event)
    if (event === 'UserPromptSubmit' && reply.kind === 'deny') pass(result)
    wait(input, reply.context)
    done(reply.shown ? {systemMessage: reply.shown} : null)
  }
  if (input.tool_name ?? input.toolName) {
    const call = grokCall(input.tool_name ?? input.toolName, input.tool_input ?? input.toolInput)
    const fits = call.names.find(item => matches(hook.matcher, item)), name = fits ?? call.names[0]
    // Grok already applied the matcher, except for MCP tools, which have other names there.
    if (!fits && /mcp__/.test(hook.matcher ?? '') || !conditionMet(hook.if, name, call.input, cwd)) done(null)
    const result = runOriginal(hook, {...input, tool_name: name, tool_input: call.input}, cwd)
    const nested = result.json?.hookSpecificOutput
    if (nested?.updatedInput) {
      const changed = {...(input.tool_input ?? input.toolInput)}
      for (const [key, value] of Object.entries(nested.updatedInput)) if (value !== call.input[key]) changed[call.back[key] ?? key] = value
      nested.updatedInput = changed
    }
    if (nested && ['deny', 'ask'].includes(nested.permissionDecision)) nested.permissionDecisionReason ??= result.json.systemMessage
    pass(result)
  }
  pass(runOriginal(hook, input, cwd))
}

// --- Codex ------------------------------------------------------------------------------------------------------

// Codex sends one patch for all file edits. Claude Code sends one call per file, so split the patch the same way.
export function filesInPatch(patch, cwd) {
  const files = []
  for (const line of patch.split(/\r?\n/)) {
    const start = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/)
    if (start) files.push({kind: start[1], file: path.resolve(cwd, start[2].trim()), added: [], removed: []})
    else if (files.length && line.startsWith('*** Move to: ')) files[files.length - 1].file = path.resolve(cwd, line.slice(13).trim())
    else if (files.length && line.startsWith('+')) files[files.length - 1].added.push(line.slice(1))
    else if (files.length && line.startsWith('-')) files[files.length - 1].removed.push(line.slice(1))
  }
  return files.filter(item => item.kind !== 'Delete')
}

function codex(hook, input) {
  const cwd = input.cwd || process.cwd()
  if (input.tool_name !== 'apply_patch') {
    if (hook.if && input.tool_name && !conditionMet(hook.if, input.tool_name, input.tool_input ?? {}, cwd)) done(null)
    const result = runOriginal(hook, input, cwd)
    fs.writeSync(1, hook.type === 'prompt' ? JSON.stringify(result.json) : result.text); fs.writeSync(2, result.err); process.exit(result.code ?? 1)
  }
  const context = []
  for (const item of filesInPatch(input.tool_input?.command ?? '', cwd)) {
    const tool = item.kind === 'Add' ? 'Write' : 'Edit'
    if (!matches(hook.matcher, tool)) continue
    const toolInput = tool === 'Write' ? {file_path: item.file, content: item.added.join('\n')} : {file_path: item.file, old_string: item.removed.join('\n'), new_string: item.added.join('\n')}
    if (!conditionMet(hook.if, tool, toolInput, cwd)) continue
    const reply = readReply(runOriginal(hook, {...input, tool_name: tool, tool_input: toolInput}, cwd), event)
    if (reply.kind !== 'none') {
      // Codex has no "ask" reply that we could confirm, so a question becomes a refusal with its reason.
      if (event === 'PreToolUse') done({hookSpecificOutput: {hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: reply.reason}})
      done({decision: 'block', reason: reply.reason})
    }
    if (reply.context) context.push(reply.context)
  }
  done(context.length ? {hookSpecificOutput: {hookEventName: event, additionalContext: context.join('\n')}} : null)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const run = {antigravity, codex, grok}[agent]
    if (!run) failed(`unknown agent ${agent}`)
    let hook = null
    if (event !== 'deliver') {
      const found = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')).hooks[event][Number(group)]
      hook = {...found.hooks[Number(handler)], matcher: found.matcher}
    }
    run(hook, JSON.parse(fs.readFileSync(0, 'utf8') || '{}'))
  } catch (error) { failed(error.message) }
}
