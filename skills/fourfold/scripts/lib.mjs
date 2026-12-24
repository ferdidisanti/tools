// Shared helpers: files, frontmatter, processes.
import fs from 'node:fs'
import path from 'node:path'
import {spawn, spawnSync} from 'node:child_process'

export const AGENTS = ['claude', 'codex', 'antigravity', 'grok']
export const TITLES = {claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok Build'}

export class Stop extends Error {
  constructor(message, code = 3) { super(message); this.code = code }
}

export const slash = file => file.replaceAll('\\', '/')
export const readText = file => fs.readFileSync(file, 'utf8')
export const readJson = file => {
  try { return JSON.parse(readText(file).replace(/^\uFEFF/, '')) }
  catch (error) { throw new Stop(`${slash(file)} is not valid JSON: ${error.message}`) }
}
export const toJson = value => JSON.stringify(value, null, 2) + '\n'
export function writeFile(root, file, content) {
  const target = path.join(root, file)
  fs.mkdirSync(path.dirname(target), {recursive: true})
  fs.writeFileSync(target, content)
}
export const isFile = file => fs.statSync(file, {throwIfNoEntry: false})?.isFile() ?? false
export const isDir = file => fs.statSync(file, {throwIfNoEntry: false})?.isDirectory() ?? false

const SKIPPED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv'])
export function listFiles(root, dir = '') {
  const found = []
  for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
    if (SKIPPED_DIRS.has(entry.name)) continue
    const file = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new Stop(`${file} is a link. Links are resolved when the source is fetched, so this one is unexpected.`)
    if (entry.isDirectory()) found.push(...listFiles(root, file))
    else found.push(file)
  }
  return found.sort()
}

// Accepts a path from a manifest. Returns it relative to the plugin root, or stops if it leaves the root.
export function inside(value) {
  const clean = path.posix.normalize(slash(String(value))).replace(/^\.\//, '').replace(/\/$/, '')
  if (clean.startsWith('..') || path.posix.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) throw new Stop(`The path "${value}" points outside the plugin.`)
  return clean === '.' ? '' : clean
}

// A small frontmatter reader. It keeps each top-level key with its raw YAML, so unknown keys survive unchanged.
export function parseDoc(text) {
  const source = text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const match = source.match(/^---[ \t]*\n([\s\S]*?)\n?---[ \t]*(?:\n|$)/)
  if (!match) return {keys: [], body: source, hasHeader: false}
  const keys = []
  for (const line of match[1].split('\n')) {
    const start = line.match(/^([A-Za-z_][\w-]*):(.*)$/)
    if (start) keys.push({key: start[1], raw: start[2]})
    else if (keys.length) keys[keys.length - 1].raw += '\n' + line
  }
  return {keys, body: source.slice(match[0].length), hasHeader: true}
}

function unquote(value) {
  const text = value.trim()
  if (/^"(?:[^"\\]|\\.)*"$/.test(text)) { try { return JSON.parse(text) } catch { return text.slice(1, -1) } }
  if (/^'(?:[^']|'')*'$/.test(text)) return text.slice(1, -1).replaceAll("''", "'")
  return text.replace(/\s+#.*$/, '')
}

export function field(doc, name) {
  const entry = doc.keys.find(item => item.key === name)
  if (!entry) return undefined
  const [first, ...rest] = entry.raw.split('\n')
  const head = first.trim()
  if (/^[>|][+-]?\d?$/.test(head)) {
    const lines = rest.map(line => line.trim())
    return head[0] === '|' ? lines.join('\n').trim() : lines.join(' ').replace(/\s+/g, ' ').trim()
  }
  const list = rest.map(line => line.match(/^\s*-\s+(.*)$/)?.[1]).filter(item => item !== undefined)
  if (!head && list.length) return list.map(unquote)
  if (/^\[.*\]$/.test(head)) return head.slice(1, -1).split(',').map(unquote).filter(Boolean)
  return unquote([head, ...rest.map(line => line.trim())].join(' ').trim())
}

