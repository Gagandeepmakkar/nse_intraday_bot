#!/usr/bin/env bash
# Cron wrapper (SWING_ONLY): each scheduled IST slot runs the live swing pipeline —
# morning watchlist + swing_scan ticket + briefing, mid-day movers + swing_watch, and
# the post-close swing_audit. The retired intraday engine (bot/track/audit) is no longer
# run. Each script self-skips on weekends/holidays and only mails when there's something.
cd "$(dirname "$0")" || exit 1
LOG="cron.log"

{
  echo "===== $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
  source .venv/bin/activate
  HM="$((10#$(TZ=Asia/Kolkata date +%H%M)))"
  # Keep the log/pick server up so the extension can record every signal + outcome to
  # journal.jsonl. Started once (persists via nohup); re-checked each slot.
  if ! curl -s -o /dev/null --max-time 2 http://127.0.0.1:8787/picks; then
    nohup python serve_picks.py >> serve.log 2>&1 &
    sleep 1
  fi
  # Headless Upstox trading-token refresh — first slot at/after 08:45 each day (tokens die at
  # 03:30, so one made after that lasts the whole session). Runs once/day via a date sentinel,
  # so a late laptop wake still gets a token. Needs UPSTOX_MOBILE/PIN/TOTP_SECRET in .env.
  TODAY="$(TZ=Asia/Kolkata date +%Y-%m-%d)"
  if [ "$HM" -ge 845 ] && [ "$(cat .token_done 2>/dev/null)" != "$TODAY" ]; then
    python upstox_autologin.py && echo "$TODAY" > .token_done || echo "upstox_autologin failed"
  fi
  # Crypto is 24/7 — check BTC/ETH Donchian trend every slot; alert only on trend change.
  python crypto_monitor.py --ntfy --email || echo "crypto_monitor exited non-zero"
  # Pre-open WATCHLIST (morning, ~09:10): top hot stocks with pre-open gaps.
  if [ "$HM" -ge 908 ] && [ "$HM" -lt 912 ]; then
    python watchlist.py --morning --ntfy --email || echo "watchlist morning failed"
  fi
  # SWING scan (the one brain): ranks the Nifty 500 and mails the best BUY/SELL setups,
  # or an honest SIT-OUT. WIDE window [908,1515) so a LATE laptop wake (e.g. first slot
  # at 09:47) still runs it — swing_scan is idempotent (_already_ran_today skips once
  # today's plan is written), so the first run of the day emails and later runs no-op.
  if [ "$HM" -ge 908 ] && [ "$HM" -lt 1515 ]; then
    python swing_scan.py --ntfy --email || echo "swing_scan failed"
  fi
  # Pre-market briefing (~09:12): deep read on your BRIEF_SYMBOLS.
  if [ "$HM" -ge 912 ] && [ "$HM" -lt 930 ]; then
    python briefing.py --ntfy --email || echo "briefing.py exited non-zero"
  fi
  # Autonomous auto-BUY (armed only by AUTO_TRADE=1). After the open, buys the day's momentum
  # calls within the hard ₹cap + live funds, notifies on each, records them. Idempotent, so
  # running every slot is safe. SELL stays manual (user gets stop/target alerts from swing_watch).
  if [ "$HM" -ge 916 ] && [ "$HM" -le 1500 ]; then
    python auto_trade.py || echo "auto_trade.py exited non-zero"
  fi
  # Evening WATCHLIST (~18:00): tomorrow's candidates from today's catalysts + movers.
  if [ "$HM" -ge 1800 ] && [ "$HM" -lt 1830 ]; then
    python watchlist.py --evening --ntfy --email || echo "watchlist evening failed"
  fi
  # During market hours: scan the WHOLE market for the day's top movers and push the
  # shortlist to phone — so you know which stocks to open in the extension.
  if [ "$HM" -ge 930 ] && [ "$HM" -le 1515 ]; then
    python movers.py --ntfy --email || echo "movers.py exited non-zero"
    # Hands-free trigger-watch: alert when a morning swing setup hits its buy zone,
    # target, or stop — so you don't have to stare at charts.
    python swing_watch.py --ntfy || echo "swing_watch.py exited non-zero"
  fi
  # After market close: self-audit the recorded signals/outcomes and send the report.
  if [ "$HM" -ge 1535 ] && [ "$HM" -lt 1600 ]; then
    # Final trigger sweep at close — the intraday slots stop at 14:30, so this catches
    # any buy-zone/T1/stop hit in the last hour (14:30-15:30).
    python swing_watch.py --ntfy || echo "swing_watch.py (close) exited non-zero"
    # Auto-grade every swing call against real prices (did it hit target/stop,
    # expected vs actual days) — the honesty layer for the swing engine.
    python swing_audit.py --ntfy --email || echo "swing_audit.py exited non-zero"
  fi
} >> "$LOG" 2>&1
