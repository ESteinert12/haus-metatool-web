# UI redesign — handoff for Erik (2026-12-02)

Branch: `ui/global-theme-pass` (3 code commits on top of `main` @ 6dac00f).
Old UI is tagged `ui-before-redesign` (= 6dac00f) — `git checkout ui-before-redesign` to see it.

## What's in the CODE on this branch

1. **Global theme pass + no sidebar** (index.html)
   - Playfair Display headings / Manrope body; 6 palettes as CSS variables
     (`#atmos-theme` style block). Each section picks its own palette —
     `ATMOS_SECTION_THEME` / `ATMOS_GROUPS` in the `#atmos-shell` script at the
     bottom of index.html.
   - `#sidebar` is hidden, not removed (badges, admin-only flags and code still
     read it). Today = launcher → group page → section. Breadcrumbs, DB status
     and the account menu live in the title bar (`#drag`).
   - `navigate()` is wrapped, not rewritten — every existing call path runs as before.
   - Settings → Accessibility: OpenDyslexic toggle (per user, stored in localStorage).
   - Hundreds of inline hexes (#0b2a5b, sage, #C0C9CD) are NOT touched — per
     DESIGN_COLORS.md they get promoted screen by screen.
2. **Shell cleanup** — static theme gradients, no polling timer.
3. **Shows/episodes by hand** (api.js) — NOT yet exercised against a live DB:
   - `POST /api/shows` { name, aliases?, code?, network?, producer? } — goes through
     resolveShowId/show_aliases, so an existing name/alias links instead of duplicating.
   - `PATCH /api/shows/:id` { name } — rename; old and new names both keep matching.
   - `POST /api/shows/:id/episodes` { episode_num, episode_title?, air_date? } —
     keyed on (show_id, episode_num).
   - Cue-sheet import: if (program, episode_num) misses, also checks
     (show_id, episode_num) so a hand-made episode isn't duplicated.
   - No UI calls these yet. No merge-shows route.

## What's DESIGN ONLY (not in code yet)

Clickable mockups on Kyle's design canvas "ATMOSPHERE UI" (ask Kyle to share it):
- Today with 8 tiles (The Collection, Intake, Lots, Cue Sheets, Royalties,
  Communicate, Production, Business) + ⚙ settings panel (Account, Accessibility,
  Connections, Admin incl. Password resets and Lot migration)
- The Collection (office): health filters, Needs Eyeballs as a filter + slide-out
  for non-title items, + per row to build playlists, admin-only tools/royalty box
- Track page (everything about one song)
- Intake redo: client picker, drop list with status, 4-box form, sticky bottom bar
- Lots: stages Building → In review → Closed·EBR exported → Acknowledged
  (EBR auto-export on close in intake is unchanged), Ready-to-ship checklist,
  EBR & PROs tab
- Cue Sheets: shows → episodes → status lanes, + New show / + New episode / Edit show
- Royalties (admin): side panel by PRO (All, ASCAP, BMI, SESAC, SOCAN, Other),
  each PRO with statements / unmatched lines / top tracks & shows
- Client portal music library (for client-portal.html, later) — description now sits in its own
  column; composer name is small, under the title
- Composer portal (redo of producer.html / /api/writer-portal/*): Home tiles,
  Assignments (Assigned → In progress → Delivered → Approved, brief + what to
  deliver, Deliver locked until full mix + stems are uploaded), My music
  (split, registration, placements — no earnings shown yet, Kyle's call),
  Notifications, Account. "Artist portal" = the same people, same portal.
- Guest catalog (redo of guest.html): search, mood chips, previews only,
  "Ask about licensing", sign in as Client or Composer, "Work with us" form

Updated 2026-12-08: Collection, Track page and client library now show the
description larger and the composer name smaller.

Note: the branch still has the earlier 4-group launcher; the mockups have moved
on to 8 tiles. Porting the mockups into index.html is the next step.
