#!/usr/bin/env node
// Command line of the Fourfold skill. Run it without arguments for help.
import fs from 'node:fs'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {AGENTS, Stop, TITLES, findCli, isFile, readJson, slash, startCli, toJson} from './lib.mjs'
import {askAccount, fetchRepo} from './fetch.mjs'
import {base, pluginFolders} from './scan.mjs'
import {convert, inspect, nameProblem} from './convert.mjs'
import {check, validate} from './check.mjs'
import {testInstall} from './install.mjs'
import {fingerprint, publish} from './publish.mjs'
import {featureTable} from './readme.mjs'

const HELP = `Usage: node fourfold.mjs COMMAND [options]

  convert URL                    Build the plugin in fourfold-out/REPO, check it and test the install in temporary profiles.
      --plugin NAME              The plugin to convert, if the repo lists several.
      --name NAME                Name of the plugin. Default: its name in the source.
      --repo NAME                Name of the new repo. Default: the source repo, or the plugin if it is one of several.
      --decisions FILE           Choices for this conversion (see references/decisions.md).
      --license-reviewed TEXT    The user has read a custom, mixed or non-commercial license and agrees.
      --account NAME             GitHub account for the README. Default: the account of the GitHub CLI.
      --replace                  Replace the output of an earlier conversion.
      --no-install               Leave the install test out.
  inspect URL                    Show the parts and licenses only.
  check FOLDER                   Check a plugin folder again.
  install FOLDER                 Test the install again.
      --github OWNER/REPO        Install the published repo instead of the folder.
      --agent NAME               Test one agent only (${AGENTS.join(', ')}).
  publish FOLDER --approved OWNER/REPO
                                 Create the GitHub repo and push, after the user agreed.
      --permission TEXT          The user's statement that the author permits publishing.
      --license-reviewed TEXT    As above.
  versions                       Compare the installed CLIs with the tested versions.

Common options: --out FOLDER (default: fourfold-out), --json`

const reportFile = folder => path.resolve(folder).replace(/[\\/]+$/, '') + '.report.json'
const loadReport = folder => isFile(reportFile(folder)) ? readJson(reportFile(folder)) : null
const saveReport = (folder, report) => fs.writeFileSync(reportFile(folder), toJson(report))
const bullets = (items, show = item => item) => items.map(item => `- ${show(item)}`).join('\n')
// Long lists cost the reader tokens. The report file always has all of it.
const some = (items, limit) => items.length > limit ? `${items.slice(0, limit).join(', ')} and ${items.length - limit} more` : items.join(', ')
const cut = (text, limit = 160) => text.length > limit ? text.slice(0, limit - 3) + '...' : text

function printLicense(license) {
  const open = license.verdict === 'open'
  console.log(`License: ${license.verdict.toUpperCase()}. ${license.reason}`)
  if (open) return
  const groups = new Map()
  for (const item of license.items) if (item.state !== 'open' || license.verdict === 'review' && !license.items.some(other => other.state !== 'open')) { const key = `${item.id}${item.file ? `, from ${item.file}` : ''}`; groups.set(key, [...(groups.get(key) ?? []), item.name]) }
  console.log(bullets([...groups].slice(0, 12), ([key, names]) => `${key}: ${some(names, 3)}`))
}

function printResult(result) {
  console.log(`\nCheck: ${result.ok ? 'PASSED' : 'FAILED'}. Validators: ${Object.entries(result.validators).map(([agent, value]) => `${TITLES[agent]} ${value}`).join('; ')}`)
  if (result.errors.length) console.log(bullets(result.errors.slice(0, 25), item => cut(item, 600)) + (result.errors.length > 25 ? `\n- and ${result.errors.length - 25} more in the report` : ''))
  if (result.warnings.length) console.log('Warnings:\n' + bullets(result.warnings.slice(0, 10), item => cut(item, 300)))
}

