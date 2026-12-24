// Downloads a GitHub repo as plain files. Hooks, submodules and links of the repo cannot act during this.
import fs from 'node:fs'
import path from 'node:path'
import {Stop, git, isDir, isFile, readJson, run, start} from './lib.mjs'

export function parseUrl(text) {
  const match = String(text).trim().match(/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)?([\w-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/(.+?))?\/?(?:[?#].*)?$/)
  if (!match) throw new Stop(`"${text}" is not a GitHub link. Use https://github.com/OWNER/REPO, with /tree/BRANCH/FOLDER for a subfolder.`, 1)
  return {owner: match[1], repo: match[2], rest: match[3] ? decodeURIComponent(match[3]) : ''}
}

// Set `reuse` to convert the same download again, for example with a decisions file.
export function fetchRepo(url, dir, {reuse = false} = {}) {
  const marker = path.join(dir, '.git', 'fourfold.json')
  if (reuse && isFile(marker)) { const earlier = readJson(marker); if (earlier.url === url) return {...earlier.found, dir} }
  const {owner, repo, rest} = parseUrl(url)
  const remote = `https://github.com/${owner}/${repo}.git`
  let ref = '', sub = ''
  if (/^(?:main|master|HEAD)(?:\/|$)/.test(rest)) { ref = rest.split('/')[0]; sub = rest.split('/').slice(1).join('/') }
  else if (/^[0-9a-f]{40}(?:\/|$)/.test(rest)) { ref = rest.slice(0, 40); sub = rest.slice(41) }
  else if (rest) {
    // A branch name may hold slashes, so ask GitHub which prefix is a branch or a tag.
    const refs = new Set(git(['ls-remote', '--heads', '--tags', remote]).split('\n').map(line => line.split('\t')[1]?.replace(/^refs\/(?:heads|tags)\//, '')))
    const parts = rest.split('/')
    for (let end = parts.length; end > 0 && !ref; end--) if (refs.has(parts.slice(0, end).join('/'))) { ref = parts.slice(0, end).join('/'); sub = parts.slice(end).join('/') }
    if (!ref) throw new Stop(`No branch, tag or full commit in "${rest}" was found in ${owner}/${repo}.`, 1)
  }
  if (fs.existsSync(dir)) fs.rmSync(dir, {recursive: true, force: true})
  fs.mkdirSync(dir, {recursive: true})
  const settings = ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false']
  git(['init', '-q'], dir)
  git([...settings, 'fetch', '-q', '--depth', '1', remote, ref || 'HEAD'], dir)
  git([...settings, 'checkout', '-q', '--detach', 'FETCH_HEAD'], dir)
  const commit = git(['rev-parse', 'HEAD'], dir)
  if (sub && !isDir(path.join(dir, sub))) throw new Stop(isFile(path.join(dir, sub)) ? `${sub} is a file. Give the link of its folder.` : `The folder ${sub} does not exist in ${owner}/${repo}.`, 1)

  const entries = git(['ls-files', '-s', '-z'], dir).split('\0').filter(Boolean).map(line => {
    const [info, file] = line.split('\t')
    return {mode: info.split(' ')[0], file}
  })
  resolveLinks(dir, entries.filter(entry => entry.mode === '120000').map(entry => entry.file), sub)
  const submodules = entries.filter(entry => entry.mode === '160000').map(entry => entry.file)
  const found = {owner, repo, sub, commit, submodules, executable: entries.filter(entry => entry.mode === '100755').map(entry => entry.file)}
  fs.writeFileSync(marker, JSON.stringify({url, found}))
  return {...found, dir}
}

// Git wrote every link as a small text file with its target. Replace it with a copy, if the target is inside the repo.
function resolveLinks(root, links, sub) {
  let waiting = links
  for (let round = 0; waiting.length && round < 10; round++) {
    const later = []
    for (const link of waiting) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(link), fs.readFileSync(path.join(root, link), 'utf8').trim()))
      const full = path.join(root, target)
      if (target.startsWith('..') || path.posix.isAbsolute(target) || !fs.existsSync(full) || link.startsWith(target + '/')) {
        if (!sub || link.startsWith(sub + '/')) throw new Stop(`The link ${link} points to "${target}", which is missing or outside the repo.`, 1)
        continue
      }
      if (links.some(other => other !== link && (other === target || other.startsWith(target + '/')) && waiting.includes(other) && !later.includes(link))) { later.push(link); continue }
      fs.rmSync(path.join(root, link))
      fs.cpSync(full, path.join(root, link), {recursive: true})
    }
    if (later.length === waiting.length) throw new Stop(`These links point at each other: ${later.join(', ')}.`, 1)
    waiting = later
  }
}

const LOGIN = ['api', 'user', '--jq', '.login']
export function signedInAccount() {
  const result = run('gh', LOGIN)
  return result.ok ? result.out.trim() : null
}
export async function askAccount() {
  const result = await start('gh', LOGIN, {timeout: 15000})
  return result.ok ? result.out.trim() : null
}
