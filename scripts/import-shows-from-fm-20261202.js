// One-time backfill -- the `shows` table was confirmed completely empty
// (see audit-shows-table-20261202.js) despite being built and referenced by
// resolveShowId()/show_aliases/show_codes for months. This populates it
// from the old FileMaker export (shows.csv in DATA MIGRATION PROJECT):
// network, producer, show name -- the old SHOW### FileMaker ID is kept in
// `notes` for traceability, never used as a show_codes entry (that table
// needs a DIFFERENT kind of code, derived from real cue-sheet filenames --
// see extractLeadingShowCode()'s comment in shows.js -- and is deliberately
// NOT touched by this script).
//
// WRITES to the database. Run from your own Terminal:
//   node import-shows-from-fm-20261202.js "/Users/HAUS/Desktop/DATA MIGRATION PROJECT/shows.csv"
//
// Safe to re-run: it re-checks `shows` for an exact name match before each
// insert, so running it twice just reports everything as already-present
// the second time rather than creating duplicates.

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

function parseShowsCsv(path) {
  const raw = fs.readFileSync(path, 'utf8')
  const lines = raw.split(/\r\n|\r|\n/).filter(l => l.trim().length)
  return lines.map(line => {
    const fields = []
    let cur = '', inQ = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === '"') inQ = !inQ
      else if (c === ',' && !inQ) { fields.push(cur); cur = '' }
      else cur += c
    }
    fields.push(cur)
    return { network: fields[0]?.trim() || null, producer: fields[1]?.trim() || null, oldCode: fields[2]?.trim() || null, showName: fields[3]?.trim() || null }
  }).filter(r => r.showName)
}

async function main() {
  const csvPath = process.argv[2]
  if (!csvPath) { console.error('Usage: node import-shows-from-fm-20261202.js <path-to-shows.csv>'); process.exit(1) }
  const rows = parseShowsCsv(csvPath)
  console.log(`Parsed ${rows.length} rows with a show name from ${csvPath}`)

  let inserted = 0, skippedExisting = 0
  for (const row of rows) {
    const existing = await pool.query(`SELECT id FROM shows WHERE name = $1`, [row.showName])
    if (existing.rows.length) {
      skippedExisting++
      continue
    }
    const notes = row.oldCode ? `Imported from old FileMaker export (shows.csv), old ID ${row.oldCode}` : 'Imported from old FileMaker export (shows.csv)'
    await pool.query(
      `INSERT INTO shows (name, network, producer, notes) VALUES ($1, $2, $3, $4)`,
      [row.showName, row.network, row.producer, notes]
    )
    inserted++
    console.log(`  + ${row.showName} (${row.network || 'no network'} / ${row.producer || 'no producer'})`)
  }

  console.log(`\nDone. Inserted ${inserted} new shows, skipped ${skippedExisting} already present.`)
  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
