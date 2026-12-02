-- READ-ONLY. Which of the 36 bad R13a SKUs already went out to MusicMark / were acknowledged / matched at a PRO.
SELECT b.sku_root, b.title,
  (SELECT count(*) FROM ebr_acknowledgments a WHERE a.sku_root = b.sku_root) AS acks,
  (SELECT string_agg(DISTINCT a.status, ',') FROM ebr_acknowledgments a WHERE a.sku_root = b.sku_root) AS ack_status,
  (SELECT string_agg(DISTINCT e.sequence_num::text || ':' || coalesce(e.file_name,''), ' | ')
     FROM ebr_export_log e
    WHERE b.sku_root = ANY(string_to_array(replace(e.sku_list, ' ', ''), ','))) AS exports,
  (SELECT string_agg(DISTINCT p.pro_name || '=' || p.match_status, ',')
     FROM pro_catalog_matches p WHERE p.sku_root = b.sku_root) AS pro
FROM titles b
WHERE b.sku_root ~ '^R13a[0-9]{6}$'
ORDER BY b.sku_root;
