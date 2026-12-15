// revert-web-strip-matches.js
//
// The (Web)-tag-stripping half of the relaxed episode-text-match fallback
// was removed from royalty-episode-match.js (real risk: 5 confirmed shows
// have BOTH a broadcast episode and a separate "(Web)" episode sharing the
// same base title -- American Pickers "BIG MONEY RACER"/163 vs. "Big Money
// Racer (Web)"/176 being one). This reverts the 1,282 royalty_statement_lines
// rows whose matched_episode_id was set ONLY because of that (Web) strip
// (not by strict match, and not by the leading-article strip alone) back
// to NULL, so they fall back into the normal review queue instead of
// carrying a confident-looking but unverified show/episode attribution.
//
// Recomputes the determination fresh against current data rather than
// replaying a static id list, consistent with how it was first measured.
// Dry-run by default; pass --commit to actually write.
require('dotenv').config()
const { Pool } = require('pg')
const { lookupShowId } = require('./shows.js')
const { normalizeEpisodeKey, normalizeEpisodeKeyRelaxed, splitShowField, extractEpisodeNumberSuffix } = require('./royalty-episode-match.js')

const COMMIT = process.argv.includes('--commit')

function stripWebTag(title) { return String(title || '').replace(/\s*\(\s*web\s*\)\s*$/i, '') }
function keyWebAndArticle(text) { return normalizeEpisodeKey(stripWebTag(text).replace(/^\s*(the|a|an)\s+/i, '')) }

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    const { rows: lines } = await pool.query(
      `SELECT id, show_name, episode_name, matched_episode_id FROM royalty_statement_lines WHERE matched_episode_id IS NOT NULL`
    )
    const showIdCache = new Map()
    for (const name of new Set(lines.map(l => splitShowField(l.show_name).show))) {
      showIdCache.set(name, await lookupShowId(pool, name))
    }
    const episodesByShow = new Map()
    for (const showId of new Set([...showIdCache.values()].filter(Boolean))) {
      const { rows } = await pool.query('SELECT id, episode_title FROM episodes WHERE show_id = $1', [showId])
      episodesByShow.set(showId, rows)
    }

    const toRevert = []
    for (const line of lines) {
      const { show: showNameForLookup } = splitShowField(line.show_name)
      const showId = showIdCache.get(showNameForLookup)
      if (!showId) continue
      const episodes = episodesByShow.get(showId) || []
      const epSuffix = extractEpisodeNumberSuffix(line.episode_name)
      const textCandidate = epSuffix?.cleanedText || String(line.episode_name || '').trim()
      if (!textCandidate) continue

      const strictKey = normalizeEpisodeKey(textCandidate)
      const strictMatch = episodes.find(e => normalizeEpisodeKey(e.episode_title || '') === strictKey)
      if (strictMatch && strictMatch.id === line.matched_episode_id) continue // untouched by any fix

      const articleKey = normalizeEpisodeKeyRelaxed(textCandidate) // now article-only, post-patch
      const articleMatches = episodes.filter(e => normalizeEpisodeKeyRelaxed(e.episode_title || '') === articleKey)
      if (articleMatches.length === 1 && articleMatches[0].id === line.matched_episode_id) continue // article-only fix, keep

      // Only remaining way matched_episode_id could be set here: it was
      // the Web-strip tier. Sanity check that re-deriving with Web+article
      // stripped actually reproduces it, so we never null out something
      // unexplained.
      const bothKey = keyWebAndArticle(textCandidate)
      const bothMatches = episodes.filter(e => keyWebAndArticle(e.episode_title || '') === bothKey)
      if (bothMatches.length === 1 && bothMatches[0].id === line.matched_episode_id) {
        toRevert.push(line.id)
      } else {
        console.log(`UNEXPECTED: line ${line.id} (matched_episode_id=${line.matched_episode_id}) doesn't reproduce under any known tier -- not touching, needs manual look.`)
      }
    }

    console.log(`${toRevert.length} lines to revert to matched_episode_id = NULL.`)
    if (!COMMIT) {
      console.log('DRY RUN -- no changes written. Re-run with --commit to apply.')
      return
    }
    const BATCH = 500
    let done = 0
    for (let i = 0; i < toRevert.length; i += BATCH) {
      const batch = toRevert.slice(i, i + BATCH)
      await pool.query(
        `UPDATE royalty_statement_lines SET matched_episode_id = NULL WHERE id = ANY($1)`,
        [batch]
      )
      done += batch.length
      console.log(`  ...${done}/${toRevert.length}`)
    }
    console.log(`Done. ${done} lines reverted.`)
  } finally { await pool.end() }
})().catch(e => { console.error(e); process.exit(1) })
