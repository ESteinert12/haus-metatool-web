#!/usr/bin/env node
// recover_missing_563.js
//
// Recovers the 551 titles from ambiguous_resolved_additions_FINAL.json (the
// 2026-11-11 composer-backlog resolution, 563 titles total) that were
// claimed as merged into rmo_clean_names.json at the time but, checked
// directly on 2026-12-08, turned out never to have actually landed --
// almost certainly clobbered by the separately-running MusicBrainz
// artist-seeding pass writing to the same file from a stale read, the
// exact race the original handoff doc warned about.
//
// Reads rmo_clean_names.json FRESH right before writing (same safe pattern
// used by every merge script in this project), dedupes by normalized title
// against what's there NOW, and appends only what's actually missing.
//
// Run:
//   cd ~/Documents/GitHub/haus-metatool-web
//   node recover_missing_563.js

const fs = require('fs')

function norm (s) {
  return (s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function main () {
  const source = JSON.parse(fs.readFileSync('ambiguous_resolved_additions_FINAL.json', 'utf8'))
  console.log(`Source file (2026-11-11 composer-backlog resolution): ${source.length} titles`)

  const rmoNames = JSON.parse(fs.readFileSync('rmo_clean_names.json', 'utf8'))
  console.log(`Current rmo_clean_names.json: ${rmoNames.length} titles`)
  const rmoNorms = new Set(rmoNames.map(norm))

  const newNames = [...rmoNames]
  let added = 0
  const addedTitles = []
  for (const o of source) {
    const n = norm(o.name)
    if (rmoNorms.has(n)) continue
    rmoNorms.add(n)
    newNames.push(o.name)
    added++
    addedTitles.push(o.name)
  }

  fs.writeFileSync('rmo_clean_names.json', JSON.stringify(newNames, null, 2))
  fs.writeFileSync('recovered_563_titles.json', JSON.stringify(addedTitles, null, 2))

  console.log(`\nRecovered ${added} titles that were claimed-merged on 2026-11-11 but never actually landed.`)
  console.log(`rmo_clean_names.json now has ${newNames.length} titles.`)
  console.log(`(${source.length - added} of the original 563 were already present, so skipped.)`)
}

main()
