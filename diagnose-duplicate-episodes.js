// For each same-show same-lowercased-title episode pair (excluding
// null-title groups, which aren't real duplicates -- they just all share
// an absent title), pull enough detail to judge whether it's a true
// accidental duplicate (safe to merge) or two legitimately different
// episodes that happen to share a title.
require('dotenv').config()
const { Pool } = require('pg')

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    const { rows: groups } = await pool.query(`
      SELECT show_id, lower(episode_title) as lt, array_agg(id ORDER BY id) as ids
      FROM episodes
      WHERE episode_title IS NOT NULL AND trim(episode_title) != ''
      GROUP BY show_id, lower(episode_title)
      HAVING count(*) > 1
      ORDER BY show_id, lt`)

    console.log(`${groups.length} real duplicate-title groups (non-null) found.\n`)

    for (const g of groups) {
      const { rows: eps } = await pool.query(
        `SELECT id, program, episode_num, episode_title, air_date,
                (SELECT count(*) FROM cue_sheets WHERE episode_id = e.id) as cue_sheet_count,
                (SELECT array_agg(source_filename) FROM cue_sheets WHERE episode_id = e.id) as cue_sheet_filenames,
                (SELECT count(*) FROM royalty_statement_lines WHERE matched_episode_id = e.id) as royalty_line_count
         FROM episodes e WHERE id = ANY($1) ORDER BY id`,
        [g.ids]
      )
      const { rows: showRows } = await pool.query('SELECT name FROM shows WHERE id = $1', [g.show_id])
      console.log(`--- show_id=${g.show_id} (${showRows[0]?.name}), title="${g.lt}" ---`)
      console.table(eps)
    }
  } finally { await pool.end() }
})().catch(e => { console.error(e.message); process.exit(1) })
