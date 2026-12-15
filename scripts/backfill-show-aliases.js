#!/usr/bin/env node
// One-time backfill for shows created before show_aliases existed
// (2026-11-18) or by any path that skipped it. Confirmed 2026-12-15: 97 of
// 116 shows had zero alias rows, which is how the Dec 8 bulk import's 6
// true duplicates happened (see merge-duplicate-shows.js -- RUN THAT FIRST,
// so the 6 pairs are down to one row each before this runs). Uses the exact
// same normalizeShowAlias() as the live import path (shows.js) so nothing
// here can drift from what resolveShowId() actually checks against.
// Dry-run by default; --commit actually writes.
require('dotenv').config()
const { Pool } = require('pg')
const { normalizeShowAlias } = require('../shows.js')

const COMMIT = process.argv.includes('--commit')

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    const { rows: orphans } = await pool.query(`
      SELECT s.id, s.name FROM shows s
      LEFT JOIN show_aliases sa ON sa.show_id = s.id
      WHERE sa.show_id IS NULL ORDER BY s.id`)
    console.log(`${orphans.length} alias-orphaned shows found`)
    for (const s of orphans) {
      const alias = normalizeShowAlias(s.name)
      const existing = await pool.query('SELECT show_id FROM show_aliases WHERE alias = $1', [alias])
      if (existing.rows.length) {
        console.log(`SKIP id ${s.id} "${s.name}": alias "${alias}" already points to show ${existing.rows[0].show_id} -- unexpected duplicate, not handled by merge-duplicate-shows.js. Investigate before running --commit again.`)
        continue
      }
      console.log(`${COMMIT ? 'ALIASING' : '[DRY RUN] would alias'} id ${s.id} "${s.name}" -> "${alias}"`)
      if (COMMIT) {
        await pool.query('INSERT INTO show_aliases (show_id, alias) VALUES ($1,$2) ON CONFLICT (alias) DO NOTHING', [s.id, alias])
      }
    }
  } finally { await pool.end() }
})().catch(e => { console.error(e.message); process.exit(1) })
