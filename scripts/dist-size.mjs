import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Copied into dist/ but never requested by the game.
const IGNORED_DIRECTORIES = new Set(['storybook'])

export function distSizeBytes(directory) {
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (IGNORED_DIRECTORIES.has(entry.name)) continue
    const path = join(directory, entry.name)
    total += entry.isDirectory() ? distSizeBytes(path) : entry.isFile() ? statSync(path).size : 0
  }
  return total
}
