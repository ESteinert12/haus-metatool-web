// audit-ae-matches-20261118.js
//
// Finds any cue_sheet_cues or royalty_statement_lines ALREADY matched to a
// title HAUS has sold outright to A&E (titles.description ILIKE '%SOLD TO
// A&E%', the same flag the 2026-10-28 EBR fix uses). Read-only -- no writes,
// no --commit flag, nothing to roll back.
//
// Why this exists: the titlesIndex queries that feed cue-sheet matching and
// royalty-statement matching never excluded A&E-sold titles (fixed
// 2026-11-18 in api.js and verify-cue-sheets-import-live.js, going forward
// only). This script checks whether anything already in the live DB matched
// to one of those titles *before* the fix, so Erik can see exactly what (if
// anything) needs a second look/unmatch.
//
// Run from the real checkout, with the real .env (DATABASE_URL), e.g.:
//   node audit-ae-matches-20261118.js
//
// Prints two sections: cue sheet cues, then royalty statement lines. Exits
// 0 either way -- this is a report, not a check that can "fail".

require('dotenv').config();
const { Pool } = require('pg');

async function main() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    console.log('Checking cue_sheet_cues matched to a SOLD TO A&E title...\n');
    const cueRows = await pool.query(`
      SELECT c.id AS cue_id, c.title_raw, c.match_status, c.matched_sku_root,
             t.title AS matched_title, t.description,
             cs.id AS cue_sheet_id, cs.source_filename,
             e.program, e.episode_num
      FROM cue_sheet_cues c
      JOIN titles t ON t.sku_root = c.matched_sku_root
      JOIN cue_sheets cs ON cs.id = c.cue_sheet_id
      LEFT JOIN episodes e ON e.id = cs.episode_id
      WHERE t.description ILIKE '%SOLD TO A&E%'
      ORDER BY cs.id, c.id
    `);
    if (!cueRows.rows.length) {
      console.log('  None found. No cue sheet cues are currently matched to an A&E-sold title.\n');
    } else {
      console.log(`  Found ${cueRows.rows.length}:\n`);
      for (const r of cueRows.rows) {
        console.log(`  cue_id=${r.cue_id}  sheet="${r.source_filename}" (${r.program || '?'} ${r.episode_num || ''})  status=${r.match_status}`);
        console.log(`    "${r.title_raw}" -> matched_sku_root=${r.matched_sku_root} ("${r.matched_title}")`);
        console.log(`    titles.description: ${r.description}\n`);
      }
    }

    console.log('Checking royalty_statement_lines matched to a SOLD TO A&E title...\n');
    const royaltyRows = await pool.query(`
      SELECT l.id AS line_id, l.title_raw, l.payee_name, l.amount, l.match_status, l.matched_sku_root,
             t.title AS matched_title, t.description,
             s.id AS statement_id, s.source_filename, s.period
      FROM royalty_statement_lines l
      JOIN titles t ON t.sku_root = l.matched_sku_root
      JOIN royalty_statements s ON s.id = l.statement_id
      WHERE t.description ILIKE '%SOLD TO A&E%'
      ORDER BY s.id, l.id
    `);
    if (!royaltyRows.rows.length) {
      console.log('  None found. No royalty statement lines are currently matched to an A&E-sold title.\n');
    } else {
      let totalAmount = 0;
      console.log(`  Found ${royaltyRows.rows.length}:\n`);
      for (const r of royaltyRows.rows) {
        totalAmount += Number(r.amount || 0);
        console.log(`  line_id=${r.line_id}  statement="${r.source_filename}" (${r.period || '?'})  status=${r.match_status}  amount=$${r.amount}`);
        console.log(`    "${r.title_raw}" (payee: ${r.payee_name || '?'}) -> matched_sku_root=${r.matched_sku_root} ("${r.matched_title}")`);
        console.log(`    titles.description: ${r.description}\n`);
      }
      console.log(`  Total $ across these lines: $${totalAmount.toFixed(2)}\n`);
    }
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
