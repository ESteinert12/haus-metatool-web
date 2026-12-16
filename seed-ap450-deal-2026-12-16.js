#!/usr/bin/env node
/**
 * seed-ap450-deal-2026-12-16.js
 * Seeds the "AP450" sales deal (American Pickers cues sold to A&E) into the
 * new sales_deals / sales_deal_songs tables, with composer links resolved
 * against the LIVE composers table at run time.
 *
 * These songs are NOT in the titles table -- they're reconciled from three
 * legacy tracking files (AP450 USED.csv, american pickers used.csv,
 * AE CUES USED (FROM CUE SHEETS).csv) into data/ap450-songs.csv
 * (565 rows: Name, Used, ComposerID, Composer, PRO, Deal).
 *
 * Usage:
 *   DATABASE_URL="postgres://..." node seed-ap450-deal-2026-12-16.js [--dry-run]
 *
 * Flags:
 *   --dry-run   Print what would be inserted without touching the DB
 */

const fs   = require('fs')
const path = require('path')
const { Client } = require('pg')

// ── Load .env if present ──────────────────────────────────────────────────
try {
  const envPath = path.join(__dirname, '.env')
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    })
  }
} catch {}

const DRY_RUN  = process.argv.includes('--dry-run')
const CSV_FILE = path.join(__dirname, 'data', 'ap450-songs.csv')
const DEAL_NAME   = 'AP450'
const DEAL_CLIENT = 'A&E'
const DEAL_STAGE  = 'Delivered' // already used/aired

function parseCSV(text) {
  const rows = []
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  for (const raw of lines) {
    if (!raw.trim()) continue
    const fields = []
    let cur = '', inQ = false
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (inQ) {
        if (ch === '"') { if (raw[i+1] === '"') { cur += '"'; i++ } else inQ = false }
        else cur += ch
      } else {
        if (ch === '"') inQ = true
        else if (ch === ',') { fields.push(cur); cur = '' }
        else cur += ch
      }
    }
    fields.push(cur)
    rows.push(fields)
  }
  return rows
}

async function main() {
  if (!fs.existsSync(CSV_FILE)) {
    console.error(`❌  CSV not found: ${CSV_FILE}`)
    process.exit(1)
  }

  const connStr = process.env.DATABASE_URL || process.env.NEON_DB_URL
  if (!connStr) {
    console.error('❌  No DATABASE_URL env var found. Set it in .env or pass it inline.')
    process.exit(1)
  }

  const [header, ...dataRows] = parseCSV(fs.readFileSync(CSV_FILE, 'utf8'))
  const idx = {}
  header.forEach((h, i) => { idx[h.trim().toLowerCase()] = i })
  const need = ['name', 'used', 'composerid', 'composer', 'pro']
  for (const col of need) {
    if (!(col in idx)) { console.error(`❌  CSV missing expected column: ${col}`); process.exit(1) }
  }

  const songs = dataRows
    .filter(r => r[idx.name] && r[idx.name].trim())
    .map(r => ({
      name:        r[idx.name].trim(),
      used:        /^y/i.test((r[idx.used] || '').trim()),
      composerId:  (r[idx.composerid] || '').trim() || null,
      composer:    (r[idx.composer]   || '').trim() || null,
      pro:         (r[idx.pro]        || '').trim() || null,
    }))

  console.log(`Mode: ${DRY_RUN ? '🔍 DRY RUN (no writes)' : '⚡ LIVE'}`)
  console.log(`Parsed ${songs.length} songs from ${CSV_FILE}`)

  const client = new Client({ connectionString: connStr, ssl: { rejectUnauthorized: false } })
  await client.connect()

  try {
    // Resolve composer_ids against the LIVE composers table -- do not assume
    // local Composers.csv coverage matches production, to avoid FK violations.
    const wantedIds = [...new Set(songs.map(s => s.composerId).filter(Boolean))]
    const liveIdsRes = wantedIds.length
      ? await client.query(`SELECT composer_id FROM composers WHERE composer_id = ANY($1::text[])`, [wantedIds])
      : { rows: [] }
    const liveIds = new Set(liveIdsRes.rows.map(r => r.composer_id))
    const missingIds = wantedIds.filter(id => !liveIds.has(id))

    if (missingIds.length) {
      console.log(`\n⚠️  ${missingIds.length} composer_id(s) in the CSV are not in the live composers table — will be stored as composer_name/pro text only, no FK link:`)
      missingIds.forEach(id => console.log(`   - ${id}`))
    }

    const noComposer = songs.filter(s => !s.composerId)
    if (noComposer.length) {
      console.log(`\n⚠️  ${noComposer.length} song(s) have no composer at all (expected: the 4 unresolved from "the first A&E deal"):`)
      noComposer.forEach(s => console.log(`   - ${s.name}`))
    }

    if (DRY_RUN) {
      console.log(`\n[dry-run] Would create sales_deals row: name="${DEAL_NAME}", client="${DEAL_CLIENT}", stage="${DEAL_STAGE}"`)
      console.log(`[dry-run] Would insert ${songs.length} sales_deal_songs rows (${songs.length - missingIds.length - noComposer.length} with a live composer_id FK, ${missingIds.length} with composer_name/pro only, ${noComposer.length} with neither)`)
      console.log('\nSample rows:')
      songs.slice(0, 5).forEach(s => console.log(`   ${s.name} | used=${s.used} | composerId=${s.composerId || '—'} | ${s.composer || '—'} (${s.pro || '—'})`))
      return
    }

    // Check for an existing AP450 deal to avoid duplicating on re-run.
    const existing = await client.query(`SELECT sales_deal_id FROM sales_deals WHERE name = $1`, [DEAL_NAME])
    if (existing.rows.length) {
      console.error(`❌  A sales deal named "${DEAL_NAME}" already exists (sales_deal_id=${existing.rows[0].sales_deal_id}). Aborting to avoid duplicates — delete it first if you want to reseed.`)
      process.exit(1)
    }

    await client.query('BEGIN')
    const dealRes = await client.query(
      `INSERT INTO sales_deals (name, client, stage, notes) VALUES ($1,$2,$3,$4) RETURNING sales_deal_id`,
      [DEAL_NAME, DEAL_CLIENT, DEAL_STAGE, 'Seeded from data/ap450-songs.csv — songs sold to A&E for American Pickers, outside the main titles table.']
    )
    const dealId = dealRes.rows[0].sales_deal_id
    console.log(`Created sales_deals row id=${dealId}`)

    let inserted = 0
    for (const s of songs) {
      const fkComposerId = s.composerId && liveIds.has(s.composerId) ? s.composerId : null
      await client.query(
        `INSERT INTO sales_deal_songs (sales_deal_id, name, composer_id, composer_name, pro, used)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [dealId, s.name, fkComposerId, s.composer, s.pro, s.used]
      )
      inserted++
    }
    await client.query('COMMIT')
    console.log(`✅  Inserted ${inserted} songs into sales_deal_songs for deal id=${dealId}.`)
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    console.error(`❌  Error: ${e.message}`)
    process.exit(1)
  } finally {
    await client.end()
  }
}

main()
