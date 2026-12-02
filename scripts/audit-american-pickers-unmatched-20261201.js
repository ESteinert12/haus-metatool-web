// Read-only recon script -- Erik, 2026-12-01: "flag songs we can't confirm
// before they even hit our layouts... we know american pickers cues is
// gonna be there every time." Before building any auto-reject rule, we need
// to see the ACTUAL recurring unmatched/ambiguous American Pickers lines --
// some may be real catalog revenue the matcher keeps missing (don't
// auto-reject those), others may be confirmed no-match write-offs (fine to
// auto-reject). This never writes anything -- SELECT only.
//
// Run from your own Terminal (not through the Claude device bridge -- that
// sandbox can't reach Neon or localhost):
//   node audit-american-pickers-unmatched-20261201.js
//
// Writes american-pickers-unmatched-report-20261201.csv next to this file,
// and prints a summary to the console.

require('dotenv').config()
const { Pool } = require('pg')
const fs = require('fs')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

async function main() {
  const r = await pool.query(`
    SELECT
      l.title_raw,
      l.show_name,
      l.episode_name,
      l.match_status,
      l.payee_name,
      l.payee_role,
      l.usage_type,
      COUNT(*) AS occurrence_count,
      SUM(l.amount) AS total_amount,
      MIN(rs.period) AS earliest_period,
      MAX(rs.period) AS latest_period,
      COUNT(DISTINCT l.statement_id) AS statement_count
    FROM royalty_statement_lines l
    JOIN royalty_statements rs ON rs.id = l.statement_id
    WHERE l.match_status IN ('unmatched', 'ambiguous')
      AND (
        l.show_name ILIKE '%american pickers%' OR
        l.episode_name ILIKE '%american pickers%' OR
        l.title_raw ILIKE '%AP%american pickers%' OR
        l.title_raw ILIKE '%american pickers%'
      )
    GROUP BY l.title_raw, l.show_name, l.episode_name, l.match_status, l.payee_name, l.payee_role, l.usage_type
    ORDER BY statement_count DESC, occurrence_count DESC, total_amount DESC
  `)

  console.log(`Found ${r.rows.length} distinct (title/show/status) groups matching "american pickers", still unmatched/ambiguous.`)
  console.log('Top 20 by how many SEPARATE statements they recur in:')
  console.table(r.rows.slice(0, 20).map(row => ({
    title: row.title_raw?.slice(0, 40),
    show: row.show_name?.slice(0, 25),
    status: row.match_status,
    occurrences: row.occurrence_count,
    statements: row.statement_count,
    total: '$' + Number(row.total_amount).toFixed(2),
    periods: `${row.earliest_period}..${row.latest_period}`
  })))

  const header = 'title_raw,show_name,episode_name,match_status,payee_name,payee_role,usage_type,occurrence_count,statement_count,total_amount,earliest_period,latest_period'
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
  const lines = r.rows.map(row => [
    row.title_raw, row.show_name, row.episode_name, row.match_status, row.payee_name, row.payee_role,
    row.usage_type, row.occurrence_count, row.statement_count, row.total_amount, row.earliest_period, row.latest_period
  ].map(esc).join(','))
  fs.writeFileSync('american-pickers-unmatched-report-20261201.csv', [header, ...lines].join('\n'))
  console.log(`\nFull report (${r.rows.length} rows) written to american-pickers-unmatched-report-20261201.csv`)

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
