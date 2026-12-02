// Read-only recon script -- Erik asked to see what's actually IN the
// episodes table (not just the schema). SELECT only, no writes.
// Run from your own Terminal (not through the Claude device bridge):
//   node audit-episodes-table-20261201.js

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

async function main() {
  const totalRes = await pool.query(`SELECT COUNT(*) AS n FROM episodes`)
  console.log(`Total rows in episodes: ${totalRes.rows[0].n}`)

  const byProgramRes = await pool.query(`
    SELECT program, COUNT(*) AS episode_count,
           COUNT(*) FILTER (WHERE air_date IS NOT NULL AND air_date != '') AS with_air_date,
           COUNT(*) FILTER (WHERE episode_title IS NOT NULL AND episode_title != '') AS with_title
    FROM episodes
    GROUP BY program
    ORDER BY episode_count DESC
  `)
  console.log('\nBy program:')
  console.table(byProgramRes.rows)

  const sampleRes = await pool.query(`SELECT * FROM episodes ORDER BY id DESC LIMIT 20`)
  console.log('\nMost recently added 20 rows:')
  console.table(sampleRes.rows)

  const allRes = await pool.query(`SELECT * FROM episodes ORDER BY program, episode_num`)
  const cols = ['id', 'program', 'episode_title', 'episode_num', 'air_date']
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
  const lines = allRes.rows.map(row => cols.map(c => esc(row[c])).join(','))
  fs.writeFileSync('episodes-table-dump-20261201.csv', [cols.join(','), ...lines].join('\n'))
  console.log(`\nFull dump (${allRes.rows.length} rows) written to episodes-table-dump-20261201.csv`)

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
