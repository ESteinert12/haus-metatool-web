// merge-duplicate-episodes.js
//
// One-time cleanup for 10 confirmed duplicate episode pairs, found via
// diagnose-duplicate-episodes.js: the same real episode (same show, same
// embedded episode number, same air date) got created as two separate rows
// because the cue-sheet import's dedup check (api.js ~8653-8680) matches on
// EXACT TEXT equality of (program, episode_num), and these pairs each have
// a different textual episode_num convention for the same real episode
// (e.g. "VPR1102" vs "BNVPR01102H", or a "DATASHEET" vs "MUSIC FINAL"
// cue-sheet-type suffix). See the Dec 2026 royalty-matching investigation
// for the full per-pair evidence (air dates, cue sheet filenames) that
// ruled each of these in. 3 other same-title pairs found by the same scan
// were deliberately EXCLUDED here because the evidence was ambiguous or
// contradictory (Divide and Conquer: air dates differ by 7 days; Dinner
// For 20,000: episode-number convention suggests a possible rerun; Peaks
// and Valleys: one cue sheet tagged "CROSSOVER") -- those need a human
// decision, not a guess. A 15th same-title pair (Summer House: Martha's
// Vineyard, "New Roomies, New Beef") was confirmed NOT a duplicate at all
// -- different episode numbers (103 vs 104), different cue sheet files,
// just two episodes released the same day -- and must never be merged.
//
// For each pair: keep the id with more (or any) cue_sheets attached (a
// real source document beats a placeholder created with none); move any
// cue_sheets/royalty_statement_lines still pointing at the dropped id onto
// the kept id; delete the dropped episode row. Dry-run by default; pass
// --commit to actually write. Re-checks each pair's current state (not the
// data as of the original scan) before acting, in case anything changed.
require('dotenv').config()
const { Pool } = require('pg')

const COMMIT = process.argv.includes('--commit')

const PAIRS = [
  { keep: 1116, drop: 43,   title: 'A Colonel Of Truth (American Pickers)' },
  { keep: 1324, drop: 163,  title: 'Big Money Racer (American Pickers)' },
  { keep: 33,   drop: 42,   title: 'Farm Fresh (American Pickers)' },
  { keep: 31,   drop: 32,   title: 'Runaway Train (American Pickers)' },
  { keep: 1498, drop: 803,  title: 'Katrina Fouts (Snapped)' },
  { keep: 1520, drop: 1528, title: 'Kiss Kiss, Revenge Bang (Vanderpump Rules)' },
  { keep: 1515, drop: 756,  title: 'Line In The Sand (Vanderpump Rules)' },
  { keep: 1518, drop: 1525, title: 'Saw It On The Graham (Vanderpump Rules)' },
  { keep: 1522, drop: 754,  title: 'The Ultimate Betrayal (Vanderpump Rules)' },
  { keep: 1516, drop: 755,  title: "You're Not The Queen Of The Group (Vanderpump Rules)" },
]

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    for (const { keep, drop, title } of PAIRS) {
      const { rows: both } = await pool.query(
        `SELECT id, show_id, episode_title, episode_num FROM episodes WHERE id IN ($1, $2)`, [keep, drop]
      )
      if (both.length !== 2) {
        console.log(`SKIP "${title}": expected both ids ${keep} and ${drop} to exist, found ${both.length} row(s). Not touching.`)
        continue
      }
      const keepRow = both.find(r => r.id === keep)
      const dropRow = both.find(r => r.id === drop)
      if (keepRow.show_id !== dropRow.show_id) {
        console.log(`SKIP "${title}": show_id mismatch (${keepRow.show_id} vs ${dropRow.show_id}) -- data changed since the scan, not touching.`)
        continue
      }

      const { rows: cueSheets } = await pool.query(`SELECT id, source_filename FROM cue_sheets WHERE episode_id = $1`, [drop])
      const { rows: royaltyLines } = await pool.query(`SELECT id FROM royalty_statement_lines WHERE matched_episode_id = $1`, [drop])

      console.log(`"${title}": keep ${keep} ("${keepRow.episode_num}"), drop ${drop} ("${dropRow.episode_num}") -- moving ${cueSheets.length} cue sheet(s) [${cueSheets.map(c => c.source_filename).join(', ')}] and ${royaltyLines.length} royalty line(s), then deleting episode ${drop}.`)

      if (!COMMIT) continue

      await pool.query('BEGIN')
      try {
        if (cueSheets.length) await pool.query(`UPDATE cue_sheets SET episode_id = $1 WHERE episode_id = $2`, [keep, drop])
        if (royaltyLines.length) await pool.query(`UPDATE royalty_statement_lines SET matched_episode_id = $1 WHERE matched_episode_id = $2`, [keep, drop])
        await pool.query(`DELETE FROM episodes WHERE id = $1`, [drop])
        await pool.query('COMMIT')
      } catch (e) {
        await pool.query('ROLLBACK')
        console.log(`  FAILED, rolled back: ${e.message}`)
      }
    }
    console.log(COMMIT ? '\nDone.' : '\nDRY RUN -- no changes written. Re-run with --commit to apply.')
  } finally {
    await pool.end()
  }
})().catch(e => { console.error(e); process.exit(1) })
