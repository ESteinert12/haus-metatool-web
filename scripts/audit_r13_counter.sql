-- READ-ONLY. The two counters for R13a, plus any composer whose teams.next_seq is AHEAD of sku_sequences.
SELECT 'R13a' AS kind, t.composer_full_id AS a, t.team_id::text AS b, t.next_seq::text AS teams_next_seq, s.next_seq::text AS sku_sequences_next_seq
FROM teams t LEFT JOIN sku_sequences s ON s.composer_full_id = t.composer_full_id
WHERE t.composer_full_id ILIKE 'R13a'
UNION ALL
SELECT 'TEAMS_AHEAD', x.composer_full_id, x.team_id::text, x.tn::text, x.sn::text FROM (
  SELECT t.composer_full_id, t.team_id, t.next_seq AS tn, s.next_seq AS sn
  FROM teams t JOIN sku_sequences s ON s.composer_full_id = t.composer_full_id
  WHERE t.next_seq > s.next_seq ORDER BY t.next_seq - s.next_seq DESC LIMIT 40) x
ORDER BY 1, 2;
