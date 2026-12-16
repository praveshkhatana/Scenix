#!/bin/bash
# Launch the hub. Logging belongs to core/logpipe.js now (it opens hub.log itself and rotates at
# SCENIX_LOG_MAX_MB, default 256), so this redirect goes to /dev/null: keeping the old `>> hub.log`
# here would append every line twice - once through the pipe, once through the shell.
cd /home/nagraj/scenix/hub || exit 1
exec env SEGCACHE_STORE_MAX_MB=4096 PLAY_DEBUG=1 MATURITY_DEBUG=1 node index.js >/dev/null 2>&1