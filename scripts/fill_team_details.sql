-- Fill teams.writer_detail / pub_detail for the 10 teams added since TM1521 (derived from team_writers).
-- Rule inferred from 10 existing filled teams (all reproduced exactly): entry % = split/2, doubled for ASCAP/SESAC;
-- publisher by writer PRO (ASCAP->HAUS Collection Musik, BMI->SDNYC Music, SESAC->SDBK Music, any other PRO->HAUS Collection Musik/ASCAP).
-- Each UPDATE only touches a team whose two fields are currently empty and must hit exactly 1 row.
DO $$
DECLARE n int;
BEGIN
  -- 2026-12-04: C32g (TM1532) was created with empty details; filled from team_writers (SOCAN 33 / APRA 33 / SOCAN 34).
  UPDATE teams SET writer_detail = 'Hugo McLaughlin, SOCAN, 16.5 | Bryn-Troy Evans, APRA, 16.5 | Celine Nicole Simard, SOCAN, 17', pub_detail = 'HAUS Collection Musik, ASCAP, 33 | HAUS Collection Musik, ASCAP, 33 | HAUS Collection Musik, ASCAP, 34'
   WHERE team_id = 'TM1532' AND composer_full_id = 'C32g'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1532 C32g: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Hugo McLaughlin, SOCAN, 16.5 | Bryn-Troy Evans, APRA, 16.5 | Natalie Charlotte Burne, APRA, 17', pub_detail = 'HAUS Collection Musik, ASCAP, 33 | HAUS Collection Musik, ASCAP, 33 | HAUS Collection Musik, ASCAP, 34'
   WHERE team_id = 'TM1531' AND composer_full_id = 'C32f'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1531 C32f: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Hugo McLaughlin, SOCAN, 16.5 | Bryn-Troy Evans, APRA, 16.5 | Prudenc Elizabeth Lang Illingworth, APRA, 17', pub_detail = 'HAUS Collection Musik, ASCAP, 33 | HAUS Collection Musik, ASCAP, 33 | HAUS Collection Musik, ASCAP, 34'
   WHERE team_id = 'TM1530' AND composer_full_id = 'C32e'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1530 C32e: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Hugo McLaughlin, SOCAN, 12.5 | Bryn-Troy Evans, APRA, 12.5 | Isabel Charlotte March, PRS, 12.5 | Joseph Alexander Jennings, PRS, 12.5', pub_detail = 'HAUS Collection Musik, ASCAP, 25 | HAUS Collection Musik, ASCAP, 25 | HAUS Collection Musik, ASCAP, 25 | HAUS Collection Musik, ASCAP, 25'
   WHERE team_id = 'TM1529' AND composer_full_id = 'C32d'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1529 C32d: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Stewart Hidalgo, BMI, 50', pub_detail = 'SDNYC Music, BMI, 50'
   WHERE team_id = 'TM1528' AND composer_full_id = 'T57a'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1528 T57a: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Mark Marshall, ASCAP, 50 | Ryan Loughlin, ASCAP, 50', pub_detail = 'HAUS Collection Musik, ASCAP, 50 | HAUS Collection Musik, ASCAP, 50'
   WHERE team_id = 'TM1527' AND composer_full_id = 'R63u'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1527 R63u: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Mark Marshall, ASCAP, 50 | Jada Valle, ASCAP, 50', pub_detail = 'HAUS Collection Musik, ASCAP, 50 | HAUS Collection Musik, ASCAP, 50'
   WHERE team_id = 'TM1526' AND composer_full_id = 'R63t'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1526 R63t: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Mark Marshall, ASCAP, 50 | Alexis VanTassel, BMI, 25', pub_detail = 'HAUS Collection Musik, ASCAP, 50 | SDNYC Music, BMI, 25'
   WHERE team_id = 'TM1525' AND composer_full_id = 'R63s'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1525 R63s: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Mark Marshall, ASCAP, 50 | Brennan Zaff, ASCAP, 50', pub_detail = 'HAUS Collection Musik, ASCAP, 50 | HAUS Collection Musik, ASCAP, 50'
   WHERE team_id = 'TM1524' AND composer_full_id = 'R63r'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1524 R63r: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Mark Marshall, ASCAP, 50 | Xiying Fan, ASCAP, 50', pub_detail = 'HAUS Collection Musik, ASCAP, 50 | HAUS Collection Musik, ASCAP, 50'
   WHERE team_id = 'TM1523' AND composer_full_id = 'R63q'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1523 R63q: updated % rows, expected 1', n; END IF;
  UPDATE teams SET writer_detail = 'Lilah Kosalka, ASCAP, 50 | Mark Marshall, ASCAP, 50', pub_detail = 'HAUS Collection Musik, ASCAP, 50 | HAUS Collection Musik, ASCAP, 50'
   WHERE team_id = 'TM1522' AND composer_full_id = 'R63p'
     AND (writer_detail IS NULL OR writer_detail = '') AND (pub_detail IS NULL OR pub_detail = '');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'TM1522 R63p: updated % rows, expected 1', n; END IF;
END $$;
