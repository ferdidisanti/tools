// Publishes a checked plugin as a new GitHub repo. It refuses when a rule of the skill is not met.
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {Stop, git, isDir, listFiles, readJson, run} from './lib.mjs'
import {signedInAccount} from './fetch.mjs'

// Changes with every byte of the plugin, so a check cannot be reused after an edit.
export function fingerprint(root) {
  const hash = createHash('sha256')
  for (const file of listFiles(root)) hash.update(file + '\0').update(fs.readFileSync(path.join(root, file))).update('\0')
  return hash.digest('hex')
}

export function refusals(root, report, {approved, permission, licenseReviewed}) {
  const out = []
  const target = `${report.publisher}/${report.origin.target}`
  if (report.severalPlugins && !report.origin.named) out.push(`The source repo holds several plugins, so the name ${report.origin.target} may be wrong for this one. Ask the user, then convert again with --repo NAME.`)
  if (approved !== target) out.push(`The user must approve this exact repo first: --approved ${target}`)
  if (!report.check?.ok) out.push('The last check failed or is missing.')
  if (!report.install?.ok) out.push('The local install test failed, is missing, or left an agent untested.')
  const now = fingerprint(root)
  if (report.check?.fingerprint !== now || report.install?.fingerprint !== now) out.push('The files changed after the last check or install test. Run both again.')
  if (report.license.localOnly && !permission) out.push(`${report.license.reason} Publishing needs the user's statement that they have the author's permission: --permission "TEXT"`)
  if (report.license.verdict === 'review' && !licenseReviewed) out.push(`${report.license.reason} The user must read the terms and agree first: --license-reviewed "TEXT"`)
  return out
}

export function publish(root, report, options) {
  const problems = refusals(root, report, options)
  if (problems.length) throw new Stop(`Not published.\n- ${problems.join('\n- ')}`)
  const target = options.approved, account = signedInAccount()
  if (!account) throw new Stop('GitHub CLI is not signed in. Ask the user to run "gh auth login".', 1)
  if (account !== report.publisher) throw new Stop(`GitHub CLI is signed in as ${account}, but the README names ${report.publisher}.`, 1)
  const existing = run('gh', ['repo', 'view', target, '--json', 'url'])
  if (existing.ok) throw new Stop(`The repo ${target} already exists. Ask the user what to do.`)
  if (!/could not resolve|not found/i.test(existing.err)) throw new Stop(`Could not find out whether ${target} exists: ${existing.err.trim()}`, 1)

  // The .git folder of the output is always our own, because the copy leaves the source's history out.
  if (isDir(path.join(root, '.git'))) fs.rmSync(path.join(root, '.git'), {recursive: true, force: true})
  git(['init', '-q', '-b', 'main'], root)
  git(['config', 'core.autocrlf', 'false'], root)
  git(['add', '-A', '-f'], root)
  const tracked = new Set(git(['ls-files', '-z'], root).split('\0'))
  const executable = (report.executable ?? []).filter(file => tracked.has(file))
  for (let index = 0; index < executable.length; index += 50) git(['update-index', '--chmod=+x', '--', ...executable.slice(index, index + 50)], root)
  git(['commit', '-q', '-m', `Convert ${report.origin.owner}/${report.origin.repo} for four agents`, '-m', `Source commit: ${report.origin.commit}`], root)
  const created = run('gh', ['repo', 'create', target, '--public', '--description', report.description, '--source', root, '--remote', 'origin', '--push'])
  if (!created.ok) throw new Stop(`GitHub did not accept the repo: ${created.err.trim()}`, 1)
  return {url: `https://github.com/${target}`, commit: git(['rev-parse', 'HEAD'], root)}
}

export const readReport = file => readJson(file)
