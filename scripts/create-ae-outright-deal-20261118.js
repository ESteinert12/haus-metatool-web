// create-ae-outright-deal-20261118.js
//
// Creates the "A&E Outright" deal: the publishing arrangement for any title
// whose sku_root ends in 'X' (Erik, 2026-11-18: "every song with an X at the
// end of its sku should be a&e" -- these are titles.description ILIKE '%SOLD
// TO A&E%', 94 found). Erik: "a&e owns those songs outright with the
// composer" -- the WRITER/composer side is untouched; only the PUBLISHER
// side changes, to 100% A&E (not a 50/50 split like the existing deal_id=2
// co-pub deal, which is a different, unrelated arrangement that happens to
// use the same 3 publisher entities at a different percentage).
//
// Publisher entities/IPIs are NOT re-typed here -- they're read straight out
// of the existing deal_publishers rows for Code Blue Cues / Beat Street Cues
// / Undercover Cues under deal_id=2, to guarantee the IPI/PRO pairing is
// character-for-character identical to what's already on file, just at
// split_pct=100 instead of 50 under a new deal.
//
// Dry run by default (prints what would be created, writes nothing).
//   node create-ae-outright-deal-20261118.js            -- dry run
//   node create-ae-outright-deal-20261118.js --commit    -- actually create it

require('dotenv').config();
const { Pool } = require('pg');

const COMMIT = process.argv.includes('--commit');
const DEAL_NAME = 'A&E Outright';
const SOURCE_PUBLISHERS = ['Code Blue Cues', 'Beat Street Cues', 'Undercover Cues'];

async function main() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    console.log(COMMIT
      ? '\n*** --commit passed: this WILL be written for real ***\n'
      : '\nDRY RUN (no --commit): nothing will be written.\n');

    // Refuse to proceed twice -- if a deal with this name already exists,
    // stop rather than creating a duplicate.
    const existing = await pool.query(`SELECT deal_id FROM deals WHERE name = $1`, [DEAL_NAME]);
    if (existing.rows.length) {
      console.log(`A deal named "${DEAL_NAME}" already exists (deal_id=${existing.rows[0].deal_id}). Nothing to do.`);
      return;
    }

    // Pull the real publisher_name/pro/ipi rows from deal_id=2 for these 3
    // names -- source of truth, not re-typed.
    const source = await pool.query(
      `SELECT DISTINCT ON (publisher_name) publisher_name, pro, ipi
       FROM deal_publishers
       WHERE deal_id = 2 AND publisher_name = ANY($1::text[])
       ORDER BY publisher_name, id`,
      [SOURCE_PUBLISHERS]
    );
    if (source.rows.length !== SOURCE_PUBLISHERS.length) {
      const found = source.rows.map(r => r.publisher_name);
      const missing = SOURCE_PUBLISHERS.filter(n => !found.includes(n));
      console.log(`Could not find all 3 source publishers under deal_id=2. Missing: ${missing.join(', ')}`);
      console.log('Stopping -- not creating the deal without verified source data.');
      return;
    }

    console.log(`New deal "${DEAL_NAME}" will have these publishers, each at 100%:\n`);
    for (const r of source.rows) console.log(`  ${r.publisher_name}  (${r.pro}, IPI ${r.ipi})  100%`);

    // Sanity check: how many titles would this actually apply to.
    const affected = await pool.query(`SELECT count(*) FROM titles WHERE sku_root ILIKE '%x'`);
    console.log(`\n${affected.rows[0].count} titles currently have a sku_root ending in X/x.`);

    if (!COMMIT) {
      console.log('\nRun with --commit to actually create this deal.');
      return;
    }

    await pool.query('BEGIN');
    try {
      // deal_id has no guaranteed sequence -- compute explicitly rather than
      // assume SERIAL, same reasoning as every other id-assignment in this
      // codebase's scripts.
      const nextIdRes = await pool.query(`SELECT COALESCE(MAX(deal_id), 0) + 1 AS next_id FROM deals`);
      const newDealId = nextIdRes.rows[0].next_id;

      await pool.query(
        `INSERT INTO deals (deal_id, name, notes) VALUES ($1, $2, $3)`,
        [newDealId, DEAL_NAME, 'Publishing-only deal for titles HAUS sold outright to A&E (sku_root ending in X). Writer/composer splits are unaffected -- see team_writers. Created by create-ae-outright-deal-20261118.js, 2026-11-18.']
      );
      for (const r of source.rows) {
        await pool.query(
          `INSERT INTO deal_publishers (deal_id, publisher_name, pro, ipi, split_pct) VALUES ($1, $2, $3, $4, 100)`,
          [newDealId, r.publisher_name, r.pro, r.ipi]
        );
      }
      await pool.query('COMMIT');
      console.log(`\nCreated deal_id=${newDealId} ("${DEAL_NAME}") with ${source.rows.length} publishers at 100% each.`);
    } catch (e) {
      await pool.query('ROLLBACK');
      throw e;
    }
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
