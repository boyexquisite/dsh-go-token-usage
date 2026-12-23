// Every workflow that runs `npm test` must install devDependencies first.
//
// 2026-12-23: pretest became a `tsc --checkJs` reference gate, which needs the
// `typescript` devDependency. ci.yml was updated for it; publish.yml was not, so
// the 0.3.6 release died in its Test step with "找不到 node_modules/.bin/tsc"
// before anything reached npm — the tag existed, the package did not. The rule
// is cheap to state and cheaper to check than to rediscover from a failed
// release, so it lives here rather than in a comment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const WORKFLOWS = join(REPO, '.github', 'workflows')

/** Workflow files that call `npm test`, with their text. */
function workflowsRunningTests() {
  return readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .map((name) => ({ name, text: readFileSync(join(WORKFLOWS, name), 'utf8') }))
    .filter(({ text }) => /^\s*(run:\s*)?.*npm test\b/m.test(text.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')))
}

const INSTALLS_DEPS = /npm (ci|install)\b/

test('every workflow that runs npm test installs devDependencies first', () => {
  const runners = workflowsRunningTests()
  assert.ok(runners.length > 0, 'expected at least one workflow to run npm test')
  for (const { name, text } of runners) {
    const lines = text.split('\n')
    const firstTest = lines.findIndex((line) => /npm test\b/.test(line) && !line.trim().startsWith('#'))
    const install = lines.findIndex((line, index) => index < firstTest && INSTALLS_DEPS.test(line))
    assert.notEqual(install, -1, `${name} runs npm test without installing dependencies first (pretest needs typescript)`)
  }
})

test('the publish workflow verifies a tag only after its tests pass', () => {
  const text = readFileSync(join(WORKFLOWS, 'publish.yml'), 'utf8')
  // Match the command as a run line, not the word: the NPM_TOKEN guard's error
  // message also mentions "npm publish".
  const testAt = text.search(/^\s*(run:\s*)?npm test\b/m)
  const publishAt = text.search(/^\s*(run:\s*)?npm publish\b/m)
  assert.ok(testAt !== -1 && publishAt !== -1, 'publish.yml should test and publish')
  assert.ok(testAt < publishAt, 'publishing before testing would ship a broken tag to npm')
  // A tag push is the only trigger: a manual run cannot publish an untagged tree.
  // The header comment explains that choice and names workflow_dispatch, so the
  // check looks for an actual trigger key rather than the word.
  assert.match(text, /tags:\s*\n\s*-\s*'v\*'/)
  assert.doesNotMatch(text, /^\s{2}workflow_dispatch:/m)
})
