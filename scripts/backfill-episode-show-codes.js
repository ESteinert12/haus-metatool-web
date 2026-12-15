#!/usr/bin/env node
// One-time reparse for episodes left with show_id = NULL because
// extractLeadingShowCode() (shows.js) couldn't handle underscore-separated
// or delimiter-less filenames/EPID values -- confirmed 2026-12-15 against
// real post-Dec-8-bulk-import data (49 affected rows at the time this was
// written). Uses the exact same extraction function and known-codes gate as
// the live import path (api.js), so this can't drift from what a fresh
// import would now resolve. Additive only: only ever sets episodes.show_id,
// never touches program/episode_title/episode_num.
//
// Run merge-duplicate-shows.js and backfill-show-aliases.js FIRST -- this
// calls resolveShowId() same as live import, which depends on the alias
// table being complete so it finds existing shows instead of creating new
// duplicates.
//
// Dry-run by default; --commit actually writes.
require('dotenv').config()
const { Pool } = require('pg')
const { extractLeadingShowCode, resolveShowId } = require('../shows.js')

const COMMIT = process.argv.includes('--commit')

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    // Confirmed 2026-12-15 with Erik: SHMV = Summer House: Martha's Vineyard.
    // Matches the exact name of the existing show row (id 116) so this maps
    // onto it rather than minting a new one, once that show is aliased.
    // AP7/AP8/AP11/AP12 confirmed 2026-12-15 by inspecting every one of
    // their episode titles (all unmistakably American Pickers content, e.g.
    // "AP8 8199 TOUGH NUT TO CRACK", "AP12 372 Classic Car Cemetery") --
    // these are per-season code variants of the same show already mapped
    // under AP/AP10, just never registered themselves.
    const NEW_CODES = [
      ['SHMV', "Summer House: Martha's Vineyard"],
      ['AP7', 'American Pickers'],
      ['AP8', 'American Pickers'],
      ['AP9', 'American Pickers'],
      ['AP11', 'American Pickers'],
      ['AP12', 'American Pickers'],
    ]
    for (const [code, showName] of NEW_CODES) {
      console.log(`${COMMIT ? 'Ensuring' : '[DRY RUN] would ensure'} show_codes has ${code} -> ${showName}`)
      if (COMMIT) {
        await pool.query(
          `INSERT INTO show_codes (code, show_name) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING`,
          [code, showName]
        )
      }
    }

    const { rows: knownCodesRows } = await pool.query('SELECT code FROM show_codes')
    const knownCodes = knownCodesRows.map(r => r.code)
    console.log(`known codes: ${knownCodes.join(', ')}`)

    const { rows: episodes } = await pool.query(`
      SELECT e.id, e.episode_num, e.episode_title,
        (SELECT cs.source_filename FROM cue_sheets cs WHERE cs.episode_id = e.id ORDER BY cs.id LIMIT 1) AS source_filename
      FROM episodes e WHERE e.show_id IS NULL ORDER BY e.id`)
    console.log(`${episodes.length} episodes with show_id IS NULL`)

    let resolved = 0, stillUnresolved = 0, unmappedCode = 0
    for (const ep of episodes) {
      const filenameNoExt = (ep.source_filename || '').replace(/\.[^.]+$/, '')
      const code =
        extractLeadingShowCode(ep.episode_num || '', knownCodes) ||
        extractLeadingShowCode(filenameNoExt, knownCodes)
      if (!code) { stillUnresolved++; continue }
      const mapped = await pool.query('SELECT show_name FROM show_codes WHERE code = $1', [code])
      if (!mapped.rows.length) {
        unmappedCode++
        console.log(`  code "${code}" extracted but not yet in show_codes (episode ${ep.id}, "${ep.source_filename}") -- leaving unresolved`)
        continue
      }
      resolved++
      console.log(`${COMMIT ? 'SETTING' : '[DRY RUN] would set'} episode ${ep.id} ("${ep.source_filename}") show_id via code "${code}" -> "${mapped.rows[0].show_name}"`)
      if (COMMIT) {
        const showId = await resolveShowId(pool, mapped.rows[0].show_name)
        await pool.query('UPDATE episodes SET show_id = $1 WHERE id = $2', [showId, ep.id])
      }
    }
    console.log(`\nSummary: ${resolved} resolved, ${unmappedCode} extracted-but-unmapped-code, ${stillUnresolved} still no code found`)
  } finally { await pool.end() }
})().catch(e => { console.error(e.message); process.exit(1) })
