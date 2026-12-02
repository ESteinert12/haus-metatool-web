-- READ-ONLY. Run BEFORE and AFTER re-running intake on the two DUPEs.
SELECT t.sku_root, t.title, l.lot_name,
  (SELECT count(*) FROM mix_stems m WHERE m.sku_root = t.sku_root) AS stems,
  (SELECT count(*) FROM mix_stems m WHERE m.sku_root = t.sku_root AND m.b2_key IS NULL) AS null_keys
FROM titles t
LEFT JOIN lot_titles lt ON lt.sku_root = t.sku_root
LEFT JOIN lots l ON l.lot_id = lt.lot_id
WHERE t.sku_root IN ('C32d0014', 'C32b5164')
ORDER BY t.sku_root;
