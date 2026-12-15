// Builds each feature: the shared files, the small adapters and the plan for every agent.
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {AGENTS, TITLES, field, firstParagraph, parseDoc, quoted, readText, renderDoc, repairHeader, setField, toJson} from './lib.mjs'
import {LIMITS, base} from './scan.mjs'
import {applyDecision} from './events.mjs'
import {LONG_NOTE, SHELL_NOTE, addNotes, delegationNotes, mentions, placeholderNotes, relative} from './notes.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const template = name => readText(path.join(here, 'templates', name))

// The mapping follows Antigravity's own guide for moving subagents from Claude Code.
const AGY_TOOLS = {
  Read: ['read_file'], Glob: ['read_file'], Grep: ['read_file'], LS: ['read_file'], NotebookRead: ['read_file'],
  Edit: ['edit_file'], MultiEdit: ['edit_file'], NotebookEdit: ['edit_file'], Write: ['write_file'],
  Bash: ['run_command', 'manage_task'], BashOutput: ['manage_task'], KillShell: ['manage_task'], KillBash: ['manage_task'],
  WebSearch: ['search_web'], WebFetch: ['search_web'], Agent: ['invoke_subagent'], Task: ['invoke_subagent'], AskUserQuestion: ['ask_question'],
}
const AGY_ALL = ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task', 'search_web']

export const words = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
const overLimit = text => Buffer.byteLength(parseDoc(text).body) > LIMITS.body || Buffer.byteLength(text) > LIMITS.read || text.split('\n').length > LIMITS.lines
const native = () => ({status: 'native'})
const fallback = reason => ({status: 'fallback', reason})
const cell = text => {
  const flat = String(text).replace(/\\n/g, ' ').replace(/<\/?[a-z_]+>/gi, '').replace(/\s+/g, ' ').replaceAll('|', '\\|').trim()
  return flat.length > 240 ? flat.slice(0, 237) + '...' : flat
}
function decide(context, kind, name, plan) {
  applyDecision(plan, context.plugin.decisions.items?.[`${kind}:${name}`], `${kind}:${name}`)
  return plan
}

// Codex reads "only the user may start this" from a file next to the skill.
function policyFile(context, dir, reason) {
  const {tree, plugin} = context, file = `${dir}/agents/openai.yaml`
  if (!tree.has(file)) return tree.make(file, 'policy:\n  allow_implicit_invocation: false\n', reason)
  const text = tree.read(file)
  if (/^\s*allow_implicit_invocation:\s*false\b/m.test(text)) return
  if (context.source.manifests.codex) {
    // The authors wrote this file for Codex themselves, so their choice stays.
    const note = 'Some skills are marked "only the user may start this", but the authors\' own Codex files do not say so. The files stay as they are, so Codex may start those skills by itself.'
    if (!plugin.notes.includes(note)) plugin.notes.push(note)
    return
  }
  if (/^policy:/m.test(text)) return plugin.problems.push(`${file} has its own policy, which differs from the skill. Correct it with an edit in the decisions file.`)
  tree.change(file, text.trimEnd() + '\npolicy:\n  allow_implicit_invocation: false\n', reason)
}

