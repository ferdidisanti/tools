// Finds and classifies the license of the repo and of every folder that has its own.
import path from 'node:path'
import {field, parseDoc, readText} from './lib.mjs'

const LICENSE_FILE = /^(?:(?:un)?licen[sc]e|copying)(?:[-._][\w.-]*)?$/i
const NOTICE_FILE = /^(?:notice|copyright|authors|third[-_]party[-_](?:notices?|licen[sc]es?))(?:\.\w+)?$/i
const has = (text, ...parts) => parts.every(part => text.includes(part))

// The states: open, noncommercial, noderivatives, custom, none.
export function classify(raw) {
  const text = raw.replace(/[\s"'“”‘’`*#>]+/g, ' ').replace(/ ([,.;:])/g, '$1').toLowerCase()
  // The GNU licenses mention noncommercial copies without limiting commercial use.
  const gnu = has(text, 'gnu', 'general public license', 'free software foundation')
  if (/noderiv|no[- ]derivatives|by-nd|by-nc-nd/.test(text)) return {id: 'No-derivatives license', state: 'noderivatives'}
  if (!gnu && /non-?commercial|by-nc/.test(text)) return {id: 'Non-commercial license', state: 'noncommercial'}
  if (/commons clause|business source license|server side public license|elastic license|functional source license|polyform/.test(text)) return {id: 'Restricted license', state: 'custom'}
  const standard = [
    ['Apache-2.0', () => has(text, 'apache license', 'version 2.0') && (has(text, 'terms and conditions for use') || has(text, 'licensed under the apache license'))],
    ['MIT', () => has(text, 'permission is hereby granted, free of charge', 'the software is provided as is, without warranty', 'shall be included in all copies')],
    ['MIT-0', () => has(text, 'permission is hereby granted, free of charge', 'the software is provided as is, without warranty')],
    ['ISC', () => has(text, 'permission to use, copy, modify, and/or distribute this software for any purpose')],
    ['BSD-3-Clause', () => has(text, 'redistribution and use in source and binary forms', 'neither the name')],
    ['BSD-2-Clause', () => has(text, 'redistribution and use in source and binary forms')],
    ['MPL-2.0', () => has(text, 'mozilla public license', '2.0')],
    ['AGPL-3.0', () => has(text, 'gnu affero general public license', 'version 3')],
    ['LGPL-3.0', () => has(text, 'gnu lesser general public license', 'version 3')],
    ['GPL-3.0', () => has(text, 'gnu general public license', 'version 3')],
    ['GPL-2.0', () => has(text, 'gnu general public license', 'version 2')],
    ['Unlicense', () => has(text, 'this is free and unencumbered software released into the public domain')],
    ['CC0-1.0', () => has(text, 'cc0 1.0 universal')],
    ['CC-BY-SA-4.0', () => has(text, 'creative commons', 'sharealike 4.0')],
    ['CC-BY-4.0', () => has(text, 'creative commons', 'attribution 4.0')],
  ].find(([, test]) => test())
  if (!standard) return {id: 'Custom license', state: 'custom'}
  // A standard license with a long extra section is no longer standard.
  const limits = {MIT: 1500, 'MIT-0': 1300, ISC: 1100, 'BSD-2-Clause': 1700, 'BSD-3-Clause': 1900}
  if (text.length > (limits[standard[0]] ?? Infinity)) return {id: `${standard[0]} with added text`, state: 'custom'}
  return {id: standard[0], state: 'open'}
}

const OPEN_IDS = /^(?:apache(?: license,?)?[- ](?:version )?2\.0|mit(?: license)?|mit-0|isc|bsd-[23]-clause|mpl-2\.0|[al]?gpl-[23]\.[01](?:-only|-or-later)?|unlicense|cc0-1\.0|cc-by(?:-sa)?-4\.0)$/i

// Each of these allows a changed copy beside parts under the others, as long as every license text stays in place.
const PERMISSIVE = new Set(['MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'Unlicense', 'CC0-1.0'])

// read(file) returns text for a file of the repo. files are repo paths; root is the plugin folder in that repo.
export function reviewLicenses(files, read, root, skills) {
  const texts = files.filter(file => LICENSE_FILE.test(path.posix.basename(file)) && !/\.(?:m?[jt]sx?|py|json|ya?ml|html|png|svg)$/i.test(file))
  const prefix = root ? root + '/' : ''
  const above = dir => dir === '.' || root === dir || prefix.startsWith(dir + '/')
  const notices = files.filter(file => NOTICE_FILE.test(path.posix.basename(file)) && (file.startsWith(prefix) || above(path.posix.dirname(file))))
  const nearest = dir => {
    for (let current = dir; ; current = path.posix.dirname(current)) {
      const here = current === '.' || current === '' ? '' : current
      const found = texts.filter(file => (path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file)) === here)
      if (found.length) return found
      if (!here) return []
    }
  }
  const items = []
  const add = (name, dir, declared) => {
    const found = nearest(dir)
    const kinds = found.map(file => ({file, ...classify(read(file))}))
    let result
    if (kinds.some(kind => kind.state !== 'open')) result = kinds.find(kind => kind.state !== 'open')
    else if (kinds.length) result = kinds.length === 1 ? kinds[0] : {id: kinds.map(kind => kind.id).join(' or '), state: 'open', file: kinds.map(kind => kind.file).join(', ')}
    else result = {id: 'No license', state: 'none'}
    if (declared && result.state === 'none') result = {id: `"${declared}" is declared, but there is no license text`, state: 'custom'}
    else if (declared && result.state === 'open' && !OPEN_IDS.test(declared)) {
      const pointsToFile = /licen[sc]e(?:\.\w+)?/i.test(declared) && !/propriet|all rights|commercial/i.test(declared)
      if (!pointsToFile) result = {...result, id: `Declared as "${declared}"`, state: 'custom'}
    }
    items.push({name, file: result.file ?? null, id: result.id, state: result.state, declared: declared ?? null})
  }
  let declared
  for (const name of ['.claude-plugin/plugin.json', 'plugin.json', '.codex-plugin/plugin.json', 'package.json']) {
    if (declared || !files.includes(prefix + name)) continue
    try { const value = JSON.parse(read(prefix + name)).license; if (typeof value === 'string') declared = value } catch { /* reported elsewhere */ }
  }
  add('repository', root || '.', declared)
  for (const skill of skills) add(`skill ${skill.name}`, prefix + skill.dir, field(parseDoc(skill.text), 'license'))
  // Any other folder of the plugin with its own license text.
  const covered = new Set(items.flatMap(item => (item.file ?? '').split(', ')))
  for (const file of texts.filter(file => file.startsWith(prefix) && !covered.has(file))) items.push({name: `folder ${path.posix.dirname(file)}`, file, ...classify(read(file)), declared: null})

  const states = new Set(items.map(item => item.state))
  const ids = new Set(items.filter(item => item.state === 'open').map(item => item.id))
  let verdict = 'open', reason = `Clear open-source license (${[...ids].join(', ')}).`
  if (states.has('custom') || states.has('noncommercial')) { verdict = 'review'; reason = 'A custom, unclear or non-commercial license applies to part of this plugin.' }
  else if (states.has('none') || states.has('noderivatives')) { verdict = 'local-only'; reason = states.has('none') ? 'Part of this plugin has no license, so nobody but the author may publish it.' : 'The license does not allow changed versions.' }
  else if (ids.size > 1 && ![...ids].every(id => id.split(' or ').every(one => PERMISSIVE.has(one)))) { verdict = 'review'; reason = `Parts of this plugin have different licenses (${[...ids].join(', ')}).` }
  // A repo can need both: terms to read, and a part that nobody but the author may publish.
  const localOnly = states.has('none') || states.has('noderivatives')
  if (verdict === 'review' && localOnly) reason += ' Another part has no license or does not allow changed versions.'
  return {verdict, localOnly, reason, items, notices, texts: [...new Set(items.flatMap(item => (item.file ?? '').split(', ')).filter(Boolean))]}
}
