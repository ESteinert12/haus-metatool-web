// Read-only recon for HANDOFF_pro_registrations_per_writer.md (2026-10-14, still open
// as of 2026-12-16). Answers open item (2): per-stem audit of PROs writers actually
// call for vs. what's in pro_registrations.
//
// SELECT only, no writes. Run from your own Terminal with a real DATABASE_URL:
//   node scripts/audit-pro-registrations-per-writer-20261216.js [sku_root ...]
// With no args, defaults to R04b (the test case named in the original handoff).
// Pass --full to additionally run a catalog-wide summary (slower).

require('dotenv').config()
const { Pool } = require('pg')
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

async function auditSku(sku) {
  console.log(`\n================  ${sku}  ================`)

  const titleRows = await pool.query(
    `SELECT sku_root, team_id FROM titles WHERE sku_root = $1`, [sku]
  )
  if (!titleRows.rows.length) { console.log('  (no such title)'); return }
  const teamId = titleRows.rows[0].team_id
  console.log(`  team_id: ${teamId}`)

  // Source A: team_writers (what EBR/royalty logic actually reads, per index.html ~9266)
  const tw = await pool.query(
    `SELECT writer_name, pro, split_pct, ipi, is_jup FROM team_writers WHERE team_id = $1 ORDER BY id`,
    [teamId]
  )
  console.log(`\n  team_writers (${tw.rows.length} writer(s) — the royalty/EBR source of truth):`)
  console.table(tw.rows)

  const prosCalledFor = [...new Set(tw.rows.map(r => (r.pro || '').toUpperCase().trim()).filter(Boolean))]
  console.log(`  -> PROs this team's writers actually call for: ${prosCalledFor.join(', ') || '(none set)'}`)

  // Source B: title_cowriters (separate, non-royalty-bearing per-title credit list)
  const tc = await pool.query(
    `SELECT c.cowriter_name, c.pro, c.ipi
     FROM title_cowriters t JOIN cowriters c ON c.cowriter_id = t.cowriter_id
     WHERE t.sku_root = $1`,
    [sku]
  )
  console.log(`\n  title_cowriters (${tc.rows.length} row(s) — separate per-title credit list, not read by EBR):`)
  console.table(tc.rows)

  // What actually got registered
  const pr = await pool.query(
    `SELECT ms.stem_name, ms.filename, pr.pro_name, pr.status
     FROM pro_registrations pr JOIN mix_stems ms ON ms.mix_stem_id = pr.mix_stem_id
     WHERE ms.sku_root = $1
     ORDER BY ms.stem_name, pr.pro_name`,
    [sku]
  )
  console.log(`\n  pro_registrations (${pr.rows.length} row(s) actually written):`)
  console.table(pr.rows)

  const prosRegistered = [...new Set(pr.rows.map(r => r.pro_name))]
  const missing = prosCalledFor.filter(p => !prosRegistered.includes(p))
  const extra = prosRegistered.filter(p => !prosCalledFor.includes(p))
  console.log(`\n  MISMATCH CHECK:`)
  console.log(`    PROs called for but never registered: ${missing.join(', ') || '(none)'}`)
  console.log(`    PROs registered but no writer calls for them: ${extra.join(', ') || '(none)'}`)
  if (prosCalledFor.includes('SESAC')) {
    console.log(`    NOTE: this team has a SESAC writer — SESAC never gets a pro_registrations row today, by design (intake only loops ASCAP/BMI).`)
  }
}

async function fullSummary() {
  console.log('\n================  CATALOG-WIDE SUMMARY  ================')
  const res = await pool.query(`
    WITH team_pros AS (
      SELECT team_id, array_agg(DISTINCT UPPER(TRIM(pro))) FILTER (WHERE pro IS NOT NULL) AS pros_called_for
      FROM team_writers GROUP BY team_id
    ),
    reg_pros AS (
      SELECT t.team_id, array_agg(DISTINCT pr.pro_name) AS pros_registered
      FROM titles t
      JOIN mix_stems ms ON ms.sku_root = t.sku_root
      JOIN pro_registrations pr ON pr.mix_stem_id = ms.mix_stem_id
      GROUP BY t.team_id
    )
    SELECT tp.team_id, tp.pros_called_for, COALESCE(rp.pros_registered, '{}') AS pros_registered
    FROM team_pros tp LEFT JOIN reg_pros rp ON rp.team_id = tp.team_id
    WHERE tp.pros_called_for @> ARRAY['SESAC']
       OR NOT (tp.pros_called_for <@ COALESCE(rp.pros_registered, '{}'))
    ORDER BY tp.team_id
    LIMIT 200
  `)
  console.log(`Teams whose team_writers PROs don't fully match what's registered (capped at 200): ${res.rows.length}`)
  console.table(res.rows)
}

async function main() {
  const args = process.argv.slice(2)
  const full = args.includes('--full')
  const skus = args.filter(a => a !== '--full')
  const targets = skus.length ? skus : ['R04b']
  for (const sku of targets) await auditSku(sku)
  if (full) await fullSummary()
  await pool.end()
}

main().catch(e => { console.error(e); process.exit(1) })
