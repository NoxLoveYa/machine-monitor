#!/bin/sh
# The command line. Same arguments as `node bin/machine-monitor.mjs`:  ./monitor.sh [init|check|add|list|...] [--config f]
exec node "$(dirname "$0")/bin/machine-monitor.mjs" "$@"
