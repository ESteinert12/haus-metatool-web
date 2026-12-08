// Read-only hypothesis testing for the remaining ~57,823 unmatched royalty
// lines (see verify-strict-tier-and-unmatched-20261202.js's report).
// Mirrors the H1/H2 methodology from
// handoff-2026-10-28-titles-usage-count-and-royalty-tracker-rebase.md:
// test each hypothesis against the FULL real unmatched set and the FULL
// real catalog before writing a single line of fix code. Writes nothing,
// changes nothing -- pure counting.
//
// Usage: node verify-unmatched-hypotheses-20261202.js [file1 file2 ...]
// (same corpus-scan default as verify-strict-tier-and-unmatched-20261202.js)

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { parseRoyaltyStatementFile, matchLineToTitles, normTitle, titleToCamelKey } = require('./royalty-import.js');
const { normTitleStrict } = require('./cue-sheet-import.js');

const DEFAULT_CORPUS_ROOT = '/Users/HAUS/Documents/ROYALTY STATEMENTS';
const CORPUS_DIRS = ['1. ASCAP', '2. BMI', '3. SESAC', '4. ASCAP_International', '5. SOCAN'];
const args = process.argv.slice(2);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
  connectionTimeoutMillis: 30000,
  statement_timeout: 30000,
  query_timeout: 60000,
});
pool.on('error', (err) => console.error('[pool] error (handled):', err.message));

