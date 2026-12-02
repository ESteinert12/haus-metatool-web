// One-time backfill -- fills real program/episode_title/air_date/show_id
// onto existing `episodes` rows whose current data is just filename junk
// (confirmed: for formats like American Pickers' "MUSIC FINAL"/"DATASHEET"
// xlsx, there's no program/episode-number field in the source file at all,
// so program/air_date stayed NULL and episode_title/episode_num fell back
// to the raw filename -- see the insert comment in api.js around the
// episodes INSERT). Source: the old FileMaker export (episodes.csv, 1,040
// rows, confirmed as Kyle's cross-show episode master list -- see
// parseEpisodeReferenceFile's header comment in royalty-import.js).
//
// MATCHING, deliberately conservative (same "don't guess" posture as
// royalty-episode-match.js, whose normalizeEpisodeKey this reuses): a
// live episodes row (program IS NULL, i.e. filename-derived) matches a CSV
// row only when the CSV's normalized episode code (e.g. "AP12378") is a
// PREFIX of the live row's normalized episode_num/episode_title text (the
// real filenames literally start with that code, e.g. "AP12 378 Farm
// Fresh..."). If that prefix match is not EXACTLY ONE live row, it's
// skipped and reported, never guessed at -- same as a wrong automatic
// match anywhere else in this codebase means wrong data, not just wrong
// money.
//
// show_id is set ONLY via an exact (case/whitespace-normalized) lookup
// against the NOW-POPULATED shows table (see import-shows-from-fm-
// 20261202.js) -- this script never creates a new show row itself.
//
// DRY RUN BY DEFAULT -- prints exactly what it would change, writes
// nothing, unless called with --write.
//   node backfill-episodes-from-fm-20261202.js "<path-to-episodes.csv>"            (dry run)
//   node backfill-episodes-from-fm-20261202.js "<path-to-episodes.csv>" --write    (actually writes)

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

function normalizeKey(text) {
  return String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function parseAirDate(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((s || '').trim())
  if (!m) return null
  const [, mo, d, y] = m
  return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`
}

function parseEpisodesCsv(path) {
  const raw = fs.readFileSync(path, 'utf8')
  const rawLines = raw.split(/\r\n|\r|\n/).filter(l => l.trim().length)
  const rows = []
  for (const line of rawLines) {
    // quoted-CSV split (fields may contain commas inside quotes)
    const fields = []
    let cur = '', inQ = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (c === '"') inQ = !inQ
      else if (c === ',' && !inQ) { fields.push(cur); cur = '' }
      else cur += c
    }
    fields.push(cur)
    const [airDateRaw, month, season, year, code, title, showName] = fields
    if (!title || !title.trim()) continue
    rows.push({
      title: title.trim(),
      code: (code || '').trim(),
      airDate: parseAirDate(airDateRaw),
      showName: (showName || '').trim(),
    })
  }
  return rows
}

async function main() {
  const csvPath = process.argv[2]
  const write = process.argv.includes('--write')
  if (!csvPath) { console.error('Usage: node backfill-episodes-from-fm-20261202.js <path-to-episodes.csv> [--write]'); process.exit(1) }

  const csvRows = parseEpisodesCsv(csvPath)
  console.log(`Parsed ${csvRows.length} rows from ${csvPath}`)

  const liveRes = await pool.query(`SELECT id, program, episode_title, episode_num, show_id FROM episodes WHERE program IS NULL`)
  console.log(`${liveRes.rows.length} live episodes rows have program IS NULL (candidates for backfill)`)

  const showsRes = await pool.query(`SELECT id, name FROM shows`)
  const showIdByName = new Map(showsRes.rows.map(s => [s.name.trim().toUpperCase(), s.id]))

  let matched = 0, multiRowMatched = 0, noMatch = 0, noShow = 0
  const multiRowReport = [], noMatchReport = []

  // 2026-12-02, Erik's call: when a code prefix-matches MORE THAN ONE live
  // row, that's not actually ambiguity about which is right -- real data
  // confirmed it's the SAME real episode imported twice (once from a
  // "MUSIC FINAL" cue sheet, once from a separate "DATASHEET" cue sheet for
  // the same episode, e.g. ids 33+42 both being "AP12 378 Farm Fresh").
  // Safe to write the same real data to every candidate for that code --
  // never a wrong guess between competing options, since they're not
  // competing, they're duplicates of one real episode. The underlying
  // duplicate-row issue itself (two episodes rows per one real broadcast
  // episode) is left alone here -- a separate decision, not this script's.
  for (const csvRow of csvRows) {
    const codeKey = normalizeKey(csvRow.code)
    if (!codeKey) { noMatch++; continue }
    const candidates = liveRes.rows.filter(live => {
      const liveKey = normalizeKey(live.episode_num || live.episode_title || '')
      return liveKey.startsWith(codeKey)
    })
    if (candidates.length === 0) { noMatch++; noMatchReport.push(csvRow); continue }

    const showId = showIdByName.get(csvRow.showName.trim().toUpperCase()) || null
    if (!showId) noShow++
    if (candidates.length > 1) { multiRowMatched++; multiRowReport.push({ csvRow, candidateIds: candidates.map(c => c.id) }) }
    matched++

    for (const live of candidates) {
      console.log(`${write ? 'UPDATING' : '[dry run] would update'} episodes.id=${live.id}: program="${csvRow.showName}" episode_title="${csvRow.title}" air_date=${csvRow.airDate} show_id=${showId ?? '(not found -- left null)'}`)
      if (write) {
        await pool.query(
          `UPDATE episodes SET program = $1, episode_title = $2, air_date = $3, show_id = COALESCE(show_id, $4) WHERE id = $5`,
          [csvRow.showName, csvRow.title, csvRow.airDate, showId, live.id]
        )
      }
    }
  }

  console.log(`\n${matched} CSV rows matched (${write ? 'written' : 'would be written with --write'}) -- ${multiRowMatched} of those wrote to more than one live row (duplicate-episode cases, same real episode), ${noShow} had no matching shows row.`)
  console.log('Duplicate-row cases (same real episode written to multiple ids, not a guess):')
  console.table(multiRowReport.slice(0, 15).map(r => ({ title: r.csvRow.title, code: r.csvRow.code, candidateIds: r.candidateIds.join(',') })))
  console.log(`${noMatch} CSV rows matched NO live episode at all (normal -- most of the 1,040 rows are for shows/seasons with no cue sheet imported yet).`)

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
