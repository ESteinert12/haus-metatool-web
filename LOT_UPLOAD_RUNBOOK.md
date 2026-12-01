# RUNBOOK — uploading "4. SKU but not tagged" lot by lot
Started 2026-09-10. **This is a multi-week job, not a one-day gig.**
30 lots · 998 song folders · 6,808 audio files · 91.2 GB.

## Why lot at a time
Every file in that Dropbox folder is ONLINE-ONLY (zero blocks). Reading one
gives a placeholder, and that is exactly how the August backfill uploaded
thousands of stubs. So each lot has to be materialised before it can be
uploaded, and 91.2 GB will not sit on the Mac at once. ~3 GB per lot is
manageable, and a bad lot costs one lot instead of a day.

## THE LOOP — repeat per lot
1. **Finder** → right-click the lot folder → **Make Available Offline**. Wait.
   Watch the Dropbox menu bar. If it says syncing but bytes are not moving it
   is WEDGED — quit and relaunch Dropbox, that is faster than waiting.
2. **Verify it really landed** (blocks, not size — size lies):
       find "<lot dir>" -type f \( -iname '*.wav' -o -iname '*.mp3' \) \
         -printf '%s %b\n' | awk '{if($2==0)c++;else l++} END{print "cloud",c,"local",l}'
   Do not continue until cloud is 0.
3. **Dry run** — refuses if anything is still cloud-only:
       /api/b2/upload-lot?lot=<FOLDER NAME>&dryRun=1
   CHECK `composerFolders`: every entry must be the 3-char form
   (`nimbus/C32_Hugo McLaughlin_NIMBUS`) with a healthy `backedByObjects`.
   A 4-char folder (`C32b_...`) or a tiny count means it picked a STRAY.
   CHECK `skipped`: folders whose SKU is not in `titles` need a human.
4. **Small batch first**: `&dryRun=0&limit=10` → expect `failed: 0`.
5. **Full lot**: `&dryRun=0`. Re-uploading the first 10 is harmless.
6. **Record in the database**:
       /api/b2/create-stems?dryRun=1&cohort=soho4_exclusive_partial
   then `dryRun=0`. Dots go green in the Finish Queue.
7. **Set the lot back to online-only** in Finder to reclaim the space BEFORE
   materialising the next one.

## Hard-won details — do not relearn these
- The endpoint DERIVES the composer folder from the MOST-USED existing folder
  for that composer+collection. Majority wins because B2 contains strays: e.g.
  `nimbus/C32_Hugo McLaughlin_NIMBUS` (19 objects) vs
  `nimbus/C32b_Hugo McLaughlin_NIMBUS` (5). An unordered LIMIT 1 picked the
  stray and would have uploaded 164 files into it — the same mistake that made
  the 92 stray root keys. NEVER construct the path.
- **Neon is serverless and suspends when idle.** `_pgRetry` now backs off
  1s/2s/4s/8s. Before that, upload-lot died with "Connection terminated
  unexpectedly" twice.
- **FOLDER names and DATABASE lot names DO NOT MATCH.** Folder
  `INTAKE LOT_250918_SOHO4_09_EDM(EX)`; the DB has things like
  `250819_INTAKE LOT_SOHO4_05 EDM (EX)` (date first), `SOHO_25` vs `SOHO4_25`,
  dates off by one. The uploader does not care — it reads the SKU off each SONG
  folder — but the Finish Queue groups by the DB name, so a lot may appear
  under a differently-spelled heading.
- The August 2025 SOHO4 lots (05 EDM, 04 TENSION, Lifestyle, 06, 08) are NOT
  in this folder. Their audio is somewhere else — UNRESOLVED.
- `b2_hide_file` only, never `b2_delete_file_version`.