async function pgRetry(sql, params = [], label = 'query') {
  const ATTEMPTS = 5;
  let last;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try { return await pool.query(sql, params); }
    catch (e) {
      last = e;
      const transient = /terminated|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection|socket|starting up|shutting down|timeout/i.test(e.message || '');
      if (!transient || attempt === ATTEMPTS - 1) throw e;
      const wait = 1000 * Math.pow(2, attempt);
      console.warn(`  [retry] ${label} failed (${e.message}) -- retry ${attempt + 1}/${ATTEMPTS - 1} in ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw last;
}

function findCorpusFiles() {
  const out = [];
  for (const dir of CORPUS_DIRS) {
    const full = path.join(DEFAULT_CORPUS_ROOT, dir);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      if (name.startsWith('.')) continue;
      const fp = path.join(full, name);
      if (fs.statSync(fp).isFile()) out.push(fp);
    }
  }
  return out;
}

// Candidate transforms. Each returns a transformed titleRaw string, or null
// if the hypothesis doesn't apply to this particular title. Applied BEFORE
// normTitle()/normTitleStrict() -- i.e. we're asking "if the catalog's own
// stripping logic also recognized this BMI spelling/truncation, would it
// resolve uniquely, and would it collide with anything?"
const HYPOTHESES = {
  // H_ALT: BMI spells out "ALTERNATE" where the catalog's suffix vocabulary
  // only recognizes "ALT". Only applies if ALTERNATE appears as a whole
  // word.
  H_ALT: (raw) => {
    if (!/\bALTERNATE\b/i.test(raw)) return null;
    return raw.replace(/\bALTERNATE\b/gi, 'ALT');
  },
  // H_NOLEAD: BMI writes "NO LEAD" as two words; vocabulary only
  // recognizes one-word "NOLEAD".
  H_NOLEAD: (raw) => {
    if (!/\bNO\s+LEAD\b/i.test(raw)) return null;
    return raw.replace(/\bNO\s+LEAD\b/gi, 'NOLEAD');
  },
  // H_APOSTROPHE: BMI replaces an apostrophe with a space (confirmed
  // pattern for episode-name matching in royalty-episode-match.js;
  // testing whether it also explains unmatched TITLE lines). Rejoins a
  // trailing contraction-shaped token (S/T/D/M/LL/RE/VE) back onto the
  // previous word with no space, same as how the catalog's own apostrophe
  // would be stripped to nothing by normTitle().
  H_APOSTROPHE: (raw) => {
    const re = /([A-Za-z])\s+(S|T|D|M|LL|RE|VE)\b/g;
    if (!re.test(raw)) return null;
    return raw.replace(/([A-Za-z])\s+(S|T|D|M|LL|RE|VE)\b/g, '$1$2');
  },
  // H_MI_TRUNC: BMI's title field appears truncated, dropping the final
  // letter of "MIX" -> "MI". Only applies if the title ends in a bare
  // "MI" word (not part of a longer word).
  H_MI_TRUNC: (raw) => {
    if (!/\bMI$/i.test(raw.trim())) return null;
    return raw.trim().replace(/\bMI$/i, 'MIX');
  },
};

async function main() {
  console.log('Loading titles from live DB (read-only)...');
  const titlesRes = await pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'titles index');
  const titlesIndex = titlesRes.rows.map(t => ({
    ...t,
    normTitle: normTitle(t.title),
    normTitleStrict: normTitleStrict(t.title),
    camelKey: titleToCamelKey(t.title),
  }));
  const byNormAll = new Map();
  for (const t of titlesIndex) {
    if (!byNormAll.has(t.normTitle)) byNormAll.set(t.normTitle, []);
    byNormAll.get(t.normTitle).push(t);
  }
  console.log(`Loaded ${titlesIndex.length} titles.\n`);

  const files = args.length ? args : findCorpusFiles();
  console.log(`Scanning ${files.length} file(s) for unmatched lines...\n`);

  const unmatchedTally = new Map(); // titleRaw(upper) -> { count, format, sample }
  for (const fp of files) {
    let format, lines;
    try {
      const parsed = parseRoyaltyStatementFile(fp);
      format = parsed.format;
      lines = parsed.lines || [];
    } catch (e) { continue; }
    if (format === 'UNKNOWN') continue;
    for (const line of lines) {
      const result = matchLineToTitles(line, titlesIndex, format);
      if (result.status === 'unmatched') {
        const key = (line.titleRaw || '').trim().toUpperCase();
        if (!unmatchedTally.has(key)) unmatchedTally.set(key, { count: 0, format, sample: line.titleRaw });
        unmatchedTally.get(key).count++;
      }
    }
  }
  console.log(`Distinct unmatched titles: ${unmatchedTally.size}, total unmatched lines: ${[...unmatchedTally.values()].reduce((a, v) => a + v.count, 0)}\n`);

  for (const [hname, transform] of Object.entries(HYPOTHESES)) {
    let appliedTo = 0, uniqueResolve = 0, ambiguousResolve = 0, stillNothing = 0;
    let resolvedLines = 0, ambiguousLines = 0;
    const examples = [];
    for (const [key, v] of unmatchedTally.entries()) {
      const transformed = transform(v.sample);
      if (transformed == null) continue;
      appliedTo++;
      const norm = normTitle(transformed);
      const hits = byNormAll.get(norm) || [];
      if (hits.length === 1) {
        uniqueResolve++;
        resolvedLines += v.count;
        if (examples.length < 8) examples.push(`    "${v.sample}" -> "${transformed}" -> matches "${hits[0].title}" (${hits[0].sku_root})`);
      } else if (hits.length > 1) {
        ambiguousResolve++;
        ambiguousLines += v.count;
      } else {
        stillNothing++;
      }
    }
    console.log(`--- ${hname} ---`);
    console.log(`  distinct unmatched titles the transform applies to: ${appliedTo}`);
    console.log(`  -> uniquely resolves: ${uniqueResolve} titles (${resolvedLines} lines)`);
    console.log(`  -> still ambiguous (2+ catalog hits): ${ambiguousResolve} titles (${ambiguousLines} lines)`);
    console.log(`  -> still no match at all: ${stillNothing} titles`);
    if (examples.length) {
      console.log('  examples:');
      for (const ex of examples) console.log(ex);
    }
    console.log('');
  }

  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
