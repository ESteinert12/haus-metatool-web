// Read-only verification for the 2026-12-02 royalty strict-exact-match
// tier (matchLineToTitles in royalty-import.js) plus a fresh unmatched-
// lines report, against the real corpus and the real live DB.
//
// Does NOT write anything to the DB -- only SELECTs the titles table once
// (read-only) and parses/matches real statement files already on disk.
// Safe to run any number of times.
//
// This cloud session cannot reach Neon directly (getaddrinfo EAI_AGAIN --
// same structural network block documented throughout this project's
// engineering_notes.md), so this script is meant to be run by Erik/Kyle in
// their own terminal, with the output pasted back for review.
//
// Usage:
//   node verify-strict-tier-and-unmatched-20261202.js [file1 file2 ...]
// With no file args, scans the default corpus root below for every real
// statement file it recognizes (same corpus root verify-royalty-import-
// live.js uses).

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { sniffFormat, parseRoyaltyStatementFile, matchLineToTitles, normTitle, titleToCamelKey } = require('./royalty-import.js');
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
    try {
      return await pool.query(sql, params);
    } catch (e) {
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

async function main() {
  console.log('Loading titles from live DB (read-only)...');
  const titlesRes = await pgRetry(`SELECT sku_root, title, team_id FROM titles`, [], 'titles index');
  const titlesIndex = titlesRes.rows.map(t => ({
    ...t,
    normTitle: normTitle(t.title),
    normTitleStrict: normTitleStrict(t.title),
    camelKey: titleToCamelKey(t.title),
  }));
  console.log(`Loaded ${titlesIndex.length} titles.\n`);

  const files = args.length ? args : findCorpusFiles();
  if (!files.length) {
    console.log('No files found. Pass file paths as arguments, or check DEFAULT_CORPUS_ROOT.');
    await pool.end();
    return;
  }
  console.log(`Scanning ${files.length} file(s)...\n`);

  const confidenceCounts = {};
  const statusCounts = { matched: 0, ambiguous: 0, unmatched: 0, suggested: 0 };
  const unmatchedTally = new Map(); // titleRaw -> { count, format, sample }
  let totalLines = 0;
  let filesParsed = 0;
  let filesSkippedUnknown = 0;

  for (const fp of files) {
    let format, lines;
    try {
      const parsed = parseRoyaltyStatementFile(fp);
      format = parsed.format;
      lines = parsed.lines || [];
    } catch (e) {
      console.warn(`  [skip] ${path.basename(fp)} -- parse error: ${e.message}`);
      continue;
    }
    if (format === 'UNKNOWN') { filesSkippedUnknown++; continue; }
    filesParsed++;
    for (const line of lines) {
      totalLines++;
      const result = matchLineToTitles(line, titlesIndex, format);
      statusCounts[result.status] = (statusCounts[result.status] || 0) + 1;
      const conf = result.confidence || result.status;
      confidenceCounts[conf] = (confidenceCounts[conf] || 0) + 1;
      if (result.status === 'unmatched') {
        const key = (line.titleRaw || '').trim().toUpperCase();
        if (!unmatchedTally.has(key)) unmatchedTally.set(key, { count: 0, format, sample: line.titleRaw });
        unmatchedTally.get(key).count++;
      }
    }
  }

  console.log(`Files parsed: ${filesParsed}  (skipped UNKNOWN format: ${filesSkippedUnknown})`);
  console.log(`Total lines matched against: ${totalLines}\n`);

  console.log('--- Status counts ---');
  for (const [k, v] of Object.entries(statusCounts)) console.log(`  ${k}: ${v}`);

  console.log('\n--- Confidence breakdown ---');
  for (const [k, v] of Object.entries(confidenceCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v}`);
  }
  const strictHits = (confidenceCounts['exact-strict'] || 0) + (confidenceCounts['exact-strict-multiple'] || 0);
  console.log(`\nLines resolved by the NEW strict-exact tier this session: ${strictHits}`);
  console.log('(exact-strict = resolved cleanly; exact-strict-multiple = still ambiguous even strict -- a real catalog collision, not a regression)');

  console.log('\n--- Top 40 unmatched titles by frequency (for the "remaining unmatched" investigation) ---');
  const sorted = [...unmatchedTally.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 40);
  for (const [key, v] of sorted) {
    console.log(`  ${String(v.count).padStart(5)}  [${v.format}]  ${v.sample}`);
  }
  console.log(`\nTotal distinct unmatched titles: ${unmatchedTally.size}`);

  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
