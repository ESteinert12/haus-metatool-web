// _perf_check_cue_sheets.js
//
// Diagnoses why GET /api/cue-sheets (the Cue Sheets tab list) is slow.
// Read-only -- runs EXPLAIN (ANALYZE, BUFFERS) against the live DB, no
// writes. Same technique as the 2026-11-17 Collection slow-load fix (see
// claude/handoff-2026-11-17-collection-load-perf-fix.md) -- that one turned
// out to be a missing index (lots.lot_id), found by reading exactly where
// EXPLAIN's buffer counts piled up, not by guessing.
//
// This can't be run from the cloud session -- Neon's hostname doesn't
// resolve from there (DNS blocked, same limitation noted in every prior
// handoff that touched this). Run it from your own Terminal, in the real
// checkout, with the real .env (DATABASE_URL):
//   node _perf_check_cue_sheets.js
//
// Prints: row counts for the tables involved, then the full EXPLAIN plan
// for the exact query api.js's GET /api/cue-sheets route runs, then a
// one-line flag for any step whose buffer count looks disproportionate
// (same "where did 2 million buffer hits come from" signal that caught the
// lots.lot_id problem). Exits 0 either way -- this is a report.

require('dotenv').config();
const { Pool } = require('pg');

async function main() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    console.log('--- Row counts ---');
    for (const t of ['cue_sheets', 'cue_sheet_cues', 'episodes', 'shows']) {
      const r = await pool.query(`SELECT COUNT(*) FROM ${t}`);
      console.log(`${t}: ${r.rows[0].count}`);
    }

    console.log('\n--- Indexes present on the tables this query touches ---');
    const idx = await pool.query(`
      SELECT tablename, indexname, indexdef
      FROM pg_indexes
      WHERE tablename IN ('cue_sheets', 'cue_sheet_cues', 'episodes', 'shows')
      ORDER BY tablename, indexname
    `);
    for (const row of idx.rows) console.log(`${row.tablename}: ${row.indexname}  --  ${row.indexdef}`);

    console.log('\n--- EXPLAIN (ANALYZE, BUFFERS) for the actual GET /api/cue-sheets query ---');
    const explain = await pool.query(`
      EXPLAIN (ANALYZE, BUFFERS)
      SELECT cs.*,
        e.program, e.episode_title AS episode, e.episode_num, e.air_date,
        COALESCE(s.name, e.program) AS show_name,
        COUNT(c.id) AS cue_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'confirmed') AS confirmed_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'unmatched') AS unmatched_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'ambiguous') AS ambiguous_count,
        COUNT(c.id) FILTER (WHERE c.match_status = 'suggested') AS suggested_count,
        COALESCE(sib.sibling_count, 0) AS sibling_sheet_count
      FROM cue_sheets cs
      LEFT JOIN episodes e ON e.id = cs.episode_id
      LEFT JOIN shows s ON s.id = e.show_id
      LEFT JOIN cue_sheet_cues c ON c.cue_sheet_id = cs.id
      LEFT JOIN (
        SELECT episode_id, COUNT(*) - 1 AS sibling_count
        FROM cue_sheets
        WHERE episode_id IS NOT NULL
        GROUP BY episode_id
      ) sib ON sib.episode_id = cs.episode_id
      GROUP BY cs.id, e.program, e.episode_title, e.episode_num, e.air_date, s.name, sib.sibling_count
      ORDER BY cs.imported_at DESC
    `);
    const planLines = explain.rows.map(r => r['QUERY PLAN']);
    console.log(planLines.join('\n'));

    console.log('\n--- What to look for ---');
    console.log('Find the line with the highest "Buffers: shared hit=" number -- that step is');
    console.log('where the time is going. A sequential Scan on a table with a lot of rows, run');
    console.log('inside a Nested Loop (meaning it repeats once per outer row), is the exact shape');
    console.log('the lots.lot_id bug had. Paste the whole output back for a precise fix.');
  } finally {
    await pool.end();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
