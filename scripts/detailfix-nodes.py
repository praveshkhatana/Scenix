#!/usr/bin/env python3
"""QA helper: pull the current uiautomator dump off the TV and print every labelled node.

Usage: detailfix-nodes.py [device] [remote-path]
Prints text / content-desc / class / bounds for every node, so focus stops and painted copy can be
compared before and after a change without eyeballing screenshots only.
"""
import re
import subprocess
import sys

dev = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DEV") or ""
path = sys.argv[2] if len(sys.argv) > 2 else "/sdcard/detailfix-nodes.xml"

subprocess.run(["adb", "-s", dev, "shell", "uiautomator", "dump", path],
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
raw = subprocess.run(["adb", "-s", dev, "shell", "cat", path],
                     capture_output=True, text=True).stdout


def attr(tag: str, name: str) -> str:
    m = re.search(name + r'="([^"]*)"', tag)
    return m.group(1) if m else ""


for tag in re.findall(r"<node [^>]*?/?>", raw):
    text = attr(tag, "text")
    desc = attr(tag, "content-desc")
    cls = attr(tag, "class").split(".")[-1]
    bounds = attr(tag, "bounds")
    flags = []
    if attr(tag, "focused") == "true":
        flags.append("FOCUSED")
    if attr(tag, "focusable") == "true":
        flags.append("STOP")
    if not (text or desc or flags):
        continue
    print("%-8s %-14s %-24s %s%s" % (
        " ".join(flags) or "-", cls, bounds,
        ("text=%r " % text) if text else "",
        ("desc=%r" % desc) if desc else "",
    ))
