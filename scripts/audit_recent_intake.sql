-- READ-ONLY. The 10 most recently created titles: how many stems, how many have no B2 key, which files.
SELECT t.sku_root, t.title, t.created_at,
  (SELECT count(*) FROM mix_stems m WHERE m.sku_root = t.sku_root) AS stems,
  (SELECT count(*) FROM mix_stems m WHERE m.sku_root = t.sku_root AND m.b2_key IS NULL) AS null_keys,
  (SELECT string_agg(m.filename, ' | ') FROM mix_stems m WHERE m.sku_root = t.sku_root AND m.b2_key IS NULL) AS files_without_key
FROM titles t
ORDER BY t.created_at DESC
LIMIT 10;
