#!/bin/sh
# Starts machine-monitor. Same arguments as `node bin/machine-monitor.mjs`:  ./monitor.sh [serve|init|check] [--config f] [--port n] [--lan] [--no-browser] [--demo]
exec node "$(dirname "$0")/bin/machine-monitor.mjs" "$@"
