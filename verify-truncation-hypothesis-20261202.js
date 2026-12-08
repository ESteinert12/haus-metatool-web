// Read-only hypothesis testing for the "field-width truncation" pattern
// spotted in the remaining unmatched royalty lines after the 2026-12-02
// 4-transform fix (see verify-unmatched-hypotheses-20261202.js). Writes
// nothing, changes nothing -- pure counting, same methodology as every
// other hypothesis script this session.
//
// Evidence so far (checked by hand before writing this): several
// currently-unmatched BMI titles are EXACTLY 30 characters long and end
// mid-word in a way that strongly suggests a fixed-width title field,
// e.g. "ALLIGATOR MOONSHINE BASS AND D" (30 chars, "Alligator Moonshine"
// is a real confirmed catalog title, "BASS AND D" is "BASS AND DRUM" cut
// off), "AC FALLOPIAN SWIM TEAM ACCOLAD" (30 chars, "ACCOLAD" is almost
// certainly "ACCOLADE" cut off -- a real title WORD truncated, not a
// mix-tag). These are two different sub-problems with very different
// risk profiles:
//
//   (a) TAG TRUNCATION: the cut-off tail is a partial match of a known
//       mix/version-suffix word (MIX, DRUM, BASS AND DRUM, etc. -- same
//       vocabulary as cue-sheet-import.js's TRAILING_SUFFIX_RE, plus
//       ALTERNATE/NOLEAD). Low risk: the real title text before the tag
//       is untouched, we're just recognizing a familiar suffix word was
//       cut short.
//   (b) TITLE-WORD TRUNCATION: the cut-off tail is part of the real
//       title's own last word, not a tag. Higher risk: this needs a
//       bounded PREFIX match against the catalog itself (minimum prefix
//       length + strict uniqueness), since a short truncated prefix could
//       plausibly match more than one real title.
//
// This script tests both, reports counts separately, and does NOT assume
// either is safe to ship -- that's Erik's call after seeing the numbers.
//
// Usage: node verify-truncation-hypothesis-20261202.js [file1 file2 ...]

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

