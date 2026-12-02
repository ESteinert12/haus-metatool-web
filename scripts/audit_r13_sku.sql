-- READ-ONLY. One result set: affected R13a titles, the proposed correct SKU, collisions, stems, counter.
WITH bad AS (
  SELECT sku_root, title, composer_id, lot_id,
         'R13a' || lpad((substring(sku_root from 5 for 5)::int - 14314)::text, 4, '0') || right(sku_root, 1) AS proposed
  FROM titles
  WHERE sku_root ~ '^R13a[0-9]{6}$'
),
ok AS (
  SELECT sku_root, title, composer_id, lot_id, NULL::text AS proposed
  FROM titles
  WHERE sku_root ~ '^R13a[0-9]{5}$'
    AND substring(sku_root from 5 for 4)::int >= 1585
),
allr AS (
  SELECT 'BAD'::text AS kind, * FROM bad
  UNION ALL
  SELECT 'OK>=1585', * FROM ok
)
SELECT a.kind, a.sku_root, a.title, a.composer_id, a.lot_id, a.proposed,
       (SELECT count(*) FROM titles t WHERE t.sku_root = a.proposed) AS proposed_exists,
       (SELECT count(*) FROM mix_stems m WHERE m.sku_root = a.sku_root) AS stems,
       (SELECT count(m.b2_key) FROM mix_stems m WHERE m.sku_root = a.sku_root) AS stems_with_key,
       (SELECT min(m.b2_key) FROM mix_stems m WHERE m.sku_root = a.sku_root) AS sample_key
FROM allr a
UNION ALL
SELECT 'COUNTER', next_seq::text, NULL, composer_full_id, NULL, NULL, NULL, NULL, NULL, NULL
FROM sku_sequences WHERE composer_full_id ILIKE 'R13a'
ORDER BY 1, 2;
