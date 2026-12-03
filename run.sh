#!/usr/bin/env bash
# One command to run the NSE SWING bot (the intraday engine is retired; SWING_ONLY).
# Market data is live from the free Upstox API.
#   ./run.sh auto    -> scheduler: auto-run the swing pipeline at the IST slots (skips holidays)
#   ./run.sh serve   -> localhost publisher feeding the browser extension (port 8787)
#   ./run.sh swing   -> run today's swing scan + ticket once now (add --email --ntfy to send)
#   ./run.sh audit   -> grade every swing call against real prices
# First run auto-creates the virtual environment and installs dependencies.
set -e
cd "$(dirname "$0")"

if [ ! -d .venv ]; then
  echo "First run: creating virtual environment..."
  python3 -m venv .venv
fi
source .venv/bin/activate
if ! python -c "import pandas" 2>/dev/null; then
  echo "Installing dependencies..."
  pip install -q -r requirements.txt
fi

case "$1" in
  login) exec python upstox_login.py ;;
  auto)  exec python scheduler.py ;;
  serve) exec python serve_picks.py ;;
  swing) exec python swing_scan.py "${@:2}" ;;
  audit) exec python swing_audit.py "${@:2}" ;;
  *)     echo "usage: ./run.sh {auto|serve|swing|audit}"; exit 1 ;;
esac
