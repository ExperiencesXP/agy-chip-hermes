#!/usr/bin/env node
/**
 * Prints the sha256 of the shared quota-chip kit block in desktop/plugin.js.
 * The three sibling repos (nw-chip-hermes, claude-chip-hermes, agy-chip-hermes)
 * must print the same hash; a mismatch means the kit drifted in one of them.
 *
 * Usage: node scripts/kit-hash.mjs [path/to/plugin.js]
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const file = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'plugin.js')
const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const start = text.indexOf('/* ── quota-chip kit v')
const endMarker = text.indexOf('/* ── end quota-chip kit v')

if (start < 0 || endMarker < 0) {
  console.error(`no quota-chip kit block in ${file}`)
  process.exit(1)
}

const block = text.slice(start, text.indexOf('\n', endMarker))
const version = text.slice(start).match(/kit v(\d+)/)[1]

console.log(`kit v${version} ${createHash('sha256').update(block).digest('hex').slice(0, 16)}`)
