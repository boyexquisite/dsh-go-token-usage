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
    .filter(({ text }) => RUNS_TESTS.test(text))
}

const RUNS_TESTS = /^\s*(?:run:\s*)?npm test\b/m
const INSTALLS_DEPS = /^\s*(?:run:\s*)?npm (?:ci|install)\b(?!.*(?:--omit=dev|--production\b))/m

test('every workflow that runs npm test installs devDependencies first', () => {
  const runners = workflowsRunningTests()
  assert.ok(runners.length > 0, 'expected at least one workflow to run npm test')
  for (const { name, text } of runners) {
    const install = text.slice(0, text.search(RUNS_TESTS)).search(INSTALLS_DEPS)
    assert.notEqual(install, -1, `${name} runs npm test without installing dependencies first (pretest needs typescript)`)
  }
})

test('the publish workflow verifies a tag only after its tests pass', () => {
  const text = readFileSync(join(WORKFLOWS, 'publish.yml'), 'utf8')
  const testAt = text.search(RUNS_TESTS)
  const publishAt = text.search(/^\s*(run:\s*)?npm publish\b/m)
  assert.ok(testAt !== -1 && publishAt !== -1, 'publish.yml should test and publish')
  assert.ok(testAt < publishAt, 'publishing before testing would ship a broken tag to npm')
  assert.match(text, /tags:\s*\n\s*-\s*'v\*'/)
  assert.doesNotMatch(text, /^\s{2}workflow_dispatch:/m)
})