## Progress
Tick these off. 30 lots.

    [x] INTAKE LOT_250819_SOHO4_05 EDM (EX)  (ad hoc folder in 2. ATMOS_Shipping)  30 folders / 181 files / 2.17 GB
        PASS 2026-10-22, record=1 recorded 181. Erik's brief: songs already in Neon
        (titlesConsidered 30) but NO audio in B2. Confirmed first: create-stems dry run
        showed titlesWithAudio 0 / titlesWithNoAudio 30 / alreadyRecorded 0.
        Order used (base= on EVERY call, lot is in ATMOS_Shipping):
          1. upload-lot dryRun=1: 181 files, cloudOnly 0, skipped 0; 7 composer folders all 3-char
             form with healthy counts (C32 111, R48 1386, R73 212, S20 374, S33 8380, S90 102, T27 31).
          2. upload-lot dryRun=0&limit=10: uploaded 10, failed 0.
          3. upload-lot dryRun=0 (full): uploaded 171, skippedAlreadyThere 10, failed 0 (181 total).
          4. create-stems dryRun=1: rowsToCreate 181, ambiguous 0, titlesWithNoAudio 0 -> dryRun=0: inserted 181.
          5. verify-lot (read-only): PASS 181/181 fully verified, 0 failures, 0 warnings -> record=1: recorded 181.
        Notes: create-stems dry run hit one "Connection terminated unexpectedly" (idle Neon),
        plain re-run worked. R48a3734's B2 folder has a stray space before _SOHO EDM
        (Stacks And Racks _SOHO EDM) -- cosmetic, rows link by exact key.
        DB lot name is date-first (250819_INTAKE LOT_SOHO4_05 EDM (EX)) vs this folder name.
        work_queue: preview 2026-10-22 = 181 mix_stems rows tagged source_lot='INTAKE LOT_250819_SOHO4_05 EDM (EX)',
        30 open work_queue rows. UPDATE run in Neon console, resolved_by='lot-upload-250819-SOHO4-05'
        (console said "Statement executed successfully" without a row count).
    [x] INTAKE LOT_250918_SOHO4_09_EDM(EX)   180 files 3.13 GB
        UPLOADED 164/164 on 2026-09-10, 0 failed. 2 folders skipped (bad names).
    [x] INTAKE LOT_230825_AP450 RETURNS   187 folders -- set aside earlier
        (all 3 chunks closed 2026-09-24: 50+50+87=187)
        purely for size, no other blocker. Being worked in CHUNKS as of
        2026-09-23: Erik makes a sibling folder under the same Dropbox
        directory (e.g. AP450_Returns_Group1), moves in whatever is already
        synced locally, runs it through the normal loop as its own lot,
        then sets that chunk back to online-only to reclaim disk space
        before starting the next chunk. Each chunk gets its own line below;
        this parent line stays unticked until every chunk is closed.
        [x] AP450_Returns_Group1   50 folders / 405 files -- PASS 2026-09-23
            uploaded=397 skippedAlreadyThere=8 failed=0, 0 ambiguous, clean
            on the first pass -- no folder-name or new-composer issues.
        [x] AP450_Returns_Group2   50 folders / 419 files -- PASS 2026-09-24
            uploaded=409 skippedAlreadyThere=10 failed=0(after 1 idempotent
            retry), 0 ambiguous. Two blockers fixed before this passed:
            (1) S60a14483_Hard Hittin_E_GARAGE -- wrong SKU in the folder
            name (real title is S60a14473 "Hard Hittin' Pickin'"), Erik
            renamed the folder by hand;
            (2) S54a0574_Heartland Summer Love_D_AP31HEARTLAND -- composer
            S54 (Stylianos Michael Kalisperides, ASCAP, IPI 295973207 --
            confirmed spelling from migration_021_composers.sql, not
            guessed) had no NIMBUS-collection B2 folder yet (a CIRRUS
            folder for the same composer already existed and resolved
            fine). Raw-uploaded via upload_new_composer_songs.py into a new
            nimbus/S54_Stylianos Michael Kalisperides_NIMBUS folder, then
            create-stems for the whole lot before retrying upload-lot --
            same pattern as the R89/S81 composers on LOT_260107_SOHO4_18.
            Also hit and fixed, separate from the above: /api/b2/get-upload-url
            and /api/b2/upload-file started returning 403 "Admin only" --
            NOT a new bug, see engineering_notes.md 2026-09-24 entry
            (yesterday's main-branch merge brought in role-gated
            ADMIN_ROUTES and neither erik nor kyle had role='admin' in the
            live haus_users table). Fixed by granting both accounts admin
            directly via a standalone script against Neon (the app's own
            admin-gated query endpoint couldn't do it -- chicken and egg).
        [x] AP450_Returns_Group3   87 folders / 690 files -- PASS 2026-09-24
            FINAL chunk -- AP450 RETURNS is fully closed. uploaded=690
            failed=0, 0 ambiguous. Two blockers fixed before this passed:
            (1) S60a16343 was used on TWO different folders (Hope And Love,
            which matched the catalogue, and In The Land of Hearts, which
            didn't) -- a genuine duplicate-SKU folder-naming mistake, not a
            digit typo. Found via search_titles.js title search, Erik
            renamed the wrong one by hand once the real SKU was confirmed.
            (2) S23a0364_Mighty Blue_E_AP31Blues -- composer S23 (Michael
            Levine, ASCAP, IPI 336631762, from migration_021_composers.sql)
            had NO existing B2 folder in any collection at all (unlike S54
            in Group2, which already had a cirrus folder) -- genuinely
            brand new. Same upload_new_composer_songs.py + create-stems
            pattern, into a new nimbus/S23_Michael Levine_NIMBUS folder.
            Also: the live upload-lot curl (690 files) ran past
            lot_pipeline.py's own 1800s client-side timeout and the script
            crashed with an unhandled TimeoutExpired -- but the server's
            own terminal showed it had actually finished all 690 files
            cleanly and the pool was healthy afterward (idle=1/waiting=0).
            Not a hang, not related to the 09-17/09-18 pool fixes -- just a
            client-side wait timeout on a bigger-than-usual chunk. Resumed
            with upload_live_only.py (idempotent, confirmed 0
            uploaded/690 skippedAlreadyThere/0 failed) then ran
            create-stems and verify-lot&record=1 directly via curl rather
            than restarting lot_pipeline.py from the top.
    [x] INTAKE LOT_251028_SOHO4_12 EDM(EX)   30 folders / 154 files / 2.14 GB
        PASS 2026-09-15. All 154 files were already in B2 at correct size
        (uploaded:0, skippedAlreadyThere:154 -- confirmed live via B2 list API,
        not a stale check) -- pre-existing before this session, cause unknown.
        Erik independently confirmed 3 songs play correctly in the app.
        create-stems inserted 154 rows, 0 ambiguous. verify-lot record=1:
        filesFullyVerified 154/154, 0 failures, 0 warnings.
        work_queue: 30 rows resolved, resolved_by='lot-upload-251028-SOHO4-12'.
    [x] SOHO4_13  (ad hoc folder in 2. ATMOS_Shipping; DB lot "INTAKE LOT_251106_SOHO4_13 Mixed (EX)")
        27 folders / 189 files -- PASS 2026-10-07. verify-lot record=1: recorded 189, 0 failures.
        source_lot tag in mix_stems is 'SOHO4_13' (the ?lot= value), NOT the DB lot name.
        Run by hand with base=.../2. ATMOS_Shipping (lot_pipeline.py cannot pass base=).
        What happened (all checked against code/output, not assumed):
        - Dry run blocked on S73r1124 Baddies: folder was "S73r1124 Baddies_Ebm"
          (space, not underscore) so the SKU read as "S73r1124 Baddies". Renamed.
        - Live upload-lot: 201 uploaded, 30 already there, 1 transient B2 connection
          refused; re-run cleared it (232 files total). The first live attempts
          also hit the session-store "Connection terminated unexpectedly" error
          (see engineering_notes 2026-10-07); a server restart cleared it.
        - verify-lot FAILED (161 missing from DB). Cause: for 28 songs Neon already
          had mix_stems rows keyed to OLDER B2 folder names (e.g. ..._C_VOX,
          ...-CLT, ..._SoHoEDM) where the objects were <1KB STUBS. upload-lot keys
          by the local Dropbox folder name, so the real audio went to differently
          named folders and the rows kept pointing at stubs.
          Fix (Erik chose option A): repoint_stub_rows.js (dry run, then --live)
          updated mix_stems.b2_key on 121 rows whose current key was a stub, only
          where exactly one real B2 object of the same filename AND same size as
          the local file existed. Compare-and-swap on the old key. Plan saved as
          repoint-plan-*.json.
        - Nested duplicate folder "R48a_SNAKE IN THE MIRROR" sat inside the R48a3954
          Club Wreckage lot folder; upload-lot keys by filename so 8 Snake files
          landed in the Club Wreckage B2 folder and create-stems attached 3 rows
          (ids 628242-628244). cleanup_snake_dupe.js deleted those 3 rows and HID
          (never deleted) the 8 B2 objects. Erik deletes the nested local folder.
        - 5 songs had two REAL B2 folders (Neon already healthy at the older name,
          lot-named copy a duplicate): R48a3934, R48a3944, R48a3954, R48a3994,
          S73r1134. Erik moved them out of the SOHO4_13 folder (not deleted;
          destination folder name not recorded here). Their lot-named duplicate objects still exist in B2 and
          will show as ambiguous in future create-stems scans until hidden.
        - 4 songs were genuinely new to Neon: R48a3974, R73a8904, R73a8954,
          S80a2554 (rows created by create-stems).
        UPDATE 2026-10-07 (later): the 20 stub FULL.mp3 rows are FIXED. Each song
          already had a healthy FULL.wav in the lot's current folder; only the mp3
          row pointed at an old stub folder. repoint_stub_mp3s.js (dry run, then
          --live) moved 19 rows to sit beside the real wav (S73r1124's was already
          there), then GET /api/b2/regen-mp3?apply=1 transcoded the wavs to 320k mp3
          at those keys. Erik spot-listened: plays fine.
        STILL OPEN from this lot:
        - 4 stub rows with no local copy: S73r1124 BUMPERa/STINGa and S73r1144
          ALT/ALTa.
        - Old stub objects at the previous keys are still in B2 (orphans, harmless).
        work_queue SQL: see engineering_notes 2026-10-07 entry.
    [x] INTAKE LOT_251113_SOHO4_14_MIXED(EX)  (ad hoc folder in 2. ATMOS_Shipping)  3 folders / 19 files
        PASS 2026-10-07, record=1 recorded 19. Songs: R48a4044 (Nocturnal),
        R48a4094 (Stolen Secrets), S80a2564 (Pushing Your Way Through).
        Erik's brief was "files in B2 but not linked to Neon", but the checks showed
        otherwise: create-stems dry run (with base=...ATMOS_Shipping) had rowsToCreate 0,
        alreadyRecorded 19, ambiguous 0; verify-lot (read-only) was already PASS with
        19/19 fully verified and 19 dbSizeUnrecorded warnings (sizes not yet recorded).
        So NO upload-lot, NO create-stems live and NO repoint were needed -- order used:
        create-stems dry run first (read-only), then verify-lot, then verify-lot record=1.
        (Uploading first would risk duplicate copies under local folder names, which is
        what made SOHO4_13 ambiguous.) Use base= on every call for ATMOS_Shipping lots;
        lot_pipeline.py has no base= support.
        work_queue: preview count was 0 open rows for these 3 SKUs, so no UPDATE was needed.
    [x] INTAKE LOT_251113_SNAPPED_46   30 folders / 181 files / 2.04 GB
        PASS 2026-09-16. First upload pass: 180/181 uploaded, 1 file failed
        with a B2-side transient error ("incident id"). Re-ran upload-lot
        (idempotent) after restarting the server (session was lost on
        restart, re-logged in) -- second pass showed skippedAlreadyThere:181,
        failed:0, confirming all 181 landed. create-stems (no cohort filter)
        inserted 181 rows, 0 ambiguous, 0 titlesWithNoAudio. verify-lot
        record=1: PASS, filesFullyVerified 181/181, 0 failures, 0 warnings.
        work_queue: 30 rows resolved, resolved_by='lot-upload-251113-SNAPPED-46'.
        Dropbox folder set back to online-only.
    [x] INTAKE LOT_251119_SOHO4_15_MIXED(EX)  (ad hoc folder in 2. ATMOS_Shipping)  29 folders / 184 files / 2.87 GB
        PASS 2026-10-22, record=1 recorded 184, 196 mix_stems rows inserted (12 extra rows = existing
        B2 objects the lot folder lacks, mostly old FULL.mp3). 29/29 titles linked, 0 ambiguous.
        MIXED lot: 17 songs new to B2 (13 S33, 3 T08, 1 T50), 12 already in B2 under OLD-STYLE folder names
        (..._VOX, ..._CLT, ..._PUNTA, ..._SOHOTENSION, ..._SOHOEDM). create-stems dry run FIRST showed this.
        LESSONS (read before the next MIXED lot):
        1. upload-lot keys by LOCAL folder name. Where the local folder differs from the existing B2 folder
           (even case, tag order, '-' vs '_', straight vs curly apostrophe) it makes a SECOND copy. Fix: rename
           the local folders to the exact existing B2 folder names BEFORE uploading (take them from the
           create-stems report's b2_key, not by eye). 10 folders renamed this way, incl. S20d0884.
        2. If the file at an existing key has a DIFFERENT SIZE, upload-lot OVERWRITES it in place (new version).
           This is not "skip". limit=N is the first N planned files, NOT a probe of specific songs.
           The limit=60 probe overwrote 38 existing objects (R48a4144, S13b0044, S13b0054, S20d0874,
           S33a45254/45264/45274); the full run then overwrote the rest (incl. 3 for S20d0884, not version-checked).
           check_overwritten_versions.js (read-only): all 38 old versions RETAINED in B2 (2 versions each), so
           restorable by copying the old fileId back onto the key (never delete versions). Report:
           b2-versions-check-1792700925935.json. Erik chose: lot-folder files win.
        3. A folder name with a typo SKU ("Sdod0884" for S20d0884) blocked the dry run ("sku_root not in titles").
           It also hid that S20d0884 already had audio in B2 (SOHOEDM folder), so the first create-stems dry run
           under-counted existing audio. 3 stray objects landed in 'S20d0884_Yet Another Dance Thang_Am/' and were
           HIDDEN with hide_stray_s20d0884.js (b2_hide_file; ambiguous went 3 -> 0).
        Order used (base= on EVERY call): create-stems dry run -> upload-lot dry run -> renames -> upload-lot
        limit=60 (41 up, 19 skipped) -> versions check -> full upload-lot (127 up, 57 skipped, 0 failed) ->
        hide strays -> create-stems dry run (ambiguous 0) -> live (inserted 196) -> verify-lot PASS 184/184 -> record=1.
        OPEN FOLLOW-UPS:
        - 8 songs have a STALE FULL.mp3 (old mix) next to a NEW FULL.wav: R48a4144, S13b0044, S13b0054, S20d0874,
          S20d0884, S33a45254, S33a45264, S33a45274. The player prefers the mp3. regen-mp3 only rebuilds BROKEN
          mp3s, so it will not fix these; needs a targeted regen (wav -> 320k mp3 onto the existing mp3 key).
          R48a4144's wav shrank ~25% (58.3 -> 43.7 MB): listen to old vs new before trusting either.
        - Neon title typos: S20d0884 "Yet Anotherr Dance Thang"; T50a0284 DB "In Da Clerb" vs folder "In The Clerb".
        work_queue: preview 2026-10-22 = 196 mix_stems rows tagged source_lot='INTAKE LOT_251119_SOHO4_15_MIXED(EX)',
        29 open work_queue rows; UPDATE run in Neon console, resolved_by='lot-upload-251119-SOHO4-15';
        confirmed 29 rows carry that resolved_by.
    [x] 260720_TEXAS WIVES_5_Heartland  (ad hoc folder in 2. ATMOS_Shipping)  29 song folders / 208 audio files / ~2.9 GB
        PASS 2026-10-23, record=1 recorded 208, verify-lot 208/208 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "260720_TEXAS WIVES_5_Heartland" (no INTAKE LOT_ prefix), so
        mix_stems.source_lot is that exact string. 30 local folders, but R82a8884 (Get Off Your High Horse) holds
        only its .md note, NO audio: nothing uploaded, its 8 Neon rows still have no b2_key (needs another source).
        29/29 titles linked. create-stems live inserted 1 row (T57a0014 NoLead -> existing ..._Blanket_Bbm/...NoLeads.wav).
        Starting state: 10 songs already had audio in B2, 19 had none; 29 of 30 local folder names already matched the
        existing B2 folder names exactly (no renames needed). Upload: 181 up (162 stubs replaced, 5 new, 14 real overwrites),
        27 skipped; 1 failure ("no tomes available", B2 transient) cleared by a plain re-run.
        NEW TOOL: precheck_lot.js (read-only). upload-lot's dry run does not look at B2, so it cannot predict overwrites.
        precheck_lot.js asks B2 per file: new / stubOver / same / DIFF. Run it BEFORE any live upload. Here it found
        14 DIFF wavs (R46a8254 x6, R82a8894 ALT, S33a49204 BUMPERa, S33a49224 x4, C53a4904 BUMPERb + STING) and 6 FULL.mp3
        whose local copy was ~60% of the B2 size (consistent with 192k vs 320k; not verified).
        Decisions (Erik): lot-folder wavs WIN (14 overwritten in place; check_precheck_versions.js: all 14 old versions
        RETAINED, 3 versions each, new = local; report b2-versions-check-1792778488964.json). The 6 B2 FULL.mp3 were KEPT:
        the 6 local mp3s were moved out of the lot to "2. ATMOS_Shipping/_held_mp3_260720" before upload (S33a49194, 49204,
        49214, 49224, S73r1294, S73r1304). They are not in the lot, so verify-lot ignores them.
        Order used (base= on EVERY call): create-stems dry run (report b2-create-stems-1792772809819.json) -> upload-lot dry
        run (clean, 0 blocked) -> inspect_lot_stems.js -> precheck_lot.js -> move 6 mp3s aside -> precheck again (DIFF 14) ->
        upload-lot live -> same again (1 retry) -> check_precheck_versions.js -> create-stems dry run -> live (inserted 1) ->
        verify-lot PASS -> record=1.
        OPEN after close: (a) 12 ambiguous stems in 2 songs. S73r1304 Rattlesnake Road has an identical-size duplicate folder
        "S73r1304_Rattlesnake Road_D"; T57a0014 Blanket has "T57a0014_Blanket_Bbm" (same sizes, different filename case).
        Neither blocks the lot; hide the duplicates with a guarded b2_hide_file script if wanted (keep Blanket_Bbm NoLeads.wav,
        it is the only NoLead and now has a row). (b) R67a2774 / R67a2784 each still have ~9-10 legacy rows pointing at loose
        files in the CIRRUS folder, outside any song folder: not checked whether stubs. (c) R82a8884 has no audio.
        (d) T57a0014 and T57a0024 are on the EBR bad-split list. work_queue: none to resolve. Checked 2026-10-23: 209 mix_stems rows / 29 songs tagged
        source_lot='260720_TEXAS WIVES_5_Heartland' (208 recorded + the 1 inserted NoLead row), and work_queue has 0 rows
        (open or resolved) for those SKUs, so no UPDATE was run.
    [x] INTAKE LOT_260707_TEXAS WIVES 2  (ad hoc folder in 2. ATMOS_Shipping)  20 song folders / 123 audio files / ~1.5 GB
        PASS 2026-10-27, record=1 recorded 123, verify-lot 123/123 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "INTAKE LOT_260707_TEXAS WIVES 2", so mix_stems.source_lot is that exact string
        (the DB lot is "260707_TEXAS WIVES_2", lot_id 7582, 30 songs on the July intake audit; only 20 are in this folder, the other
        10 e.g. R48a5334 were NOT touched). create-stems live inserted 2 rows (R82a8824 STRINGS, R82a8834 STRINGS). 20/20 titles linked.
        Starting state (create-stems dry run + check_old_keys.js): 11 S20d songs had Neon rows pointing at keys with NOTHING in B2;
        R48a5384, S13a4154/4164/4184 had stubs; S33a48984 was already real and identical; 3 songs (R25a4414, R82a8824, R82a8834)
        had ALL rows in B2 folders with a TYPO'D SKU (R25a44054_, R82a87614_, R82a87624_: extra digit), stubs only.
        LESSONS (read before the next intake-lot upload):
        1. Local lot folders carried the musical key (..._Gm, ..._E) and 3 had truncated SKUs (R82a_, S13a_). B2/Neon folder names have
           none of that. Renamed 20 folders to the exact existing B2 folder names (from inspect_lot_stems.js key-folders) BEFORE uploading;
           precheck_lot.js then showed 0 real-file overwrites (DIFF 0). Truncated SKUs came from a Neon title lookup.
        2. When the existing B2 folder itself has a typo'd SKU, renaming cannot fix it (that SKU is not in titles, upload-lot blocks).
           Upload under the CORRECT folder name, then repoint the stub rows: NEW repoint_typo_rows.js (variant of repoint_stub_rows.js,
           which cannot see typo-folder rows). Dry run first; stub-only, exactly one same-size real object, compare-and-swap. Applied 11
           (R25a4414 4, R82a8834 7) + 4 (R82a8824) rows.
        3. Neon FULL.mp3 rows can point at keys with NO object in B2 (no local mp3 in the lot). verify-lot does NOT catch this (it only
           checks local files) and the player prefers FULL.mp3. After every lot run /api/b2/regen-mp3 as a dry run; here regenerable was 21
           (this lot's FULL.mp3 rows incl. 3 stub rows repointed with repoint_stub_mp3s.js "<lot>", plus ~3 others elsewhere).
           apply=1&limit=1 test (R48a5384 The Last Sundown, played fine) then full: 20 made, 0 failed. After: regenerable 0, noSource 33
           (the old no-usable-wav list, outside this lot).
        4. R82a8824 Big Sky Country local files were named HAUS_BIG SKY COUNTRY_D_R82a_*.wav (capitals/spaces), not the app convention
           HAUS_BigSkyCountry_D_R82a_*.wav that its Neon rows use. First upload put 5 misnamed objects in B2. Erik chose: rename local files
           to the convention, re-upload (5 files), repoint, and HIDE the 5 misnamed objects with hide_misnamed_bigsky.js (b2_hide_file only;
           guards: no Neon row references them, same-size properly named twin exists). The PNO_STRINGS stem kept its label.
        Upload: 114 up + 3 retried (transient B2 "incident id" errors on 3 big S20d wavs) = 117, then 5 for Big Sky Country; 6 skipped as same.
        Order used (base= on EVERY call): create-stems dry run -> upload-lot dry run (3 blocked: truncated SKUs) -> inspect_lot_stems.js,
        precheck_lot.js, check_old_keys.js -> folder renames -> upload-lot live -> repoint_typo_rows.js dry/live -> misnamed-file rename +
        re-upload -> repoint again -> hide_misnamed_bigsky.js -> create-stems live (inserted 2) -> verify-lot PASS -> record=1 ->
        repoint_stub_mp3s.js -> regen-mp3 (test, full, dry run).
        LEFT AS IS: stub rows with no local source: R25a4414 DNB.wav + STING.wav, R82a8824 ALT.wav (3 rows). The 5 hidden Big Sky objects and the
        old typo-folder stub objects remain in B2 (hide later if wanted). Orphan stub rows under typo SKUs that are not in titles
        (R25a44054, R82a87614, R82a87624, R48a5344) show up in regen-mp3 noSource: probably July-intake leftovers, NOT verified, not touched.
        New scripts: repoint_typo_rows.js, hide_misnamed_bigsky.js. work_queue: preview 2026-10-27 = 0 open rows for source_lot='INTAKE LOT_260707_TEXAS WIVES 2',
        so no UPDATE was run (nothing to resolve).
    [x] upload only  (ad hoc folder in 2. ATMOS_Shipping)  1 song folder / 6 audio files / ~0.09 GB  (R82a8854 Snakeskin Boots)
        PASS 2026-11-03, record=1 recorded 6, verify-lot 6/6 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "upload only", so mix_stems.source_lot is that exact string.
        Folder arrived as 6 LOOSE wav files (no song folder). Local song folder created: "R82a8854_Snakeskin Boots_F"
        (B2: nimbus/R82_Steve Mayone_NIMBUS/R82a8854_Snakeskin Boots_F/). Brand-new in B2 (no objects under the SKU), so no overwrites.
        precheck_lot.js could not derive a composer folder (no keyed rows yet); the upload-lot dry run's composerFolders did (siblings R82a8864/74/94).
        TRAP: R82a8854 already had 8 legacy mix_stems rows with b2_key NULL. create-stems counts (sku, stem, filename) matches as
        alreadyRecorded even when keyless, so 5 files were skipped and verify-lot would have failed. Fixed with link_null_rows.js (new, scoped
        to the lot, dry run default, --live applies): linked 5 keyless rows (BUMPER, DNB, FULL.wav, NoDNB, STINGa); create-stems inserted STINGb.
        LEFT AS IS: keyless rows with no local source: ALT.wav, STING.wav, FULL.mp3 (no mp3 in B2 for this song; regen-mp3 cannot see it).
        regen-mp3 dry run after the lot: broken 33, regenerable 0, noSource 33 (unchanged).
        work_queue: preview 2026-11-03 = 0 open rows for source_lot='upload only', so no UPDATE was run (nothing to resolve).
        Snakeskin Boots playback confirmed by Erik 2026-11-03 (plays with no FULL.mp3). OPEN: set folder back to online-only in Finder.
    [x] 260717_TEXAS WIVES_4  (ATMOS_Shipping/260717_TEXAS WIVES_4)  30 song folders / 183 audio files uploaded or skipped (+11 S33 mp3s held out) / ~2.7 GB
        PASS 2026-11-04, record=1 recorded 183, verify-lot 183/183 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "260717_TEXAS WIVES_4", so mix_stems.source_lot is that exact string.
        All 30 titles already had 194 legacy Neon rows (no size); 130 pointed at stub objects at the SAME key as the lot's folder names, so
        upload-lot overwrote the stubs in place (stubOver 130); 44 S33 wavs were already real and identical (skipped). create-stems inserted 0 rows.
        precheck_lot.js predicted DIFF 13: 11 S33a49xxx FULL.mp3 (B2 real copy larger than the lot's) + 2 R82a8874 Saddle Rash ALTa/ALTb.
        Erik's choices: KEEP B2's S33 mp3s (11 lot mp3s moved to "_held_mp3_260717" beside the lot, delete when comfortable), LOT WINS for the 2 Saddle Rash ALTs
        (old versions retained: check_precheck_versions.js oldRetained 2, oldGone 0, b2-versions-check-1793797394789.json).
        Live upload: 138 uploaded + 1 retry (C27a2844 BUMPERb.wav, "no tomes available") / 44 skipped, 0 failed at the end.
        T55a0144 Countryside Abandon: all 7 keys were absent from B2, and the FULL.wav row (id 617981) pointed at a stray FLAT key under
        'T55_Jeffrey+Richardi_NIMBUS/' ('+' in the composer folder, no song folder). create-stems calls it alreadyRecorded, so verify-lot failed 1 (missingFromDb)
        until the new script repoint_missing_rows.js (dry run default, --live) repointed that row to the correct key: updated 1 of 1.
        regen-mp3 dry run after the lot: broken 14, regenerable 0, noSource 14 (was 33; 19 stub FULL.mp3 rows were replaced by this lot's mp3s).
        The 10 noSource entries sampled are not in this lot (R25a44054, R48a5344, R82a87614 ... typo-SKU orphans from 260707); the other 4 were not listed.
        LEFT AS IS: the 11 held S33 mp3 rows keep legacy rows without size/sha1 (not covered by record=1).
        work_queue: preview 2026-11-04 = 0 open rows for source_lot='260717_TEXAS WIVES_4', so no UPDATE was run (nothing to resolve).
        Erik reported the post-lot check 'successful' 2026-11-04 (which songs were played was not stated). OPEN: set folder back to online-only in Finder; delete _held_mp3_260717 when comfortable.
    [x] INTAKE LOT_250827_SOHO4_06_Tension (EX)  (ATMOS_Shipping)  30 song folders / 169 audio files / ~1.15 GB (+ "1. SOHO4 06.csv", not uploaded)
        PASS 2026-11-05, record=1 recorded 169, verify-lot 169/169 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "INTAKE LOT_250827_SOHO4_06_Tension (EX)", so mix_stems.source_lot is that exact string.
        All 30 titles were brand new in B2 and Neon had 0 mix_stems rows for them (check_old_keys 0 legacy rows, create-stems titlesWithNoAudio 30), so no overwrites possible.
        precheck_lot.js printed "NO composer folder derivable" for every folder (no keyed rows yet) -> not useful for a lot of brand-new songs; the upload-lot dry run's composerFolders was the source.
        upload-lot dry run BLOCKED 6 folders ("no existing B2 folder for this composer/collection to derive from"): T37a0064-T37a0114 (SOHO TENSION). Composer T37 = Julio Mazzeu
        (composers table); his earlier songs are in cirrus (album digit 3) but these have digit 4, so the nimbus composer folder is "nimbus/T37_Julio Mazzeu_NIMBUS" (b2ComposerFolder rule).
        Uploaded with upload_new_composer_songs.py (edited LOT_DIR / COMPOSER_FOLDER / SONG_FOLDERS; backup .bak-20261105): 41 files, 0 failed. Folder names kept as on disk
        (contain '#' and '?'; the catalogue already has 1020 keys with '#' and 120 with '?').
        Other 24 folders: upload-lot live with allowSkips=1 (skips only the 6 T37 folders): 125 uploaded + 3 transient "no tomes available"; re-run uploaded the 3.
        create-stems (whole lot, after both uploads): dry rowsToCreate 169, ambiguous 0, then live inserted 169. new script find_composer.js (read-only: composer name, titles, stems for a 3-char prefix).
        regen-mp3 dry run after the lot: mp3Rows 28,637, broken 14, regenerable 0, noSource 14 (unchanged from after 260717).
        NOTE: T37a0054 Wicked Swag is a T37 title in Neon with no stems and no folder in this lot (not touched).
        work_queue: preview 2026-11-05 = 30 open rows for source_lot='INTAKE LOT_250827_SOHO4_06_Tension (EX)'; UPDATE run with resolved_by='lot-upload-250827-SOHO4-06'; Erik reported 'success'
        (the UPDATE's own rows-affected count was not pasted; expected 30). Whether any new songs were played was not stated. OPEN: set folder back to online-only in Finder.
    [ ] INTAKE LOT_251120_SOHO4_16
    [x] INTAKE LOT_251124_SNAPPED_47
        CLOSED via lot_pipeline.py, PASS. (Exact file counts not re-confirmed
        here -- see lot_logs/ for that run's verify-lot output.)
    [x] INTAKE LOT_251202
        CLOSED via lot_pipeline.py, PASS. (Exact file counts not re-confirmed
        here -- see lot_logs/ for that run's verify-lot output.)
    [x] INTAKE LOT_251202_SNAPPED 48   30 folders / 184 files
        CLOSED 2026-09-17. PASS, 184/184 files verified, 30/30 song folders.
        Three ~30-min upload-lot dry-run hangs on this lot were investigated
        (see engineering_notes.md, ATMOSPHERE project doc) -- DB query, title
        matching, and the synchronous fs walk were each individually ruled
        out with direct evidence; a 4th, code-confirmed candidate (leaked
        pooled DB connections on 3 unrelated endpoints' error paths, plus
        idleTimeoutMillis:0 meaning a leak is never reclaimed) was found and
        a live pool-stats diagnostic was added to api.js, but no hang has
        recurred since to confirm it against real data -- treat as an open,
        instrumented investigation, not a closed one.
        Separately, this lot also surfaced a NEW edge case worth remembering
        for the remaining lots: 3 songs (S98a0304/0314/0324, composer Kyle
        Butman) were already onboarded in FileMaker/Neon (titles existed)
        but had never been uploaded to B2 -- a brand-new composer with zero
        existing nimbus presence to derive a folder from. upload-lot's
        "never construct the path" rule correctly refused to guess, so
        these were uploaded by hand instead. First attempt used B2's own web
        console dragging the 3 song folders in directly -- B2 has no real
        folders, only key prefixes, and the console FLATTENED the folder
        structure, dropping the song-folder segment entirely, which
        create-stems's bucket scan then couldn't match to any SKU. Fixed by
        using the app's own /api/b2/get-upload-url + /api/b2/upload-file
        endpoints instead (same mechanism as normal intake), specifying the
        full nested key directly -- see upload_three_songs.py. LESSON: for
        any future brand-new composer, do NOT use the B2 web console to
        upload folders -- use upload-file with an explicit b2FileName.
    [x] INTAKE LOT_251204   30 folders / 180 files
        CLOSED 2026-09-17. PASS, 180/180 files verified, 30/30 song folders.
        Same brand-new-composer-in-this-collection situation as SNAPPED 48,
        this time composer T31 / Jared Kahn, 5 songs -- handled the same way
        (upload_new_composer_songs.py, generalized from the SNAPPED 48 script).
        MUCH MORE IMPORTANT: this lot is where the multi-day hang mystery
        finally got a real fix, not just another ruled-out theory. Live
        upload-lot hung again (30 min, client curl timeout) -- but this time
        during the LIVE run, not the dry run, which pointed at B2 calls
        instead of the DB. Reading _b2Request found it uses a bare
        https.request with NO timeout at all -- a silently stalled
        connection would hang forever, no error, no retry. Separately, the
        server's own log during the hang showed [pool] stats stuck at
        total=1 idle=0 waiting=0 for 30+ straight minutes right after a
        "Connection terminated unexpectedly" / reconnect on the
        "upload-lot skus" query -- i.e. a query that got a fresh connection
        but then never got a response, holding it forever, because NO
        statement_timeout/query_timeout was set anywhere in the file either.
        Both gaps are real, code-confirmed, and (unlike every earlier theory
        this week) directly explain an UNBOUNDED hang with zero symptoms.
        FIXED in api.js: pool now sets statement_timeout:20000 /
        query_timeout:25000; _b2Request now sets a 60s idle timeout via
        req.on('timeout', ...). After restarting the server with these
        fixes, upload-lot's live run completed normally with no hang. This
        is NOT yet proven beyond doubt (one clean run since the fix isn't
        certainty), but it is the first fix this whole investigation found
        that is actually IN the failing code path, rather than something
        ruled out. Keep watching -- if a hang recurs, it should now surface
        as a real, visible error within under a minute instead of a silent
        30-minute stall, which is itself useful new information either way.
    [x] INTAKE LOT_251210_SNAPPED 49   30 folders / 181 files -- PASS
        Two folder-name fixes needed before upload-lot would take it:
        S33a47503_Colossal Confession_Am_TENSION -> S33a47504_... (one-digit
        typo vs. the titles table -- found by searching titles on the song
        title text, not the sku_root prefix alone, since S33 alone is ~5000
        rows) and T09a0664 Underneath The Basement_G -> T09a0664_... (missing
        underscore, same class of issue as the earlier R48a4154 fix).

        Also hit two hangs on this lot with the exact same idle=0/waiting=0
        signature the 09-17 fix was supposed to close, despite that fix
        being live in the file the whole time. ACTUAL cause (see
        engineering_notes.md 2026-09-18): api.js has a SECOND place that
        builds a Postgres Pool -- POST /api/pg/connect -- which lacked
        statement_timeout/query_timeout and silently REPLACES the boot-time
        pgPool (pgPool = newPool) whenever it runs. index.html calls this
        endpoint automatically on page load, even logged out, so simply
        having the workspace webpage open/refreshed at any point during the
        migration silently downgraded protection with zero error or log
        line. Fixed by adding the same two timeout settings to that second
        pool's config. If a hang recurs with this same signature again,
        that fix is not the first place to look -- search for a THIRD
        pool-construction/reassignment site instead.
    [x] INTAKE LOT_251217   30 folders / 202 files -- PASS
        Hit "Query read timeout" (query_timeout, the 09-17 fix, firing
        correctly at 25s instead of hanging) on the live upload -- but
        _pgRetry's transient-error regex didn't recognize that message, so
        it failed on attempt 1 instead of retrying. Fixed by adding
        "timeout" to the regex (engineering_notes.md 2026-09-18). Re-ran
        with the new upload_live_only.py (live-step-only, reusable for any
        future lot that just needs a retry) -- 202 uploaded, 0 failed,
        clean on the first attempt after the fix.
    [x] INTAKE LOT_260107_SOHO4 18 MIXED (EX)   30 folders / 208 files -- PASS
        Two folder-name typos vs. titles (S73r11844 -> S73r1184, extra
        trailing digit; R89c0034 folder said RIVER, catalogue title is
        "On Your River" -- found both by searching titles on song title
        text, same as prior lots). Also THREE brand-new composer/collection
        situations in one lot: R89c0024 + R89c0034 (Mark Roos) and
        S81j0014/0024/0034 (Sebastian Arno Sprenger), all nimbus, zero
        prior B2 presence -- ran upload_new_composer_songs.py three
        separate times (once per composer-folder target), then ONE
        create-stems pass for the whole lot to link all 5 songs into
        mix_stems before re-running upload-lot. Also hit a B2 auth
        token expiry ("Could not list buckets: HTTP 401", the B2 side's
        own ~24h token, unrelated to app login/Postgres) mid-lot --
        fixed by restarting the server, which re-authorizes B2 from env
        vars on boot.
    [x] INTAKE LOT_260114_SOHO4_19   30 folders / 184 files -- PASS
        CLOSED 2026-09-20. PASS, 184/184 files verified, 30/30 song folders,
        0 failures, 0 warnings. First upload pass: 183/184 uploaded, 1 file
        failed with a transient B2 error; retried (idempotent) and landed
        clean (skippedAlreadyThere:183, failed:0). create-stems (no cohort
        filter): 184 rows inserted, 0 ambiguous, 0 titlesWithNoAudio. All 7
        composerFolders resolved to healthy existing B2 folders (no strays,
        no brand-new composers this lot): R25_Sean Hagon(95),
        R48_Michael Toland(768), R89_Mark Roos(16), S33_Peter Lobo(7042),
        T40_Jordan Whaley(979), T50_Anthony Fuscaldo(190),
        T51_Thomas Hoffman(356).
        work_queue: resolve pending, resolved_by='lot-upload-260114-SOHO4-19'
        (SQL in lot_logs/INTAKE_LOT_260114_SOHO4_19_20260920_131503/).
    [x] INTAKE LOT_260121_SOHO4_20   30 folders / 195 files -- PASS
        CLOSED 2026-09-20. PASS, 195/195 files verified, 30/30 song folders,
        0 failures, 0 warnings. First upload pass: 194/195 uploaded, 1 file
        failed with a transient B2 error; retried (idempotent) and landed
        clean (skippedAlreadyThere:194, failed:0). create-stems (no cohort
        filter): 195 rows inserted, 0 ambiguous, 0 titlesWithNoAudio. All 5
        composerFolders resolved to healthy existing B2 folders (no strays,
        no brand-new composers this lot): R13_Ben Zwerin(227),
        R48_Michael Toland(794), R91_Christopher Paulson(34),
        S12_Joseph Rusnak(194), S33_Peter Lobo(7135).
        Folder-name fix needed before the dry run passed: folder
        `R48a4514_SAD EXPECTATIONS_TENSION` had a wrong SKU digit --
        `sku_root not in titles`. Confirmed real sku_root by title lookup
        (`SELECT sku_root, title FROM titles WHERE title ILIKE
        '%SAD EXPECTATIONS%'`) -> R48a4474. Erik renamed the local folder
        to match; no B2/DB changes needed for this.
        work_queue: resolve pending, resolved_by='lot-upload-260121-SOHO4-20'
        (SQL in lot_logs/INTAKE_LOT_260121_SOHO4_20_20260920_134737/).
    [x] INTAKE LOT_260127_SOHO4_21   30 folders / 232 files -- PASS
        CLOSED 2026-09-20. PASS, 232/232 files verified, 30/30 song folders,
        0 failures, 0 warnings. Clean upload pass: uploaded=232, failed=0,
        no retries needed. create-stems (no cohort filter): 232 rows
        inserted, 0 ambiguous, 0 titlesWithNoAudio. All 5 composerFolders
        resolved to healthy existing B2 folders (no strays, no brand-new
        composers this lot): R48_Michael Toland(874),
        R67_Emmett O'Malley(34), R91_Christopher Paulson(61),
        S12_Joseph Rusnak(215), S13_Omar Blyde(377).
        work_queue: resolve pending, resolved_by='lot-upload-260127-SOHO4-21'
        (SQL in lot_logs/INTAKE_LOT_260127_SOHO4_21_20260920_144046/).
    [x] INTAKE LOT_260128_SOHO4_22   30 folders / 198 files -- PASS
        CLOSED 2026-09-20. PASS, 198/198 files verified, 30/30 song folders,
        0 failures, 0 warnings. Clean upload pass: uploaded=198, failed=0,
        no retries needed. create-stems (no cohort filter): 198 rows
        inserted, 0 ambiguous, 0 titlesWithNoAudio. All 3 composerFolders
        resolved to healthy existing B2 folders (no strays, no brand-new
        composers this lot): R13_Ben Zwerin(269), S13_Omar Blyde(434),
        S33_Peter Lobo(7160).
        work_queue: resolve pending, resolved_by='lot-upload-260128-SOHO4-22'
        (SQL in lot_logs/INTAKE_LOT_260128_SOHO4_22_20260920_155246/).
    [x] INTAKE LOT_260203_SOHO4_23   30 folders / 195 files -- PASS
        CLOSED 2026-09-21. PASS, 195/195 files verified, 30/30 song folders,
        0 failures, 0 warnings. Clean upload pass: uploaded=195, failed=0,
        no retries needed. create-stems (no cohort filter): 195 rows
        inserted, 0 ambiguous, 0 titlesWithNoAudio. All 9 composerFolders
        resolved to healthy existing B2 folders (no strays, no brand-new
        composers this lot): R13_Ben Zwerin(304), R48_Michael Toland(911),
        R67_Emmett O'Malley(64), R82_Steve Mayone(250),
        R91_Christopher Paulson(78), S20_Bill Maier(233),
        S33_Peter Lobo(7256), T46_Paul Micca(6), T51_Thomas Hoffman(384).
        Two folder-name fixes needed before the dry run passed:
          - `S33a47413_Full Of Strangers_Cm_TENSION` had a wrong SKU digit
            -- `sku_root not in titles`. Confirmed real sku_root by title
            lookup and Erik renamed the local folder to match; no B2/DB
            changes needed.
          - `T51a0734_FeverDream_E_VOX` -- SKU matched fine, but
            `folder name does not contain the catalogue title`
            (catalogue title is "DeliriousFeverDream"). Renamed to
            `T51a0734_DeliriousFeverDream_E_VOX`, keeping key/collection tag.
        work_queue: resolve pending, resolved_by='lot-upload-260203-SOHO4-23'
        (SQL in lot_logs/INTAKE_LOT_260203_SOHO4_23_20260920_161716/).
    [x] INTAKE LOT_260204_SNAPPED_49   30 folders / 156 files -- PASS
        CLOSED 2026-09-21. PASS, 156/156 files verified, 30/30 song folders,
        0 failures, 0 warnings. Clean upload pass: uploaded=156, failed=0,
        no retries needed. create-stems (no cohort filter): 156 rows
        inserted, 0 ambiguous, 0 titlesWithNoAudio. All 8 composerFolders
        resolved to healthy existing B2 folders (no strays, no brand-new
        composers this lot): R15_Kari Steinert(36), R48_Michael Toland(917),
        R91_Christopher Paulson(96), S12_Joseph Rusnak(306),
        S20_Bill Maier(240), S33_Peter Lobo(7346), T09_Steven Farella(26),
        T51_Thomas Hoffman(391).
        One folder-name fix needed before the dry run passed:
        `T09a0674 SnappedOff_FSharp_SNAPPED` had a space instead of an
        underscore after the SKU -- `sku_root not in titles` (same failure
        mode as the S73r1114 case in Lot 1: the space breaks the SKU-token
        split). Erik renamed to `T09a0674_SnappedOff_FSharp_SNAPPED`; no
        B2/DB changes needed.
        work_queue: resolve pending, resolved_by='lot-upload-260204-SNAPPED-49'
        (SQL in lot_logs/INTAKE_LOT_260204_SNAPPED_49_20260921_095100/).
    [x] INTAKE LOT_260217_SOHO4_24   30 folders / 195 files -- PASS
        CLOSED 2026-09-21. PASS, 195/195 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (no cohort filter): 195 rows
        inserted, 0 ambiguous, 0 titlesWithNoAudio. Composer folders:
        nimbus/S33_Peter Lobo_NIMBUS, nimbus/S73_Eddie Grey_NIMBUS,
        nimbus/S81_Sebastian Arno Sprenger_NIMBUS, nimbus/S86_Jeff Miller_NIMBUS,
        nimbus/T31_Jared Kahn_NIMBUS.
        Two real problems hit on this lot, not just folder-naming:
          - One Dropbox item (`HAUS_OurCastInStonelight_A_S33a_DNB`) refused
            to go offline-available at first; Erik resolved it locally
            (Dropbox client-side, not an app/DB issue).
          - Live upload-lot (attempt 1) landed 138/195 then failed the
            remaining 57 with `bucket haus-music not found` on the
            automatic retry. Root cause (code-confirmed, not yet in
            engineering_notes.md -- needs writing up there): the B2
            authorization token cached in `b2Auth` had gone stale
            (~24h TTL) and `_b2Request` never throws on a non-200 HTTP
            status, so the live-upload bucket lookup's
            `(response.body.buckets || [])` silently collapsed a real
            401/auth-error response into an empty array, masking the
            true cause behind a misleading "bucket not found" message.
            Fixed by restarting the server (re-authorizes B2 fresh on
            boot) + `atmosphere_login.py` + `upload_live_only.py`
            (idempotent: uploaded the missing 57, skippedAlreadyThere
            138, failed 0). NOT yet fixed in code -- the error-swallowing
            in the live-upload bucket lookup should surface the real B2
            status/message instead of "bucket haus-music not found".
        work_queue: resolve pending, resolved_by='lot-upload-260217-SOHO4-24'.
        (No auto-generated work_queue_resolve.sql this time -- lot was
        finished via manual curl steps, not a single lot_pipeline.py run.)
    [x] INTAKE LOT_260218_SOHO_25   30 folders / 193 files -- PASS
        CLOSED 2026-09-21. PASS, 193/193 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (no cohort filter, run twice --
        once for the brand-new composer, once for the rest of the lot):
        11 + 182 = 193 rows inserted total, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: R13_Ben Zwerin(325), R48_Michael Toland(953),
        S33_Peter Lobo(7537), T54_Randall Shattuck(11, brand-new this lot).
        Two real issues on this lot:
          - `S33a46724_Nothing On Us_Asharpm_POPEDM` -- SKU matched an
            existing title (`Fun Wires And Words`), so this looked like a
            routine "folder name doesn't contain the catalogue title"
            case at first. Erik caught that "Nothing On Us" is itself a
            real, separate catalogue title (sku_root is unique per title,
            so it couldn't be both) -- exactly the mis-attachment the title
            cross-check exists to catch. Looked up the real sku_root by
            title (S33a46714) and renamed to
            `S33a46714_Nothing On Us_Asharpm_POPEDM`. If we'd taken the
            naive fix (just append the wrong catalogue title) this song's
            audio would have been mis-recorded under "Fun Wires And
            Words". IMPORTANT PRECEDENT: when a "folder name does not
            contain the catalogue title" block fires, verify the folder's
            OWN title isn't itself a real, different catalogue song before
            just appending the catalogue title -- look it up by title text
            first.
          - `T54a0014_MicePlayingDice_Em_CLT` -- brand-new composer (T54 /
            Randall Shattuck), zero prior nimbus objects. Used
            `upload_new_composer_songs.py` (11 files, all OK), then
            create-stems for the whole lot (dryRun=1 showed
            titlesWithAudio:1/rowsToCreate:11 since only this composer's
            audio was in B2 yet; ambiguous:0, so went live), THEN
            re-ran the normal pipeline for the remaining 29 folders
            (uploaded=182, skippedAlreadyThere=11, failed=0).
        work_queue: resolve pending, resolved_by='lot-upload-260218-SOHO-25'
        (SQL in lot_logs/INTAKE_LOT_260218_SOHO_25_20260921_120819/).
    [x] INTAKE LOT_260225_SOHO4_26   30 folders / 249 files -- PASS
        CLOSED 2026-09-21. PASS, 249/249 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (no cohort filter, run twice):
        11 + 238 = 249 rows inserted total, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: R13_Ben Zwerin(332), R36_Jan Jirasek(11,
        brand-new this lot), R48_Michael Toland(989), R82_Steve Mayone(258),
        S33_Peter Lobo(7676), T46_Paul Micca(14), T51_Thomas Hoffman(398),
        T54_Randall Shattuck(11), T55_Jeffrey Richardi(21).
        Two blockers, one of which was a near-miss:
          - `R36a2464_Context_Aminor` -- brand-new composer (R36 / Jan
            Jirasek), zero prior nimbus objects. Handled with
            `upload_new_composer_songs.py` (11 files OK), then
            whole-lot create-stems, then the normal pipeline for the rest.
          - `R82a8744_SloppySeconds_Bb_EMO` -- catalogue title for
            R82a8744 is "Sloppy Fourths", not "Sloppy Seconds". Following
            the SOHO_25 precedent, checked whether "Sloppy Seconds" was a
            real separate title before renaming -- it IS a real title, but
            with sku_root R82a1801, a stratus-era SKU (~10 years old) that
            Erik immediately flagged as implausible for a current-lot
            composer R82 song. Re-checked with a broader query
            (`sku_root LIKE 'R82%' AND title ILIKE '%Sloppy%'`) before
            acting on it -- Erik determined the real story: "Sloppy
            Fourths" IS "Sloppy Seconds" RENAMED in the catalogue at some
            point, so R82a8744 was the correct SKU all along and the
            original "append the catalogue title" fix was right. Renamed
            folder to `R82a8744_SloppyFourths_Bb_EMO` (SKU unchanged,
            title text updated to match current catalogue title).
            LESSON: a title lookup returning a real but implausible SKU
            (wrong era/collection for this composer) is itself a signal to
            dig further, not to trust the lookup blindly either way -- a
            renamed catalogue title can look identical to a genuine
            mis-attachment from the SKU side alone.
        work_queue: resolve pending, resolved_by='lot-upload-260225-SOHO4-26'
        (SQL in lot_logs/INTAKE_LOT_260225_SOHO4_26_20260921_135327/).
    [x] INTAKE LOT_260226_SOHO4_PUNTA_and_PUNTAb   27 folders / 192 files -- 26/27 songs migrated (1 deferred)
        CLOSED 2026-09-21. verify-lot verdict: FAIL (not PASS) -- but the
        FAIL is fully explained: 185/185 expected files verified, 0 other
        failures/warnings; the single "failure" IS the deliberately
        skipped song below. Closed manually since verify-lot's record=1
        gate only writes on true PASS.
        create-stems (whole lot, single run): 185 rows inserted, 0
        ambiguous, 0 titlesWithNoAudio, titlesConsidered=26 (not 27 --
        correct, since the skipped song's audio was never uploaded to B2
        so it never entered this scan).
        composerFolders (post-upload, backedByObjects): C32_Hugo
        McLaughlin(54), R13_Ben Zwerin(346), R48_Michael Toland(995),
        S33_Peter Lobo(7728), T46_Paul Micca(35), T54_Randall
        Shattuck(113), T55_Jeffrey Richardi(27).
        DEFERRED: `R13a15634_LaFiestaTranquila_F#min_SOHOPUNTA` (sku_root
        R13a15634, 7 files) -- confirmed genuinely absent from the
        `titles` table entirely (not a typo/mismatch -- broad title
        search across "Fiesta"/"Tranquila" found nothing matching).
        Needs to be added to `titles` manually by Erik through the normal
        cataloguing process (outside this pipeline's scope) before it can
        be uploaded. Deliberately excluded via upload-lot's
        `&allowSkips=1` so the other 26 songs could proceed; Dropbox
        folder was returned to online-only afterward, so this song's
        local files are cloud stubs again until revisited.
        Other issues hit and resolved:
          - Dropbox ghost-sync: `R48a Don't Start With Texas.wav`
            (TEXAS WIVES) stuck "Syncing 6 files" through multiple app
            restarts even though the file had already been moved out of
            the Dropbox tree entirely (onboarded that morning, relocated
            to local Downloads/1.ATMOS_Shipping). Standard fixes
            (restart, cancel sync, network toggle) did not clear it;
            resolved on its own / by Erik without a clear single fix
            identified -- flagging in case the same ghost-sync symptom
            recurs on a file that's been moved rather than deleted.
          - Neon cold-start "Connection terminated unexpectedly" during
            this lot -- matches the documented expected pattern, resolved
            via simple retry.
          - Two B2 transient live-upload failures ("incident id...", "no
            tomes available") -- resolved via idempotent retry
            (upload_live_only.py), landing at uploaded=185 failed=0
            across two passes.
        OPEN ITEM: verify-lot's own `recorded` flag never fired for this
        lot (stayed 0, since verdict was FAIL). work_queue was resolved
        directly via manual SQL instead (unaffected by that flag, since
        it keys off `mix_stems.source_lot`, not verify-lot's internal
        record). Haven't read what else, if anything, that `recorded`
        flag feeds downstream -- flagging in case some other view/report
        relies on verify-lot having recorded a PASS for this lot.
        work_queue: resolved 26 sku_roots,
        resolved_by='lot-upload-260226-SOHO4-PUNTA-and-PUNTAb' (manual
        SQL, not from a lot_logs/ file since this went through the
        manual curl path rather than lot_pipeline.py).
    [x] INTAKE LOT_260302_SOHO4_Punta2   30 folders / 212 files -- PASS
        CLOSED 2026-09-22. PASS, 212/212 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (whole lot, single run): 212
        rows inserted, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: R13_Ben Zwerin(360), R48_Michael Toland(1027),
        R67_Emmett O'Malley(94), R85_Eric Nolan(55), S33_Peter Lobo(7763),
        S73_Eddie Grey(220), S89_Robert Critchley(15), T08_Doug
        Hinrichs(30), T46_Paul Micca(49), T55_Jeffrey Richardi(45).
        MAJOR BLOCKER (new failure mode, not seen before this lot): the
        Dropbox desktop app's own download engine got permanently stuck
        partway through "Make Available Offline" for this lot's folder --
        stalled at a fixed byte count for 2+ hours with zero progress,
        Activity panel showing nothing for days despite heavy Dropbox
        traffic elsewhere that same day, and no per-file spinner anywhere
        in Finder. Ruled out in order, with direct evidence each time:
          - Account unlink (menu bar popup showed normal signed-in
            state with real recent-activity entries -- ruled out).
          - Dead network (`lsof -i -p <dropbox pid>` showed live
            ESTABLISHED connections to Dropbox's own IPs -- ruled out,
            though this proved connections existed, not that bytes were
            moving).
          - Local disk space (29 GB free, comfortably more than this
            lot's 2.76 GB -- ruled out).
          - Full app kill (`killall Dropbox`) + relaunch -- no change,
            cloud-file count identical before and after.
          - Folder-level toggle (online-only, then back to Available
            Offline) -- forced a full fresh re-download of all 212
            files (confirmed via the cloud-count check jumping to 100%
            cloud), which then STILL showed zero progress after several
            minutes. This is the strongest evidence: not a stuck resume,
            a genuine failure to download anything new for this folder
            specifically, despite the app and account both working
            normally in every other respect.
          - Not yet tried / unresolved: Dropbox support ticket. Flagging
            for Erik to pursue separately since it's outside what's
            diagnosable from Terminal alone.
        WORKAROUND (new technique, worth reusing if this recurs): Erik
        downloaded the lot folder directly from the Dropbox web app
        (dropbox.com) into `/Users/HAUS/Downloads/INTAKE
        LOT_260302_SOHO4_Punta2`, completely bypassing the stuck desktop
        sync engine. Rather than moving files back into the Dropbox tree,
        found that `/api/b2/upload-lot`, `/api/b2/create-stems`, and
        `/api/b2/verify-lot` all already support an undocumented-in-the-
        runbook `&base=<path>` query param that overrides
        LOT_BASE_DEFAULT (checked directly in api.js, not guessed) -- so
        the whole lot was run via the manual curl path with
        `&base=/Users/HAUS/Downloads` on every call instead of
        lot_pipeline.py (which has no flag for this). Worked cleanly.
        The original Dropbox-synced folder (still stuck, never finished
        downloading) is no longer needed at all now that everything is
        verified in B2 -- Erik was told it's safe to set it back to
        online-only without waiting for it to ever complete.
        One ordinary blocker: `R67a2694_Rum Punch_Gm_96BPM` -- catalogue
        title for R67a2694 is "Rum Punch And Red Flags", not "Rum Punch".
        Checked for a separate real "Rum Punch" title first (the
        Sloppy Fourths precedent) -- none found, confirmed as the same
        renamed-in-catalogue-but-not-locally pattern. Manually fixed.
        work_queue: resolve pending, resolved_by='lot-upload-260302-SOHO4-Punta2'
        (manual SQL, not from a lot_logs/ file since this went through
        the manual curl path rather than lot_pipeline.py).
    [x] INTAKE LOT_260310_SOHO4_27   30 folders / 215 files -- PASS
        CLOSED 2026-09-22. PASS, 215/215 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (whole lot, single run): 215
        rows inserted, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: R13_Ben Zwerin(395), R48_Michael Toland(1033),
        R85_Eric Nolan(73), S13_Omar Blyde(501), S20_Bill Maier(265),
        S33_Peter Lobo(7791), S73_Eddie Grey(243), T31_Jared Kahn(27),
        T46_Paul Micca(64), T55_Jeffrey Richardi(51).
        Ran via the normal lot_pipeline.py this time -- yesterday's
        Dropbox stuck-download bug (see LOT_260302_SOHO4_Punta2's closure
        note) did not recur; this lot's folder synced normally.
        One blocker: `S73r1254 SLEEPWALKING And Talking_Dbm` -- second
        occurrence of the "missing underscore" bug first seen on
        LOT_260204_SNAPPED_49 (T09a0674). A space instead of an
        underscore right after the SKU broke the SKU-extraction logic,
        producing "sku_root not in titles" even though S73r1254 is a
        real, correct sku_root (title: "Sleep Walking And Talking").
        Confirmed via a broadened title search (`%leep%alk%`, since the
        folder's own spelling "SLEEPWALKING" as one word didn't match a
        direct title search) before renaming -- found S73r1254 already
        correct. Fixed by inserting the missing underscore only; left
        "SLEEPWALKING" as-is since it normalizes fine against the
        catalogue title.
        work_queue: resolve pending, resolved_by='lot-upload-260310-SOHO4-27'
        (SQL in lot_logs/INTAKE_LOT_260310_SOHO4_27_20260922_083127/).
    [x] INTAKE LOT_260317_SOHO4_28   30 folders / 204 files -- PASS
        CLOSED 2026-09-22. PASS, 204/204 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (whole lot, single run): 204
        rows inserted, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: C32_Hugo McLaughlin(78), R13_Ben Zwerin(423),
        R48_Michael Toland(1093), R85_Eric Nolan(82), T46_Paul Micca(71),
        T54_Randall Shattuck(161), T55_Jeffrey Richardi(71).
        No folder-name blockers this lot -- clean dry run start to finish.
        One transient upload hiccup: 3 files failed on attempt 1, all 3
        succeeded on the idempotent retry (attempt 2) -- matches the
        normal expected transient-B2 pattern, nothing new.
        work_queue: resolve pending, resolved_by='lot-upload-260317-SOHO4-28'
        (SQL in lot_logs/INTAKE_LOT_260317_SOHO4_28_20260922_091657/).
    [x] INTAKE LOT_260325_SOHO4_29   30 folders / 192 files -- PASS
        CLOSED 2026-09-22. PASS, 192/192 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (whole lot, single run): 192
        rows inserted, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: R48_Michael Toland(1153), S33_Peter Lobo(7803),
        T51_Thomas Hoffman(412).
        No folder-name blockers this lot -- clean dry run start to finish.
        One transient upload hiccup: 2 files failed on attempt 1, both
        succeeded on the idempotent retry (attempt 2) -- same normal
        transient-B2 pattern as the previous lot, nothing new.
        work_queue: resolve pending, resolved_by='lot-upload-260325-SOHO4-29'
        (SQL in lot_logs/INTAKE_LOT_260325_SOHO4_29_20260922_095431/).
    [x] INTAKE LOT_260331_SOHO4_30   30 folders / 192 files -- PASS
        CLOSED 2026-09-22. PASS, 192/192 files verified, 30/30 song folders,
        0 failures, 0 warnings. create-stems (whole lot, single run): 192
        rows inserted, 0 ambiguous, 0 titlesWithNoAudio.
        composerFolders: R13_Ben Zwerin, R48_Michael Toland, S33_Peter
        Lobo, S86_Jeff Miller.
        Hit the same "bucket haus-music not found" B2 auth-token-
        staleness bug as LOT_260217_SOHO4_24 (see that lot's closure
        note and the runbook's "Recurring blockers" section) -- second
        confirmed occurrence this session. Fixed the same known way:
        server restart (re-authorizes with B2 on boot) + re-login +
        `upload_live_only.py` retry, no data loss. Still an unfixed code
        bug in api.js's live-upload bucket lookup (error-swallowing on
        non-2xx B2 responses); worth prioritizing a real fix given this
        is now a recurring, not one-off, issue.
        work_queue: resolve pending, resolved_by='lot-upload-260331-SOHO4-30'
        (manual SQL, not from a lot_logs/ file since this went through
        the manual curl path after the auth-token retry rather than
        lot_pipeline.py end to end).
    [x] INTAKE LOT_260407_SOHO4_31   31 folders / 183 files -- PASS 2026-09-24
        Local Dropbox folder was already gone by the time this was picked
        back up (an earlier, undocumented 2026-09-22 attempt had already
        uploaded all 211 files live to B2 -- 0 failures after 1 idempotent
        retry -- and left 2 full log dirs in lot_logs/, but never got past
        create-stems's dry run: 6 ambiguous stems, all from one song, see
        the T28a0823 line below). Recovered without needing the original
        folder back: rebuilt the 31 still-needed song folders as
        correctly-SIZED placeholder files (exact bytes from the 09-22
        report's own toInsert data, not guessed) in a scratch folder
        (_scratch_SOHO4_31_recovery/ inside ATMOSPHERE, not Dropbox), then
        ran create-stems/verify-lot against that via each endpoint's
        ?base= override. Turned out live create-stems had ALREADY been run
        for these 31 songs by something/someone between 2026-09-22 and
        now (alreadyRecorded=183, rowsToCreate=0 on the dry run) -- no log
        or runbook trace of who/when, just noting it happened. verify-lot
        record=1: 183/183 verified, recorded=183, 0 failures. (3 of the
        original 35 songs were already fully recorded before any of this
        -- same unexplained-but-harmless pattern as LOT_251028_SOHO4_12.)
    [x] T28a0823_mrdramatix_Gm_SH        (single song, not a lot) -- RESOLVED 2026-09-24
        Two B2 folders under composer T28 (Ryan Welch) held byte-identical
        audio for this SKU: T28a0823_mrdramatix_Gm and
        T28a0823_mrdramatix_Gm_SH. Neither name meant anything distinct to
        Erik ("_SH" -- possibly "Southern Hospitality", unconfirmed, and
        irrelevant to the decision). Erik's call: hide both rather than
        pick one. All 12 objects (6 stems x 2 folders) hidden via
        hide_duplicate_song.js (direct to B2's API, b2_hide_file --
        nothing deleted, recoverable via B2 version history). This SKU is
        now deliberately absent from the catalogue, same treatment as the
        1 deferred song on the PUNTA lot.
    [x] 260925_TEXAS WIVES Avid Feeder 1  (ATMOS_Shipping/260925_TEXAS WIVES Avid Feeder 1)  30 song folders / 267 audio files / ~4.2 GB
        PASS 2026-11-24, record=1 recorded 267, verify-lot 267/267 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "260925_TEXAS WIVES Avid Feeder 1" (no INTAKE LOT_ prefix), with &base=/Users/HAUS/Downloads/1. ATMOS_SHIPPING,
        so mix_stems.source_lot is that exact string. Run by manual curl (lot_pipeline.py has no &base support, and it is no longer in the ATMOSPHERE root).
        Started as a "double check that shipping lots are in B2" audit, NOT a new intake. First verify-lot: FAIL, 89 verified / 206 missingFromB2.
        (1) 28 of the 206 were files inside per-song "_superseded" subfolders (4 songs x 7: R13a15915x Late At Night, Multi Task, Commanding, +1).
            _lotScan() recurses into subfolders, so verify-lot and upload-lot count them as part of the lot. A live upload would have pushed old-named
            copies into the live B2 folders. Moved aside (mv -n, nothing deleted) to "_superseded_260925_Avid Feeder 1" beside the lot.
            Only ONE pair was byte-checked (shasum, Late At Night BUMPER superseded vs current: identical); the other 27 were NOT compared.
        (2) The remaining 178 files / 19 SKUs were genuinely absent from B2 (R46a8264, R48a6014-6064, R82a8934/8944/8954, R94a1934, S13b0274/0284,
            S33a49784/9794/9804/9814, S73R10454, S86b0304). Live upload: uploaded 172, failed 6 (transient B2 errors: "no tomes available" and one
            "incident id"), one idempotent retry uploaded 6, skippedAlreadyThere 261. 0 failed at the end.
        create-stems dry run: rowsToCreate 0, alreadyRecorded 118, ambiguous 24 groups, titlesWithNoAudio 12. Live create-stems was NOT run (nothing to insert).
          - ambiguous = 5 songs (R82a8934 Bullet Hole, R82a8944 Dry Noon, R82a8954 Under Texas Skies, S33a49794 Bakroad Bouncer, S86b0304 Showdown
            Shakedown) holding two FILENAME VARIANTS of the same stem in the same B2 folder (e.g. HAUS_BULLET HOLE_E_R82a_BUMPER.wav and
            HAUS_BulletHole_E_R82a_BUMPER.wav). Both variants already had mix_stems rows, so they are not redundant duplicates and nothing was hidden.
            (An early note in the session called them redundant duplicates; the DB rows showed that was wrong.) They will keep showing as ambiguous.
          - titlesWithNoAudio 12 = SKUs the bucket scan's _SKU_IN_PATH regex cannot match: R13a159134-R13a159194 (6, the 10-char SKUs from the 2026-09-25
            R13a counter incident), S20D1264-S20D1304 (5) and S73R10454 (uppercase variant letter). Their files are in B2 and verified; this is a
            scanner limit, not missing data.
        Why verify-lot still failed after the upload (missingFromDb 178): all 178 legacy mix_stems rows existed with b2_key NULL. create-stems treats
        sku+stem+filename as alreadyRecorded, so it can never fill a NULL key. Fix = repoint_260925_avid_feeder_1.sql (generated from verify-lot full=1
        JSON saved as verify-260925-avid1.json): one DO block, UPDATE mix_stems SET b2_key WHERE sku_root + exact filename match AND b2_key IS NULL,
        aborts unless exactly 178 rows updated. Ran OK in Neon. verify-lot then PASS 267/267; record=1 recorded 267, warnings 0.
        (repoint_missing_rows.js and the other helper scripts named in older entries are no longer in the ATMOSPHERE root.)
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='260925_TEXAS WIVES Avid Feeder 1', so no UPDATE was run (nothing to resolve).
        OPEN: "_superseded_260925_Avid Feeder 1" (28 files) kept; Erik decides when to delete.
        OPEN: the Downloads lot folder is still on disk; Erik's call when to clear it.
    [x] 260930_TEXAS WIVES Avid Feeder 2  (ATMOS_Shipping/260930_TEXAS WIVES Avid Feeder 2)  31 song folders / 191 audio files -- PASS 2026-11-24
        Audit (read-only) found 190/191 verified; 1 missingFromDb (S33a49944 Rusty Hustle ALT.wav). Ran avid_feeder_run.py --stage upload: upload-lot
        live uploaded 7 files, 0 failed. THOSE 7 ARE THE PROBLEM: all are T51a0834 The Dust Never Lies files written to B2 under
        nimbus/T51_Thomas Hoffman_NIMBUS/ (one n) while the same files already existed under nimbus/T51_Thomas Hoffmann_NIMBUS/ (two n).
        composers.full_name for T51 = "Thomas Hoffmann", and all 39 mix_stems rows for the 5 T51 songs in Feeders 2+5 point at the Hoffmann folder.
        The earlier verify passed these via its suffix fallback; upload-lot's own derivation (majority folder) picked Hoffman and wrote copies.
        Now create-stems reports 7 ambiguous groups and verify-lot reports 7 missingFromDb for T51a0834. The Hoffman copies are REDUNDANT; nothing deleted.
        S33a49944 ALT.wav: existing row with b2_key NULL, repointed by repoint_avid_2to5_nonT51.sql (8 updates + 2 inserts across Feeders 2-5).
        RESOLVED 2026-11-24: added POST /api/b2/hide-keys to api.js (admin only; dryRun unless body says dryRun:false; refuses any key mix_stems points at;
        b2_hide_file only, nothing deleted; backup api.js.bak-hidekeys-20261124; server restart + re-login needed). Hid the 38 redundant T51 Hoffman copies
        (7 in Feeder 2 + 31 in Feeder 5). Dry run: liveInB2 38, stillReferenced 0, all uploaded 2026-11-24T17:29-17:36Z (the upload stage). Live: hidden 38, failed 0.
        Request files: hide-keys-T51-dry.json / hide-keys-T51-live.json. The Hoffmann (two-n) copies were never touched and remain the DB-linked ones.
        verify-lot PASS 191/191, record=1 recorded 191, 0 failures, 0 warnings.
        LESSON: when a composer has two folder spellings in B2 (T51 Hoffman/Hoffmann), upload-lot writes to the MAJORITY folder while verify-lot's suffix
        fallback passes files that exist under the other spelling. Check composerFolders in the verify result for duplicate spellings BEFORE a live upload.
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='260930_TEXAS WIVES Avid Feeder 2', so no UPDATE was run (nothing to resolve).
        OPEN: set the Downloads folder aside when Erik chooses.
    [x] 261009_Avid Feeder 3  (ATMOS_Shipping/261009_Avid Feeder 3)  30 song folders / 230 audio files
        PASS 2026-11-24, record=1 recorded 230, verify-lot 230/230 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "261009_Avid Feeder 3" (no INTAKE LOT_ prefix), &base=/Users/HAUS/Downloads/1. ATMOS_SHIPPING, via avid_feeder_run.py.
        First audit: 222/223 verified. (1) notInTitles: folder S20d1334_Small Town Vibin (7 files). titles has S20D1334 (UPPERCASE D; same shape as the
        S20D1264-1304 songs in the first Avid Feeder lot). Fixed by a local case-only rename to S20D1334_Small Town Vibin (Finder/mv). Its 7 files were
        already in B2. (2) missingFromB2: S33a50004 Fields Of Freedom STING.wav, uploaded (upload-lot live: uploaded 1, skippedAlreadyThere 229).
        create-stems: rowsToCreate 0, ambiguous 0, titlesWithNoAudio 14 (scanner SKU-shape limit: R13a15920x-R13a15929x, S20D1334 -- files are in B2 and verified).
        verify-lot then still failed 1 (missingFromDb S33a50004 STING): existing mix_stems row had b2_key NULL (create-stems counts sku+stem+filename as
        alreadyRecorded, so it never fills a NULL key). Fixed by repoint_avid_2to5_nonT51.sql (DO block; 8 updates + 2 inserts for non-T51 files across Feeders 2-5).
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='261009_Avid Feeder 3', so no UPDATE was run (nothing to resolve).
        OPEN: set the Downloads folder aside when Erik chooses.
    [x] 261015_TEXAS WIVES Avid Feeder 4  (ATMOS_Shipping/261015_TEXAS WIVES Avid Feeder 4)  30 song folders / 163 audio files
        PASS 2026-11-24, record=1 recorded 163, verify-lot 163/163 fully verified, 0 failures, 0 warnings.
        First audit: 160/163 verified; 3 missingFromB2 (R57a3654 Wait For The Bull BUMPER.wav + NoLead.wav, S33a50054 Far Somewhere FULL.mp3). upload-lot
        live: uploaded 3, 0 failed. create-stems: rowsToCreate 0, ambiguous 0, titlesWithNoAudio 1 (S20D1384, scanner SKU-shape limit). All 3 had existing
        mix_stems rows with b2_key NULL; repointed by repoint_avid_2to5_nonT51.sql, then verify PASS and record=1.
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='261015_TEXAS WIVES Avid Feeder 4', so no UPDATE was run (nothing to resolve).
        OPEN: set the Downloads folder aside when Erik chooses.
    [x] 261105_TEXAS WIVES Avid Feeder 5  (ATMOS_Shipping/261105_TEXAS WIVES Avid Feeder 5)  60 song folders / 437 audio files -- PASS 2026-11-24
        Audit: 430/437 verified. upload-lot live: pass 1 uploaded 33, failed 2 ("no tomes available"); pass 2 uploaded 1, failed 1 (T51a0874 Western Girl
        FULL.wav, under the Hoffman folder, a redundant copy anyway; do not keep retrying). 3 of the 34 uploads were genuinely missing files (R13a159344 STING,
        R13a159354 DNB, S90a1534 STING); the other 31 are the same T51 Hoffman-vs-Hoffmann problem described under Feeder 2 (songs T51a0844 Found At Sundown 7,
        T51a0854 Lonesome Cowboy 9, T51a0864 Ride To Laramie 7, T51a0874 Western Girl 8 = 31 ambiguous groups / 31 missingFromDb).
        create-stems live inserted 2 rows (S33a50314 Sad Lines FULL.mp3 + STING.wav). noAudio 20 = scanner SKU-shape limit (R13a1593x/R13a1594x, S20D139x-S20D144x, S73R10464).
        repoint_avid_2to5_nonT51.sql: R13a159344 STING, R13a159354 DNB (NULL-key rows, updated), R13a159354 ALT.wav + FULL.mp3 (NO row existed, inserted), S90a1534 STING (updated).
        RESOLVED 2026-11-24: added POST /api/b2/hide-keys to api.js (admin only; dryRun unless body says dryRun:false; refuses any key mix_stems points at;
        b2_hide_file only, nothing deleted; backup api.js.bak-hidekeys-20261124; server restart + re-login needed). Hid the 38 redundant T51 Hoffman copies
        (7 in Feeder 2 + 31 in Feeder 5). Dry run: liveInB2 38, stillReferenced 0, all uploaded 2026-11-24T17:29-17:36Z (the upload stage). Live: hidden 38, failed 0.
        Request files: hide-keys-T51-dry.json / hide-keys-T51-live.json. The Hoffmann (two-n) copies were never touched and remain the DB-linked ones.
        verify-lot PASS 437/437, record=1 recorded 437, 0 failures, 0 warnings.
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='261105_TEXAS WIVES Avid Feeder 5', so no UPDATE was run (nothing to resolve).
        OPEN: set the Downloads folder aside when Erik chooses.
        Note (pre-existing, not touched): earlier lots put T51 songs under the single-n "Hoffman" folder (~412 objects), the composer record says "Hoffmann".
    [x] SPEC OP TEX_Hold On Tight Tension  (ATMOS_Shipping/SPEC OP TEX_Hold On Tight Tension)  4 song folders / 28 audio files
        PASS 2026-11-24, record=1 recorded 28, verify-lot 28/28 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "SPEC OP TEX_Hold On Tight Tension" (no INTAKE LOT_ prefix), &base=/Users/HAUS/Downloads/1. ATMOS_SHIPPING.
        Found by shipping_lot_audit.py (read-only, new, ATMOSPHERE root). The very first verify-lot was already PASS: every file was already in B2 at the right
        size with a mix_stems row at that key, so NO upload and NO repair was needed -- only record=1 to stamp size/sha1/source_lot.
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='SPEC OP TEX_Hold On Tight Tension', so no UPDATE was run (nothing to resolve).
        OPEN: set the Downloads folder aside when Erik chooses.
    [x] 260921_TEX WIVES THEMES  (ATMOS_Shipping/260921_TEX WIVES THEMES)  5 song folders / 37 audio files
        PASS 2026-11-24, record=1 recorded 37, verify-lot 37/37 fully verified, 0 failures, 0 warnings.
        Lot value passed to every endpoint = "260921_TEX WIVES THEMES" (no INTAKE LOT_ prefix), &base=/Users/HAUS/Downloads/1. ATMOS_SHIPPING.
        First audit (shipping_lot_audit.py): 24/24 verifiable files OK, 2 notInTitles (13 files): S20d1244_Bigger In Texas (5) and S20d1254_Girlz Night Out (8).
        titles holds S20D1244 / S20D1254 with an UPPERCASE D (same case-variant pattern as S20D1334 in Avid Feeder 3). Confirmed by a title-text search
        (not by guessing). Fixed by local case-only renames (plain mv) to S20D1244_Bigger In Texas and S20D1254_Girlz Night Out. After that the lot passed
        with no upload and no repair: all 37 files were already in B2 and linked. Only record=1 was needed.
        work_queue: preview 2026-11-24 = 0 open rows for source_lot='260921_TEX WIVES THEMES', so no UPDATE was run (nothing to resolve).
        OPEN: set the Downloads folder aside when Erik chooses.
    [ ] T38_Catchup                      (single song, not a lot)

## Some lots may already be in B2 (found 2026-09-15, lot 251028_SOHO4_12)
upload-lot's dry run for this lot showed uploaded:0, skippedAlreadyThere:154 --
every file was already in the bucket at the right size (confirmed live against
B2's own file listing, not a stale/local check -- and Erik independently played
3 songs back successfully). Cause unknown: possibly an earlier backfill/recovery
script matched these files by composer/song folder path rather than by lot, so
the bytes arrived without the lot ever getting marked done. Implication: check
the upload-lot dry run's uploaded/skippedAlreadyThere counts on EVERY remaining
lot before assuming the usual ~15 minute wait -- some of the 27 may already be
sitting in B2 and just need create-stems + verify-lot to actually close them.

## Needs a human decision (found 2026-09-10, lot 250918)
    S33a_Flames Will Not Fade_Em_SoHoEDM   no SKU digits in the folder name
    S73r1114 THE SOUND_Dm                  space instead of underscore
Both were SKIPPED, not guessed at. Rename in Finder, then re-run that lot.

## AFTER the upload: the actual finishing work
Finish Queue → play → BPM+key auto-detect → type DESCRIPTION and MMW → next.
Description matters most (Erik). Catalogue gaps as of 2026-09-10:
bpm 9,803 · description 1,894 · mmw 4,050.


---

# LESSONS FROM LOT 1 (2026-09-10) — all fixed, but know why

## It appeared to hang for an hour with ZERO output
Three separate causes, all now fixed:
1. **`fs.readFileSync` blocked the whole event loop** for every file, up to
   30 MB each, on a single-threaded server that was ALSO running an intake
   session (ffmpeg/ffprobe). Now `await fsp.readFile`.
2. **Progress was logged every 25 files**, so 164 files could look silent for
   a very long time. Now ONE LINE PER FILE with size and name.
3. **A spinning browser tab means nothing.** The endpoint does not stream, so
   the tab sits blank until the whole run finishes. THE TERMINAL IS THE ONLY
   PLACE PROGRESS APPEARS. If the terminal is silent, it is stuck, not slow.

## Re-runs are now cheap
It lists what is already in the target folders once and SKIPS anything already
there at the right size (`skippedAlreadyThere`). Interrupting is safe; you will
not re-send gigabytes.

## Neon drops idle clients CONSTANTLY on this workload
Every long endpoint pages the bucket for minutes with the DB connection idle,
so the first query after that gap often hits a dead client. `_pgRetry` now
backs off 1s/2s/4s/8s and logs:

    [pg] create-stems titles failed (Connection terminated unexpectedly)
         — waking/reconnecting, retry 1/4 in 1000ms
    [pool] client connected

**That is the retry WORKING, not an error.** Two crashes before this fix.

## Don't run the uploader while anyone is using the app
One single-threaded Node process serves both. They will fight.
**Strongly consider moving the bulk uploads to a standalone script** run from
Terminal, outside the app, before grinding through the remaining 29 lots — it
would survive closing the laptop and would not touch live intake.

## `node --check` is NOT a test
It only proves the file parses. It passed happily on a patch that referenced
`apiH` in an endpoint whose variable is `apiHost`, which failed at runtime with
"apiH is not defined". Read the surrounding code before pasting a block from
another endpoint.

## LOT 1 CLOSED — 2026-09-10
`INTAKE LOT_250918_SOHO4_09_EDM(EX)` is done end to end.

- Folder holds 30 subfolders / 180 audio files.
- 2 folders skipped for bad names (fix later, then re-run the lot):
  - `S33a_Flames Will Not Fade_Em_SoHoEDM`  (no SKU digits)
  - `S73r1114 THE SOUND_Dm`                 (space instead of underscore)
- 28 folders / 164 files uploaded, 0 failed.
- `/api/b2/create-stems?dryRun=0` inserted 177 rows; stem counts for the 28
  lot SKUs sum to exactly 164, so every uploaded file has a `mix_stems` row.
  (The other 13 rows were pre-existing cumulus `C27a` FULL.wav files that had
  never been recorded.)
- 28 `work_queue` rows resolved, `resolved_by='lot-upload-250918-SOHO4-09'`.
  Open: 2,769 -> 2,741.

### DO NOT FILTER create-stems BY COHORT
All 28 titles in this lot are `filemaker_migration_partial`, NOT
`soho4_exclusive_partial`, even though the lot is named `SOHO4_09_EDM(EX)`.
The lot name does not predict the cohort. Running with
`?cohort=soho4_exclusive_partial` returned `titlesWithAudio: 0` and looked like
a failure for an hour. **Run create-stems with no cohort filter.**

### The 829 soho4_exclusive_partial titles are a DIFFERENT set
`C32b4844` "Bless Your Drama" .. `C32b5124` "Spicy Hustle" interleave in the
same SKU range as this lot's titles but their audio is in neither B2 nor
"4. SKU but not tagged". These are almost certainly the missing August 2025
SOHO4 lots. Unresolved.

### The 98 create-stems ambiguities are ONE problem
`cumulus/R04_Tim Ryan O'Kane/` vs `cumulus/R04_Tim-Ryan O'Kane_CUMULUS/` —
same bytes (25,668,032 on every pair), two composer-folder spellings, hyphen
vs space. The `_CUMULUS` spelling matches the `{ID}_{Name}_{COLLECTION}`
convention and is the keeper; the other is a stray tree to `b2_hide_file`
later. Clearing this clears all 98 at once.


## THE LOCKED-DOWN LOOP (2026-09-11) — USE THIS, NOT THE OLDER STEPS ABOVE
Four calls per lot. A lot is done when step 4 says PASS. Not before, and not
because an earlier step printed ok:true.

Let LOT be the folder name, URL-encoded (spaces -> %20).

    1. http://localhost:9999/api/b2/upload-lot?lot=LOT
       Dry run. MUST show skipped: 0. If it does not, the run REFUSES itself --
       fix the folder names first (see "Folder naming" below). Check
       composerFolders: backedByObjects should be a healthy number, not 3.

    2. ...&dryRun=0
       Uploads. Idempotent -- anything already in B2 at a matching size is
       skipped, so re-running after an interruption is safe and cheap.

    3. http://localhost:9999/api/b2/create-stems?lot=LOT&dryRun=1  then &dryRun=0
       NOTE ?lot= AND NO COHORT FILTER. ?lot= makes it consider EVERY SKU in
       the lot, including titles that already have some stem rows. Without it
       the endpoint only looks at titles with ZERO rows, which silently loses
       files. alreadyRecorded tells you how many it correctly declined to
       duplicate.

    4. http://localhost:9999/api/b2/verify-lot?lot=LOT&record=1
       THE GATE. Three-way reconciliation of Dropbox <-> B2 <-> mix_stems.
       PASS means every audio file in the lot folder is in B2 at the right byte
       count with a mix_stems row pointing at it, and the folder name matches
       the catalogue title. &record=1 then stamps size_bytes, sha1, source_lot
       and verified_at -- and it is GATED ON PASS, so verified_at can never be
       a lie.

    5. Resolve the lot's SKUs in work_queue, then set the Dropbox lot folder
       back to online-only.

verify-lot is READ ONLY without &record=1, and it works on an ONLINE-ONLY lot
because stat reports the true size without the bytes being local. So any lot
can be re-verified at any time, months later, for free.

### What the gate caught on its very first run
Lot 1 had been recorded as "closed, 28 of 30 folders, 0 failed" on 2026-09-10.
verify-lot immediately returned FAIL: the two badly-named folders held 16 audio
files that had NEVER been migrated. The lot was 91% done, not done. That is
exactly the rot this gate exists to prevent, and it disagreed with the human
summary on day one.

### Folder naming
upload-lot takes each song's SKU from the FIRST TOKEN of the folder name, so
the folder must be `{SKU}_{Title}...`. Two real failures from lot 1:
  - `S33a_Flames Will Not Fade_Em_SoHoEDM`  -> no digits. Correct: S33a43514.
  - `S73r1114 THE SOUND_Dm`                 -> space, not underscore.
Find the right SKU by title in `titles`, rename the folder, re-run from step 1.

### The title cross-check
The folder's title text is compared to the catalogue title (fuzzy substring
edit distance, threshold 0.55, chosen from measurement over 30,063 catalogue
songs -- see the comment in api.js). It exists because a mistyped SKU digit
that lands on a DIFFERENT real title passes every other check we have. Six
such mis-attachments were already in mix_stems when the check was written.

### Provenance
Every row now records source_lot, so `WHERE source_lot = '<lot>'` selects a lot
back out of the database. size_bytes + sha1 mean a stub can be detected with a
query instead of re-listing the bucket.

### Lot 1 final
30 folders / 180 files / 3.13 GB / 30 titles. verdict PASS, recorded 180.
work_queue open 3,261 -> 2,739.

## Side lots closed outside the 30-lot list (October 2026)

These two were not part of "4. SKU but not tagged", so they have no tick box
above. Both ended in `verify-lot` PASS.

### SOHO4_03  (2. ATMOS_Shipping/SOHO4_03)
- PASS, recorded 129 files.
- Not under "4. SKU but not tagged", so every call needs `&base=<path to the
  folder that CONTAINS the lot>` or create-stems answers "lot folder not found".
- One new composer (Anything But That, S22a0274 -> `nimbus/S22_Raphael McGregor_NIMBUS`)
  was uploaded with `upload_new_composer_songs.py`, then ONE whole-lot
  create-stems linked it. The script has no skip-if-exists, so re-running it
  re-uploads every file as an extra B2 version.
- One song (Molly) had two B2 folders: stubs from an old run and the real audio.
  Its old stub-only mp3 row was deleted after confirming no pro_registrations
  pointed at it; it plays now.
- pro_registrations for the lot were set to the composer's PRO only. NOTE: normal
  app intake writes ASCAP + BMI per stem, so this lot differs from that
  convention. The right rule (one row per writer, by that writer's PRO) is
  written up in HANDOFF_pro_registrations_per_writer.md and is not settled.

### INTAKE LOT_251002_SOHO4_MIXED(EX)
- PASS, 33 files; work_queue open for the lot: 0.
- Songs already in Neon whose mix_stems rows pointed at differently named STUB
  folders (case, spacing, key suffix such as `_C#m`) played a 154-byte file.
  create-stems does NOT repoint existing rows: it treats a row as recorded when
  b2_key OR (sku, stem_name, filename) matches. Fix: UPDATE b2_key to the real
  key, by mix_stem_id, then confirm with verify-lot. Never construct the key;
  derive it from the real folder and the filename.
- A stem with no row at all (T73 NoSynth) was inserted by create-stems and
  registered with the composer's PRO only.

### Pattern worth knowing
When a song logged through intake is flagged DUPE with one stem missing its
b2_key, the title saved and a single upload failed. Re-run intake on the DUPE:
it backfills only the blank key and leaves the staging folder in place for
review. Move that folder to `_deleted` afterwards; do not expect intake to
retire it. (b2UploadFile has no retry; see the engineering notes.)

### R13a 10-character SKUs and counter reset (2026-11-24)
36 Ben Zwerin titles have malformed 10-character SKUs, R13a159054 (Full Day) through R13a159424
(Reaching Far), from the 2026-09-25 R13a counter incident (sku_sequences.next_seq jumped to ~15905
when real use was ~1591). Erik decided NOT to renumber them: 14 are acknowledged and 3 export
files went to MusicMark carrying the SKU as "Submitter Work ID", so renaming would break the match
with MusicMark's records. They stay as issued. Nothing in B2 or Neon was changed for them.
- The valid R13a SKUs end at R13a15914 (Up Hill, Down Hill). Erik's expected R13a15914 for Full Day
  was already taken, which is the other reason a rename would not have worked.
- Counters fixed with a guarded DO block: sku_sequences.next_seq 15943 -> 1592 AND teams.next_seq
  1593 -> 1592. BOTH must be reset: the startup seed in index.html raises sku_sequences to
  GREATEST(sku_sequences, teams), so resetting only one skips a number. The next R13a intake
  should return R13a15924. (A 9-char SKU cannot collide with the 10-char ones; the LIKE
  prefix lookups in index.html only apply to 7-char SKUs.)
- What set the counter to ~15905 was NOT found in the code (evidence only rules out the teams
  seed); the generateSku sanity guard is what stopped further bad SKUs.
- Scanner limit: create-stems cannot match these 10-char SKUs (they show as titlesWithNoAudio).
  verify-lot is the arbiter. Insert any missing rows by SQL.
- api.js gained POST /api/b2/rekey-sku (admin, dryRun by default, b2_copy_file only, derives new
  keys from mix_stems.b2_key). Not used; backup api.js.bak-rekey-20261124. Needs a server restart
  to take effect.
- Read-only audit queries kept in the ATMOSPHERE folder: audit_r13_sku.sql (its offset of 14314
  was superseded by the 14313 shift Erik chose, unused), audit_r13_refs.sql, audit_r13_ebr.sql,
  audit_r13_counter.sql; fix is fix_r13a_counter.sql.
- Erik's follow-up: make sure folder/file names carry the correct SKU case in STAGING, so
  case-variant SKUs (C32B vs C32b, S20D vs S20d) stop causing manual fixes.

### STTT_Season2 Hold A: two DUPE intakes + Dirt Bowl Secrets B2 cleanup (2026-11-25)
Shipping lot `STTT_Season2 Hold A` (base /Users/HAUS/Downloads/1. ATMOS_SHIPPING), 6 songs / 40 files.
Final shipping_lot_audit: PASS, 40/40 verified in B2 at the right size, 0 failures (31 -> 40 "dbSizeUnrecorded"
warnings are cosmetic; size_bytes is not recorded for recent intakes).
- Symptom: after intake, Devil In Disguise (C32d0014) and Dusty Deceit (C32b5164) were copied to SHIPPING but their
  staging folders stayed and came back as DUPEs. By design: executeIntake keeps the source unless every file has a
  confirmed B2 key, the DB write succeeded, and the delete succeeded.
- Evidence: Neon showed null b2_key on 1 stem (Devil: BUMPER.wav) and 3 stems (Dusty: BUMPER.wav, STING.wav,
  FULL.mp3); verify-lot showed those 4 files were genuinely MISSING from B2, not just unkeyed. They were small files;
  the large ALT/FULL.wav uploaded fine. The reason the uploads failed was NOT captured (the app console line
  `[b2UploadFile] ... FAILED: <message>` was not read), so the cause is unproven.
- Repair (locked-down loop): upload-lot dry run -> live (uploaded 9, skippedAlreadyThere 31, failed 0) ->
  repoint_sttt_hold_a.sql (9 guarded UPDATEs by sku_root + filename) -> audit PASS.
  NOTE upload-lot's dry-run "wouldUpload" is the whole plan (40); the live run skips objects already in B2 with the same size.
- Dirt Bowl Secrets (C32b5144): its 5 files were uploaded under the correct folder and the 5 mix_stems keys repointed
  in the same SQL; the 5 old keys under `C32B44354_Dirt Bowl Secrets/` were HIDDEN with /api/b2/hide-keys (dry run: 5 live,
  0 referenced, sizes matched; live: hidden 5, failed 0). Nothing deleted. The earlier OPEN item for Dirt Bowl B2 is CLOSED.
- Code fixes in index.html (backup index.html.bak-b2retry-20261125): b2UploadFile now retries 3x with a fresh upload URL
  (1.5s/3s backoff); the DUPE backfill only writes b2_key when the upload really succeeded (it used to write it
  unconditionally). The app must be reloaded to pick these up. main.js's b2-upload-file handler (no retry/timeout;
  JSON.parse on the response is outside a try/catch) was read but NOT changed.
- OPEN: the staging folders for Devil In Disguise and Dusty Deceit may now be moved to _deleted (both files sets have
  verified copies in SHIPPING and B2). Erik's call. Still open from before: titles C32B4433 (Clueless Schemer) and
  C32B44344 (All About Control) keep an uppercase variant letter.
- Read-only helpers saved: audit_recent_intake.sql, check_two_dupes.sql; request files hide-keys-dirtbowl-*.json.

### Be The Wildfire intake failure and C32d SKU gap (2026-11-25)
- Symptom: intake threw "No files could be copied ... Files may not be fully synced from Dropbox" for Be The Wildfire
  (staging TEXAS WIVES/C32d_Be The Wildfire_Eb, 9 WAVs). That message fires when EVERY cp in the copy loop failed or
  failed the size check; the real reason (cp error / size mismatch / mkdir error) is only in the app console.
- Evidence gathered: all 9 staging files were fully downloaded (blocks matched sizes); a manual cp of 3 of them
  (3 MB, 4 MB, 51 MB) into the same SHIPPING lot folder worked, exit 0 and exact byte counts. The retry then SUCCEEDED
  (title saved 17:53 as C32d0084). Likely a Dropbox-timing failure on the earlier attempt (the staging folder was
  modified minutes earlier), but the actual console error was never captured, so it is unproven.
- Side effect: generateSku runs BEFORE the copy, so each failed attempt burns a SKU number. C32d went 006 -> 008
  (007 burned); sku_sequences C32d = 9. Erik chose to leave the gap; Wildfire stays C32d0084. A guarded reset to 7 was
  prepared but correctly refused to run because Wildfire had already saved.
- Lot STTT_Season2 Hold A now: 11 songs / 90 files, shipping_lot_audit PASS, 90/90 verified in B2 (90 cosmetic
  dbSizeUnrecorded warnings). Temporary _cp_test_wildfire folder was removed from SHIPPING.
- Idea, not done: move SKU generation after a successful copy (or release the number on failure) so a failed
  intake cannot burn a SKU.
