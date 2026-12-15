// backfill-royalty-episode-match.js
//
// One-time backfill: re-run resolveRoyaltyLineEpisode() (now with the
// relaxed (Web)/leading-article fallback tier) against every
// royalty_statement_lines row that's still unmatched, and set
// matched_episode_id wherever it now resolves to exactly one episode.
//
// Caches lookupShowId() per distinct raw show_name string (far fewer
// distinct values than rows) -- the per-row DB round-trip for the show
// lookup is what made the uncached version of this kind of script take
// ~25 minutes earlier this session on the same row count.
//
// Idempotent (only touches WHERE matched_episode_id IS NULL), safe to
// re-run through a Neon cold-start disconnect. Dry-run by default; pass
// --commit to actually write.
require('dotenv').config()
const { Pool } = require('pg')
const { lookupShowId } = require('./shows.js')
const { splitShowField, normalizeEpisodeKey, normalizeEpisodeKeyRelaxed, extractEpisodeNumberSuffix } = require('./royalty-episode-match.js')

const COMMIT = process.argv.includes('--commit')

async function withRetry(fn, label, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { return await fn() }
    catch (e) {
      if (i === tries - 1) throw e
      console.log(`  [retry ${i + 1}/${tries - 1}] ${label}: ${e.message}`)
      await new Promise(r => setTimeout(r, 1500))
    }
  }
}

;(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  try {
    const { rows: lines } = await withRetry(
      () => pool.query(`SELECT id, show_name, episode_name FROM royalty_statement_lines WHERE matched_episode_id IS NULL`),
      'fetch unmatched lines'
    )
    console.log(`${lines.length} unmatched lines to re-check.`)

    // Pre-resolve show ids for every distinct raw show_name once.
    const distinctShowNames = [...new Set(lines.map(l => splitShowField(l.show_name).show))]
    console.log(`${distinctShowNames.length} distinct show names to resolve.\n`)
    const showIdByName = new Map()
    let resolved = 0
    for (const name of distinctShowNames) {
      const id = await withRetry(() => lookupShowId(pool, name), `lookupShowId(${name})`)
      showIdByName.set(name, id)
      resolved++
      if (resolved % 50 === 0) console.log(`  ...resolved ${resolved}/${distinctShowNames.length} show names`)
    }

    // Wrap a client whose lookupShowId path is served from the cache above,
    // so resolveRoyaltyLineEpisode (which calls lookupShowId internally)
    // never does a per-row show query. shows.js's lookupShowId takes a
    // client; feed it a fake client whose .query intercepts exactly the
    // alias-lookup SQL shape and answers from the cache instead -- simplest
    // correct option is instead to just inline the show resolution here and
    // call resolveRoyaltyLineEpisode's episode-matching logic directly via
    // its own module functions, but that duplicates its logic. Cheaper: use
    // the real resolveRoyaltyLineEpisode but pass a tiny proxy client that
    // only overrides the show_aliases SELECT with a cached answer.
    const episodeCache = new Map()
    const tally = {}
    let toUpdate = []
    let processed = 0
    for (const line of lines) {
      const { show: showNameForLookup } = splitShowField(line.show_name)
      const cachedShowId = showIdByName.get(showNameForLookup)

      // Fast path: show already known to not exist (or exist) -- skip the
      // real lookupShowId call entirely by monkey-patching a client that
      // returns the cached id directly. shows.js's lookupShowId signature
      // is (client, rawName); we can't intercept it without editing
      // shows.js, so instead just reimplement the tiny bit of
      // resolveRoyaltyLineEpisode we need here, reusing its exported
      // helpers (splitShowField, extractEpisodeNumberSuffix,
      // normalizeEpisodeKey, normalizeEpisodeKeyRelaxed) directly.
      processed++
      const result = await resolveLine(line, cachedShowId, episodeCache)
      tally[result.reason] = (tally[result.reason] || 0) + 1
      if (result.matchedEpisodeId) toUpdate.push({ id: line.id, episodeId: result.matchedEpisodeId })
      if (processed % 5000 === 0) console.log(`  ...processed ${processed}/${lines.length}`)
    }

    console.log('\nTally of reasons:'); console.table(tally)
    console.log(`\n${toUpdate.length} lines would now get a matched_episode_id set.`)

    if (!COMMIT) {
      console.log('\nDRY RUN -- no changes written. Re-run with --commit to apply.')
      return
    }

    console.log('\nCommitting...')
    let done = 0
    for (const { id, episodeId } of toUpdate) {
      await withRetry(
        () => pool.query(`UPDATE royalty_statement_lines SET matched_episode_id = $1 WHERE id = $2 AND matched_episode_id IS NULL`, [episodeId, id]),
        `update line ${id}`
      )
      done++
      if (done % 500 === 0) console.log(`  ...${done}/${toUpdate.length}`)
    }
    console.log(`Done. ${done} lines updated.`)

    async function resolveLine(line, showId, episodeCache) {
      if (!showId) return { matchedEpisodeId: null, reason: 'show_not_found' }
      const { hintParts } = splitShowField(line.show_name)
      let episodes
      if (episodeCache.has(showId)) episodes = episodeCache.get(showId)
      else {
        const r = await withRetry(() => pool.query(`SELECT id, episode_num, episode_title FROM episodes WHERE show_id = $1`, [showId]), `episodes for show ${showId}`)
        episodes = r.rows
        episodeCache.set(showId, episodes)
      }
      if (!episodes.length) return { matchedEpisodeId: null, reason: 'show_has_no_episodes' }

      const epSuffix = extractEpisodeNumberSuffix(line.episode_name)
      const numericHint = hintParts.find(p => /^\d+$/.test(p))
      const episodeNum = epSuffix?.episodeNum || numericHint || null
      if (episodeNum) {
        const numMatches = episodes.filter(e => e.episode_num && String(e.episode_num).trim() === episodeNum)
        if (numMatches.length === 1) return { matchedEpisodeId: numMatches[0].id, reason: 'episode_number' }
      }
      const textCandidate = epSuffix?.cleanedText || String(line.episode_name || '').trim() || hintParts.find(p => !/^\d+$/.test(p)) || ''
      const normKey = normalizeEpisodeKey(textCandidate)
      if (!normKey) return { matchedEpisodeId: null, reason: 'no_episode_text' }
      const textMatches = episodes.filter(e => normalizeEpisodeKey(e.episode_title || '') === normKey)
      if (textMatches.length === 1) return { matchedEpisodeId: textMatches[0].id, reason: 'episode_title' }
      if (textMatches.length > 1) return { matchedEpisodeId: null, reason: 'episode_ambiguous' }
      const relaxedKey = normalizeEpisodeKeyRelaxed(textCandidate)
      if (relaxedKey) {
        const relaxedMatches = episodes.filter(e => normalizeEpisodeKeyRelaxed(e.episode_title || '') === relaxedKey)
        if (relaxedMatches.length === 1) return { matchedEpisodeId: relaxedMatches[0].id, reason: 'episode_title_relaxed' }
        if (relaxedMatches.length > 1) return { matchedEpisodeId: null, reason: 'episode_ambiguous' }
      }
      return { matchedEpisodeId: null, reason: 'episode_not_found' }
    }
  } finally {
    await pool.end()
  }
})().catch(e => { console.error(e); process.exit(1) })
