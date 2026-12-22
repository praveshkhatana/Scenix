# Dev launcher for the v2 shell parity work: real hub on 8790 plus the write-origin
# allowlist for the static shell on 8899. Kept as a file so every restart reproduces
# the exact environment instead of relying on how the calling shell passed it along.
$env:PORT = '8790'
$env:SCENIX_WRITE_ORIGINS = 'http://127.0.0.1:8899'
Set-Location $PSScriptRoot
node index.js