function printRunners(runners) {
  const agents = item => item.agents.length === AGENTS.length ? '' : ` [${item.agents.join(', ') || 'no agent'}]`
  const lines = [
    ...runners.hooks.map(item => `Hook ${item.event}${item.matcher ? ` on ${item.matcher}` : ''}: ${cut(item.runs)}${agents(item)}`),
    ...runners.added.map(item => `Added: ${cut(item.runs)}, which ${item.why}${agents(item)}`),
    ...runners.servers.map(item => `MCP server ${item.name}: ${cut(item.runs)}${item.remote ? ' (remote)' : ''}${agents(item)}`),
  ]
  const embedded = [...new Set(runners.embedded.map(item => item.runs))]
  if (embedded.length) lines.push(`Commands embedded in text: ${some(embedded.map(item => `\`${cut(item, 60)}\``), 6)}`)
  const folders = new Map()
  for (const file of runners.scripts) { const folder = file.includes('/') ? path.posix.dirname(file) + '/' : file; folders.set(folder, (folders.get(folder) ?? 0) + 1) }
  if (folders.size) lines.push(`Scripts: ${some([...folders].map(([folder, count]) => `${count} in ${folder}`), 8)}`)
  console.log(lines.length ? `\nRuns code:\n${bullets(lines)}` : '\nNothing in the plugin runs code.')
}

function printInstall(result) {
  console.log(`\nInstall test${result.source === 'local folder' ? '' : ` from ${result.source}`}: ${result.ok ? 'PASSED' : Object.values(result.results).some(item => item.status === 'failed') ? 'FAILED' : 'INCOMPLETE, not every agent was tested'}`)
  const tested = readJson(new URL('../references/versions.json', import.meta.url))
  for (const [agent, item] of Object.entries(result.results)) {
    const found = Object.entries(item.found ?? {}).filter(([, count]) => count).map(([key, count]) => `${count} ${key}`).join(', ')
    console.log(`- ${TITLES[agent]}: ${item.status}${item.reason ? `, ${item.reason}` : ''}${found ? `, found ${found}` : ''}`)
    for (const failure of item.failures ?? []) console.log(`  - ${cut(failure, 700)}`)
    const version = item.version?.match(/\d+\.\d+\.\d+/)?.[0]
    if (item.status === 'failed' && version && !tested[agent].versions.includes(version)) console.log(`  - Version ${version} is newer or older than the tested ${tested[agent].versions.join(', ')}. Its format may differ: ${tested[agent].docs.join(' ')}`)
  }
  if (!result.realProfilesUnchanged) console.log('WARNING: plugin settings in a real profile changed during the test. Another session may have done this. Look into it.')
}

// Paths that were missing in the source too. The texts that an agent reads first come first, and adapters only repeat them.
function lookAt(examples) {
  const own = examples.filter(item => !/^(?:adapters|\.claude-plugin)\//.test(item.file)), first = own.filter(item => /(?:^|\/)SKILL\.md$|^(?:commands|agents)\//.test(item.file))
  const shown = [...first, ...own.filter(item => !first.includes(item))].slice(0, 6), rest = own.length - shown.length
  return shown.map(item => `${item.file} names files that the source does not have either: ${some(item.refs, 4)}`).concat(rest ? [`${rest} more files do the same. The report lists them under check.examples.`] : [])
}

// Finds the plugin that the user means, and what the marketplace file says about it.
function choosePlugin(found, work, wanted) {
  const listed = pluginFolders(path.join(work, found.sub), found), join = folder => [found.sub, folder].filter(Boolean).join('/')
  if (found.sub && !listed.length) {
    const same = pluginFolders(work, found).filter(item => item.folder === found.sub)
    return {sub: found.sub, entry: (same.find(item => item.name === wanted) ?? same[0])?.entry, one: true}
  }
  const pick = wanted ? listed.find(item => item.name === wanted) : listed.length === 1 ? listed[0] : null
  if (wanted && !pick) throw new Stop(`The repo lists no plugin named "${wanted}".${listed.length ? ` It lists: ${listed.map(item => item.name).join(', ')}.` : ''}`, 1)
  if (listed.length > 1 && !pick) throw new Stop(`This repo lists ${listed.length} plugins. Each one becomes its own repo. Ask the user which one to convert, then add --plugin NAME:\n${bullets(listed, item => `${item.name}${item.elsewhere ? ` (${item.elsewhere})` : ''}${item.entry.description ? `: ${cut(item.entry.description.replace(/\s+/g, ' '), 90)}` : ''}`)}`)
  if (pick?.elsewhere) throw new Stop(`The plugin ${pick.name} is in another repo. Convert ${pick.elsewhere} instead.`)
  const shared = Boolean(pick) && listed.filter(item => item.folder === pick.folder).length > 1
  return {sub: pick ? join(pick.folder) : found.sub, entry: pick?.entry, shared, one: listed.length > 1}
}

async function main() {
  const {values: options, positionals: [command, target]} = parseArgs({allowPositionals: true, options: {
    decisions: {type: 'string'}, 'license-reviewed': {type: 'string'}, account: {type: 'string'}, repo: {type: 'string'}, replace: {type: 'boolean'}, plugin: {type: 'string'}, name: {type: 'string'}, 'no-install': {type: 'boolean'}, github: {type: 'string'}, agent: {type: 'string'},
    approved: {type: 'string'}, permission: {type: 'string'}, out: {type: 'string', default: 'fourfold-out'}, json: {type: 'boolean'}, help: {type: 'boolean', short: 'h'},
  }})
  if (!command || options.help) return console.log(HELP)
  if (command === 'versions') return versions()
  if (!target) throw new Stop(HELP, 1)
  const reviewed = options['license-reviewed']

  if (command === 'inspect' || command === 'convert') {
    const decisions = options.decisions ? readJson(options.decisions) : {}
    if (options.name) decisions.name = options.name
    const work = path.resolve(options.out, '.source'), account = options.account ?? (command === 'convert' ? askAccount() : null)
    const found = fetchRepo(target, work, {reuse: Boolean(options.decisions || options.name || options.plugin || reviewed)})
    const {sub, entry, shared, one} = choosePlugin(found, work, options.plugin)
    const origin = {owner: found.owner, repo: found.repo, commit: found.commit}
    const inspected = inspect({repoDir: work, sub, origin, decisions, entry, shared}), {source, license} = inspected
    if (options.json && command === 'inspect') return console.log(toJson({origin, folder: sub, license, manifests: Object.keys(source.manifests), skills: source.skills.map(({text, ...item}) => item), commands: source.commands.map(({text, ...item}) => item), agents: source.agents.map(({text, ...item}) => item), hooks: source.hooks, servers: source.servers, rules: source.rules.map(({body, ...item}) => item), styles: source.styles, scripts: source.scripts, problems: source.problems}))
    const name = decisions.name ?? source.manifest.name ?? (sub ? base(sub) : found.repo)
    Object.assign(origin, {publisher: await account ?? found.owner, target: options.repo ?? (one ? name : found.repo)})
    if (!/^[\w.-]+$/.test(origin.target)) throw new Stop(`"${origin.target}" is not a valid repo name.`, 1)
    const counts = {skills: source.skills.length, commands: source.commands.length, subagents: source.agents.length, hooks: Object.values(source.hooks).flat().length, 'MCP servers': Object.keys(source.servers).length, rules: source.rules.length, 'output styles': source.styles.length}
    console.log(`${found.owner}/${found.repo}${sub ? `, folder ${sub}` : ''} at ${found.commit.slice(0, 12)}: ${Object.entries(counts).filter(([, count]) => count).map(([kind, count]) => `${count} ${kind}`).join(', ') || 'no parts found'}`)
    printLicense(license)
    if (license.verdict === 'review') {
      const terms = [...new Set(license.items.filter(item => item.file && item.state !== 'open').map(item => item.file))]
      if (terms.length) console.log('Show the user these terms:\n' + bullets(terms, file => slash(path.join(work, file.split(', ')[0]))))
      if (!reviewed && command === 'convert') throw new Stop('\nStopped because of the license. After the user has read the terms and agreed, convert again with --license-reviewed "TEXT".')
    }
    if (license.localOnly) console.log('WARNING: this plugin may only be used locally. Publishing needs the permission of the author.')
    const refused = nameProblem(name)
    if (refused) throw new Stop(refused)
    if (command === 'inspect') return

    const out = path.resolve(options.out, origin.target)
    if (fs.existsSync(out)) {
      if (!options.replace || !loadReport(out)) throw new Stop(`${slash(out)} already exists. Use --replace if it is an earlier conversion that can go.`, 1)
      fs.rmSync(out, {recursive: true, force: true})
    }
    const plugin = convert({repoDir: work, sub, origin, out, decisions, date: new Date().toISOString().slice(0, 10), inspected})
    const strip = file => sub ? file.startsWith(sub + '/') ? file.slice(sub.length + 1) : null : file
    const placed = new Map([...source.files].map(file => [slash(path.relative(source.root, source.disk(file))), file]))
    const executable = found.executable.map(strip).filter(Boolean).map(file => placed.get(file) ?? file).map(file => plugin.moves.get(file) ?? file)
    // The copy keeps the mode of each file, but not on Windows, so the report names them for publishing.
    const report = {origin, folder: sub, publisher: origin.publisher, name: plugin.name, description: plugin.description, license: {...license, texts: license.texts.filter(file => !plugin.removed.includes(strip(file))), reviewed: reviewed ?? null}, plans: plugin.plans, codeRunners: plugin.codeRunners, problems: plugin.problems, notes: plugin.notes, review: plugin.review, notBundled: decisions.notBundled ?? [], executable, gone: [...plugin.removed, ...plugin.moves.keys()]}
    if (found.submodules.some(item => strip(item))) report.problems.push(`The source uses submodules, which were not downloaded: ${found.submodules.join(', ')}.`)
    const [, install] = await Promise.all([finishCheck(out, report), options['no-install'] ? null : testInstall(out)])
    if (install) report.install = {...install, fingerprint: report.check.fingerprint}
    saveReport(out, report)
    if (options.json) console.log(toJson(report))
    const {table, reasons} = featureTable(plugin.plans)
    console.log(`\n${table}${reasons.length ? `\n\n${reasons.join('\n')}` : ''}`)
    if (plugin.notes.length) console.log('\nNotes:\n' + bullets(plugin.notes.slice(0, 8)))
    printRunners(plugin.codeRunners)
    printResult(report.check)
    if (install) printInstall(install)
    const look = [...plugin.review, ...lookAt(report.check.examples)]
    if (look.length) console.log('\nLook at these places:\n' + bullets(look))
    console.log(`\nGitHub: ${origin.publisher}/${origin.target}, "${plugin.description}"\nPlugin folder: ${slash(out)}\nReport: ${slash(reportFile(out))}`)
    if (!report.check.ok || install && Object.values(install.results).some(item => item.status === 'failed')) process.exitCode = 2
    return
  }

  if (command === 'check') {
    const report = loadReport(target)
    const result = await finishCheck(target, report ?? {problems: [], notBundled: []}, Boolean(report))
    if (options.json) console.log(toJson(result)); else printResult(result)
    if (!result.ok) process.exitCode = 2
    return
  }
  if (command === 'install') {
    if (options.agent && !AGENTS.includes(options.agent)) throw new Stop(`Unknown agent "${options.agent}". Use ${AGENTS.join(', ')}.`, 1)
    const result = await testInstall(target, {remote: options.github ?? null, agents: options.agent ? [options.agent] : AGENTS})
    const report = loadReport(target)
    if (report && !options.agent) { report[options.github ? 'published' : 'install'] = {...result, fingerprint: fingerprint(target)}; saveReport(target, report) }
    if (options.json) console.log(toJson(result)); else printInstall(result)
    if (!result.ok) process.exitCode = 2
    return
  }
  if (command === 'publish') {
    const report = loadReport(target)
    if (!report) throw new Stop('There is no report for this folder. Convert it first.', 1)
    const result = publish(target, report, {approved: options.approved, permission: options.permission, licenseReviewed: reviewed ?? report.license.reviewed})
    saveReport(target, {...report, repository: result, permission: options.permission ?? null})
    return console.log(`Published ${result.url}\nNow test it: node fourfold.mjs install "${target}" --github ${options.approved}`)
  }
  throw new Stop(`Unknown command "${command}".\n\n${HELP}`, 1)
}

async function finishCheck(folder, report, save = true) {
  const licenses = (report.license?.texts ?? []).map(file => { const own = report.folder && file.startsWith(report.folder + '/') ? file.slice(report.folder.length + 1) : file; return report.folder && own === file ? base(file) : own })
  const result = check(folder, {notBundled: report.notBundled, plans: report.plans, licenses: [...new Set(licenses)], gone: report.gone})
  const {errors, warnings, validators} = await validate(folder)
  result.errors = [...(report.problems ?? []), ...result.errors, ...errors]
  result.warnings.push(...warnings)
  result.validators = validators
  result.ok = !result.errors.length
  if (save) { report.check = {...result, fingerprint: fingerprint(folder)}; saveReport(folder, report) }
  return result
}

async function versions() {
  const tested = readJson(new URL('../references/versions.json', import.meta.url))
  const lines = await Promise.all([['claude', 'claude'], ['codex', 'codex'], ['antigravity', 'agy'], ['grok', 'grok']].map(async ([agent, command]) => {
    const cli = findCli(command), version = cli ? (await startCli(cli, ['--version'])).out.match(/\d+\.\d+\.\d+/)?.[0] : null
    return `- ${TITLES[agent]}: ${version ?? 'not installed'}, tested with ${tested[agent].versions.join(', ')}`
  }))
  console.log(lines.join('\n'))
}

main().catch(error => {
  if (!(error instanceof Stop)) throw error
  console.error(error.message)
  process.exitCode = error.code
})
