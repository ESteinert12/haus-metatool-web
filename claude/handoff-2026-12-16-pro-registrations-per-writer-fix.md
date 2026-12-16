# HANDOFF — 2026-12-16: PRO registrations now follow actual writers (item 2 of the per-writer gap, 2026-10-14)

## Context
Surfaced again while reading through the legacy FileMaker (`HAUS_v5.fmp12`) schema/script
export for migration research. The still-open `HANDOFF_pro_registrations_per_writer.md`
(2026-10-14, archived in `claude/archive-2026-09-loose-root-handoffs.md`) describes intake
writing a hardcoded ASCAP+BMI `pro_registrations` row pair for every stem, regardless of who
actually wrote the song. No later doc had confirmed this resolved. Picked back up and fixed
this session.

## Open item (1) -- "confirm source-of-truth" -- answered from code, no DB needed
There are three separate writer-related structures in the schema, not two, and they don't
reconcile with each other:

- **`team_writers`** (keyed by `team_id`, linked via `titles.team_id`) carries its own
  `writer_name`, `pro`, `split_pct`, `ipi` per writer, plus an optional `cowriter_id` FK into
  `cowriters`. Confirmed this is what EBR/royalty logic actually reads (`index.html` ~line
  9266, and the royalty-stats panel both `SELECT ... pro, split_pct, ipi FROM team_writers`;
  the `splitsMismatch()` fix comment at ~line 10097-10102 states directly: "team_writers only
  ever holds people"). **This is the real source of truth for PRO/split data.**
- **`cowriters`** -- a separate global writer directory (name/pro/ipi), referenced optionally
  by `team_writers.cowriter_id` and separately by `title_cowriters`.
- **`title_cowriters`** -- a third, independent junction: just `sku_root -> cowriter_id`, no
  PRO, no split, no team. Populated straight from free-text names typed into the track-intake
  form (`writeTrackToDB()`, ~line 3989), matched case-insensitively against `cowriters` or
  inserted fresh. This is a per-title "who else is credited" display list -- structurally
  disconnected from `team_writers`, and **never read by the PRO-registration loop or EBR
  export.**

So `title_cowriters`/`cowriters` is not a second thing that needed reconciling for this fix --
it's cosmetic. `team_writers` was the only real source of truth, and the bug was that intake
never looked at it.

## Open item (4) -- fixed this session
`writeTrackToDB()` (`index.html`, the mix-stem insert loop, ~line 4000) previously ran:
```js
for (const pro of ['ASCAP', 'BMI']) {
  await pgQ(`INSERT INTO pro_registrations (mix_stem_id, pro_name, status) VALUES ($1,$2,'pending')`, [mixStemId, pro])
}
```
for every stem, unconditionally. Now it first queries the distinct, non-blank PRO values on
file in `team_writers` for the title's `team_id`:
```js
const teamWriterPros = await pgQ(
  `SELECT DISTINCT UPPER(TRIM(pro)) AS pro FROM team_writers
   WHERE team_id = $1 AND pro IS NOT NULL AND TRIM(pro) <> ''`,
  [teamId]
)
const prosToRegister = (teamWriterPros && teamWriterPros.length) ? teamWriterPros.map(r => r.pro) : ['ASCAP', 'BMI']
```
and registers exactly those PROs per stem, falling back to the old ASCAP+BMI pair only if
`team_writers` has no PRO data at all yet for that team (so an incomplete/not-yet-filled-out
team never silently gets zero registrations).

**A judgment call worth flagging explicitly, not decided unilaterally**: this writes a SESAC
row whenever a team has a SESAC writer on file, since that's what `team_writers` says is true.
The original handoff's open item (3) asked whether SESAC writers should get a row at all,
since the EBR export already treats SESAC as non-exportable -- it's an open question what the
Artist Portal payout page expects. This fix doesn't touch export logic at all (SESAC rows will
still be excluded there exactly as before); it only makes intake honestly reflect what
`team_writers` says. If SESAC shouldn't get a `pro_registrations` row at all, that's a
one-line filter to add on top of this -- flagging so it's a deliberate decision, not a default.

**Scope -- deliberately narrow**: forward-going intake only. Does **not** touch or repair any
existing `pro_registrations` rows. That's open item (5), and the original handoff is explicit
that repair should only happen after the live-data audit (item 2) is reviewed -- nothing
destructive before then. This fix doesn't change that; it only stops the bug from getting
worse for new intake going forward.

## Open item (2) -- audit script written, not yet run
No DB credential was reachable this session (`DATABASE_URL` is blank in this clone's `.env`,
and this remote session can't reach Neon directly or a locally-running server). Wrote
`scripts/audit-pro-registrations-per-writer-20261216.js` (SELECT only, matches the project's
existing `audit-*.js` pattern): per-stem comparison of what `team_writers` calls for vs. what
`pro_registrations` actually has, defaults to R04b (the test case the original handoff named),
`--full` flag for a catalog-wide version. **Not yet run by anyone.** Needed before any decision
on item (5) (repairing existing rows).

## Where this lives
- Checkout: `~/Documents/GitHub/haus-metatool-web` (Kyle's device). Per `standing_rules.md`'s
  2026-09-23 entry, this is **not confirmed to be the production checkout** -- that's
  `/Users/HAUS/Documents/Claude/Projects/ATMOSPHERE` on Erik's machine. This work was built
  and committed in a worktree off this clone's own `.git` (`git worktree add
  _wt_pro_reg_per_writer`), branch `fix/pro-registrations-per-writer`, 3 commits
  (`450fb37` fix, `fb164a4` audit script, plus this doc). **Not merged to main, not pushed** --
  this session's network access blocks `git push` to GitHub (Cowork policy: clone/fetch only).
  Someone needs to push this branch from a real terminal, then review/merge/pull it onto
  whichever checkout actually runs production, as a deliberate step -- same pattern as every
  prior branch in this project.
- Verified: `git diff` on the fix commit is a single isolated change (18 insertions, 2
  deletions, `index.html` only); all 3 inline `<script>` blocks parse clean via
  `new Function()`. **Not verified against a live DB or the running app** -- same constraint as
  every session working from this clone.

## Still open
- Run the audit script against live data (item 2).
- Decide whether SESAC should get a `pro_registrations` row at all, independent of this fix
  (item 3) -- flagged above, not decided here.
- Repair existing rows, only after the audit is reviewed (item 5) -- not started.
- Push `fix/pro-registrations-per-writer` and merge/deploy it as a deliberate step.
