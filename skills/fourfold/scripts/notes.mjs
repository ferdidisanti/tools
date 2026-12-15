// Short notes that tell an agent how to read a file that was written for Claude Code.
import path from 'node:path'
import {parseDoc, renderDoc} from './lib.mjs'

const DELEGATES = /\bsub-?agents?\b|\b(?:Task|Agent) tool\b|\bsubagent_type\b|\b(?:dispatch|spawn|launch)(?:es|ing)?\b[^.\n]{0,40}\bagents?\b/i
const WAITS = /\bwait(?:s|ing)? (?:for|until)\b[^.\n]{0,80}\b(?:reports?|results?|finish(?:es|ed)?|complet\w+|return(?:s|ed)?|agents?|reviewers?|subagents?|all|every)\b/i

export const relative = (from, to) => {
  const link = path.posix.relative(from || '.', to)
  return link.startsWith('.') ? link : './' + link
}
export const mentions = (text, name) => new RegExp(`(?<![\\w-])${name.replace(/[^\w-]/g, '.')}(?![\\w-])`).test(text)

// Adds a change notice, and notes if there are any, below the header of a Markdown file.
export function addNotes(text, notes, date, ending) {
  const doc = parseDoc(text)
  const block = `<!-- Changed by the Fourfold conversion on ${date}. See CHANGES.md. -->\n` +
    (notes.length ? `> Notes for the agent that reads this file:\n${notes.map(note => `> - ${note}`).join('\n')}\n` : '')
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
  if (used.length && !handled) notes.push(`Codex has no registered subagents. There, start a generic subagent with a fresh context and tell it to read the persona file first: ${used.map(agent => `\`${agent.name}\` is \`${relative(dir, agent.shared)}\``).join(', ')}. The other agents start the registered subagent by name.`)
  if (!WAITS.test(text)) notes.push('In Antigravity, subagents run in the background. Wait for the result message of every subagent you started before you give your final answer.')
  if (!/\bno (?:[\w-]+ ){0,3}sub-?agent tool\b|\bwithout subagents?\b|\bif subagents? (?:are|is) (?:not|un)/i.test(text)) notes.push('If you have no tool that starts subagents, say so and stop, unless the text below gives another way. Do not play the part of a subagent yourself.')
  return notes
}

export function placeholderNotes(text, dir) {
  const notes = []
  if (coversAll(text)) return notes
  if (/\$\{?CLAUDE_PLUGIN_ROOT/.test(text)) notes.push(`If the name CLAUDE_PLUGIN_ROOT is still visible below, it means the folder of this plugin, which is \`${path.posix.relative(dir || '.', '') || '.'}\` seen from this file.`)
  if (/\$\{?CLAUDE_SKILL_DIR/.test(text)) notes.push('If the name CLAUDE_SKILL_DIR is still visible below, it means the folder of this file.')
  if (/\$ARGUMENTS|\$\{ARGUMENTS/.test(text)) notes.push('If the word ARGUMENTS with a dollar sign is still visible below, it means the text the user typed after the skill name.')
  return notes
}

export const SHELL_NOTE = 'If a line below still shows an exclamation mark followed by a command in backticks, run that command first and use its output.'
export const LONG_NOTE = name => `This file is long and ends with the line "End of skill ${name}". If your copy stops before that line, read the rest of this SKILL.md from disk before you start, in parts of at most 700 lines and 40,000 bytes.`