export function buildSkills(context) {
  const {source, tree, plugin, servers, skillDirs} = context
  const others = ['codex', 'antigravity', 'grok'], parents = new Set()
  for (const skill of source.skills) {
    const text = tree.read(skill.file), doc = parseDoc(text)
    const plan = Object.fromEntries(AGENTS.map(agent => [agent, native()]))
    const notes = [], repaired = repairHeader(doc)
    if (!field(doc, 'name')) { setField(doc, 'name', skill.name); repaired.push('name') }
    if (!field(doc, 'description')) { setField(doc, 'description', quoted(firstParagraph(doc.body) || `The ${skill.name} skill.`)); repaired.push('description') }

    // A skill that needs a server which an agent does not get must stop there.
    for (const server of servers) for (const agent of AGENTS) {
      if (server.plan[agent].status === 'dropped' && new RegExp(`mcp__(?:\\w+_)?${server.name.replace(/\W/g, '.')}__`).test(text)) plan[agent] = {status: 'dropped', reason: `it needs the MCP server ${server.name}, so it stops with a message`}
    }
    const soften = reason => { for (const agent of others) if (plan[agent].status === 'native') plan[agent] = fallback(reason) }
    if (field(doc, 'hooks') !== undefined) soften('the hooks inside the skill header do not run')
    if (field(doc, 'context') === 'fork') {
      notes.push('Claude Code runs this skill in a separate subagent. In any other agent, start a generic subagent with a fresh context for it if you can.')
      soften('a note asks the agent to use a separate subagent')
    }
    if (/!`[^`]+`/.test(doc.body)) { notes.push(SHELL_NOTE); soften('a note asks the agent to run the embedded shell commands') }
    if (skill.long && plan.antigravity.status === 'native') plan.antigravity = fallback('the file is over the Antigravity size limit, so a note tells it to read the rest')
    if (!skill.dir) for (const agent of ['codex', 'grok']) if (plan[agent].status === 'native') plan[agent] = fallback('a small skill points to the SKILL.md file in the main folder')
    decide(context, 'skill', skill.name, plan)

    notes.unshift(...AGENTS.filter(agent => plan[agent].status === 'dropped').map(agent => `In ${TITLES[agent]}, do not run this skill: ${plan[agent].reason}. Tell the user this and stop.`))
    if (skill.long) notes.unshift(LONG_NOTE(skill.name))
    notes.push(...placeholderNotes(doc.body, skill.dir), ...delegationNotes(doc.body, skill.dir, source.agents))
    for (const program of source.bin) if (mentions(doc.body, program.name)) notes.push(`The program \`${program.name}\` is \`${relative(skill.dir, program.file)}\`. Use that path if the name alone is not found.`)

    const finish = list => addNotes(renderDoc(doc), list, plugin.date, skill.long ? `End of skill ${skill.name}` : '')
    let text_ = notes.length ? finish(notes) : ''
    if (!skill.long && overLimit(text_)) {
      // The notes alone would push this skill over the Antigravity limit, so they go into a file of their own.
      const file = `adapters/notes/${skill.name}.md`
      tree.make(file, `# Notes for ${skill.name}\n\nPaths are relative to the SKILL.md file of the skill.\n\n${notes.map(note => `- ${note}`).join('\n')}\n`, `notes on the skill ${skill.name} for the four agents`)
      text_ = finish([`Read \`${relative(skill.dir, file)}\` first.`])
      if (overLimit(text_)) {
        skill.long = true
        text_ = finish([LONG_NOTE(skill.name), `Read \`${relative(skill.dir, file)}\` too.`])
        if (plan.antigravity.status === 'native') plan.antigravity = fallback('the file is over the Antigravity size limit, so a note tells it to read the rest')
      }
    }
    if (notes.length) tree.change(skill.file, text_, 'notes for the four agents')
    else if (repaired.length) tree.change(skill.file, addNotes(renderDoc(doc), [], plugin.date), `header values that all agents can read (${repaired.join(', ')})`)
    const manual = String(field(doc, 'disable-model-invocation')) === 'true'
    let codexDir = skill.dir
    if (!skill.dir) {
      // Codex does not find a skill in the main folder, and Grok would search every subfolder for more.
      codexDir = `adapters/skills/main/${skill.name}`
      tree.make(`${codexDir}/SKILL.md`, `---
name: ${skill.name}
description: ${quoted(field(doc, 'description'))}
${manual ? 'disable-model-invocation: true\n' : ''}---

Read \`${relative(codexDir, 'SKILL.md')}\` completely and follow it. The path is relative to this file. Paths in that file are relative to its own folder. If you cannot read it, say so and stop.
`, `the skill ${skill.name} for Codex and Grok Build`)
      skillDirs.codex.push(codexDir)
      skillDirs.grok.push(codexDir)
    }
    if (manual) policyFile(context, codexDir, 'only the user starts this skill in Codex')
    plugin.plans.push({feature: 'Skills', item: skill.name, plan})
    parents.add(/^skills\/[^/]+$/.test(skill.dir) ? 'skills' : skill.dir)
  }
  for (const agent of AGENTS) skillDirs[agent].push(...[...parents].filter(dir => dir || !['codex', 'grok'].includes(agent)))
}

