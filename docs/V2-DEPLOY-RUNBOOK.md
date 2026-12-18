# V2 deploy runbook

Preview URL: http://192.168.0.24:8788/ui/v2/packages/shell-web/index.html
(box port policy: only 22 and 8788 reachable from the workstation LAN; the
local serve script port 8899 is firewall-dead externally and must never be
used for previews).

## Freeze protocol

While the visual rebuild runs, the preview URL stays frozen on the last
accepted snapshot. No deploy happens without a passing proof battery. The
user is told when the freeze lifts.

## Deploy steps (root only, in order)

1. Accept shell-v2 proof shots against docs/V2-DESIGN-BRIEF.md section 8
   (desktop 1440x900, phone 390x844 --touch, scrolled-bottom per screen).
2. Re-scp the whole packages tree: source is always
   D:\projects\Scenix-v2\packages, target is always
   /home/nagraj/scenix/hub/web/v2/packages. One source per scp call; create
   the target directory with ssh mkdir -p before the first copy.
3. Verify staleness away: SHA256 of one changed file compared local vs box
   (sha256sum both sides). Mismatch means stale copy: re-scp and re-verify
   before any claim.
4. Webshot the LIVE url (not the local worktree) at desktop and phone sizes;
   shots land in .ui-shots as r<NN>-v2-<screen>.png.
5. Lift the freeze and tell the user with the shots attached.

## Origin guard (wave 13 finding, decision recorded)

The hub's CSRF guard 403s POST /app/v1/play whenever the request Origin is not
the hub's own origin. Verified live 2026-12-18: no Origin -> 200; Origin
http://192.168.0.24:8788 -> 200; Origin http://127.0.0.1:8899 -> 403 with an
empty body. A browser always sends Origin on a cross-origin POST, so a shell
served from a different origin can never negotiate a copy.

Decision: production keeps the shell same-origin (the hub serves it under
/ui/v2/), which passes the guard natively. The hub origin guard is NOT
allowlisted open - it is a security boundary. Dev-server proofs that must talk
to a remote hub use scripts/hubproxy.mjs (test scaffolding: forwards to the
box, strips Origin, adds wildcard CORS); it is never deployed and never
referenced by shipped code. The player's refusal card names this truth when it
happens ("The hub refused this copy"), so a remote-address shell degrades
honestly instead of lying with the mock-miss note.

## Facts that keep biting

- Hub serves /ui/* from hub/web/*; static files go live instantly, no hub
  restart needed for web assets. Hub CORE js changes do need
  bash /tmp/restart-hub.sh (that script already waits for the old listener to
  leave and escalates to kill -9, so EADDRINUSE is handled).
- A scp that races an agent mid-edit ships a stale app.js and the shell dies
  on an async boot rejection with a black screen. Hence step 3 is mandatory,
  not optional.
- webshot.mjs runs from the worktree that owns it; the p81 copy is the fixed
  one until v2's copy is committed and proven.
- git push 403 "Permission ... denied to pegify[bot]": the system credential
  helper (GCM) can hold a freshly issued GitHub App token that shadows the
  gh CLI helper (praveshkhatana, gho_ with repo scope). Fix without touching
  gh: echo protocol=https + host=github.com into `git credential-manager
  erase`, then push again - the chain falls through to gh and succeeds.
  Verified 2026-12-18 (88f9c0c..859aada pushed after the erase).
- Hub-side resume rides ffmpeg -ss on the INPUT, so the element timeline is
  0-based relative to the resume offset while the media runs from the saved
  point. The offset rides in the remux URL's start= parameter (hub sets it
  only when it honoured positionMs); every clock, save and gate in the v2
  player must read media time = element time + that offset (wave 14.1).
  On non-seekable http seats the -ss discard means the first byte lands late,
  so a resumed copy can sit at readyState 0 for a while - the resume line and
  offset clock tell the truth during that window.