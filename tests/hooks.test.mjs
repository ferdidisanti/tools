// Hooks that need another event, another tool name or another way to reach the model.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {after, test} from 'node:test'
import {check} from '../skills/fourfold/scripts/check.mjs'
import {convert} from '../skills/fourfold/scripts/convert.mjs'
import {conditionMet} from '../skills/fourfold/scripts/templates/hook-bridge.mjs'
import {origin, writeSample} from './support/sample.mjs'

const ECHO = `let text = ''
process.stdin.on('data', part => { text += part }).on('end', () => {
  const event = JSON.parse(text), tool = event.tool_name, input = event.tool_input ?? {}
  const name = event.hook_event_name
  if (name === 'PreToolUse' && tool === 'Bash' && /rm/.test(input.command)) console.log(JSON.stringify({hookSpecificOutput: {hookEventName: name, permissionDecision: 'deny'}, systemMessage: 'no rm'}))
  else if (name === 'PreToolUse' && tool === 'Edit') console.log(JSON.stringify({hookSpecificOutput: {hookEventName: name, updatedInput: {...input, new_string: 'changed'}}}))
  else if (name === 'PostToolUse') console.log(JSON.stringify({decision: 'block', reason: 'after ' + tool + ' ' + (input.file_path ?? input.command)}))
  else if (name === 'PostToolUseFailure') console.log(JSON.stringify({hookSpecificOutput: {hookEventName: name, additionalContext: 'failed ' + event.error}}))
  else if (name === 'UserPromptSubmit' && event.prompt === 'stop') console.log(JSON.stringify({decision: 'block', reason: 'blocked prompt'}))
  else if (name === 'UserPromptSubmit') console.log('note for ' + event.prompt)
  else if (name === 'SessionStart') console.log('started by ' + event.source)
  else if (name === 'SubagentStart') console.log(JSON.stringify({hookSpecificOutput: {hookEventName: name, additionalContext: 'hello subagent'}}))
})
`
const one = (matcher, more = {}) => [{...(matcher ? {matcher} : {}), hooks: [{type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/echo.mjs"', ...more}]}]
const everyEvent = {
  SessionStart: one(), UserPromptSubmit: one(), PreToolUse: one(), PostToolUse: one('Bash|Edit|Write'), PostToolUseFailure: one(), SubagentStart: one(), SubagentStop: one(),
  Stop: [{hooks: [{type: 'prompt', prompt: 'Are the tests green?'}]}], StopFailure: one(), SessionEnd: one(), PreCompact: one(), Notification: one(), PermissionRequest: one(),
}

const made = []
after(() => made.forEach(dir => fs.rmSync(dir, {recursive: true, force: true})))
const build = hooks => {
  const sample = writeSample({'hooks/hooks.json': JSON.stringify({hooks}), 'hooks/echo.mjs': ECHO})
  made.push(sample.dir)
  return {...sample, plugin: convert({repoDir: sample.source, origin, out: sample.out, date: '2026-01-01'})}
}
const bridge = (sample, agent, args, input) => {
  const data = path.join(sample.dir, 'data')
  const result = spawnSync('node', [path.join(sample.out, 'adapters/run/hook-bridge.mjs'), agent, ...args.split(' ')], {cwd: sample.out, input: JSON.stringify(input), encoding: 'utf8', timeout: 20000, env: {...process.env, GROK_PLUGIN_DATA: data, PLUGIN_DATA: data}})
  return result.stdout ? JSON.parse(result.stdout) : null
}

test('a hook is dropped only where the agent has no way to run it', () => {
  const {plugin, out} = build(everyEvent)
  const droppedIn = agent => plugin.plans.filter(entry => entry.feature === 'Hooks' && entry.plan[agent].status === 'dropped').map(entry => entry.item).sort()
  assert.deepEqual(droppedIn('claude'), [])
  assert.deepEqual(droppedIn('antigravity'), ['Notification', 'PermissionRequest', 'PreCompact', 'SessionEnd'])
  assert.deepEqual(droppedIn('grok'), ['PermissionRequest'])
  assert.deepEqual(droppedIn('codex'), ['Notification', 'PostToolUseFailure', 'StopFailure'])
  assert.deepEqual(check(out, {plans: plugin.plans}).errors, [])
})

test('Antigravity runs hooks on files, results, prompts and subagents', () => {
  const sample = build(everyEvent), main = {conversationId: 'a', rootConversationId: 'a', cwd: sample.out, artifactDirectoryPath: path.join(sample.dir, 'artifacts')}
  const run = (args, input) => bridge(sample, 'antigravity', args, {...main, ...input})
  const injected = reply => reply.injectSteps?.[0].systemMessage.systemMessage
  assert.deepEqual(run('PreToolUse 0 0', {toolCall: {name: 'run_command', args: {CommandLine: 'rm x'}}}), {decision: 'deny', reason: 'no rm'})
  assert.deepEqual(run('PreToolUse 0 0', {toolCall: {name: 'edit_file', args: {Path: 'a.txt', Target: 'x', Replacement: 'y'}}}), {overwrite: {Replacement: 'changed'}})

  // The reason of a PostToolUse hook reaches the model once, before the next model call.
  const write = {toolCall: {name: 'write_file', args: {Path: 'b.txt', Content: 'x'}}, result: 'ok'}
  assert.deepEqual(run('PostToolUse 0 0', write), {})
  assert.equal(injected(run('deliver', {invocationNum: 1})), `after Write ${path.join(sample.out, 'b.txt')}`)
  assert.deepEqual(run('deliver', {invocationNum: 2}), {})
  assert.deepEqual(run('PostToolUse 0 0', {...write, error: 'bad'}), {})
  assert.deepEqual(run('deliver', {}), {})
  run('PostToolUseFailure 0 0', {...write, error: 'bad'})
  assert.equal(injected(run('deliver', {})), 'failed bad')

  assert.equal(injected(run('UserPromptSubmit 0 0', {invocationNum: 0, lastUserInput: 'hi'})), 'note for hi')
  assert.deepEqual(run('UserPromptSubmit 0 0', {invocationNum: 3, lastUserInput: 'hi'}), {})
  assert.deepEqual(run('UserPromptSubmit 0 0', {invocationNum: 0, lastUserInput: 'stop'}), {injectSteps: [{errorMessage: {userMessage: 'blocked prompt'}}], terminationBehavior: 'terminate'})

  const child = {conversationId: 'b', artifactDirectoryPath: path.join(sample.dir, 'child')}
  assert.equal(injected(run('SubagentStart 0 0', child)), 'hello subagent')
  assert.deepEqual(run('SubagentStart 0 0', child), {})
  assert.deepEqual(run('SubagentStart 0 0', {}), {})
  assert.deepEqual(run('UserPromptSubmit 0 0', {...child, invocationNum: 0, lastUserInput: 'hi'}), {})
  assert.match(run('Stop 0 0', {terminationReason: 'NO_TOOL_CALL'}).reason, /Are the tests green/)
  assert.deepEqual(run('Stop 0 0', {terminationReason: 'NO_TOOL_CALL', continuationActive: true}), {})
})

test('Grok hooks see the Claude tool names, and late text reaches the model once', () => {
  const sample = build(everyEvent), main = {session_id: 's1', cwd: sample.out}
  const run = (args, input) => bridge(sample, 'grok', args, {...main, ...input})
  const denied = run('PreToolUse 0 0', {hook_event_name: 'PreToolUse', tool_name: 'run_terminal_command', tool_input: {command: 'rm x'}})
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(denied.hookSpecificOutput.permissionDecisionReason, 'no rm')
  const edit = run('PreToolUse 0 0', {hook_event_name: 'PreToolUse', tool_name: 'search_replace', tool_input: {file_path: 'a', old_string: 'x', new_string: 'y'}})
  assert.deepEqual(edit.hookSpecificOutput.updatedInput, {file_path: 'a', old_string: 'x', new_string: 'changed'})

  const text = (name, more) => run('deliver', {hook_event_name: name, ...more})?.hookSpecificOutput.additionalContext
  run('SessionStart 0 0', {hook_event_name: 'SessionStart', source: 'new'})
  run('UserPromptSubmit 0 0', {hook_event_name: 'UserPromptSubmit', prompt: 'hi'})
  assert.equal(text('PostToolUse', {subagentType: 'explore'}), undefined)
  assert.match(text('PostToolUse'), /started by startup\n\nnote for hi$/)
  assert.equal(text('PostToolUse'), undefined)
  run('SessionStart 0 0', {hook_event_name: 'PostCompact'})
  assert.equal(text('Stop', {reason: 'closed'}), undefined)
  assert.match(text('Stop', {reason: 'end_turn'}), /before your answer[\s\S]*started by compact$/)
  assert.equal(run('UserPromptSubmit 0 0', {hook_event_name: 'UserPromptSubmit', prompt: 'stop'}).decision, 'block')
})

test('session start kinds and conditions are translated', () => {
  const sample = build({SessionStart: one('startup|resume|compact'), PreToolUse: one('Bash', {if: 'Bash(git push *)'}), Stop: one()})
  const grok = JSON.parse(fs.readFileSync(path.join(sample.out, 'adapters/grok/hooks.json'), 'utf8')).hooks
  assert.equal(grok.SessionStart[0].matcher, 'new|load')
  assert.ok(grok.PostCompact)
  const {plan} = sample.plugin.plans.find(entry => entry.item === 'PreToolUse on Bash')
  assert.deepEqual(['codex', 'antigravity', 'grok'].map(agent => plan[agent].status), ['fallback', 'fallback', 'fallback'])
  const met = (condition, name, input) => conditionMet(condition, name, input, '/work')
  assert.ok(met('Bash(git push *)', 'Bash', {command: 'cd x && A=1 git push origin'}))
  assert.ok(met('Bash(git push:*)', 'Bash', {command: 'git push'}))
  assert.ok(!met('Bash(git push *)', 'Bash', {command: 'git status'}))
  assert.ok(met('Edit(*.ts)', 'Write', {file_path: '/work/src/a.ts'}))
  assert.ok(!met('Edit(src/**)', 'Edit', {file_path: '/work/lib/a.ts'}))
  assert.ok(!met('Bash', 'Edit', {file_path: '/work/a'}))
})

test('each agent gets only the hook settings that it knows', () => {
  const {out} = build({
    SessionEnd: one('', {timeout: 30, async: true, statusMessage: 'Saving'}), PostToolUse: [{matcher: 'Bash', hooks: [{type: 'prompt', prompt: 'Is it safe?', statusMessage: 'x'}]}], SubagentStart: one(),
  })
  const hooks = agent => JSON.parse(fs.readFileSync(path.join(out, `adapters/${agent}/hooks.json`), 'utf8')).hooks
  // Grok refuses fields it does not know, asks a model itself, and passes text on to a subagent.
  assert.deepEqual(Object.keys(hooks('grok').SessionEnd[0].hooks[0]), ['type', 'command', 'timeout'])
  assert.deepEqual(hooks('grok').PostToolUse[0].hooks[0], {type: 'prompt', prompt: 'Is it safe?', timeout: 60})
  assert.match(hooks('grok').SubagentStart[0].hooks[0].command, /hooks\/echo\.mjs/)
  // Codex stops this event after 3 seconds and does not run prompts there.
  assert.equal(hooks('codex').SessionEnd[0].hooks[0].timeout, 3)
  assert.equal(hooks('codex').PostToolUse, undefined)
})
