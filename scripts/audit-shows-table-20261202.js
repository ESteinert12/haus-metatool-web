// Read-only recon -- checking current `shows` table state before deciding
// whether/how to bring in shows.csv (old FileMaker export: network,
// producer, old internal SHOW### code, show name -- 100 rows). SELECT only.
// Run from your own Terminal:
//   node audit-shows-table-20261202.js

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

function parseShowsCsv(path) {
  const raw = fs.readFileSync(path, 'utf8')
  const lines = raw.split(/\r\n|\r|\n/).filter(l => l.trim().length)
  return lines.map(line => {
    // simple quoted-CSV split, good enough for this 4-column file
    const fields = []
    let cur = '', inQ = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === '"') inQ = !inQ
      else if (c === ',' && !inQ) { fields.push(cur); cur = '' }
      else cur += c
    }
    fields.push(cur)
    return { network: fields[0] || '', producer: fields[1] || '', oldCode: fields[2] || '', showName: fields[3] || '' }
  })
}

async function main() {
  const totalRes = await pool.query(`SELECT COUNT(*) AS n FROM shows`)
  console.log(`Total rows currently in shows table: ${totalRes.rows[0].n}`)

  const showsRes = await pool.query(`SELECT id, name, network, producer, status FROM shows ORDER BY name`)
  console.log('\nCurrent shows table contents:')
  console.table(showsRes.rows)

  const missingMeta = showsRes.rows.filter(r => !r.network && !r.producer)
  console.log(`\n${missingMeta.length} of ${showsRes.rows.length} current shows have NO network/producer set.`)

  const codesRes = await pool.query(`SELECT code, show_name FROM show_codes ORDER BY code`)
  console.log('\nCurrent show_codes table contents:')
  console.table(codesRes.rows)

  // Cross-reference shows.csv against the live table by normalized name
  const csvPath = process.argv[2] || 'shows.csv'
  if (fs.existsSync(csvPath)) {
    const csvRows = parseShowsCsv(csvPath)
    const liveNames = new Set(showsRes.rows.map(r => r.name.trim().toUpperCase()))
    const matched = csvRows.filter(r => liveNames.has(r.showName.trim().toUpperCase()))
    const unmatched = csvRows.filter(r => !liveNames.has(r.showName.trim().toUpperCase()))
    console.log(`\nshows.csv: ${csvRows.length} rows total.`)
    console.log(`${matched.length} match an EXISTING shows.name exactly (would be a metadata backfill, not a new row).`)
    console.log(`${unmatched.length} do NOT match any existing shows row (would be new rows if imported).`)
    console.log('\nFirst 15 unmatched (would-be-new) show names from the CSV:')
    console.table(unmatched.slice(0, 15).map(r => ({ showName: r.showName, network: r.network, producer: r.producer, oldCode: r.oldCode })))
  } else {
    console.log(`\n(csv not found at ${csvPath} -- pass its path as an argument to also cross-reference)`)
  }

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
