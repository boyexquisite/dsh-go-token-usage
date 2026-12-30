import assert from 'node:assert/strict'

// Mirror view-v2's single binding pass. Values inserted from data are final,
// including the complete child lists used by the live summary.
export function bindPanel(template, data) {
  if (Array.isArray(template)) return template.map(child => bindPanel(child, data))
  if (template === null || typeof template !== 'object') return template
  if (typeof template.$ === 'string') {
    const value = template.$.split('.').reduce((obj, key) => obj?.[key], { data })
    assert.notEqual(value, undefined, template.$)
    return value
  }
  return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, bindPanel(value, data)]))
}
