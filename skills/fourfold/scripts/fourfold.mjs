#!/usr/bin/env node
// Command line of the Fourfold skill. Run it without arguments for help.
import fs from 'node:fs'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {AGENTS, Stop, TITLES, findCli, isFile, readJson, readText, runCli, slash, toJson} from './lib.mjs'
import {fetchRepo, signedInAccount} from './fetch.mjs'
import {base, pluginFolders, sourceManifests} from './scan.mjs'
import {convert, inspect} from './convert.mjs'
import {check} from './check.mjs'
import {testInstall} from './install.mjs'
import {fingerprint, publish} from './publish.mjs'
import {featureTable} from './readme.mjs'

const HELP = `Usage: node fourfold.mjs COMMAND [options]

  versions                       Compare the installed CLIs with the versions this skill was tested with.
  inspect URL                    Download a repo and show its parts and licenses. Nothing is converted.
  convert URL                    Build the plugin in fourfold-out/REPO and check it.
      --decisions FILE           Choices for this conversion (see references/decisions.md).
      --license-reviewed TEXT    The user has read a custom, mixed or non-commercial license and agrees.
      --repo NAME                Name of the new repo. Default: the name of the source repo.
      --account NAME             GitHub account for the README. Default: the account of the GitHub CLI.
      --replace                  Replace the output of an earlier conversion.
  check FOLDER                   Check a plugin folder again.
  install FOLDER                 Install the folder in temporary profiles of all four agents.
      --github OWNER/REPO        Install the published repo instead of the folder.
      --agent NAME               Test one agent only (${AGENTS.join(', ')}).
  publish FOLDER --approved OWNER/REPO
                                 Create the GitHub repo and push, after the user agreed.
      --permission TEXT          The user's statement that the author permits publishing.
      --license-reviewed TEXT    As above.

Common options: --out FOLDER (default: fourfold-out), --json`

const reportFile = folder => path.resolve(folder).replace(/[\\/]+$/, '') + '.report.json'
const loadReport = folder => isFile(reportFile(folder)) ? readJson(reportFile(folder)) : null
const saveReport = (folder, report) => fs.writeFileSync(reportFile(folder), toJson(report))
const bullets = (items, show = item => item) => items.map(item => `- ${show(item)}`).join('\n')

function printLicense(license) {
  console.log(`\nLicense: ${license.verdict.toUpperCase()}. ${license.reason}`)
  const groups = new Map()
  for (const item of license.items) { const key = `${item.id} [${item.state}]${item.file ? `, from ${item.file}` : ''}`; groups.set(key, [...(groups.get(key) ?? []), item.name]) }
  console.log(bullets([...groups], ([key, names]) => `${key}: ${names.length > 4 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')}`))
  if (license.notices.length) console.log(`Notice files: ${license.notices.join(', ')}`)
}

function printResult(result) {
  console.log(`\nCheck: ${result.ok ? 'PASSED' : 'FAILED'}`)
  if (result.errors.length) console.log(bullets(result.errors))
  if (result.accepted.length) console.log('Accepted references to files outside the plugin:\n' + bullets(result.accepted, item => `${item.file}: ${item.ref} (${item.reason})`))
  if (result.warnings.length) console.log('Warnings:\n' + bullets(result.warnings))
  console.log('Validators: ' + Object.entries(result.validators).map(([agent, value]) => `${TITLES[agent]} ${value}`).join('; '))
}

function printRunners(runners) {
  const agents = item => ` [${item.agents.join(', ') || 'no agent'}]`
  console.log('\nEverything that runs code:')
  const sections = [
    ['Hooks', runners.hooks.map(item => `${item.event}${item.matcher ? ` on ${item.matcher}` : ''}: ${item.runs}${agents(item)}`)],
    ['Hooks and scripts that the conversion added', runners.added.map(item => `${item.runs}, which ${item.why}${agents(item)}`)],
    ['MCP servers', runners.servers.map(item => `${item.name}: ${item.runs}${item.remote ? ' (remote server)' : ''}${agents(item)}`)],
    ['Commands embedded in text', runners.embedded.map(item => `${item.file}: ${item.runs}`)],
    ['Scripts and programs that the plugin uses', runners.scripts],
  ]
  for (const [title, items] of sections) console.log(`${title}: ${items.length ? '\n' + bullets(items) : 'none'}`)
  const folders = new Map()
  for (const file of runners.otherScripts) { const folder = file.includes('/') ? file.split('/')[0] + '/' : 'main folder'; folders.set(folder, (folders.get(folder) ?? 0) + 1) }
  if (folders.size) console.log(`Other code files, which nothing in the plugin starts: ${[...folders].map(([folder, count]) => `${count} in ${folder}`).join(', ')}. The report lists them.`)
}

