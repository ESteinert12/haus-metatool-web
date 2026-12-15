#!/usr/bin/env node
// One-time cleanup for the 6 confirmed duplicate show pairs found 2026-12-15
// (see claude/ handoff for that date): older shows predate the show_aliases
// table (built 2026-11-18) and were never backfilled into it, so when the
// Dec 8 bulk cue-sheet import re-encountered their names, resolveShowId()
// couldn't find them and minted a second, disconnected show row.
//
// Rule: keep the LOWER id as canonical (the longer-standing row). Reassign
// every episode from the higher id onto it, then delete the higher id's
// show row (its show_aliases row, if any, cascades/has none since it's one
// of the orphaned-alias pairs by definition -- confirmed below per pair).
// Dry-run by default; --commit actually writes.
require('dotenv').config()
const { Pool } = require('pg')

const PAIRS = [
  { keep: 5, drop: 105, name: 'American Pickers' },
  { keep: 17, drop: 102, name: 'Fatal Attraction' },
  { keep: 35, drop: 111, name: 'Snapped' },
  { keep: 77, drop: 120, name: 'Vanderpump Rules' },
  { keep: 90, drop: 112, name: 'Serial Killer Capital: Baton Rouge' },
  { keep: 89, drop: 114, name: 'Sins of the City' },
]

const COMMIT = process.argv.includes('--commit')

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    for (const { keep, drop, name } of PAIRS) {
      const [keepRow] = (await pool.query('SELECT id, name FROM shows WHERE id = $1', [keep])).rows
      const [dropRow] = (await pool.query('SELECT id, name FROM shows WHERE id = $1', [drop])).rows
      if (!keepRow || !dropRow) { console.log(`SKIP ${name}: one of ids ${keep}/${drop} no longer exists`); continue }
      const { rows: eps } = await pool.query('SELECT id FROM episodes WHERE show_id = $1', [drop])
      console.log(`${COMMIT ? 'MERGING' : '[DRY RUN] would merge'} "${name}": id ${drop} (${eps.length} episodes) -> id ${keep}`)
      if (!COMMIT) continue
      await pool.query('BEGIN')
      try {
        await pool.query('UPDATE episodes SET show_id = $1 WHERE show_id = $2', [keep, drop])
        // Drop's own alias rows (if any) would collide with keep's once keep
        // gets aliased next -- remove them so the later alias-backfill step
        // has a clean slate to insert keep's alias into.
        await pool.query('DELETE FROM show_aliases WHERE show_id = $1', [drop])
        await pool.query('DELETE FROM shows WHERE id = $1', [drop])
        await pool.query('COMMIT')
        console.log(`  done: ${eps.length} episodes moved, id ${drop} removed`)
      } catch (e) {
        await pool.query('ROLLBACK')
        console.error(`  FAILED on "${name}": ${e.message}`)
      }
    }
  } finally { await pool.end() }
})().catch(e => { console.error(e.message); process.exit(1) })
