-- READ-ONLY. For each non-T51 file verify-lot reports as missingFromDb (Avid Feeder 2-5),
-- show whether a mix_stems row already exists for that SKU + filename and what its b2_key is.
SELECT v.sku, v.fn, m.mix_stem_id, m.b2_key AS current_key, v.key AS verified_b2_key
FROM (VALUES
  ('S33a49944', 'HAUS_RustyHustle_Em_S33a_ALT.wav', 'nimbus/S33_Peter Lobo_NIMBUS/S33a49944_Rusty Hustle/HAUS_RustyHustle_Em_S33a_ALT.wav'),
  ('S33a50004', 'HAUS_FieldsOfFreedom_Fsharp_S33a_STING.wav', 'nimbus/S33_Peter Lobo_NIMBUS/S33a50004_Fields Of Freedom/HAUS_FieldsOfFreedom_Fsharp_S33a_STING.wav'),
  ('R57a3654', 'HAUS_WaitForTheBull_Em_R57a_BUMPER.wav', 'nimbus/R57_Kyle Querec_NIMBUS/R57a3654_Wait For The Bull/HAUS_WaitForTheBull_Em_R57a_BUMPER.wav'),
  ('R57a3654', 'HAUS_WaitForTheBull_Em_R57a_NoLead.wav', 'nimbus/R57_Kyle Querec_NIMBUS/R57a3654_Wait For The Bull/HAUS_WaitForTheBull_Em_R57a_NoLead.wav'),
  ('S33a50054', 'HAUS_FarSomewhere_Csharpm_S33a_FULL.mp3', 'nimbus/S33_Peter Lobo_NIMBUS/S33a50054_Far Somewhere/HAUS_FarSomewhere_Csharpm_S33a_FULL.mp3'),
  ('R13a159344', 'HAUS_AnyWhichWay_Dbm_R13a_STING.wav', 'nimbus/R13_Ben Zwerin_NIMBUS/R13a159344_Any Which Way/HAUS_AnyWhichWay_Dbm_R13a_STING.wav'),
  ('R13a159354', 'HAUS_GiddiUp_D_R13a_ALT.wav', 'nimbus/R13_Ben Zwerin_NIMBUS/R13a159354_Giddi Up/HAUS_GiddiUp_D_R13a_ALT.wav'),
  ('R13a159354', 'HAUS_GiddiUp_D_R13a_DNB.wav', 'nimbus/R13_Ben Zwerin_NIMBUS/R13a159354_Giddi Up/HAUS_GiddiUp_D_R13a_DNB.wav'),
  ('R13a159354', 'HAUS_GiddiUp_D_R13a_FULL.mp3', 'nimbus/R13_Ben Zwerin_NIMBUS/R13a159354_Giddi Up/HAUS_GiddiUp_D_R13a_FULL.mp3'),
  ('S90a1534', 'HAUS_MuddyBootsAndBling_Dm_S90a_STING.wav', 'nimbus/S90_Kevin Farrell_NIMBUS/S90a1534_Muddy Boots And Bling/HAUS_MuddyBootsAndBling_Dm_S90a_STING.wav')
) AS v(sku, fn, key)
LEFT JOIN mix_stems m ON m.sku_root = v.sku AND m.filename = v.fn
ORDER BY v.sku, v.fn;
