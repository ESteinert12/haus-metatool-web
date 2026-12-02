// inspect-ae-publisher-splits-20261118.js
//
// Read-only reconnaissance for the "publisher splits on A&E-sold titles"
// question (Erik, 2026-11-18: "just look at a cue sheet for the publisher
// splits, and link them to a deal with a&e"). Before building any
// deal<->title linkage or publisher-split comparison, this prints:
//
//   1. The actual column structure of titles, team_writers, deals, and
//      deal_publishers (via information_schema) -- so we stop guessing at
//      how a title links to a deal/publisher record.
//   2. Every title flagged SOLD TO A&E (same query delete-ae.js uses).
//   3. For each of those titles that has already been through a real cue
//      sheet import, the actual publisher-role (role='E') party rows as
//      literally reported on that filed cue sheet -- the real numbers to
//      design the comparison against, not assumed ones.
//   4. Whatever already exists in deals/deal_publishers, in case an A&E
//      deal is already set up and this is just not wired to titles yet.
//
// No writes. Run from the real checkout, with the real .env:
//   node inspect-ae-publisher-splits-20261118.js

require('dotenv').config();
const { Pool } = require('pg');

async function describeTable(pool, table) {
  const r = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_name = $1 ORDER BY ordinal_position`,
    [table]
  );
  if (!r.rows.length) {
    console.log(`  (table "${table}" does not exist)`);
    return;
  }
  for (const c of r.rows) console.log(`  ${c.column_name}  (${c.data_type})`);
}

async function main() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    console.log('=== 1. Column structure ===\n');
    for (const t of ['titles', 'team_writers', 'teams', 'deals', 'deal_publishers']) {
      console.log(`-- ${t} --`);
      await describeTable(pool, t);
      console.log('');
    }

    console.log('=== 2. Titles flagged SOLD TO A&E ===\n');
    const aeTitles = await pool.query(`
      SELECT sku_root, title, composer_id, team_id, lot_id, description
      FROM titles
      WHERE description ILIKE '%SOLD TO A&E%'
      ORDER BY sku_root
    `).catch(async (e) => {
      // team_id might not exist on titles under that name -- fall back
      // without it rather than failing the whole script.
      console.log(`  (full query failed: ${e.message} -- retrying without team_id)`);
      return pool.query(`
        SELECT sku_root, title, composer_id, lot_id, description
        FROM titles
        WHERE description ILIKE '%SOLD TO A&E%'
        ORDER BY sku_root
      `);
    });
    console.log(`  Found ${aeTitles.rows.length} titles.\n`);
    for (const t of aeTitles.rows) {
      console.log(`  ${t.sku_root}  "${t.title}"  composer_id=${t.composer_id}  team_id=${t.team_id ?? 'n/a'}  lot_id=${t.lot_id}`);
    }
    const skuList = aeTitles.rows.map(t => t.sku_root);

    console.log('\n=== 3. Real publisher rows reported on cue sheets, for these titles ===\n');
    if (!skuList.length) {
      console.log('  No A&E-sold titles found, nothing to look up.\n');
    } else {
      const partyRows = await pool.query(`
        SELECT c.matched_sku_root, t.title AS matched_title,
               cs.source_filename, cs.id AS cue_sheet_id,
               p.name, p.role, p.pro, p.split_pct
        FROM cue_sheet_cues c
        JOIN titles t ON t.sku_root = c.matched_sku_root
        JOIN cue_sheets cs ON cs.id = c.cue_sheet_id
        JOIN cue_sheet_cue_parties p ON p.cue_id = c.id
        WHERE c.matched_sku_root = ANY($1::text[])
        ORDER BY c.matched_sku_root, cs.id, p.role, p.name
      `, [skuList]);
      if (!partyRows.rows.length) {
        console.log('  None of these titles have a cue sheet imported yet -- nothing reported to look at.\n');
      } else {
        let lastSku = null;
        for (const r of partyRows.rows) {
          if (r.matched_sku_root !== lastSku) {
            console.log(`\n  ${r.matched_sku_root}  "${r.matched_title}"  (sheet: ${r.source_filename})`);
            lastSku = r.matched_sku_root;
          }
          console.log(`    ${r.role === 'E' ? 'PUBLISHER' : r.role === 'C' ? 'writer   ' : r.role || '?'}  ${r.name}  pro=${r.pro || '-'}  split=${r.split_pct ?? '-'}`);
        }
        console.log('');
      }
    }

    console.log('=== 4. Existing deals / deal_publishers ===\n');
    const deals = await pool.query(`SELECT * FROM deals ORDER BY id`).catch(e => ({ rows: [], error: e.message }));
    if (deals.error) console.log(`  (deals query failed: ${deals.error})\n`);
    else {
      console.log(`  ${deals.rows.length} deal(s):`);
      for (const d of deals.rows) console.log(`    ${JSON.stringify(d)}`);
      console.log('');
    }
    const dp = await pool.query(`SELECT * FROM deal_publishers ORDER BY deal_id, publisher_name`).catch(e => ({ rows: [], error: e.message }));
    if (dp.error) console.log(`  (deal_publishers query failed: ${dp.error})\n`);
    else {
      console.log(`  ${dp.rows.length} deal_publishers row(s):`);
      for (const r of dp.rows) console.log(`    ${JSON.stringify(r)}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
