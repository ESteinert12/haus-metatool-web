// One-time bulk insert -- creates NEW episodes rows for every CSV episode
// (old FileMaker export, episodes.csv) that has no cue sheet imported yet,
// across ALL shows (not just American Pickers): real show_id (resolved
// against the now-populated shows table, lookup only, never creates a
// show), real episode_title, real air_date, and episode_num set to the
// CSV's own code (e.g. "AP8187", "SN3021") since there's no cue-sheet-
// derived filename/number to use instead.
//
// Dedup: before inserting, checks (scoped to the resolved show_id) for an
// existing episodes row whose normalized episode_num/episode_title starts
// with this CSV row's normalized code -- same prefix logic as
// backfill-episodes-from-fm-20261202.js -- so this never creates a
// duplicate of a row that script (or a real cue sheet import) already
// created.
//
// IMPORTANT CAVEAT, read before running: these new rows' episode_num is
// the CSV's compact code (e.g. "AP8187"), which is NOT necessarily the same
// value a FUTURE real cue-sheet import will compute for the same episode
// (American Pickers cue sheets store the full filename stem as episode_num;
// SESAC-sourced shows store a bare number like "3021", not "SN3021"). That
// means when a real cue sheet for one of these episodes eventually gets
// imported, its own (program, episode_num) dedup check will likely NOT find
// this seeded row and will create ANOTHER row for the same real episode --
// the same duplicate-row pattern already found live (Farm Fresh: ids 33+42,
// Runaway Train: ids 31+32), just at bigger scale going forward. These rows
// are seeded for immediate value to royalty-episode-match (which falls back
// to TITLE text matching, not just episode_num, so this still helps even
// across that mismatch) -- not a claim that future cue-sheet imports will
// cleanly reconcile with them. Flagged, not solved, by this script.
//
// DRY RUN BY DEFAULT.
//   node import-new-episodes-from-fm-20261202.js "<path-to-episodes.csv>"            (dry run)
//   node import-new-episodes-from-fm-20261202.js "<path-to-episodes.csv>" --write    (actually writes)

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

// 2026-12-02: this script died outright on the first transient Neon
// connection drop ("Connection terminated unexpectedly") partway through --
// it never had the retry/backoff wrapper the live app's own _pgRetry
// provides. Same fix, same shape (1s, 2s, 4s, 8s backoff, only retries
// connection-level errors, a real SQL error still throws immediately).
async function pgRetry(sql, params = []) {
  const ATTEMPTS = 5
  let last
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try { return await pool.query(sql, params) }
    catch (e) {
      last = e
      const transient = /terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection|socket|starting up|shutting down|timeout/i.test(e.message || '')
      if (!transient || attempt === ATTEMPTS - 1) throw e
      const wait = 1000 * Math.pow(2, attempt)
      console.warn(`  [retry] query failed (${e.message}) -- retry ${attempt + 1}/${ATTEMPTS - 1} in ${wait}ms`)
      await new Promise(r => setTimeout(r, wait))
    }
  }
  throw last
}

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
  if (!csvPath) { console.error('Usage: node import-new-episodes-from-fm-20261202.js <path-to-episodes.csv> [--write]'); process.exit(1) }

  const csvRows = parseEpisodesCsv(csvPath)
  console.log(`Parsed ${csvRows.length} rows from ${csvPath}`)

  const showsRes = await pgRetry(`SELECT id, name FROM shows`)
  const showIdByName = new Map(showsRes.rows.map(s => [s.name.trim().toUpperCase(), s.id]))

  const allEpisodesRes = await pgRetry(`SELECT id, show_id, episode_num, episode_title FROM episodes`)
  // Group existing episodes by show_id (including show_id IS NULL, as its
  // own bucket) so the dedup check only ever compares within the same show.
  const existingByShow = new Map()
  for (const ep of allEpisodesRes.rows) {
    const key = ep.show_id ?? 'null'
    if (!existingByShow.has(key)) existingByShow.set(key, [])
    existingByShow.get(key).push(ep)
  }

  let inserted = 0, skippedExisting = 0, skippedNoShow = 0, skippedNoCode = 0
  const noShowNames = new Set()

  for (const csvRow of csvRows) {
    const showId = showIdByName.get(csvRow.showName.trim().toUpperCase()) || null
    if (!showId) { skippedNoShow++; noShowNames.add(csvRow.showName); continue }

    const codeKey = normalizeKey(csvRow.code)
    // 2026-12-02 fix: a blank code can't be deduped (nothing to compare
    // against) AND would collide with any OTHER blank-code row for the same
    // show against the (program, episode_num) unique constraint the second
    // time it's tried (confirmed live: "A Hard Rain's Gonna Fall" vs a
    // later blank-code row both trying episode_num=""). Skip rather than
    // insert a meaningless/colliding episode_num, same posture as every
    // other "nothing reliable to key on" case in this codebase.
    if (!codeKey) { skippedNoCode++; continue }
    const existing = existingByShow.get(showId) || []
    const alreadyThere = existing.some(ep => normalizeKey(ep.episode_num || ep.episode_title || '').startsWith(codeKey))
    if (alreadyThere) { skippedExisting++; continue }

    inserted++
    if (inserted <= 20 || write) {
      console.log(`${write ? 'INSERTING' : '[dry run] would insert'}: show="${csvRow.showName}"(id=${showId}) episode_num="${csvRow.code}" episode_title="${csvRow.title}" air_date=${csvRow.airDate}`)
    }

    if (write) {
      const res = await pgRetry(
        `INSERT INTO episodes (program, episode_title, episode_num, air_date, show_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [csvRow.showName, csvRow.title, csvRow.code, csvRow.airDate, showId]
      )
      // keep this run's own in-memory view current so a later CSV row for
      // the same show/code within this same run doesn't also insert
      existing.push({ id: res.rows[0].id, show_id: showId, episode_num: csvRow.code, episode_title: csvRow.title })
      existingByShow.set(showId, existing)
    } else {
      existing.push({ id: -1, show_id: showId, episode_num: csvRow.code, episode_title: csvRow.title })
      existingByShow.set(showId, existing)
    }
  }

  console.log(`\n${inserted} ${write ? 'inserted' : 'would be inserted with --write'} (showing first 20 above if dry run), ${skippedExisting} skipped as already represented, ${skippedNoShow} skipped (show name not found in shows table), ${skippedNoCode} skipped (blank code, nothing to key on).`)
  if (noShowNames.size) {
    console.log('\nShow names from the CSV with no match in shows table (none imported for these):')
    console.log([...noShowNames].slice(0, 20).join('\n'))
  }

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
