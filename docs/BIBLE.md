# SCENIX BIBLE (grug rules)

Grug keep this file. Short sentences. Only PROVEN things live here.
If grug not sure, grug writes a question mark "?" and does NOT pretend.
Never guess. Never write an assumption as a fact. Go look, then write.

Last updated: 2026-12-10. See docs/ARCHITECTURE.md for the long version.
See docs/FINDINGS.md for the running journal.

---

## WHO WE ARE
- Product name: Scenix. Old nick: Scenium.
- Talk to user in Hinglish (Hindi in Roman letters). Mix English tech words.
- Hard law: NO Chinese/Japanese/Korean glyphs anywhere. Not in code, not in comments, not in commits, not in filenames. Latin letters only.

## WHERE CODE LIVES
- Repo: D:\projects\Scenix-p81 . Branch: codex/release-p81 . Remote: github.com/praveshkhatana/Scenix .git
- Day job folder (cwd): D:\projects\Scenix . This is NOT the repo. Repo is Scenix-p81.
- Hub code inside repo: hub/ .
- TV app code inside repo: app/ (package com.scenix.tv).
- Web client inside repo: hub/web/ .

## THE BOX THAT RUNS IT ALL
- Live hub box: 192.168.0.24 , login user nagraj .
- Live hub path: ~/scenix/hub . Git branch there: console-games-theme . Folder is DIRTY (uncommitted edits).
- Hub listens on port 8788 (all interfaces).
- Health check: curl http://127.0.0.1:8788/healthz -> {"status":"ok","hub":"scenix-hub","version":"0.1.7","port":8788}
- Live hub version says 0.1.7 . Repo VERSION file says 0.1.7 . They agree. (verified)
- Box has no systemd for these. Everything starts from crontab @reboot.

## THE TORRENT ENGINE
- Engine binary: ~/torrserver/torrserver on .24 . Size 63,430,816 bytes, dated Oct 25 20:07.
- Engine = BitTorr (config key "BitTorr"). It is a TorrServer FORK, not stock TorrServer.
- Its web UI falsely brands itself "TorrServer MatriX". Do not trust the name. Trust the config.
- Engine port: 8090 . Data folder: ~/torrserver/db (config.db, settings.json).
- Start command (inside ~/torrserver/start.sh): exec ./torrserver --port 8090 --path db --logpath torrserver.log
- Engine log: ~/torrserver/torrserver.log . Stdout: ~/torrserver/stdout.log .
- Engine has NO watchdog. If it wedges, nothing restarts it. (known gap)

## HOW PLAYBACK WORKS (the road a video takes)
1. Client posts to hub: POST /app/v1/play . Body needs "identity".
2. identity looks like "imdb:tt38840418" or "local:something". (verified from tests + hub log)
3. Hub walks ranked sources. For a torrent it picks a magnet.
4. Hub hands magnet to the engine (BitTorr on 8090). Engine fetches peers, caches, streams bytes.
5. Hub returns a playable URL to the client. Client plays it.
6. If engine still fetching, hub answers 503 {"warming":true,"retryAfterMs":...}. Client presses again.

## THE ENGINE API PROBLEM (big open wound)
- Hub tries to detect the engine with gateway probeAt (hub/core/gateway.js around line 1058-1109).
- probeAt wants: GET / then POST /torrents (matrix) or GET /api/torrents (modern).
- On a FRESH BitTorr engine, probes show:
  - GET /            -> 200 (good)
  - GET /download/<hash> -> 200 but ZERO bytes (odd)
  - POST /torrents   -> 404
  - GET /status      -> 404
  - GET /added       -> 404
  - GET /api/torrents-> 404
- Because matrix and modern routes 404, probeAt says "not a torrent engine in either API". Hub gets confused. Torrents stick on warming.
- Engine UI JavaScript references "/api" (27 times) and "/play" (11 times). So real API is probably under /api or /play. NOT VERIFIED yet. GRUG MUST FIND OUT before assuming.

## THE WEDGE STORY (why everything froze)
- Old engine ran 25+ days (pid 1256). Its POST /torrents hung (curl timed out, no bytes).
- Hub saw a "hung engine" and marked it dead. Every title stuck loading.
- Fix done: killed old engine, relaunched with nohup. New pid 1277745. GET / now 200. Engine alive again.
- But the API-shape problem above STILL exists after restart. Restart cured the hang, NOT the 404 routes.

## HOW WE EDIT THE LIVE BOX (.24)
- Make small anchored edits. Save a backup first: cp -p file file.premerge.bak .
- Rollback = cp -p file.premerge.bak file .
- Do NOT touch box 192.168.0.220 (aka SWARA). Leave it alone.
- Code swaps (index.js, core files, web js) need a hub restart to take effect. Config-only changes do not.

## HOW WE BUILD
- Build happens in the CLOUD via GitHub Actions. Do NOT run local gradle (box is weak).
- JDK 17 at C:\tools\jdk-17.0.21.1+2 . Android SDK at C:\tools\android-sdk .
- Latest signed release: v0.2-p81-87 . versionCode 87 . signer CN=Scenium Release .
- Release assets order: [0]=app-full, [1]=app-lite, [2]=checksums . Updater grabs FULL (index 0).

## THE TELEVISION
- Sony TV: 192.168.0.45 port 5555 , authorized (adb). Model BRAVIA_VU1 . App package com.scenix.tv . versionCode 82 .
- adb key codes: RIGHT=22, CENTER=23, BACK=4 .
- Launch app: adb shell am start -n com.scenix.tv/.MainActivity

## SETTINGS (single source of truth)
- Settings file: hub data/settings.json (folder from env DATA_DIR, default hub/data).
- Rest: GET/PUT /app/v1/settings .
- Debrid is OFF by default: {"enabled":false,"provider":"","token":""} . Debrid costs money. User wants a FREE fast path instead.

## THEME LAW
- Three themes: Game (console), Scene (scene-asset), Dark .
- Default fallback: Game / theme-console.json / name "Console Scene" .

## HARDFEW RULES (do not break)
- Keep ScenixTube working. Keep Gallery (Immich) working. Keep CDN/HLS playback working.
- Put NO personal info and NO screenshots into the repo.
- Reuse the existing signing keystore. Do not make a new one.
- Approvals are OFF. Never ask to raise sandbox permissions. Just do the file work.
- Show evidence first. Say plainly when blocked. Do not fake progress.

## POWER SHELL TRAPS (pain learned the hard way)
- Single-quoted ssh commands: inner double-quotes get STRIPPED. Pipes "|" can break. Use -e flags for grep. Avoid bare ">" as first token.
- Inside double-quoted ssh commands, remote $vars get eaten by PowerShell. Escape them like `$HOME .
- Send JSON bodies as base64: encode local, then remote "echo <b64> | base64 -d > /tmp/x.json", then curl --data-binary @/tmp/x.json .
- The grep TOOL searches plain text. Hand it a regex, not flags.

---

## OPEN QUESTIONS (grug does NOT know these yet - do not guess)
- ? What are BitTorr's REAL working API routes (add, list, status, stream)? Must test /api/* and /play/* before trusting.
- ? Is profile id 1001 valid on the LIVE hub? (title-sweep.sh defaults to it; live test pending.)
- ? Does /app/v1/play now return a playable URL after the engine restart? (retry running)
- ? Why exactly is web Live TV broken?
- ? What breaks in standalone (offline) mode?
- ? What is the real full-length duration source for progressive/event streams?