// The Antigravity tool list for a subagent. Without a list, Antigravity gives only read-only tools.
function antigravityTools(agent) {
  const everything = !agent.tools || agent.tools.includes('*')
  const tools = new Set(everything ? AGY_ALL : []), lost = [], scoped = []
  for (const tool of everything ? [] : agent.tools) {
    const plain = tool.replace(/\(.*$/, '')
    if (tool !== plain && !['Agent', 'Task'].includes(plain)) scoped.push(tool)
    if (AGY_TOOLS[plain]) AGY_TOOLS[plain].forEach(item => tools.add(item))
    else if (plain.startsWith('mcp__')) tools.add('call_mcp_tool')
    else lost.push(plain)
  }
  for (const tool of agent.blocked ?? []) for (const item of AGY_TOOLS[tool.replace(/\(.*$/, '')] ?? []) if (item !== 'read_file') tools.delete(item)
  if (!tools.size) tools.add('read_file')
  return {tools: [...tools], lost, scoped, everything}
}

export function buildAgents(context) {
  const {source, tree, plugin, name} = context
  if (!source.agents.length) return
  const rows = []
  for (const agent of source.agents) {
    const {tools, lost, scoped, everything} = antigravityTools(agent)
    const limited = !everything || Boolean(agent.blocked?.length)
    const plan = {claude: native(), codex: fallback(`a generic subagent reads the persona file in agents/ first${limited ? '. Its tool limits are only instructions, not enforced' : ''}`), antigravity: native(), grok: native()}
    if (scoped.length) plan.antigravity = fallback('limits on single commands are only instructions there, not enforced')
    const losses = [lost.length ? `no equivalent for ${words(lost)}` : '', agent.model && agent.model !== 'inherit' ? 'the model choice is dropped' : ''].filter(Boolean)
    if (losses.length) plan.antigravity.note = losses.join('; ')

    if (!agent.adapter) {
      // Claude Code and Grok Build share this adapter, which keeps the original header.
      const header = parseDoc(tree.read(agent.shared))
      repairHeader(header)
      if (!field(header, 'name')) setField(header, 'name', agent.name)
      const canRead = everything ? !(agent.blocked ?? []).includes('Read') : agent.tools.some(tool => /^Read\b/.test(tool))
      agent.embedded = !canRead
      header.body = canRead
        ? `\nRead \`\${CLAUDE_PLUGIN_ROOT}/${agent.shared}\` completely before you start, and follow it as your own instructions.\nWhere that file says CLAUDE_PLUGIN_ROOT, use \`\${CLAUDE_PLUGIN_ROOT}\`.\nIf you cannot read it, say so and stop.\n`
        : `\n${header.body.trim()}\n`
      tree.make(`.claude-plugin/agents/${base(agent.shared)}`, renderDoc(header), 'the original subagent settings, for Claude Code and Grok Build')
    }

    const shared = parseDoc(tree.read(agent.shared)), notes = []
    if (/CLAUDE_PLUGIN_ROOT/.test(shared.body)) notes.push(`If the name CLAUDE_PLUGIN_ROOT is still visible below, it means the folder of this plugin, which is the parent of the \`agents\` folder. In Antigravity that is \`~/.gemini/config/plugins/${name}\`.`)
    if (scoped.length) notes.push(`Keep to these limits: ${scoped.map(tool => `use ${tool.replace('(', ' only for ').replace(/\)$/, '')}`).join('; ')}.`)
    const license = shared.keys.filter(item => item.key === 'license')
    shared.keys = []
    setField(shared, 'name', agent.name)
    setField(shared, 'description', quoted(agent.description || agent.name))
    setField(shared, 'mainAgent', 'false')
    setField(shared, 'subagent', 'true')
    setField(shared, 'tools', `[${tools.join(', ')}]`)
    shared.keys.push(...license)
    tree.change(agent.shared, addNotes(renderDoc(shared), notes, plugin.date), 'header for Antigravity; .claude-plugin/agents holds the original settings')
    if (agent.bytes > 24000) plugin.problems.push(`The subagent ${agent.name} is over 24,000 bytes, and Antigravity may cut it off. Shorten it with edits in the decisions file.`)

    plugin.plans.push({feature: 'Subagents', item: agent.name, plan: decide(context, 'agent', agent.name, plan)})
    const limits = [agent.tools && !everything ? `may use only ${agent.tools.join(', ')}` : '', agent.blocked?.length ? `must not use ${agent.blocked.join(', ')}` : ''].filter(Boolean)
    rows.push(`| ${agent.name} | \`${relative(`adapters/skills/subagents/${name}-subagents`, agent.shared)}\` | ${cell(agent.description)} | ${cell(limits.join('; ') || 'none')} |`)
  }

  const dir = `adapters/skills/subagents/${name}-subagents`
  const use = 'Use when a task or a skill asks for one of them by name.'
  let description = `Starts the subagents of the ${name} plugin: ${words(source.agents.map(agent => agent.name))}. ${use}`
  if (description.length > 1000) description = `Starts the ${source.agents.length} subagents of the ${name} plugin. ${use}`
  tree.make(`${dir}/SKILL.md`, `---
name: ${name}-subagents
description: ${quoted(description)}
---

# Subagents of ${name}

Codex cannot register the subagents of a plugin. Start them this way:

1. Find the subagent in the table. Paths are relative to this file. Turn the path into an absolute path.
2. Start a generic subagent with a fresh context, without the history of this chat.
3. Tell it to read that file completely first and to follow it. Give it the task, the files it needs and the limits from the table.
4. Wait until it reports. If it could not read the file, the result does not count.

If you have no tool that starts subagents, say so and stop. Do not play the part of the subagent yourself.

| Subagent | File | Use it for | Limits |
| --- | --- | --- | --- |
${rows.join('\n')}
`, 'lists the subagents for Codex')
  context.skillDirs.codex.push(dir)
}

export function buildCommands(context) {
  const {source, tree, plugin} = context
  const taken = new Set(source.skills.map(skill => skill.name))
  for (const command of source.commands) {
    const twin = taken.has(command.slug)
    const reason = twin ? 'the skill with the same name is used' : 'a small skill points to the command file'
    const plan = {claude: native(), codex: fallback(reason), antigravity: fallback(reason), grok: native()}
    if (command.shell) {
      tree.change(command.file, addNotes(tree.read(command.file), [SHELL_NOTE], plugin.date), 'a note on embedded shell commands')
      plan.grok = fallback('a note asks Grok to run the embedded shell commands')
    }
    const nested = command.name.includes(':')
    if (nested) plan.grok = fallback(`${reason}, because Grok skips commands in subfolders`)
    decide(context, 'command', command.name, plan)
    plugin.plans.push({feature: 'Commands', item: command.name, plan})
    if (twin) continue
    taken.add(command.slug)
    const dir = `adapters/skills/commands/${command.slug}`
    const notes = delegationNotes(command.text, dir, source.agents)
    if (/CLAUDE_PLUGIN_ROOT/.test(command.text)) notes.push(`The name CLAUDE_PLUGIN_ROOT means the folder of this plugin, which is \`${path.posix.relative(dir, '')}\` seen from this file.`)
    if (command.shell) notes.push('An exclamation mark followed by a command in backticks means that you run that command first and use its output.')
    if (/(?:^|\s)@[\w./-]+/m.test(command.text)) notes.push('An @ sign before a path means that you read that file.')
    tree.make(`${dir}/SKILL.md`, `---
name: ${command.slug}
description: ${quoted(command.description.slice(0, 1000))}
${command.manual ? 'disable-model-invocation: true\n' : ''}---

Read \`${relative(dir, command.file)}\` completely and follow it. The path is relative to this file.

- The text the user typed after the name of this skill replaces $ARGUMENTS. Its first word replaces $1, its second word $2, and so on.
${notes.map(note => `- ${note}\n`).join('')}- If you cannot read that file, say so and stop.
`, `the command ${command.name} for agents that cannot read it`)
    if (command.manual) policyFile(context, dir, 'only the user starts this command in Codex')
    for (const agent of nested ? ['codex', 'antigravity', 'grok'] : ['codex', 'antigravity']) if (plan[agent].status !== 'dropped') context.skillDirs[agent].push(dir)
  }
}

export function buildRules(context) {
  const {source, tree, plugin, name} = context
  const always = []
  for (const rule of source.rules) {
    const doc = parseDoc(tree.read(rule.copy ? rule.file : rule.shared))
    const trigger = {always: 'always_on', files: 'glob', task: 'model_decision', manual: 'manual'}[rule.mode]
    if (!/^(?:AGENTS|GEMINI)\.md$/.test(base(rule.shared)) && (rule.copy || field(doc, 'trigger') !== trigger)) {
      if (rule.mode === 'task' && !rule.description) setField(doc, 'description', quoted(firstParagraph(doc.body)))
      if (rule.mode === 'files') setField(doc, 'globs', quoted(rule.globs.join(', ')))
      repairHeader(doc)
      setField(doc, 'trigger', trigger)
      const text = addNotes(renderDoc(doc), [], plugin.date)
      if (rule.copy) tree.make(rule.shared, text, `the same rule as ${rule.file}, with a header for Antigravity`)
      else tree.change(rule.shared, text, 'header for Antigravity')
    }
    if (rule.bytes > 23500) plugin.problems.push(`The rule ${rule.name} is close to or over 24,000 bytes, where Antigravity cuts a rule off. Split it with edits in the decisions file.`)
    let plan
    if (rule.mode === 'always') {
      always.push(rule)
      plan = {claude: fallback('a startup hook loads the rule'), codex: fallback('a startup hook loads the rule, once you trust the hook'), antigravity: native(), grok: fallback('a skill asks Grok to read the rule first. Not enforced')}
    } else {
      const dir = `adapters/skills/rules/rule-${rule.name}`, manual = rule.mode === 'manual'
      const when = rule.mode === 'files' ? `Use when you read or change files that match ${rule.globs.join(', ')}.` : manual ? 'Use only when the user asks for this rule.' : 'Use when this topic comes up.'
      tree.make(`${dir}/SKILL.md`, `---
name: rule-${rule.name}
description: ${quoted(`${(rule.description || `The ${rule.name} rule`).replace(/\.?$/, '.')} ${when}`)}
${manual ? 'disable-model-invocation: true\n' : ''}---

Read \`${relative(dir, rule.shared)}\` completely and follow it for this task. The path is relative to this file. If you cannot read it, say so.
`, `the rule ${rule.name} for agents whose plugins have no rules`)
      if (manual) policyFile(context, dir, 'only the user starts this rule in Codex')
      const pointer = () => fallback('a small skill points to the rule')
      plan = {claude: pointer(), codex: pointer(), antigravity: native(), grok: pointer()}
      for (const agent of ['claude', 'codex', 'grok']) context.skillDirs[agent].push(dir)
    }
    plugin.plans.push({feature: rule.mode === 'always' ? 'Always-on rules' : 'Rules for certain files or tasks', item: rule.name, plan: decide(context, 'rule', rule.name, plan)})
  }
  if (!always.length) return
  tree.make('adapters/run/load-rules.mjs', template('load-rules.mjs'), 'loads the always-on rules at startup')
  const command = `node "\${CLAUDE_PLUGIN_ROOT}/adapters/run/load-rules.mjs" ${always.map(rule => `"${rule.shared}"`).join(' ')}`
  for (const agent of ['claude', 'codex']) (context.extraHooks[agent].SessionStart ??= []).push({hooks: [{type: 'command', command, timeout: 10}]})
  const dir = `adapters/skills/rules/${name}-rules`
  tree.make(`${dir}/SKILL.md`, `---
name: ${name}-rules
description: ${quoted(`Rules of the ${name} plugin that apply to every task. Read this skill at the start of each session, before any other work.`)}
---

Read these files completely and follow them for the whole session. Paths are relative to this file.

${always.map(rule => `- \`${relative(dir, rule.shared)}\``).join('\n')}
`, 'the always-on rules for Grok Build')
  context.skillDirs.grok.push(dir)
}

export function buildStyles(context) {
  const {source, tree, plugin} = context
  for (const style of source.styles) {
    const dir = `adapters/skills/styles/style-${style.slug}`
    tree.make(`${dir}/SKILL.md`, `---
name: style-${style.slug}
description: ${quoted(`Turns on the ${style.name} answer style for this chat. ${style.description}`.trim())}
disable-model-invocation: true
---

Read \`${relative(dir, style.file)}\` completely and write your answers in that style until the user asks you to stop. The path is relative to this file.
`, `the output style ${style.name} as a skill`)
    policyFile(context, dir, 'only the user starts this style in Codex')
    const skill = () => fallback('a skill that you turn on yourself')
    plugin.plans.push({feature: 'Output styles', item: style.name, plan: decide(context, 'style', style.name, {claude: native(), codex: skill(), antigravity: skill(), grok: skill()})})
    for (const agent of ['codex', 'antigravity', 'grok']) context.skillDirs[agent].push(dir)
  }
}

