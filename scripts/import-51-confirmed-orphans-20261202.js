#!/usr/bin/env node
// Imports the 29 blank-show orphan rows from the old FileMaker episodes.csv that we
// confirmed this session belong to specific real shows (via web search + cue sheet
// cross-checks), but which do NOT already exist as a row in the live `episodes` table
// under any other title (that was already checked separately -- those 22 are plain
// duplicates of existing rows and need no action).
//
// Dry run by default. Pass --write to actually commit.
//
// Usage:
//   node import-51-confirmed-orphans-20261202.js            (dry run)
//   node import-51-confirmed-orphans-20261202.js --write    (commits)

require('dotenv').config();
const { Pool } = require('pg');

const WRITE = process.argv.includes('--write');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function pgRetry(sql, params = []) {
  const ATTEMPTS = 5;
  let last;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      return await pool.query(sql, params);
    } catch (e) {
      last = e;
      const transient = /terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection|socket|starting up|shutting down|timeout/i.test(e.message || '');
      if (!transient || attempt === ATTEMPTS - 1) throw e;
      const wait = 1000 * Math.pow(2, attempt);
      console.warn(`  [retry] query failed (${e.message}) -- retry ${attempt + 1}/${ATTEMPTS - 1} in ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw last;
}

// title -> the real show it was confirmed to belong to this session.
// showCandidates: name variants to try against the `shows` table, in order of preference.
const ROWS = [
  { title: 'DANA FLYNN', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'CYNTHIA CAMPBELL RAY', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'AMBER BURCH PAZUZU ALGARAD', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'CLARA RECTOR', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'CONSTANCE TOMICH', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'CYNTHIA PHILLIPS', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'FALICIA BLAKELY', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'GEORGINA MISNER', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'KIMBERLEY BAILY', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'LYNN BOYD', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'MARIE STRICKLAND', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'SUSAN BAKER', program: 'Snapped', showCandidates: ['Snapped'] },
  { title: 'WENDI MAE DAVIDSON', program: 'Snapped', showCandidates: ['Snapped'] },

  { title: 'MOTORCYCLE MANCAVE', program: 'American Pickers', showCandidates: ['American Pickers'] },
  { title: 'AUBURNED OVER AND OUT', program: 'American Pickers: Best Of', showCandidates: ['American Pickers: Best Of', 'American Pickers Best Of', 'Best Of American Pickers', 'American Pickers'] },

  { title: "IT'S ALL HAPPENING AGAIN CUTDOWN", program: 'Vanderpump Rules', showCandidates: ['Vanderpump Rules'] },
  { title: 'SECRETS REVEALED', program: 'Vanderpump Rules', showCandidates: ['Vanderpump Rules'] },
  { title: 'MAY THE BEST WOMAN WIN', program: 'Vanderpump Rules', showCandidates: ['Vanderpump Rules'] },

  { title: 'HOUSE DIVIDED', program: 'Summer House', showCandidates: ['Summer House'] },
  { title: 'SUMMER UNDER PRESSURE', program: "SUMMER HOUSE:Martha's Vineyard Season 2", showCandidates: ["SUMMER HOUSE:Martha's Vineyard Season 2"] },
  { title: 'WORST KEPT SECRET', program: "SUMMER HOUSE:Martha's Vineyard Season 2", showCandidates: ["SUMMER HOUSE:Martha's Vineyard Season 2"] },
  { title: 'PERFECT SUMMER STORM', program: "SUMMER HOUSE:Martha's Vineyard Season 2", showCandidates: ["SUMMER HOUSE:Martha's Vineyard Season 2"] },

  { title: 'BOY IS MINE', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
  { title: 'DEATH DOWN THE AISLE', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
  { title: 'DIE THE KNOT', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
  { title: 'DROWNED BY FATE', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
  { title: 'PUSHED TO KILL', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
  { title: 'SMOKEY MOUNTAIN LOVE', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
  { title: 'UNHOLY MATRIMONY', program: 'Vengeance', showCandidates: ['Vengeance', 'Vengeance: Killer Newlyweds', 'Vengeance: Killer Lovers'] },
];

async function findShowId(candidates) {
  for (const name of candidates) {
    const r = await pgRetry(`SELECT id, name FROM shows WHERE lower(name) = lower($1) LIMIT 1`, [name]);
    if (r.rows.length) return r.rows[0];
  }
  return null;
}

async function main() {
  console.log(`Mode: ${WRITE ? 'WRITE' : 'DRY RUN (pass --write to commit)'}`);
  console.log(`Rows to process: ${ROWS.length}\n`);

  let inserted = 0, skippedExists = 0, missingShow = 0;

  for (const row of ROWS) {
    const show = await findShowId(row.showCandidates);

    const existing = await pgRetry(
      `SELECT id, program, episode_title FROM episodes WHERE upper(episode_title) = upper($1) LIMIT 5`,
      [row.title]
    );
    if (existing.rows.length) {
      console.log(`SKIP (already exists): "${row.title}" -> ${JSON.stringify(existing.rows)}`);
      skippedExists++;
      continue;
    }

    if (!show) {
      console.log(`NO SHOW MATCH: "${row.title}" -- wanted one of [${row.showCandidates.join(', ')}] -- will insert with show_id=NULL, program='${row.program}'`);
      missingShow++;
    }

    console.log(`${WRITE ? 'INSERTING' : '[dry run] would insert'}: episode_title="${row.title}" program="${row.program}" show_id=${show ? show.id : 'NULL'}`);

    if (WRITE) {
      await pgRetry(
        `INSERT INTO episodes (program, episode_title, episode_num, air_date, show_id)
         VALUES ($1, $2, $3, NULL, $4)`,
        [row.program, row.title, row.title, show ? show.id : null]
      );
    }
    inserted++;
  }

  console.log(`\nDone. inserted=${inserted} skippedExists=${skippedExists} missingShow=${missingShow}`);
  if (missingShow > 0) {
    console.log(`Note: rows with no show match were still inserted using the free-text "program" field -- just without a show_id link. Most likely candidate: "Vengeance" probably isn't in your shows table yet (it wasn't in the old FileMaker shows.csv export). Worth adding it there manually if you want show_id linkage for those 7 rows.`);
  }
  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
