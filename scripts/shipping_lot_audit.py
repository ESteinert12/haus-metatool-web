#!/usr/bin/env python3
"""READ-ONLY audit of shipping-folder lots against B2 (changes nothing anywhere).

  python3 shipping_lot_audit.py                      # default match: Themes|Spec ?Op
  python3 shipping_lot_audit.py --match "Feeder 6"   # any case-insensitive regex(es)

For each matching folder in ATMOS_SHIPPING: audio file count (total / inside any
_superseded subfolder), a verify-lot run (no record=1), a per-song summary of
failures, and a warning when one composer has two similar-looking folder
spellings in B2 (the T51 Hoffman/Hoffmann trap). Full JSON saved beside this script.
"""
import argparse, collections, json, os, re, subprocess, sys

BASE = "/Users/HAUS/Downloads/1. ATMOS_SHIPPING"
COOKIES = os.path.expanduser("~/atmosphere-cookies.txt")
API = "http://localhost:9999/api/b2/verify-lot"
AUDIO = re.compile(r"\.(wav|mp3|aif|aiff)$", re.I)
OUT_DIR = os.path.dirname(os.path.abspath(__file__))


def count_audio(lot_dir):
    total = sup = 0
    for root, _d, files in os.walk(lot_dir):
        in_sup = "/_superseded/" in (root + "/")
        for f in files:
            if AUDIO.search(f):
                total += 1
                sup += 1 if in_sup else 0
    return total, sup


def verify(lot):
    r = subprocess.run(
        ["curl", "-s", "-b", COOKIES, "-G", API, "--data-urlencode", "lot=" + lot,
         "--data-urlencode", "base=" + BASE, "--data-urlencode", "full=1"],
        capture_output=True, text=True)
    try:
        return json.loads(r.stdout)
    except Exception:
        return {"ok": False, "error": "unparseable response: " + (r.stdout or r.stderr)[:300]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--match", nargs="*", default=[r"Themes|Spec\s*Op"])
    a = ap.parse_args()
    pats = [re.compile(m, re.I) for m in a.match]
    lots = sorted(d for d in os.listdir(BASE)
                  if os.path.isdir(os.path.join(BASE, d)) and not d.startswith("_")
                  and any(p.search(d) for p in pats))
    print("Lots found:", len(lots))
    for d in lots:
        print("  ", d)
    for lot in lots:
        print("\n" + "=" * 70 + "\n" + lot)
        total, sup = count_audio(os.path.join(BASE, lot))
        print("audio files on disk: %d   (inside _superseded: %d)" % (total, sup))
        d = verify(lot)
        safe = re.sub(r"[^A-Za-z0-9]+", "_", lot).strip("_")
        path = os.path.join(OUT_DIR, "audit-%s.json" % safe)
        with open(path, "w") as fh:
            json.dump(d, fh)
        if not d.get("ok"):
            print("ERROR:", json.dumps(d)[:500])
            continue
        print("verdict:", d["verdict"], d["counts"])
        probs = d.get("problems", {})
        print("problems:", {k: v["count"] for k, v in probs.items()})
        for k, v in probs.items():
            if k == "dbSizeUnrecorded":
                continue
            per = collections.Counter(x.get("sku_root") or x.get("folder") for x in v["sample"])
            print("  %s by song: %s" % (k, dict(per)))
        groups = collections.defaultdict(set)
        for f in d.get("composerFolders", []):
            parts = f.split("/")
            if len(parts) == 2:
                groups[(parts[0], parts[1].split("_")[0])].add(f)
        for key, fs in groups.items():
            if len(fs) > 1:
                print("  WARNING two composer folders for %s/%s: %s" % (key[0], key[1], sorted(fs)))
        print("saved:", path)


if __name__ == "__main__":
    main()
