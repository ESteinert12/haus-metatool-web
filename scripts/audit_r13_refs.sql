-- READ-ONLY. One result set: where the 10-char R13a SKUs are referenced, alias history, B2 folders used.
WITH t(tbl, n) AS (
  SELECT 'cue_sheet_cues.matched_sku_root', count(*) FROM cue_sheet_cues WHERE matched_sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'delivery_tracks', count(*) FROM delivery_tracks WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'ebr_acknowledgments', count(*) FROM ebr_acknowledgments WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'ebr_export_log.sku_list', count(*) FROM ebr_export_log WHERE sku_list::text ~ 'R13a[0-9]{6}'
  UNION ALL SELECT 'licenses', count(*) FROM licenses WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'lot_titles', count(*) FROM lot_titles WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'lot_titles_backup_20260911', count(*) FROM lot_titles_backup_20260911 WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'mix_stems', count(*) FROM mix_stems WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'pitches', count(*) FROM pitches WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'playlist_tracks', count(*) FROM playlist_tracks WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'portal_playlist_tracks', count(*) FROM portal_playlist_tracks WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'pro_catalog_matches', count(*) FROM pro_catalog_matches WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'royalty_statement_lines.matched_sku_root', count(*) FROM royalty_statement_lines WHERE matched_sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'title_aliases.sku_root', count(*) FROM title_aliases WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'title_aliases.former_sku_root', count(*) FROM title_aliases WHERE former_sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'title_cowriters', count(*) FROM title_cowriters WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'title_moods', count(*) FROM title_moods WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'title_rmo', count(*) FROM title_rmo WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'titles', count(*) FROM titles WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'titles_stems', count(*) FROM titles_stems WHERE sku_root ~ '^R13a[0-9]{6}$'
  UNION ALL SELECT 'work_queue', count(*) FROM work_queue WHERE sku_root ~ '^R13a[0-9]{6}$'
)
SELECT 'REFS' AS section, tbl AS a, n::text AS b, NULL::text AS c FROM t
UNION ALL
SELECT 'ALIAS', sku_root, former_sku_root, NULL FROM title_aliases
 WHERE sku_root ~ '^R13a' OR former_sku_root ~ '^R13a'
UNION ALL
SELECT 'FOLDER', regexp_replace(b2_key, '/[^/]*$', ''), count(*)::text, min(sku_root)
  FROM mix_stems WHERE sku_root ~ '^R13a[0-9]{6}$' GROUP BY 2
UNION ALL
SELECT 'ORPHAN_STEMS', sku_root, count(*)::text, NULL FROM mix_stems
 WHERE sku_root ~ '^R13a[0-9]{6}$' AND sku_root NOT IN (SELECT sku_root FROM titles) GROUP BY sku_root
UNION ALL
SELECT 'GAP_KEYS', b2_key, sku_root, NULL FROM mix_stems
 WHERE b2_key LIKE '%/R13a159144\_%' OR b2_key LIKE '%/R13a159264\_%'
ORDER BY 1, 2;
