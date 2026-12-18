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