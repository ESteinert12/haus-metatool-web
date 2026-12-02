#!/usr/bin/env python3
"""READ-ONLY audit of the Texas Wives "Avid Feeder 2..5" shipping lots against B2.

For each matching lot folder in ATMOS_SHIPPING it counts audio files (total and
inside any _superseded subfolder), calls /api/b2/verify-lot (read only: no record=1),
prints a short summary, and saves the full JSON beside this script.
Changes nothing on disk, in B2, or in the database.
"""
import collections, json, os, re, subprocess, sys

BASE = "/Users/HAUS/Downloads/1. ATMOS_SHIPPING"
COOKIES = os.path.expanduser("~/atmosphere-cookies.txt")
API = "http://localhost:9999/api/b2/verify-lot"
AUDIO = re.compile(r"\.(wav|mp3|aif|aiff)$", re.I)
OUT_DIR = os.path.dirname(os.path.abspath(__file__))


def count_audio(lot_dir):
    total = superseded = 0
    for root, _dirs, files in os.walk(lot_dir):
        in_sup = "/_superseded" in (root + "/") and "/_superseded/" in (root + "/")
        for f in files:
            if AUDIO.search(f):
                total += 1
                if in_sup:
                    superseded += 1
    return total, superseded


def verify(lot):
    r = subprocess.run(
        ["curl", "-s", "-b", COOKIES, "-G", API,
         "--data-urlencode", "lot=" + lot,
         "--data-urlencode", "base=" + BASE,
         "--data-urlencode", "full=1"],
        capture_output=True, text=True)
    try:
        return json.loads(r.stdout)
    except Exception:
        return {"ok": False, "error": "could not parse response: " + (r.stdout or r.stderr)[:300]}


def main():
    if not os.path.isdir(BASE):
        sys.exit("shipping folder not found: " + BASE)
    lots = sorted(
        d for d in os.listdir(BASE)
        if os.path.isdir(os.path.join(BASE, d))
        and not d.startswith("_")
        and re.search(r"Feeder[\s_-]*([2-5])\b", d))
    print("Lots found:", len(lots))
    for d in lots:
        print("  ", d)
    for lot in lots:
        print("\n" + "=" * 70)
        print(lot)
        total, sup = count_audio(os.path.join(BASE, lot))
        print("audio files on disk: %d   (inside _superseded: %d)" % (total, sup))
        d = verify(lot)
        safe = re.sub(r"[^A-Za-z0-9]+", "_", lot).strip("_")
        path = os.path.join(OUT_DIR, "audit-%s.json" % safe)
        with open(path, "w") as fh:
            json.dump(d, fh)
        if not d.get("ok"):
            print("ERROR:", d.get("error", d))
            continue
        print("verdict:", d["verdict"], d["counts"])
        probs = d.get("problems", {})
        print("problems:", {k: v["count"] for k, v in probs.items()})
        for k, v in probs.items():
            if k == "dbSizeUnrecorded":
                continue
            per = collections.Counter(x.get("sku_root") or x.get("folder") for x in v["sample"])
            print("  %s by song: %s" % (k, dict(per)))
        print("saved:", path)


if __name__ == "__main__":
    main()
