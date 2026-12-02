#!/usr/bin/env python3
"""Staged runner for the Texas Wives "Avid Feeder 2..5" shipping lots.

  python3 avid_feeder_run.py --stage upload   # upload-lot dry run, live upload (1 retry), create-stems DRY RUN
  python3 avid_feeder_run.py --stage stems    # create-stems LIVE, then verify-lot (no record)
  python3 avid_feeder_run.py --stage record   # verify-lot record=1 (the server only records a PASS)

Add  --only 3 5  to limit to Feeder 3 and 5.  Needs a valid login cookie.
A lot whose upload-lot dry run is blocked (bad folder / SKU not in titles) is
skipped with the reason printed; nothing is uploaded for it.
"""
import argparse, collections, json, os, re, subprocess, sys

BASE = "/Users/HAUS/Downloads/1. ATMOS_SHIPPING"
COOKIES = os.path.expanduser("~/atmosphere-cookies.txt")
ROOT = "http://localhost:9999/api/b2/"
OUT_DIR = os.path.dirname(os.path.abspath(__file__))


def call(endpoint, lot, **extra):
    cmd = ["curl", "-s", "-b", COOKIES, "-G", ROOT + endpoint,
           "--data-urlencode", "lot=" + lot, "--data-urlencode", "base=" + BASE]
    for k, v in extra.items():
        cmd += ["--data-urlencode", "%s=%s" % (k, v)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    try:
        return json.loads(r.stdout)
    except Exception:
        return {"ok": False, "error": "unparseable response: " + (r.stdout or r.stderr)[:300]}


def save(lot, tag, data):
    safe = re.sub(r"[^A-Za-z0-9]+", "_", lot).strip("_")
    p = os.path.join(OUT_DIR, "run-%s-%s.json" % (safe, tag))
    with open(p, "w") as fh:
        json.dump(data, fh)
    return p


def find_lots(only):
    lots = sorted(d for d in os.listdir(BASE)
                  if os.path.isdir(os.path.join(BASE, d)) and not d.startswith("_")
                  and re.search(r"Feeder[\s_-]*([2-5])\b", d))
    if only:
        lots = [d for d in lots if re.search(r"Feeder[\s_-]*(\d)\b", d).group(1) in only]
    return lots


def verify_summary(lot, **extra):
    d = call("verify-lot", lot, full="1", **extra)
    save(lot, "verify", d)
    if not d.get("ok"):
        print("  verify ERROR:", d.get("error", d))
        return d
    print("  verify:", d["verdict"], d["counts"])
    if d.get("recorded") is not None:
        print("  recorded:", d["recorded"])
    for k, v in d.get("problems", {}).items():
        if k == "dbSizeUnrecorded":
            continue
        print("   -", k, v["count"], dict(collections.Counter(x.get("sku_root") or x.get("folder") for x in v["sample"])))
    return d


def stage_upload(lot):
    dry = call("upload-lot", lot, dryRun="1")
    if not dry.get("ok"):
        print("  upload-lot dry run NOT ok -> SKIPPED. Reason:")
        print("  ", json.dumps(dry)[:1500])
        save(lot, "upload-dry-blocked", dry)
        return
    print("  dry run ok: wouldUpload=%s skipped=%s" % (dry.get("wouldUpload"), dry.get("skipped")))
    for attempt in (1, 2):
        live = call("upload-lot", lot, dryRun="0")
        if not live.get("ok"):
            print("  live upload ERROR:", json.dumps(live)[:600])
            return
        res = live.get("result", {})
        print("  live pass %d: %s" % (attempt, res))
        for f in live.get("failures", []):
            print("    failure:", f)
        if not res.get("failed"):
            break
    cs = call("create-stems", lot, dryRun="1")
    p = save(lot, "stems-dry", cs)
    if not cs.get("ok"):
        print("  create-stems dry ERROR:", json.dumps(cs)[:600])
        return
    print("  create-stems DRY:", cs.get("counts"))
    for key in ("ambiguousSample", "noAudioSample"):
        if cs.get(key):
            print("   ", key, json.dumps(cs[key])[:700])
    print("  saved:", p)


def stage_stems(lot):
    cs = call("create-stems", lot, dryRun="0")
    save(lot, "stems-live", cs)
    if not cs.get("ok"):
        print("  create-stems live ERROR:", json.dumps(cs)[:600])
        return
    print("  create-stems LIVE:", cs.get("counts"))
    verify_summary(lot)


def stage_record(lot):
    verify_summary(lot, record="1")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", required=True, choices=["upload", "stems", "record"])
    ap.add_argument("--only", nargs="*", default=[])
    a = ap.parse_args()
    lots = find_lots(a.only)
    print("Stage:", a.stage, "| lots:", len(lots))
    fn = {"upload": stage_upload, "stems": stage_stems, "record": stage_record}[a.stage]
    for lot in lots:
        print("\n" + "=" * 70 + "\n" + lot)
        fn(lot)


if __name__ == "__main__":
    main()
