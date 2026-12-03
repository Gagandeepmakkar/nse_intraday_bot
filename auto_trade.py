"""Autonomous auto-BUY for the swing system — fires at the open, NO confirmation, with hard
guardrails. BUY only (momentum enter-now calls). SELL stays manual: the user gets a stop/target
alert (swing_watch) and sells in the app. Disarmed unless AUTO_TRADE=1 (the kill-switch).

Every one of these must pass or the trade is skipped — this is the safety net:
  • AUTO_TRADE=1                         • market hours only (09:15–15:00, no AMO)
  • today's plan only (swing_watch.json date == today)
  • only HIGH-conviction MOMENTUM calls  (status 'active', no pullback trigger)
  • sized by capital: up to (AUTO_TRADE_MAX_CAPITAL ÷ MAX_OPEN_SWINGS) per name
  • skip if price gapped >1% above the signal entry (R:R changed — don't chase)
  • cost ≤ remaining cap  AND  cost ≤ LIVE Upstox funds  (never spend money you don't have)
  • never exceed AUTO_TRADE_MAX_CAPITAL (₹) total, or MAX_OPEN_SWINGS positions
  • idempotent — never buys the same symbol twice (checks my_positions.json)
  • AUTO_TRADE_MAX_ORDERS cap per run (runaway guard)
Run by cron_run.sh just after the open. AUTO_TRADE_DRY=1 → decide + log, place NOTHING.
"""
import json
import os
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

from dotenv import load_dotenv

load_dotenv()
import swing
import oi
import broker

TZ = ZoneInfo("Asia/Kolkata")
WATCH, POS = "swing_watch.json", "my_positions.json"


def _notify(title, body):
    topic = os.getenv("NTFY_TOPIC", "").strip()
    if topic:
        try:
            t = title.replace("—", "-").encode("ascii", "ignore").decode() or "Auto-trade"
            urllib.request.urlopen(urllib.request.Request(
                "https://ntfy.sh/" + topic, data=body.encode("utf-8"),
                headers={"Title": t, "Tags": "moneybag", "Priority": "high"}), timeout=10)
        except Exception:
            pass
    try:
        import bot
        bot.notify_email(title, body)
    except Exception:
        pass


def _positions():
    try:
        return json.load(open(POS)).get("positions", [])
    except Exception:
        return []


def _add_position(p):
    poss = _positions() + [p]
    with open(POS + ".tmp", "w") as f:
        json.dump({"positions": poss}, f, default=str)
    os.replace(POS + ".tmp", POS)


def main():
    if os.getenv("AUTO_TRADE", "0") != "1":
        print("auto_trade: DISARMED (AUTO_TRADE != 1)")
        return
    dry = os.getenv("AUTO_TRADE_DRY", "0") == "1"
    now = datetime.now(TZ)
    hm = now.hour * 100 + now.minute
    if not dry and not (915 <= hm <= 1500):
        print(f"auto_trade: outside buy window (now {hm}) — no AMO")
        return
    today = now.strftime("%Y-%m-%d")
    try:
        plan = json.load(open(WATCH))
    except Exception:
        print("auto_trade: no swing_watch.json")
        return
    if plan.get("date") != today:
        print(f"auto_trade: plan stale ({plan.get('date')} != {today}) — skip")
        return

    cap = float(os.getenv("AUTO_TRADE_MAX_CAPITAL", "1500"))
    max_pos = int(os.getenv("MAX_OPEN_SWINGS", "2"))
    max_orders = int(os.getenv("AUTO_TRADE_MAX_ORDERS", "2"))
    held = _positions()
    held_keys = {(p.get("symbol"), p.get("side")) for p in held}
    funds = broker.available_funds()
    spent, bought = 0.0, 0
    cands = [s for s in plan.get("setups", []) if not s.get("buy_zone") and s.get("status") == "active"]
    print(f"auto_trade{' [DRY]' if dry else ''}: {len(cands)} momentum call(s) · funds ₹{funds:.0f} · "
          f"cap ₹{cap:.0f} · holding {len(held)}/{max_pos}")

    for s in cands:
        sym, side, entry = s["symbol"], s["side"], s.get("entry")
        if (sym, side) in held_keys:
            print(f"  skip {sym}: already held"); continue
        if len(held) + bought >= max_pos:
            print(f"  stop: at {max_pos}-position cap"); break
        if bought >= max_orders:
            print("  stop: max orders/run"); break
        ik = oi.instrument_key(sym)
        px = swing._ltp(ik) if ik else None
        if not px:
            print(f"  skip {sym}: no live price"); continue
        if entry and px > entry * 1.01:
            print(f"  skip {sym}: gapped (₹{px} > ₹{entry}×1.01)"); continue
        # Size by capital: aim for (cap ÷ max positions) per name to spread the book, but if the
        # share price is above that per-name slice, still take 1 share as long as it fits the
        # remaining wallet. Always bounded by remaining total cap AND live funds.
        remaining = min(cap - spent, funds)
        qty = int(min(cap / max_pos, remaining) / px)
        if qty < 1 and px <= remaining:
            qty = 1  # pricier than the per-name slice, but 1 share still fits the wallet
        if qty < 1:
            print(f"  skip {sym}: 1 share (₹{px:.0f}) > funds/cap left (₹{remaining:.0f})"); continue
        cost = qty * px
        if dry:
            oid = "DRY-RUN"
            print(f"  [DRY] would BUY {qty} {sym} @ ~₹{px:.1f} = ₹{cost:.0f} · SL {s.get('stop')} · T1 {s.get('t1')}")
        else:
            try:
                oid = broker.place_order(sym, qty, "BUY", order_type="MARKET", product="D")
            except Exception as e:
                print(f"  ✗ {sym} order FAILED: {str(e)[:160]}"); continue
        spent += cost; funds -= cost; bought += 1
        _add_position({"symbol": sym, "side": side, "entry": round(px, 2), "stop": s.get("stop"),
                       "t1": s.get("t1"), "t2": s.get("t2"), "setup": s.get("setup"),
                       "date": today, "qty": qty, "order_id": oid, "auto": True})
        slp = (s["stop"] - px) / px * 100 if s.get("stop") else 0
        t1p = (s["t1"] - px) / px * 100 if s.get("t1") else 0
        _notify(f"🟢 AUTO-BOUGHT {qty} {sym} @ ₹{px:.1f}",
                f"BUY {qty} {sym} @ ₹{px:.1f} = ₹{cost:.0f}\nSL ₹{s.get('stop')} ({slp:+.1f}%)\nT1 ₹{s.get('t1')} ({t1p:+.1f}%)\n"
                f"spent ₹{spent:.0f}/{cap:.0f} · funds left ₹{funds:.0f}\n"
                f"SELL MANUALLY at target/stop — you'll get an alert.")
        print(f"  ✓ BOUGHT {qty} {sym} @ ₹{px:.1f} = ₹{cost:.0f} (order {oid})")

    if bought == 0:
        print("auto_trade: nothing bought this run")


if __name__ == "__main__":
    main()
