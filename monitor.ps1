# The command line. Same arguments as `node bin/machine-monitor.mjs`:  .\monitor.ps1 [init|check|add|list|...] [--config f]
& node (Join-Path $PSScriptRoot 'bin\machine-monitor.mjs') @args
exit $LASTEXITCODE
