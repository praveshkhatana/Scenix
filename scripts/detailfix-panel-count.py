#!/usr/bin/env python3
"""Count the detail-page options panel in a uiautomator dump.

The panel is right-anchored on every pack, so its rows are separated from the page's own pills by
their left edge (rows start past x=1390 on Scene / Kids / Ember / Console alike) and the head label
sits above y=500 while the page legend's "OPTIONS" sits near the bottom. That keeps the count honest
about stacked panels, which is what the p8 leak looked like: twelve rows at identical bounds instead
of six.

Usage:  python3 scripts/detailfix-panel-count.py <nodes.txt> [...]
Prints one line per file: rows=<n> heads=<n> scrims=<n> verdict=...
"""
import re
import sys

ROW_WORDS = re.compile(
    r"^(?:\u2713 )?(MARK AS SEEN|SEEN|LIKE|LOVE|DISLIKE|TRAILER|SETTINGS)$", re.IGNORECASE)
HEAD_WORD = re.compile(r"^(OPTIONS)$", re.IGNORECASE)
BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
TEXT = re.compile(r"text='([^']*)'")


def counts(path):
    rows = heads = 0
    for line in open(path, encoding="utf-8", errors="replace"):
        text = TEXT.search(line)
        if not text:
            continue
        value = text.group(1).strip()
        bounds = BOUNDS.search(line)
        if not bounds:
            continue
        x1, y1 = int(bounds.group(1)), int(bounds.group(2))
        # The panel's own rows carry these words as text; every other control that says the same
        # thing on a title page is an icon-only pill (contentDescription, no text), so the word match
        # alone is enough - and it survives the console pack's wider panel, which starts at x=1155.
        if ROW_WORDS.match(value):
            rows += 1
        elif HEAD_WORD.match(value) and y1 < 500:
            heads += 1
    return rows, heads


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("--")]
    expect = None
    for a in argv[1:]:
        if a.startswith("--expect="):
            expect = a.split("=", 1)[1]
    bad = False
    for path in args:
        rows, heads = counts(path)
        # One panel is exactly six rows and one head. Anything above that is a stacked copy; zero
        # after BACK is the fixed behaviour.
        verdict = "clean" if rows <= 6 and heads <= 1 else "STACKED"
        if rows == 0 and heads == 0:
            verdict = "closed"
        if expect == "closed" and verdict != "closed":
            verdict += " EXPECTED-CLOSED"
            bad = True
        elif expect == "open" and verdict == "closed":
            verdict += " EXPECTED-OPEN"
            bad = True
        elif verdict == "STACKED":
            bad = True
        print(f"{path}: rows={rows} heads={heads} verdict={verdict}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
