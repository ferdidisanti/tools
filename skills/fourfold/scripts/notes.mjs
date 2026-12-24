// Short notes that tell an agent how to read a file that was written for Claude Code.
// A note is {for: [agents], text}. A file that one agent reads gets only the notes for that agent.
import path from 'node:path'
import {TITLES, parseDoc, renderDoc} from './lib.mjs'

const OTHERS = ['codex', 'antigravity', 'grok']
const DELEGATES = /\bsub-?agents?\b|\b(?:Task|Agent) tool\b|\bsubagent_type\b|\b(?:dispatch|spawn|launch)(?:es|ing)?\b[^.\n]{0,40}\bagents?\b/i
const WAITS = /\bwait(?:s|ing)? (?:for|until)\b[^.\n]{0,80}\b(?:reports?|results?|finish(?:es|ed)?|complet\w+|return(?:s|ed)?|agents?|reviewers?|subagents?|all|every)\b/i

export const relative = (from, to) => {
  const link = path.posix.relative(from || '.', to)
  return link.startsWith('.') ? link : './' + link
}
export const mentions = (text, name) => text.includes(name) && new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, '.')}(?![\\w-])`).test(text)

const label = agents => agents.length === 4 ? '' : OTHERS.every(agent => agents.includes(agent)) ? 'Outside Claude Code: ' : `${agents.map(agent => TITLES[agent]).join(', ')}: `
export const notesFor = (notes, agent) => notes.filter(note => note.for.includes(agent)).map(note => note.text)

// Adds a change notice, and notes if there are any, below the header of a Markdown file.
export function addNotes(text, notes, date, ending) {
  const doc = parseDoc(text)
  const block = `<!-- Changed by the Fourfold conversion on ${date}. See CHANGES.md. -->\n` + notes.map(note => `> - ${label(note.for)}${note.text}\n`).join('')
  doc.body = `${block}\n${doc.body.replace(/^\n+/, '')}${ending ? `\n${ending}\n` : ''}`
  return renderDoc(doc)
}

// True for a file that already tells several agents what to do.
const coversAll = text => /Claude Code/.test(text) && /\bCodex\b|spawn_agent/.test(text) && /Antigravity|invoke_subagent|\.gemini\//.test(text)

export function delegationNotes(raw, dir, agents) {
  const text = raw.replace(/\s+/g, ' ')
  if (!DELEGATES.test(text)) return []
  const notes = []
  // Some sources already explain what to do in Codex. Leave those alone.
  const handled = coversAll(text) || /spawn_agent|\bCodex\b/.test(text) && /\bagents\//.test(text)
  const used = agents.filter(agent => mentions(text, agent.name))
  if (used.length && !handled) notes.push({for: ['codex'], text: `start each named subagent as a generic subagent with a fresh context, and tell it to read its file first: ${used.map(agent => `\`${agent.name}\` is \`${relative(dir, agent.shared)}\``).join(', ')}.`})
  if (!WAITS.test(text)) notes.push({for: ['antigravity'], text: 'subagents run in the background. Wait for the result of every subagent before your final answer.'})
  return notes
}

// The names stand without "$" and braces, because Claude Code and Grok Build would fill them in here too.
export function placeholderNotes(text, dir) {
  if (coversAll(text)) return []
  const parts = []
  if (/\$\{?CLAUDE_PLUGIN_ROOT/.test(text)) parts.push(`CLAUDE_PLUGIN_ROOT is \`${path.posix.relative(dir || '.', '') || '.'}\` seen from this file`)
  if (/\$\{?CLAUDE_SKILL_DIR/.test(text)) parts.push('CLAUDE_SKILL_DIR is the folder of this file')
  if (/\$\{?ARGUMENTS/.test(text)) parts.push('ARGUMENTS is the text the user typed after the skill name')
  return parts.length ? [{for: OTHERS, text: `if these names are not filled in, ${parts.join(', and ')}.`}] : []
}

// Tools with the same job under another name, and tools that need a word of explanation.
const RENAMED = {codex: {TodoWrite: 'update_plan'}, antigravity: {AskUserQuestion: 'ask_question'}, grok: {TodoWrite: 'todo_write', AskUserQuestion: 'ask_user_question'}}
const TOOLS = {codex: {AskUserQuestion: '`request_user_input`, or a plain question if you do not have it'}, antigravity: {TodoWrite: 'a task list in your answer'}}
const SHELL = /(^|[^`\w])!`([^`\n]+)`/g

// Links in a text that moves from one folder to another.
export const moveLinks = (text, from, dir) => text.replace(/(\]\(\s*<?)([^)\s>#]+)/g, (whole, start, link) => /^[a-z][\w+.-]*:|^[/#$]/i.test(link) ? whole : start + path.posix.relative(dir, path.posix.join(from, link)))

// The text of a command, rule or style, written out for one agent as if it had been made for it.
export function nativeText(body, {agent, from, dir, agents = [], args = false}) {
  for (const [name, own] of Object.entries(RENAMED[agent] ?? {})) body = body.replace(new RegExp(`\\b${name}\\b`, 'g'), own)
  const lines = []
  let fence = ''
  for (const line of body.trim().split('\n')) {
    const mark = line.match(/^\s*(```+|~~~+)(!?)/)
    if (mark && !fence) { fence = mark[1]; if (mark[2]) lines.push('Run this first and use its output:', ''); lines.push(mark[2] ? line.replace('!', 'sh') : line); continue }
    if (mark && fence && mark[1].startsWith(fence)) { fence = ''; lines.push(line); continue }
    lines.push(fence ? line : moveLinks(line.replace(SHELL, (_, start, command) => `${start}\`${command}\` (run this first and use its output)`), from, dir))
  }
  const notes = notesFor(delegationNotes(body, dir, agents), agent)
  if (/\$\{?CLAUDE_PLUGIN_ROOT/.test(body)) notes.push(`\`CLAUDE_PLUGIN_ROOT\` is the folder of this plugin, \`${path.posix.relative(dir, '')}\` seen from this file.`)
  if (args && /\$\{?ARGUMENTS|\$\d/.test(body)) {
    const counted = /\$0|ARGUMENTS\[0\]/.test(body)
    notes.push(`\`$ARGUMENTS\` is the text the user typed after the name of this skill.${/\$\d|ARGUMENTS\[/.test(body) ? ` Numbered placeholders are its words${counted ? ', counted from 0' : ' in order'}.` : ''}`)
  }
  if (args && /(?:^|\s)@[\w$][\w${}./-]*[./][\w./-]+/m.test(body)) notes.push('`@` before a path means: read that file.')
  const tools = Object.entries(TOOLS[agent] ?? {}).filter(([name]) => mentions(body, name)).map(([name, own]) => `\`${name}\` is ${own}`)
  if (tools.length) notes.push(`${tools.join('. ')}.`)
  return (notes.length ? notes.map(note => `- ${note[0].toUpperCase()}${note.slice(1)}\n`).join('') + '\n' : '') + lines.join('\n') + '\n'
}

export const SHELL_NOTE = {for: OTHERS, text: 'an exclamation mark before a command in backticks means: run that command first and use its output.'}
export const FORK_NOTE = {for: OTHERS, text: 'run this skill in a separate subagent with a fresh context if you can.'}
export const LONG_NOTE = name => ({for: ['antigravity'], text: `this file ends with the line "End of skill ${name}". If your copy stops earlier, read the rest from disk first, in parts of at most 700 lines and 40,000 bytes.`})
