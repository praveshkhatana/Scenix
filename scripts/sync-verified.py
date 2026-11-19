#!/usr/bin/env python3
# Fold live sweep receipts into the catalogue: every playtested title becomes
# "tested", and ones whose end-state screenshots actually show a running game
# become "verified" (green dot + VERIFIED shelf on the hub). Safe to re-run.
import json, os, subprocess, sys
from PIL import Image

DATA = os.path.join(os.path.dirname(__file__), "..", "hub", "data", "games")
RECEIPTS = "/tmp/sweep-results.jsonl"
SHOTS = "/tmp/sweep-shots"
REMOTE_DIR = "scenix/hub/data/games"

# The hub this script pushes receipts to is machine-specific and is never baked into the repo.
# All three must be set in the environment before a push will run; the catalogue merge itself
# still works without them, so a dry run needs no credentials.
HUB_USER = os.environ.get("HUB_USER", "")
HUB_HOST = os.environ.get("HUB_HOST", "")
HUB_KEY = os.path.expanduser(os.environ.get("HUB_KEY", ""))

def hub_target():
    if not (HUB_USER and HUB_HOST and HUB_KEY):
        sys.exit("usage: HUB_USER=<user> HUB_HOST=<host> HUB_KEY=<ssh key path> "
                 f"{os.path.basename(__file__)} — no hub identity is hardcoded; set all three")
    return f"{HUB_USER}@{HUB_HOST}"

def shot_stats(pid):
    """Brightness and colour of the final frame, on a small sample."""
    p = os.path.join(SHOTS, pid + "-b.png")
    if not os.path.exists(p):
        return None
    im = Image.open(p).convert("RGB").resize((96, 54))
    px = list(im.getdata())
    lum = [0.2 * r + 0.7 * g + 0.1 * b for (r, g, b) in px]
    mean = sum(lum) / len(lum)
    bright = sum(1 for v in lum if v > 40) / len(lum)
    color = sum(abs(r - g) + abs(g - b) for (r, g, b) in px) / len(px)
    return dict(mean=mean, bright=bright, color=color)

# A green dot is a promise to the household, so pixels alone never earn one: an id enters this
# list only after a human has looked at its end-frame screenshot. The metrics judge below only
# decides whether a previously granted keeper survives a re-run (hard-black / engine-refused).
EYE = os.path.join(os.path.dirname(__file__), "verified-by-eye.json")
def eye_ids():
    if not os.path.exists(EYE):
        return set()
    return set(json.load(open(EYE)))

def judge(rec):
    s = shot_stats(rec["id"])
    verdict, changing = rec.get("verdict", ""), bool(rec.get("changing", False))
    try:
        frames = int(rec.get("frames") or 0)
    except (TypeError, ValueError):
        frames = 0
    if s is None:
        return False, "no-shot"
    if s["bright"] < 0.06 or s["mean"] < 18:
        return False, "black-screen"
    alive = frames > 0 or changing
    # A flat, near-monochrome frame that never moves is a lander or an error page.
    if not alive and s["color"] < 14:
        return False, "static-flat"
    if verdict.startswith("loaderror") or verdict == "never-started":
        return False, verdict
    if s["color"] < 10 and verdict in ("carved+domnav", "no-canvas") and not changing:
        return False, "dull-static"
    return True, "live-frame" if s["color"] >= 10 else "live-static"

def main():
    latest = {}
    for line in open(RECEIPTS):
        try:
            r = json.loads(line)
            latest[r["id"]] = r
        except Exception:
            pass
    eye = eye_ids()
    by_src = {}
    for rec in latest.values():
        by_src.setdefault(rec.get("src", "curated.json"), []).append(rec)
    changed_files = []
    report = {"tested": 0, "verified_now": 0, "demoted": 0}
    for src, recs in by_src.items():
        path = os.path.join(DATA, src)
        if not os.path.exists(path):
            continue
        entries = json.load(open(path))
        touched = False
        for rec in recs:
            for e in entries:
                if e.get("id") != rec["id"]:
                    continue
                ok, why = judge(rec)
                if not e.get("tested"):
                    e["tested"] = True
                    touched = True
                # The dot is owned by the by-eye list; metrics only veto old keepers on hard evidence.
                hard = why in ("black-screen", "never-started") or why.startswith("loaderror")
                want = (e.get("id") in eye) or (bool(rec.get("wasVerified")) and not hard)
                if bool(e.get("verified")) != want:
                    e["verified"] = want
                    touched = True
                    report["verified_now" if want else "demoted"] += 1
                if ok:
                    report["tested"] += 1
                break
        if touched:
            json.dump(entries, open(path, "w"), indent=1, ensure_ascii=False)
            changed_files.append(src)
    print(f"{len(latest)} receipts -> updated {changed_files}; "
          f"verified now +{report['verified_now']}, demoted {report['demoted']}, passing {report['tested']}")
    for src in changed_files:
        target = hub_target()
        subprocess.run(["scp", "-i", HUB_KEY, "-o", "StrictHostKeyChecking=accept-new",
                        os.path.join(DATA, src), f"{target}:{REMOTE_DIR}/{src}"], check=True)
        print("pushed", src, "to prod hub")

if __name__ == "__main__":
    main()