export function listField(doc, name) {
  const value = field(doc, name)
  if (value === undefined || value === '') return undefined
  if (Array.isArray(value)) return value
  // Commas inside parentheses belong to one entry, as in Bash(git add:*, git commit:*).
  return value.match(/[^,\s(]+(?:\([^)]*\))?/g) ?? []
}

export const quoted = value => JSON.stringify(String(value))
export function setField(doc, name, raw) {
  const entry = doc.keys.find(item => item.key === name)
  if (entry) entry.raw = ' ' + raw
  else doc.keys.push({key: name, raw: ' ' + raw})
}
export function renderDoc(doc) {
  if (!doc.keys.length) return doc.body
  return `---\n${doc.keys.map(item => `${item.key}:${item.raw}`).join('\n')}\n---\n${doc.body}`
}
export const firstParagraph = body => {
  const text = body.split(/\n\s*\n/).map(part => part.trim()).find(part => part && !/^(#|<!--|```|[-*_]{3,}$)/.test(part)) ?? ''
  const flat = text.replace(/\s+/g, ' ')
  return flat.length > 300 ? flat.slice(0, 297) + '...' : flat
}

// Plain values that YAML parsers reject, such as "argument-hint: [a] [b]" or a colon inside a sentence.
export function repairHeader(doc) {
  const changed = []
  for (const entry of doc.keys) {
    const value = entry.raw.trim()
    if (!value || entry.raw.includes('\n') || /^["'>|{]/.test(value)) continue
    const broken = /:\s/.test(value) || /\s#/.test(value) || /^[@`%&*!]/.test(value) || (/^\[/.test(value) && !/^\[[^\[\]]*\]$/.test(value))
    if (broken) { entry.raw = ' ' + quoted(value); changed.push(entry.key) }
  }
  return changed
}

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true, timeout: 120000, ...options})
  return {
    ok: !result.error && result.status === 0,
    missing: result.error?.code === 'ENOENT',
    status: result.status,
    out: result.stdout ?? '',
    err: (result.stderr ?? '') + (result.error && result.error.code !== 'ENOENT' ? result.error.message : ''),
  }
}
export function git(args, cwd) {
  const result = run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.longpaths=true', ...args], {cwd, env: {...process.env, GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT: '0'}})
  if (!result.ok) throw new Stop(`git ${args[0]} failed: ${(result.err || 'git was not found').trim()}`, 1)
  return result.out.trim()
}

// Finds a CLI and the way to start it. npm installs a .cmd file on Windows, which Node can only start through a shell.
export function findCli(name) {
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd'] : ['']
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    for (const extension of extensions) {
      const file = path.join(dir, name + extension)
      if (dir && isFile(file)) return file
    }
  }
  return null
}
function cliCall(file, args) {
  if (!file.endsWith('.cmd')) return [file, args, {}]
  const unsafe = args.find(arg => /["%!^&|<>\r\n]/.test(arg))
  if (unsafe) throw new Stop(`Cannot pass "${unsafe}" to ${path.basename(file)} safely.`, 1)
  return [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map(arg => `"${arg}"`).join(' ')}"`], {windowsVerbatimArguments: true}]
}
// Like run, but several calls can go on at the same time.
export function start(command, args, {timeout = 120000, ...options} = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options})
    let out = '', err = '', failed = null
    const timer = setTimeout(() => { failed = `stopped after ${timeout / 1000} seconds`; child.kill() }, timeout)
    child.stdout.setEncoding('utf8').on('data', data => { out += data })
    child.stderr.setEncoding('utf8').on('data', data => { err += data })
    child.on('error', error => { clearTimeout(timer); resolve({ok: false, missing: error.code === 'ENOENT', status: null, out, err: err + (error.code === 'ENOENT' ? '' : error.message)}) })
    child.on('close', status => { clearTimeout(timer); resolve({ok: status === 0 && !failed, missing: false, status, out, err: err + (failed ?? '')}) })
  })
}
export async function startCli(file, args, options = {}) {
  const [command, list, more] = cliCall(file, args)
  return start(command, list, {...options, ...more})
}
