// Read-only check: do any of the 78 blank-show-name titles from
// episodes.csv show up anywhere in our OWN already-imported cue sheet data
// (the live episodes table, which is populated exclusively from real cue
// sheet imports -- unlike the CSV-internal cross-check already done, this
// checks against HAUS's own actual cue sheet history, a genuinely
// independent source). A match here (via the live episodes row's show_id)
// is real confirmation, not a style-based guess.
//
// Same normalizeEpisodeKey convention as royalty-episode-match.js (strip
// all non-alphanumeric, uppercase) -- checks whether the candidate title
// appears as a SUBSTRING of a live row's normalized episode_title or
// episode_num (covers filename-embedded titles like "AP12 378 Farm Fresh
// MUSIC FINAL.xlsx"), not just exact equality.
//
// SELECT only. Run from your own Terminal:
//   node verify-78-against-cue-sheets-20261202.js

require('dotenv').config()
const { Pool } = require('pg')

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })

function normalizeKey(text) {
  return String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

// The 78 blank-show-name titles from episodes.csv, taken verbatim.
const CANDIDATE_TITLES = [
  "DANA FLYNN","CYNTHIA CAMPBELL RAY","AMBER BURCH PAZUZU ALGARAD","EPISODE 3411","EPISODE 1201",
  "SWIMMING WITH THE GEFILTE FISHES","MOTORCYCLE MANCAVE","EPISODE 310","IT’S ALL HAPPENING AGAIN CUTDOWN",
  "SECRETS REVEALED","LINE IN THE SAND UNCENSORED AND EXTENDED","JAW DROPPED","ALICE SIN","BLOOD MONEY",
  "MORE WICKED PICKIN","AUBURNED OVER AND OUT","POISONED MIND","EPISODE 6751","NEW ROOMIES NEW BEEF",
  "HOUSE DIVIDED","SUMMER UNDER PRESSURE","WORST KEPT SECRET","PERFECT SUMMER STORM","ACCESS HOLLYWOOD",
  "GREATEST PICK ON EARTH","JOY OF SAX","SUPERFAN THE","THE ALABAMA SLAMMA","THE MILE-LONG YARD SALE",
  "727","918","ANGELA ALEX RADSIDE HOMICIDE","CATCH-32","CROSS COUNTRY PICKIN","LONE STAR PICKIN",
  "PICKIN’ THE 60S","TEXAS PICK’ EM","BACON AND TOMATOS BIG ADVENTURE","BIG MOMMAS SURPRISE",
  "CYNTHIA ALONZO A THANKSGIVING TRAGEDY","LALONI FLYNN","UNLIKELY MASTERMIND","2024-04-01",
  "CLARA RECTOR","CONSTANCE TOMICH","CYNTHIA PHILLIPS","FALICIA BLAKELY","GEORGINA MISNER",
  "GLORIA AIKENS","KIMBERLEY BAILY","LILLIE MAE EUBANKS","LYNN BOYD","MARIE STRICKLAND","PAEYENEERS",
  "RUDIBAUGH","SUSAN BAKER","WENDI MAE DAVIDSON","NOT YOUR MAMA’S VINEYARD CUTDOWN VERSION",
  "BOUNCING TROODY","BRONX BLIZZARD","CUBS IN QUEENS","HANDSOME HOG","MAY THE BEST WOMAN WIN",
  "REUNION HOUR 1","REUNION HOUR 1 UNCENSORED AND EXTENDED","REUNION HOUR 1 UNCENSORED AND EXTENDED VERSION",
  "REUNION HOUR 2","REUNION HOUR 2 UNCENSORED AND EXTENDED","REUNION HOUR 2 UNCENSORED AND EXTENDED VERSION",
  "TROLL MATES CUTDOWN","BOY IS MINE","DEATH DOWN THE AISLE","DIE THE KNOT","DROWNED BY FATE",
  "PUSHED TO KILL","SMOKEY MOUNTAIN LOVE","UNHOLY MATRIMONY",
  "ULTIMATE BETRAYAL","MORE WICKED PICKIN",
]

async function main() {
  const episodesRes = await pool.query(`
    SELECT e.id, e.episode_title, e.episode_num, e.show_id, s.name AS show_name
    FROM episodes e LEFT JOIN shows s ON s.id = e.show_id
  `)
  console.log(`Checking against ${episodesRes.rows.length} live episodes rows (your own real cue sheet history).`)

  const indexed = episodesRes.rows.map(r => ({
    ...r,
    key: normalizeKey(r.episode_title || r.episode_num || ''),
  }))

  let confirmed = 0, unconfirmed = 0
  for (const title of CANDIDATE_TITLES) {
    const key = normalizeKey(title)
    if (!key) continue
    const hits = indexed.filter(r => r.key.includes(key) || key.includes(r.key))
    if (hits.length) {
      confirmed++
      console.log(`CONFIRMED: "${title}" matches episodes.id=${hits.map(h => h.id).join(',')} (show: ${hits.map(h => h.show_name || 'none').join(',')})`)
    } else {
      unconfirmed++
    }
  }

  console.log(`\n${confirmed} of ${CANDIDATE_TITLES.length} candidate titles have a real match in your existing cue-sheet-derived episodes.`)
  console.log(`${unconfirmed} still have no match anywhere in your own cue sheet history (not necessarily wrong -- may just mean no cue sheet for that episode has been imported yet).`)

  await pool.end()
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1) })