// Same cleanup as normTitleStrict (case, underscores/hyphens, punctuation,
// whitespace) but exposed here so we can test partial-suffix matches on
// the un-stripped tail.
function cleanStrict(raw) {
  if (!raw) return '';
  let s = String(raw).toUpperCase();
  s = s.replace(/[_-]+/g, ' ');
  s = s.replace(/[^A-Z0-9 ]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

// Known suffix vocabulary (single words + the multi-word phrases),
// mirrored from cue-sheet-import.js's TRAILING_SUFFIX_RE plus this
// session's ALTERNATE/NOLEAD additions. Order matters for multi-word
// phrases: longer/more-specific phrases should be tried first.
const SUFFIX_PHRASES = [
  'DRUMS AND FX', 'NO DRUMS', 'ALT MIX', 'BASS AND DRUM', 'DRUM AND BASS',
  'DRUMS AND BASS', 'NO LEAD',
  'FULL', 'NODR', 'NODRUMS', 'DNB', 'MIX', 'NOPNO', 'NODMSPERC', 'BUMPER',
  'STING', 'ALT', 'DRUMS', 'DRUM', 'MAIN', 'NOLEAD', 'ALTERNATE',
];

// Does `cleaned` end with a TRUNCATED (non-empty, non-full) form of
// `phrase`? Handles multi-word phrases by requiring every word except the
// last to match exactly, and the last word to be a proper prefix (not the
// whole word -- that case is already handled by normTitle()'s own full
// stripping).
function tagTruncationStrip(cleaned, minTailLen = 1) {
  for (const phrase of SUFFIX_PHRASES) {
    const words = phrase.split(' ');
    const lastWord = words[words.length - 1];
    const prefixWords = words.slice(0, -1);
    for (let cut = lastWord.length - 1; cut >= minTailLen; cut--) {
      const partial = lastWord.slice(0, cut);
      const tail = prefixWords.length ? `${prefixWords.join(' ')} ${partial}` : partial;
      const re = new RegExp(`\\b${tail}$`);
      if (re.test(cleaned)) {
        const stripped = cleaned.slice(0, cleaned.length - tail.length).trim();
        if (stripped) return stripped;
      }
    }
  }
  return null;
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
  const byNormAll = new Map();
  for (const t of titlesIndex) {
    if (!byNormAll.has(t.normTitle)) byNormAll.set(t.normTitle, []);
    byNormAll.get(t.normTitle).push(t);
  }
  console.log(`Loaded ${titlesIndex.length} titles.\n`);

  const files = args.length ? args : findCorpusFiles();
  console.log(`Scanning ${files.length} file(s) for unmatched lines...\n`);

  const unmatchedTally = new Map();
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
  const totalUnmatchedLines = [...unmatchedTally.values()].reduce((a, v) => a + v.count, 0);
  console.log(`Distinct unmatched titles: ${unmatchedTally.size}, total unmatched lines: ${totalUnmatchedLines}\n`);

  // Length distribution of unmatched titles (trimmed), to see how real the
  // "exactly 30" signal is vs noise.
  const lenHist = new Map();
  for (const v of unmatchedTally.values()) {
    const len = (v.sample || '').trim().length;
    lenHist.set(len, (lenHist.get(len) || 0) + 1);
  }
  console.log('--- Length histogram of unmatched titles (distinct titles per length, 25-32 chars) ---');
  for (let len = 25; len <= 32; len++) {
    console.log(`  ${len}: ${lenHist.get(len) || 0}`);
  }
  console.log('');

  // (a) TAG TRUNCATION test
  console.log('=== (a) TAG TRUNCATION (partial match of a known suffix word/phrase) ===');
  {
    let applied = 0, unique = 0, ambiguous = 0, none = 0, resolvedLines = 0, ambigLines = 0;
    const examples = [];
    for (const [key, v] of unmatchedTally.entries()) {
      const cleaned = cleanStrict(v.sample);
      const stripped = tagTruncationStrip(cleaned);
      if (stripped == null) continue;
      applied++;
      const norm = normTitle(stripped); // let normTitle also strip any further legit suffix
      const hits = byNormAll.get(norm) || [];
      if (hits.length === 1) {
        unique++; resolvedLines += v.count;
        if (examples.length < 10) examples.push(`    "${v.sample}" -> stripped "${stripped}" -> matches "${hits[0].title}" (${hits[0].sku_root})`);
      } else if (hits.length > 1) {
        ambiguous++; ambigLines += v.count;
      } else {
        none++;
      }
    }
    console.log(`  applies to: ${applied} distinct titles`);
    console.log(`  -> uniquely resolves: ${unique} titles (${resolvedLines} lines)`);
    console.log(`  -> ambiguous (2+ hits): ${ambiguous} titles (${ambigLines} lines)`);
    console.log(`  -> still no match: ${none} titles`);
    if (examples.length) { console.log('  examples:'); for (const ex of examples) console.log(ex); }
  }
  console.log('');

  // (b) TITLE-WORD TRUNCATION test -- bounded prefix match against the
  // catalog, only for titles NOT resolved by (a), only at exactly 30
  // chars (the confirmed field width), with a minimum prefix length floor
  // to reduce false-positive risk.
  console.log('=== (b) TITLE-WORD TRUNCATION (bounded prefix match, 30-char lines only, min prefix 12) ===');
  {
    const MIN_PREFIX = 12;
    let applied = 0, unique = 0, ambiguous = 0, none = 0, resolvedLines = 0, ambigLines = 0;
    const examples = [];
    const ambigExamples = [];
    for (const [key, v] of unmatchedTally.entries()) {
      const raw = (v.sample || '').trim();
      if (raw.length !== 30) continue;
      const cleaned = cleanStrict(raw);
      if (tagTruncationStrip(cleaned) != null) continue; // already handled by (a)
      if (cleaned.length < MIN_PREFIX) continue;
      applied++;
      const hits = titlesIndex.filter(t => t.normTitle && t.normTitle.startsWith(cleaned) && t.normTitle !== cleaned);
      const uniqueSkus = new Set(hits.map(h => h.sku_root));
      if (uniqueSkus.size === 1) {
        unique++; resolvedLines += v.count;
        if (examples.length < 10) examples.push(`    "${v.sample}" -> prefix "${cleaned}" -> matches "${hits[0].title}" (${hits[0].sku_root})`);
      } else if (uniqueSkus.size > 1) {
        ambiguous++; ambigLines += v.count;
        if (ambigExamples.length < 5) ambigExamples.push(`    "${v.sample}" -> prefix "${cleaned}" -> ${uniqueSkus.size} candidates: ${[...new Set(hits.map(h => h.title))].slice(0, 5).join(' | ')}`);
      } else {
        none++;
      }
    }
    console.log(`  applies to (30-char, not already handled by (a), prefix>=${MIN_PREFIX}): ${applied} distinct titles`);
    console.log(`  -> uniquely resolves: ${unique} titles (${resolvedLines} lines)`);
    console.log(`  -> ambiguous (2+ catalog titles share this prefix): ${ambiguous} titles (${ambigLines} lines)`);
    console.log(`  -> still no match: ${none} titles`);
    if (examples.length) { console.log('  examples (unique):'); for (const ex of examples) console.log(ex); }
    if (ambigExamples.length) { console.log('  examples (ambiguous -- these are WHY this needs a floor, not a blanket prefix match):'); for (const ex of ambigExamples) console.log(ex); }
  }

  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
