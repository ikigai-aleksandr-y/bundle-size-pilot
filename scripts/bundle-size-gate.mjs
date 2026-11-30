#!/usr/bin/env node
/**
 * Decides whether a commit is worth measuring in a browser.
 *
 * The exact page weight needs the full measurement, so this gates on the built bundle size
 * (dist/), which is ~99% of what the page loads and costs a couple of seconds. The current
 * `dist/` is compared with the `distBytes` recorded by the last measured commit in the dashboard
 * issue, so small commits accumulate until they cross the threshold instead of being ignored one
 * by one.
 *
 * Usage:
 *   node scripts/bundle-size-gate.mjs --last-dist-bytes 143986589 --threshold-mb 0.2 \
 *     --github-output "$GITHUB_OUTPUT"
 *
 * Exits 0 either way; the decision is printed and, with --github-output, written as
 * `measure=true|false`.
 */
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { distSizeBytes } from './dist-size.mjs'

const { values } = parseArgs({
  options: {
    commit: { type: 'string', default: process.env.GITHUB_SHA ?? '' },
    dist: { type: 'string', default: 'dist' },
    force: { type: 'boolean', default: false },
    'github-output': { type: 'string' },
    'last-commit': { type: 'string', default: process.env.LAST_COMMIT ?? '' },
    'last-dist-bytes': { type: 'string', default: process.env.LAST_DIST_BYTES ?? '' },
    'threshold-mb': { type: 'string', default: '0.2' },
  },
})

if (!existsSync(values.dist)) {
  console.error(`No build at ${values.dist}. Run the production build first.`)
  process.exit(1)
}

const currentBytes = distSizeBytes(values.dist)
const thresholdBytes = Number(values['threshold-mb']) * 1_000_000
const lastBytes = Number(values['last-dist-bytes'])
const lastCommit = values['last-commit']
const currentCommit = values.commit.slice(0, 7)

let measure
let reason
if (process.env.FORCE === 'true' || values.force) {
  measure = true
  reason = 'forced'
} else if (!Number.isFinite(lastBytes) || lastBytes <= 0) {
  measure = true
  reason = 'no previous measurement recorded'
} else if (lastCommit && currentCommit && lastCommit === currentCommit) {
  measure = false
  reason = 'same commit as the last report'
} else {
  const delta = currentBytes - lastBytes
  measure = Math.abs(delta) >= thresholdBytes
  reason = `${delta >= 0 ? '+' : '−'}${(Math.abs(delta) / 1_000_000).toFixed(2)} MB built size vs last report (threshold ${(thresholdBytes / 1_000_000).toFixed(2)} MB)`
}

console.log(`Bundle-size gate: ${measure ? 'MEASURE' : 'SKIP'} — ${reason}`)
if (values['github-output']) {
  const { appendFileSync } = await import('node:fs')
  appendFileSync(values['github-output'], `measure=${measure}\n`)
}
