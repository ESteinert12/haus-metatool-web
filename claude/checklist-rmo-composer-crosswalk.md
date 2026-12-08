# Verification checklist: RMO composer-crosswalk migration (before running on production)

Context: `migration_041_rmo_composer_crosswalk.sql` and the composer-resolution scripts
(`resolve_ambiguous.js`, `generate_resolved_additions.js`, `diff_ksl_rmo_live.js`) were
written and tested only against `~/Documents/GitHub/haus-metatool-web` -- per
`claude/standing_rules.md`, this is **not** the real production checkout. The real one
Erik runs is `/Users/HAUS/Documents/Claude/Projects/ATMOSPHERE`. Nothing here has touched
a live DB connection.

- [x] **Confirm the real `rmo` table's composer column name.** Resolved 2026-12-08 from git
      evidence alone (no live DB access needed): `migration_025_core_schema.sql` tracks the
      column as `name`, but every live call site in `api.js`/`index.html` -- a dozen-plus
      queries, including a defensive self-healing block that recreates the table from
      scratch if missing -- uses `rmo_name` exclusively:
      ```js
      await pgQ(`CREATE TABLE IF NOT EXISTS rmo (rmo_id SERIAL PRIMARY KEY, rmo_name TEXT UNIQUE NOT NULL)`).catch(() => {})
      ```
      The running app expects `rmo_name`; `migration_025`'s `name` is a stale tracked file,
      never updated after the 2026-09-03 hand-alteration mentioned in the original handoff.
      `migration_041` already joins on `rmo_name` correctly -- no change needed there.
- [x] **Spot-check the 2,245 crosswalk rows against real `rmo` data.** Done 2026-12-08,
      programmatically (extracted all 2,245 `(title, composer)` tuples from the migration
      SQL and diffed against the current `rmo_clean_names.json`) -- **and this surfaced a
      real bug**, see "Bug found and fixed" below. After the fix: **2,245 / 2,245 rows now
      match an existing RMO title exactly, byte-for-byte.** 100% coverage, confirmed, not
      just asserted.
- [ ] Re-run `diff_ksl_rmo_live.js` against the real production Neon DB (it has never
      been run against a live connection -- only written/tested with local JSON).
- [x] **Confirm the 143 / 263 / 563 figures.** The 563-title additions file
      (`ambiguous_resolved_additions_FINAL.json`) was re-verified directly against the
      current `rmo_clean_names.json` as part of the bug fix below; the 143/263 person-level
      breakdown (`ambiguous_newly_resolved.json` / `ambiguous_still_unresolved.json`) was
      not independently re-checked this pass but has no reason to have drifted (those files
      are append-only resolution outputs, not touched by the race that caused the bug
      below).
- [ ] Run the migration's `UPDATE` as a dry run first (count affected rows, review a
      sample) before trusting the bulk result, even though it's wrapped in
      `BEGIN`/`COMMIT` with `ADD COLUMN IF NOT EXISTS` (safe to re-run) -- the `UPDATE`
      itself has not been tried against real data.
- [ ] New Postgres calls here should go through `_pgRetry`, not raw `pgPool.query`, per
      the 2026-10-28 standing rule -- check `diff_ksl_rmo_live.js` and any future live
      version of it for this before it's used against production.
- [ ] Review the separate auto-fill feature spec (`Claude outputs/rmo-composer-autofill-feature.md`)
      with Erik before implementing -- it is a spec only, not yet applied to `index.html`.

## Bug found and fixed (2026-12-08): 551 of 563 composer-backlog titles were silently never merged

The 2026-11-11 handoff (`handoff-2026-11-11-ambiguous-composer-backlog-resolved-rmo-ksl-merge-pending.md`)
claimed the 563 titles from resolving the `ambiguous_person` composer backlog were "already
merged into Kyle's local `rmo_clean_names.json` (2,620 -> 3,183 titles)". Spot-checking the
crosswalk migration's rows against the *current* `rmo_clean_names.json` (10,139 titles at the
time) found 551 of those 2,245 crosswalk rows didn't match anything in the real file -- not a
punctuation/normalization issue, genuinely absent. Traced all 551 back to one single source:
`ambiguous_resolved_additions_FINAL.json` (the 563-title file) -- only 12 of its 563 titles
were actually present in `rmo_clean_names.json`, not 563.

**Root cause (inferred, consistent with the original handoff's own stated risk):** that 2026-11-11
session explicitly flagged it was merging "via a careful read-fresh-then-write script to avoid
racing the separately-running MusicBrainz background pass that also writes to that same file."
The MusicBrainz pass (`rmo_seed_from_ksl_music.js`) was still running in Kyle's own terminal at
the time and grew the file from 3,183 to 9,923 titles over the following days. Most likely, that
background pass's own read happened to catch a stale copy of `rmo_clean_names.json` (from before
the 563-title merge landed) and its own write overwrote the file, silently dropping the 563
titles when it saved its own ~6,740 additions on top of the stale base.

**Fix applied:** `recover_missing_563.js` (new, in this repo) -- read `rmo_clean_names.json`
fresh, dedupe `ambiguous_resolved_additions_FINAL.json`'s 563 titles against it by normalized
title, append the 551 that were missing. Run by Kyle 2026-12-08: recovered exactly 551,
`rmo_clean_names.json` now at 10,690 titles. Re-ran the crosswalk spot-check after: 2,245/2,245
exact matches, up from 1,694/2,245 (75%) before the fix.

**Lesson for next time a concurrent writer touches the same JSON file:** "merged, confirmed via
before/after counts" is not actually confirmation that specific titles landed -- the file total
going up by roughly the expected amount doesn't rule out a different batch silently falling out
the same session. A spot-check against the *titles themselves*, not just the count, would have
caught this in November instead of December.