export function buildHooks(context) {
  const {source, tree, plugin, name, hooks, extraHooks, out} = context
  for (const entry of hooks) plugin.plans.push({feature: 'Hooks', item: `${entry.event}${entry.matcher ? ` on ${entry.matcher}` : ''}`, plan: entry.plan})
  if (hooks.length) {
    // One file holds every hook. The bridge finds the original commands in it.
    let all = source.hooks
    if (source.hookFiles.length !== 1 || source.hookFiles[0] !== 'hooks/hooks.json' || typeof source.manifests.claude?.hooks === 'object') {
      const text = toJson({hooks: source.hooks}).replace(/(?:\\")?\$\{?CLAUDE_PROJECT_DIR\}?(?:\\")?(?=[\\/]+\.claude\/)/g, () => '${CLAUDE_PLUGIN_ROOT}')
      tree.make('hooks/hooks.json', text, 'all hooks of the source in one file')
      all = JSON.parse(text).hooks
    }
    const own = {codex: {}, grok: {}, antigravity: {}}
    let bridge = false
    for (const entry of hooks) {
      const {event, group, handler, matcher, plan} = entry, hook = all[event][group].hooks[handler]
      for (const agent of ['codex', 'grok', 'antigravity']) {
        if (plan[agent].status === 'dropped') continue
        const translated = agent === 'antigravity' || plan[agent].bridge
        bridge ||= translated
        // Antigravity starts hooks in the plugin folder and does not fill in a variable.
        const script = agent === 'antigravity' ? 'node ./adapters/run/hook-bridge.mjs' : 'node "${CLAUDE_PLUGIN_ROOT}/adapters/run/hook-bridge.mjs"'
        const made = translated ? {type: 'command', command: `${script} ${agent} ${event} ${group} ${handler}`, ...(hook.timeout ? {timeout: hook.timeout} : {})} : {...hook}
        if (agent === 'antigravity') made.timeout = (hook.timeout ?? 60) + 5
        // Grok stops many hooks after 5 seconds if they name no limit.
        if (agent === 'grok' && !made.timeout && !['Stop', 'SubagentStop'].includes(event)) made.timeout = 60
        for (const target of plan[agent].target ?? [{event, matcher}]) {
          const flat = agent === 'antigravity' && !['PreToolUse', 'PostToolUse'].includes(target.event)
          ;(own[agent][target.event] ??= []).push(flat ? made : {...(target.matcher !== undefined ? {matcher: target.matcher} : {}), hooks: [made]})
        }
      }
    }
    const waits = agent => hooks.some(({plan}) => plan[agent].waits && plan[agent].status !== 'dropped')
    if (waits('antigravity')) (own.antigravity.PreInvocation ??= []).push({type: 'command', command: 'node ./adapters/run/hook-bridge.mjs antigravity deliver', timeout: 15})
    if (waits('grok')) for (const event of ['PostToolUse', 'PostToolUseFailure', 'Stop']) (own.grok[event] ??= []).push({hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/adapters/run/hook-bridge.mjs" grok deliver', timeout: 15}]})
    if (bridge) tree.make('adapters/run/hook-bridge.mjs', template('hook-bridge.mjs'), 'translates hooks for Antigravity, Codex and Grok Build')
    for (const [event, groups] of Object.entries(extraHooks.codex)) (own.codex[event] ??= []).push(...groups)
    tree.make('adapters/codex/hooks.json', toJson({hooks: own.codex}), 'the hooks that Codex gets')
    tree.make('adapters/grok/hooks.json', toJson({hooks: own.grok}), 'the hooks that Grok Build gets')
    if (Object.keys(own.antigravity).length) tree.make('hooks.json', toJson({[name]: own.antigravity}), 'the hooks that Antigravity gets')
    else if (tree.has('hooks.json') && !source.ownAntigravityHooks) fs.rmSync(path.join(out, 'hooks.json'))
  } else if (Object.keys(extraHooks.codex).length) tree.make('adapters/codex/hooks.json', toJson({hooks: extraHooks.codex}), 'the startup hook that loads the rules in Codex')
  if (Object.keys(extraHooks.claude).length) tree.make('adapters/claude/hooks.json', toJson({hooks: extraHooks.claude}), 'the startup hook that loads the rules in Claude Code')
}

export function buildServers(context) {
  const {source, tree, plugin, servers} = context
  if (!servers.length) return
  for (const server of servers) plugin.plans.push({feature: 'MCP servers', item: server.name, plan: server.plan})
  // Claude Code reads .mcp.json or its manifest. Sources for other agents use other file names.
  if (!source.files.includes('.mcp.json') && !source.manifests.claude?.mcpServers) tree.make('.mcp.json', toJson({mcpServers: source.servers}), 'the MCP servers that Claude Code gets')
  const pick = agent => Object.fromEntries(servers.filter(server => server.plan[agent].status !== 'dropped').map(server => [server.name, server.config[agent] ?? server.server]))
  tree.make('adapters/codex/mcp.json', toJson({mcpServers: pick('codex')}), 'the MCP servers that Codex gets')
  const antigravity = pick('antigravity')
  if (Object.keys(antigravity).length && !source.files.includes('mcp_config.json')) tree.make('mcp_config.json', toJson({mcpServers: antigravity}), 'the MCP servers that Antigravity gets')
  const unchanged = source.files.includes('.mcp.json') && !source.manifests.claude?.mcpServers && servers.every(server => server.plan.grok.status === 'native' && !server.config.grok)
  if (unchanged) return
  tree.make('adapters/grok/mcp.json', toJson({mcpServers: pick('grok')}), 'the MCP servers that Grok Build gets')
  context.grokServers = true
}

// Parts that no adapter can carry over.
export function buildRest(context) {
  const {source, plugin} = context
  const add = (feature, item, agents, other) => plugin.plans.push({feature, item, plan: Object.fromEntries(AGENTS.map(agent => [agent, agents.includes(agent) ? native() : {...other}]))})
  if (source.bin.length) add('Programs in bin/', words(source.bin.map(item => item.name)), ['claude'], fallback('skills start them by their path'))
  if (source.lsp) add('Language servers', 'language servers', ['claude', 'grok'], {status: 'dropped', reason: 'plugins there cannot add language servers'})
  for (const event of source.cursorHooks) add('Hooks', event, [], {status: 'dropped', reason: 'the hook is written for the events of the Cursor app'})
  for (const label of source.claudeOnly) add(label, label, ['claude'], {status: 'dropped', reason: 'only Claude Code plugins have this'})
}
