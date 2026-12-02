// Read-only recon -- checking whether episode_reference (real air dates /
// titles, imported previously -- see its schema comment in api.js) already
// covers American Pickers, and more broadly what shows/coverage it has at
// all, vs. what's sitting (mostly blank) in the `episodes` table.
// SELECT only. Run from your own Terminal:
//   node audit-episode-reference-coverage-20261201.js

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

async function main() {
  const importsRes = await pool.query(`SELECT id, source_filename, row_count, imported_by, imported_at FROM episode_reference_imports ORDER BY imported_at DESC`)
  console.log(`episode_reference_imports: ${importsRes.rows.length} import batch(es)`)
  console.table(importsRes.rows)

  const totalRes = await pool.query(`SELECT COUNT(*) AS n FROM episode_reference`)
  console.log(`\nTotal rows in episode_reference: ${totalRes.rows[0].n}`)

  const byCodeRes = await pool.query(`
    SELECT show_code, COUNT(*) AS n,
           COUNT(*) FILTER (WHERE air_date IS NOT NULL) AS with_air_date,
           MIN(air_date) AS earliest, MAX(air_date) AS latest
    FROM episode_reference
    GROUP BY show_code
    ORDER BY n DESC
  `)
  console.log('\nBy show_code:')
  console.table(byCodeRes.rows)

  const apRes = await pool.query(`
    SELECT show_code, title_raw, air_date, season, year
    FROM episode_reference
    WHERE show_code ILIKE 'AP%' OR title_raw ILIKE '%pickers%'
    ORDER BY air_date NULLS LAST
    LIMIT 25
  `)
  console.log(`\nAmerican Pickers-looking rows in episode_reference (showing up to 25 of however many match):`)
  console.table(apRes.rows)
  const apCountRes = await pool.query(`SELECT COUNT(*) AS n FROM episode_reference WHERE show_code ILIKE 'AP%' OR title_raw ILIKE '%pickers%'`)
  console.log(`Total American-Pickers-looking rows in episode_reference: ${apCountRes.rows[0].n}`)

  // Cross-check: for the episodes table's American Pickers rows (program IS
  // NULL, episode_num looks like a filename), can episode_reference resolve
  // a real title via the filename-embedded title the way royalty-episode-match
  // already does for royalty lines? Spot-check a few by extracting the
  // embedded title text the same rough way.
  const episodesApRes = await pool.query(`
    SELECT id, episode_title, episode_num FROM episodes
    WHERE episode_num ILIKE 'AP%' OR episode_title ILIKE 'AP%'
    ORDER BY id DESC LIMIT 10
  `)
  console.log('\nepisodes table rows that look like American Pickers cue sheets (for comparison):')
  console.table(episodesApRes.rows)

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