function printInstall(result) {
  console.log(`\nInstall test from ${result.source}: ${result.ok ? 'PASSED' : 'NOT PASSED'}`)
  for (const [agent, item] of Object.entries(result.results)) {
    console.log(`- ${TITLES[agent]}: ${item.status}${item.version ? ` (${item.version})` : ''}${item.reason ? `, ${item.reason}` : ''}${item.found ? `. Found: ${Object.entries(item.found).map(([key, value]) => `${value} ${key}`).join(', ')}` : ''}`)
    for (const failure of item.failures ?? []) console.log(`  - ${failure}`)
  }
  console.log(result.realProfilesUnchanged ? 'The real profiles did not change.' : 'WARNING: plugin settings in a real profile changed during the test. Another session may have done this. Look into it.')
}

async function main() {
  const {values: options, positionals: [command, target]} = parseArgs({allowPositionals: true, options: {
    decisions: {type: 'string'}, 'license-reviewed': {type: 'string'}, account: {type: 'string'}, repo: {type: 'string'}, replace: {type: 'boolean'}, github: {type: 'string'}, agent: {type: 'string'},
    approved: {type: 'string'}, permission: {type: 'string'}, out: {type: 'string', default: 'fourfold-out'}, json: {type: 'boolean'}, help: {type: 'boolean', short: 'h'},
  }})
  if (!command || options.help) return console.log(HELP)
  if (command === 'versions') return versions()
  if (!target) throw new Stop(HELP, 1)
  const reviewed = options['license-reviewed']

  if (command === 'inspect' || command === 'convert') {
    const decisions = options.decisions ? readJson(options.decisions) : {}
    const work = path.resolve(options.out, '.source')
    const found = fetchRepo(target, work)
    const root = path.join(work, found.sub)
    const plugins = pluginFolders(root)
    if (plugins.length && !plugins.some(item => item.folder === '') || plugins.length > 1) {
      const link = folder => `https://github.com/${found.owner}/${found.repo}/tree/${found.commit}/${[found.sub, folder].filter(Boolean).join('/')}`
      if (plugins.length > 1 || plugins[0].folder === null) throw new Stop(`This repo lists ${plugins.length} plugins. Each plugin becomes its own repo, so ask the user which one to convert:\n${bullets(plugins, item => `${item.name}: ${item.folder === null ? 'in another repo' : link(item.folder)}${item.skills ? ` (skills: ${item.skills.join(', ')})` : ''}`)}`)
      found.sub = [found.sub, plugins[0].folder].filter(Boolean).join('/')
    }
    const origin = {owner: found.owner, repo: found.repo, commit: found.commit, publisher: options.account ?? signedInAccount() ?? found.owner, target: options.repo ?? found.repo, named: Boolean(options.repo)}
    if (!/^[\w.-]+$/.test(origin.target)) throw new Stop(`"${origin.target}" is not a valid repo name.`, 1)
    const {source, license} = inspect({repoDir: work, sub: found.sub, origin, decisions})
    if (options.json && command === 'inspect') return console.log(toJson({origin, folder: found.sub, license, manifests: Object.keys(source.manifests), skills: source.skills.map(({text, ...item}) => item), commands: source.commands.map(({text, ...item}) => item), agents: source.agents.map(({text, ...item}) => item), hooks: source.hooks, servers: source.servers, rules: source.rules.map(({body, ...item}) => item), styles: source.styles, scripts: source.scripts, problems: source.problems}))
    console.log(`${found.owner}/${found.repo}${found.sub ? `, folder ${found.sub}` : ''} at ${found.commit}`)
    console.log(`Manifests in the source: ${Object.keys(sourceManifests(source.root)).join(', ') || 'none'}`)
    const counts = {skills: source.skills.length, commands: source.commands.length, subagents: source.agents.length, hooks: Object.values(source.hooks).flat().length, 'MCP servers': Object.keys(source.servers).length, rules: source.rules.length, 'output styles': source.styles.length}
    console.log(Object.entries(counts).filter(([, count]) => count).map(([name, count]) => `${count} ${name}`).join(', ') || 'no parts found')
    printLicense(license)
    if (license.verdict === 'review') {
      const terms = [...new Set(license.items.filter(item => item.file && item.state !== 'open').map(item => item.file))]
      if (terms.length) console.log('\nShow the user these terms:\n' + bullets(terms, file => slash(path.join(work, file.split(', ')[0]))))
      if (!reviewed && command === 'convert') throw new Stop('\nStopped because of the license. Convert again with --license-reviewed "TEXT" after the user has read the terms and agreed.')
    }
    if (license.localOnly) console.log('\nWARNING: this plugin may only be used locally. Publishing needs the permission of the author.')
    if (command === 'inspect') return

    const out = path.resolve(options.out, origin.target)
    if (fs.existsSync(out)) {
      if (!options.replace || !loadReport(out)) throw new Stop(`${slash(out)} already exists. Use --replace if it is an earlier conversion that can go.`, 1)
      fs.rmSync(out, {recursive: true, force: true})
    }
    const plugin = convert({repoDir: work, sub: found.sub, origin, out, decisions, date: new Date().toISOString().slice(0, 10)})
    const strip = file => found.sub ? file.startsWith(found.sub + '/') ? file.slice(found.sub.length + 1) : null : file
    const executable = found.executable.map(strip).filter(Boolean).map(file => plugin.moves.get(file) ?? file)
    const severalPlugins = pluginFolders(work).length > 1
    const report = {origin, severalPlugins, folder: found.sub, publisher: origin.publisher, name: plugin.name, description: plugin.description, license: {...license, reviewed: reviewed ?? null}, plans: plugin.plans, codeRunners: plugin.codeRunners, problems: plugin.problems, notes: plugin.notes, notBundled: decisions.notBundled ?? [], executable}
    if (found.submodules.some(item => strip(item))) report.problems.push(`The source uses submodules, which were not downloaded: ${found.submodules.join(', ')}.`)
    finishCheck(out, report)
    const {table, reasons} = featureTable(plugin.plans)
    console.log(`\n${table}\n\n${reasons.join('\n')}`)
    if (plugin.notes.length) console.log('\nNotes:\n' + bullets(plugin.notes))
    printRunners(plugin.codeRunners)
    printResult(report.check)
    if (severalPlugins && !origin.named) console.log(`\nThe source repo holds several plugins. Ask the user whether the new repo is named ${origin.target} or ${plugin.name}, then convert again with --repo NAME.`)
    console.log(`\nGitHub description: ${plugin.description}\nPlugin folder: ${slash(out)}\nReport: ${slash(reportFile(out))}`)
    if (!report.check.ok) process.exitCode = 2
    return
  }

  if (command === 'check') {
    const report = loadReport(target)
    const result = finishCheck(target, report ?? {problems: [], notBundled: []}, Boolean(report))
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

function finishCheck(folder, report, save = true) {
  const licenses = (report.license?.texts ?? []).map(file => { const own = report.folder && file.startsWith(report.folder + '/') ? file.slice(report.folder.length + 1) : file; return report.folder && own === file ? base(file) : own })
  const result = check(folder, {notBundled: report.notBundled, plans: report.plans, licenses: [...new Set(licenses)]})
  result.errors.unshift(...(report.problems ?? []))
  result.ok = !result.errors.length
  if (save) { report.check = {...result, fingerprint: fingerprint(folder)}; saveReport(folder, report) }
  return result
}

function versions() {
  const tested = readJson(new URL('../references/versions.json', import.meta.url))
  let changed = false
  for (const [agent, command] of [['claude', 'claude'], ['codex', 'codex'], ['antigravity', 'agy'], ['grok', 'grok']]) {
    const cli = findCli(command)
    const version = cli ? runCli(cli, ['--version']).out.match(/\d+\.\d+\.\d+/)?.[0] : null
    const same = version === tested[agent].version
    changed ||= Boolean(version) && !same
    console.log(`- ${TITLES[agent]}: ${version ?? 'not installed'}, tested with ${tested[agent].version}${version && !same ? `. CHECK THE DOCS: ${tested[agent].docs.join(' ')}` : ''}`)
  }
  console.log(changed ? 'A version changed. Read the pages above before you convert, and compare them with references/agents.md.' : 'No version changed.')
}

main().catch(error => {
  if (!(error instanceof Stop)) throw error
  console.error(error.message)
  process.exitCode = error.code
})
