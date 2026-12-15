// Writes the README of a converted plugin, the feature table and the GitHub description.
import {AGENTS, TITLES} from './lib.mjs'

const ORDER = ['Skills', 'Subagents', 'Commands', 'Hooks', 'MCP servers', 'Always-on rules', 'Rules for certain files or tasks', 'Output styles', 'Programs in bin/', 'Language servers']
const WORDS = {native: 'Native', fallback: 'Fallback', dropped: 'Dropped'}
const place = feature => ORDER.includes(feature) ? ORDER.indexOf(feature) : ORDER.length

export function featureTable(plans) {
  const features = [...new Set(plans.map(plan => plan.feature))].sort((a, b) => place(a) - place(b))
  const rows = [], reasons = []
  for (const feature of features) {
    const items = plans.filter(plan => plan.feature === feature)
    const cells = AGENTS.map(agent => {
      const count = status => items.filter(item => item.plan[agent].status === status).length
      const kinds = Object.keys(WORDS).filter(count)
      return kinds.length === 1 ? WORDS[kinds[0]] : kinds.map(kind => `${WORDS[kind]} (${count(kind)})`).join(', ')
    })
    rows.push(`| ${feature} (${items.length}) | ${cells.join(' | ')} |`)

    // Equal reasons share one line, so the list stays short.
    const groups = new Map()
    for (const item of items) for (const agent of AGENTS) {
      const {status, reason, note} = item.plan[agent]
      for (const text of [status !== 'native' && `${WORDS[status]}: ${reason}`, note && `Note: ${note}`].filter(Boolean)) {
        if (!groups.has(text)) groups.set(text, {agents: new Set(), items: new Set()})
        groups.get(text).agents.add(TITLES[agent])
        groups.get(text).items.add(item.item)
      }
    }
    for (const [text, group] of groups) {
      const names = [...group.items]
      const which = names.length === items.length ? '' : ` (${names.slice(0, 4).map(name => `\`${name}\``).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''})`
      reasons.push(`- ${feature}${which} in ${[...group.agents].join(', ')}. ${text}.`)
    }
  }
  return {table: [`| Feature | ${AGENTS.map(agent => TITLES[agent]).join(' | ')} |`, '| --- | --- | --- | --- | --- |', ...rows].join('\n'), reasons}
}

const firstSentence = text => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return (flat.match(/^.*?[.!?](?=\s+["A-Z(]|$)/)?.[0] ?? flat).replace(/[.!?]+$/, '')
}

export function installBlocks(publisher, repo, name, marketplace = name) {
  return [
    ['Claude Code', [`claude plugin marketplace add ${publisher}/${repo}`, `claude plugin install ${name}@${marketplace}`]],
    ['Codex CLI', [`codex plugin marketplace add ${publisher}/${repo}`, `codex plugin add ${name}@${marketplace}`]],
    ['Antigravity', [`agy plugin install https://github.com/${publisher}/${repo}`]],
    ['Grok Build CLI', [`grok plugin install ${publisher}/${repo} --trust`]],
  ]
}

export function writeReadme(context) {
  const {plugin, tree, name, meta, summary, displayName} = context, {origin, license, sub} = plugin
  const short = firstSentence(summary), {table, reasons} = featureTable(plugin.plans)
  const licenses = [...new Set(license.items.map(item => item.id))].join(', ')
  const file = license.items.find(item => item.file)?.file?.split(', ')[0] ?? ''
  const local = [sub && file.startsWith(sub + '/') ? file.slice(sub.length + 1) : file, file.split('/').pop()].find(item => item && tree.has(item))
  const commit = `https://github.com/${origin.owner}/${origin.repo}/tree/${origin.commit}${sub ? `/${sub}` : ''}`
  const lines = [
    `# ${displayName}`, '', `${short}.`, '',
    `Unofficial conversion of [${origin.owner}/${origin.repo}](${commit}) at commit \`${origin.commit}\`. Original author: ${meta.author.name}. License: ${local ? `[${licenses}](${local})` : licenses}.`, '',
    `[CHANGES.md](CHANGES.md) lists every changed file.${tree.has('UPSTREAM_README.md') ? ' [UPSTREAM_README.md](UPSTREAM_README.md) is the original README.' : ''}`, '',
    '## Installation', '',
  ]
  for (const [title, commands] of installBlocks(origin.publisher ?? origin.owner, origin.target ?? origin.repo, name, context.marketplace)) {
    lines.push(`### ${title}`, '', '```sh', ...commands, '```', '')
    if (title === 'Grok Build CLI') lines.push("`--trust` lets the plugin's hooks and MCP servers run.", '')
  }
  lines.push('## What each agent gets', '', table, '')
  if (reasons.length) lines.push(...reasons, '')
  tree.make('README.md', lines.join('\n').trimEnd() + '\n', 'the README of this conversion')

  // GitHub allows 350 characters.
  const ending = ' (unofficial conversion for Claude Code, Codex, Antigravity and Grok Build).', room = 350 - ending.length
  plugin.description = (short.length > room ? short.slice(0, room - 3) + '...' : short) + ending
}
