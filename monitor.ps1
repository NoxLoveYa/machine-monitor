# Starts machine-monitor. Same arguments as `node bin/machine-monitor.mjs`:  .\monitor.ps1 [serve|init|check] [--config f] [--port n] [--lan] [--no-browser] [--demo]
& node (Join-Path $PSScriptRoot 'bin\machine-monitor.mjs') @args
exit $LASTEXITCODE
