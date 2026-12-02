"""Morning SWING scan — ranks the universe through the ONE brain (swing.py) and
emails/pushes the best BUY/SELL setups with entry, stop and targets.

Single source of truth: every line here is a swing.score() verdict — identical to
what the extension panel will show for the same stock. No separate logic, no
divergence. On an extended market (nothing clean) it says SIT OUT, honestly, with
the regime context — it will not manufacture a trade.

Two-pass for speed: fast-score the whole universe (1 API call/stock), then re-score
only the top names with full detail (live price + option walls).

Run: python swing_scan.py            (print)
     python swing_scan.py --ntfy --email
"""
import os
import sys
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

try:
    from dotenv import load_dotenv
    load_dotenv()
except Exception:
    pass

import swing

TZ = ZoneInfo("Asia/Kolkata")


def _universe(limit=None):
    p = os.getenv("SYMBOLS_FILE", "symbols.txt")
    out = []
    with open(p, encoding="utf-8") as f:
        for line in f:
            s = line.strip().upper()
            if s and not s.startswith("#"):
                out.append(s)
    return out[:limit] if limit else out


def _material_filings():
    """{SYMBOL: blob} for stocks with a material NSE filing today (keyword-filtered, no AI
    yet — AI is spent only on the shortlisted names). Empty on any error."""
    out = {}
    try:
        import watchlist
        from datasource import NSESource
        for sym, rows in (NSESource().announcements(days=1) or {}).items():
            blob = " ".join((r.get("desc", "") + " " + r.get("text", "")) for r in rows)
            if watchlist.MATERIAL_KW.search(blob):
                out[sym] = blob
    except Exception:
        pass
    return out


def _catalyst_for(sym, blob):
    """AI-classified catalyst dict for swing.score() + display, or None."""
    try:
        import watchlist
        a = watchlist.ai_catalyst(sym, blob)
        if a and a.get("material"):
            tier = int(a.get("tier", 3)) if str(a.get("tier", 3)).isdigit() else 3
            return {"direction": str(a.get("direction", "")).lower(), "tier": tier,
                    "type": a.get("type", ""), "reason": a.get("reason", "")}
    except Exception:
        pass
    return None


def scan(limit=None, enrich_top=30):
    syms = _universe(limit)
    fast = []
    for s in syms:
        try:
            r = swing.score(s, fast=True)
        except Exception:
            continue
        if r.get("score") is not None:
            fast.append(r)
    fast.sort(key=lambda r: r.get("score", 0), reverse=True)
    # Fresh catalysts: one announcements pull; AI only on shortlisted names that filed.
    material = _material_filings()
    top = []
    for r in fast[:enrich_top]:
        sym = r["symbol"]
        cat = _catalyst_for(sym, material[sym]) if sym in material else None
        try:
            sc = swing.score(sym, catalyst=cat)
        except Exception:
            sc = r
        if cat:
            sc["catalyst"] = cat   # carry the reason into the mail/panel
        top.append(sc)
    top.sort(key=lambda r: r.get("score", 0), reverse=True)
    buys = [r for r in top if r.get("action") in ("BUY", "SELL")]
    watch = [r for r in top if r.get("action") == "WAIT"][:4]
    return {"scanned": len(fast), "regime": swing._nifty_ret()[1], "buys": buys, "watch": watch}


def _conviction(r):
    """Score-based conviction, boosted a tier when a fresh Tier-1 catalyst backs it.
    The slot action-list takes HIGH only — the quality bar the audit re-sets once it
    has a real closed sample."""
    sc = r.get("score", 0)
    cat = r.get("catalyst")
    return "HIGH" if (sc >= 75 or (cat and cat.get("tier") == 1 and sc >= 68)) else "GOOD" if sc >= 65 else "OK"


def _risk_rs():
    """Fixed rupee risk per trade = capital × risk%. Same convention as bot.py/risk.py."""
    cap = float(os.getenv("TRADING_CAPITAL_INR", "100000"))
    return cap * float(os.getenv("RISK_PER_TRADE_PCT", "0.5")) / 100


def _size(r):
    """Shares to buy = min(risk-based, capital-capped), so a stop-out loses ≈ _risk_rs()
    AND the money deployed never exceeds MAX_CAPITAL_PER_TRADE. Returns (qty, capital) or
    None (qty 0 — e.g. the stock is too pricey to fit even 1 share under the cap)."""
    lv = r.get("levels") or {}
    entry_px, stop = lv.get("trigger") or lv.get("entry"), lv.get("stop")
    if not entry_px or not stop or entry_px == stop:
        return None
    rps = abs(entry_px - stop)
    risk_qty = _risk_rs() / rps                              # loses _risk_rs() at the stop
    cap_qty = float(os.getenv("MAX_CAPITAL_PER_TRADE", "10000")) / entry_px  # ≤ per-trade cap
    qty = int(min(risk_qty, cap_qty))                        # risk-bounded AND capital-bounded
    return (qty, round(qty * entry_px)) if qty > 0 else None


def _book():
    """The user's REAL book = positions they OPTED INTO (my_positions.json) — what they
    actually hold, not every paper call. These occupy slots; a slot frees when they exit
    (tap 'exit') or a time-stop fires. Fast (no grading).
      opens    — all held positions, with days held vs expected eta
      timeouts — held positions stalled past their time budget: exit them to free a slot."""
    import json
    try:
        poss = json.load(open("my_positions.json")).get("positions", [])
    except Exception:
        poss = []
    today = datetime.now(TZ).date()
    mult = float(os.getenv("STALE_ETA_MULT", "2.5"))
    floor = int(os.getenv("MIN_STALE_DAYS", "7"))
    opens, timeouts = [], []
    for p in poss:
        try:
            days = (today - datetime.strptime(p["date"], "%Y-%m-%d").date()).days
        except Exception:
            days = 0
        eta = p.get("eta") or 0
        name = f"{p['symbol']} {p['side']}"
        opens.append({"name": name, "days": days, "eta": eta})
        if days >= max(round(eta * mult), floor):
            timeouts.append({"name": name, "days": days, "eta": eta, "R": 0.0})
    return opens, timeouts


def _line(r):
    """One decisive ticket line: what to buy, at what price NOW, stop, target, size."""
    lv = r.get("levels") or {}
    ev = r.get("evidence") or {}
    rs = ev.get("rel_strength_vs_nifty_pct")
    deliv = ev.get("delivery_pct")
    sect = ev.get("sector_trend")
    why = (f"trend {ev.get('trend','?')} · RS {rs:+.1f}% · RSI {ev.get('rsi','?')}" if rs is not None else "") \
        + (f" · deliv {deliv:.0f}%" if deliv is not None else "") + (f" · sector {sect}" if sect else "")
    trig = lv.get("trigger")
    entry_px = trig or lv.get("entry")
    at = f"@₹{lv.get('entry')} at OPEN" if not trig else f"order ₹{trig} (pullback — lower priority)"
    # Stop & targets are MATHEMATICALLY set by the analysis (ATR + real support/resistance),
    # shown with their % distance from entry so a ₹10 and a ₹5000 stock read the same.
    def pct(level):
        return f" ({(level - entry_px) / entry_px * 100:+.1f}%)" if (entry_px and level) else ""
    eta = lv.get("eta_days")
    etastr = f" · ~{eta}d" if eta else ""
    sc = r.get("score", 0)
    conv = _conviction(r)
    cat = r.get("catalyst")
    catline = f"\n   📣 {cat['type']} ({cat['direction']}) — {cat['reason']} [Tier {cat['tier']}]" if cat else ""
    if os.getenv("ONE_SHARE_MODE", "0") == "1":
        szs = f" · BUY 1 share (₹{entry_px:,.0f})" if entry_px else ""
    else:
        sz = _size(r)
        szs = f" · BUY {sz[0]} sh (₹{sz[1]:,} in · ₹{_risk_rs():,.0f} risk)" if sz \
            else " · ⚠️ too pricey for your per-trade cap — skip"
    ev = lv.get("ev")
    evs = f" · R:R {lv.get('rr')} (best-shot {ev})" if ev is not None else f" · R:R {lv.get('rr')}"
    return (f"{r['action']} {r['symbol']} {at} · SL ₹{lv.get('stop')}{pct(lv.get('stop'))} · "
            f"T1 ₹{lv.get('target1')}{pct(lv.get('target1'))} · T2 ₹{lv.get('target2')}{pct(lv.get('target2'))}"
            f"{evs}{etastr}{szs} · {conv} {sc}\n"
            f"   why: {why}{catline}")


def report(res):
    s = res.get("slots") or {}
    out = [f"# 🎯 TODAY'S TRADES — {datetime.now(TZ):%d %b %Y}  (enter at OPEN)",
           f"NIFTY regime: {res['regime']} · {res['scanned']} names scanned", ""]
    if s:
        out.append(f"**📊 Book: {s['open']}/{s['max']} slots open · {s['free']} free**")
        for o in s.get("opens", []):
            exp = f" vs ~{o['eta']}d exp" if o["eta"] else ""
            out.append(f"   • holding {o['name']} ({o['days']}d held{exp})")
        for t in s.get("timeouts", []):
            exp = f"~{t['eta']}d expected" if t["eta"] else "its budget"
            out.append(f"   ⚠️ EXIT {t['name']} — time-stop: stalled {t['days']}d ({exp}), "
                       f"{t['R']:+.2f}R. Frees a slot for a fresh call below.")
        out.append("")
    if res["buys"]:
        out.append(f"**▶ ENTER THESE AT THE OPEN ({len(res['buys'])} for your free slot(s)):**")
        for i, r in enumerate(res["buys"], 1):
            out.append(f"{i}. " + _line(r))
            out.append("")
    elif s and s.get("free", 0) == 0:
        out.append("**📦 Book full — no new call today.** A slot frees only when an open swing "
                   "hits T1/stop or gets time-stopped; then the next morning's best setup takes it. "
                   "Doing nothing is the correct move.")
    else:
        out.append("**No HIGH-conviction setup today — SIT OUT.** Slots are free but nothing "
                   "cleared the HIGH bar (market likely extended or choppy). Forcing a trade here is "
                   "how edges die. Closest names to watch for a pullback entry:")
        out.append("")
        for r in res["watch"]:
            lv = r.get("levels") or {}
            ev = r.get("evidence") or {}
            if lv.get("setup"):
                out.append(f"- {r['symbol']} (score {r['score']}, {ev.get('trend','?')}, RSI {ev.get('rsi','?')}) "
                           f"— {lv['setup']}, order ₹{lv.get('trigger') or lv.get('entry')}, T1 ₹{lv.get('target1')}, "
                           f"R:R {lv.get('rr')} — needs score ≥60")
            else:
                out.append(f"- {r['symbol']} (score {r['score']}, {ev.get('trend','?')}, RSI {ev.get('rsi','?')}) — no clean level yet")
    if s.get("candidates", 0) > len(res["buys"]):
        out.append("")
        out.append(f"_({s['candidates']} setups scored; showing only the top HIGH-conviction ones that fit "
                   "your free slots. The rest are hidden on purpose — focus, not a firehose.)_")
    out.append("")
    out.append("**📏 RULES (Phase-1 validation — real money, micro size):**")
    out.append(f"• Enter at the OPEN near the stated price · BUY the share count shown (₹{_risk_rs():,.0f} risk each)")
    out.append("• If it OPENS >1% away from the stated entry, SKIP it — the R:R has changed")
    out.append("• SL is mechanical — NEVER move it down, never average a loser")
    out.append("• 2 stop-outs in one day → STOP trading for the day")
    out.append("• Tap ✓ I'm in (extension) on each real fill so your book + P&L track it")
    out.append("• Goal = 20–30 real closed trades, then go/no-go. Not proven yet — size stays small.")
    out.append("")
    out.append("_One brain: identical to the extension panel's call. Swing/daily, momentum entry. "
               "Not a prediction — a framed setup with a stop. Honour the stop._")
    return "\n".join(out)


def push(text, res):
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    s = res.get("slots") or {}
    if res["buys"]:
        subj = "Swing: " + ", ".join(f"{r['action']} {r['symbol']}" for r in res["buys"][:4])
    elif s.get("timeouts"):
        subj = "Swing: EXIT " + ", ".join(t["name"] for t in s["timeouts"][:3])
    elif s.get("free", 1) == 0:
        subj = f"Swing: book full ({s['open']}/{s['max']}) — hold"
    else:
        subj = "Swing scan: no setup — sit out"
    if "--email" in flags:
        try:
            import bot
            bot.notify_email(subj, text)
            print("[emailed]", file=sys.stderr)
        except Exception as e:
            print(f"[email failed: {e}]", file=sys.stderr)
    if "--ntfy" in flags and os.getenv("NTFY_TOPIC", "").strip():
        try:
            # Build the push from the setup data so the ACTIONABLE numbers (order/stop/
            # target/R:R) reach the phone — the old text-filter dropped the indented
            # level lines, leaving only "SYMBOL — BUY" with no prices.
            if res["buys"]:
                rows = []
                for r in res["buys"]:
                    lv = r.get("levels") or {}
                    order = lv.get("trigger") or lv.get("entry")
                    rows.append(f"{r['symbol']} {r['side']} ({lv.get('setup','')}): "
                                f"order ₹{order} · SL ₹{lv.get('stop')} · T1 ₹{lv.get('target1')} · R:R {lv.get('rr')}")
                head = "\n".join(rows)
            else:
                s = res.get("slots") or {}
                if s.get("timeouts"):
                    head = "Time-stop EXIT: " + ", ".join(t["name"] for t in s["timeouts"])
                elif s.get("free", 1) == 0:
                    head = f"Book full ({s['open']}/{s['max']}) — hold, no new call today."
                else:
                    head = "No HIGH-conviction setup today — sit out."
            # HTTP headers must be latin-1; the subject has em-dashes/₹ (non-latin-1) that
            # crash the push — ASCII-clean the Title (body stays utf-8).
            title = subj.replace("—", "-").encode("ascii", "ignore").decode() or "Swing"
            urllib.request.urlopen(urllib.request.Request(
                "https://ntfy.sh/" + os.getenv("NTFY_TOPIC").strip(), data=head.encode("utf-8"),
                headers={"Title": title, "Tags": "chart_with_upwards_trend"}), timeout=10)
            print("[pushed]", file=sys.stderr)
        except Exception as e:
            print(f"[ntfy failed: {e}]", file=sys.stderr)


def _persist(res):
    """Write the day's setups to swing_watch.json so swing_watch.py can track live
    triggers/stops/targets. BUY/SELL = active positions to manage; WAIT = watch names
    whose buy_zone (nearest support/resistance) we alert on when price reaches it."""
    import json
    setups = []
    for r in res["buys"]:
        lv = r.get("levels") or {}
        trig = lv.get("trigger")  # conditional (pullback/breakout) -> wait for the level
        setups.append({"symbol": r["symbol"], "side": r["side"], "entry": lv.get("entry"),
                       "stop": lv.get("stop"), "t1": lv.get("target1"), "t2": lv.get("target2"),
                       "buy_zone": trig, "setup": lv.get("setup"),
                       "status": "watch" if trig else "active"})
    try:
        with open("swing_watch.json.tmp", "w") as f:
            json.dump({"date": datetime.now(TZ).strftime("%Y-%m-%d"), "setups": setups}, f)
        os.replace("swing_watch.json.tmp", "swing_watch.json")  # atomic
    except Exception:
        pass
    # Append the actionable BUY/SELL calls to the append-only ledger so swing_audit.py
    # can grade them automatically against real price action later. Dedup per day.
    today = datetime.now(TZ).strftime("%Y-%m-%d")
    try:
        seen = set()
        if os.path.exists("swing_ledger.jsonl"):
            for line in open("swing_ledger.jsonl"):
                try:
                    e = json.loads(line)
                    seen.add((e["date"], e["symbol"], e["side"]))
                except Exception:
                    pass
        with open("swing_ledger.jsonl", "a") as f:
            for r in res["buys"]:
                lv = r.get("levels") or {}
                if (today, r["symbol"], r["side"]) in seen:
                    continue
                f.write(json.dumps({"date": today, "symbol": r["symbol"], "side": r["side"],
                                    "entry": lv.get("entry"), "trigger": lv.get("trigger"),
                                    "stop": lv.get("stop"), "t1": lv.get("target1"),
                                    "t2": lv.get("target2"), "setup": lv.get("setup"),
                                    "eta": lv.get("eta_days"),
                                    "scan_px": r.get("price")}) + "\n")   # price when issued — for the pullback-vs-momentum shadow study
    except Exception:
        pass


def _trading_day_ok():
    """True if today is an NSE trading day — so weekend/holiday cron runs don't append
    phantom (and double-counted) calls to the ledger. Uses NSE market-state; falls back
    to a weekday check if NSE is unreachable."""
    try:
        from datasource import NSESource
        st = NSESource().market_state().lower()
        if "close" in st:
            return False
        if st:  # 'open' / 'pre-open'
            return True
    except Exception:
        pass
    return datetime.now(TZ).weekday() < 5


def _already_ran_today():
    """True if today's scan already produced the plan — so a wide morning window that
    overlaps two scheduler slots runs the scan (and emails) only ONCE per day."""
    import json
    try:
        d = json.load(open("swing_watch.json"))
        return d.get("date") == datetime.now(TZ).strftime("%Y-%m-%d")
    except Exception:
        return False


def main():
    limit = None
    force = "--force" in sys.argv
    for a in sys.argv[1:]:
        if a.startswith("--limit="):
            limit = int(a.split("=", 1)[1])
    if not force and _trading_day_ok() and _already_ran_today():
        print("swing_scan already ran today — skipping (use --force to re-run).")
        return
    res = scan(limit=limit)
    # Capital-aware slots: issue NEW HIGH-conviction calls only into FREE slots, so a
    # multi-day book never grows past MAX_OPEN_SWINGS. res["buys"] becomes the action list
    # (what you fund + what the ledger grades); the fuller ranked set is just context.
    max_open = int(os.getenv("MAX_OPEN_SWINGS", "4"))
    opens, timeouts = _book()
    free = max(0, max_open - len(opens))
    full = res["buys"]
    high = [r for r in full if _conviction(r) == "HIGH"]
    # Rank by "best shot to win" = expected R:R (R:R x fill-chance from swing.py), so an
    # enter-now momentum call outranks a pullback unless the pullback's R:R clearly makes up
    # for its lower fill odds. Ties broken by conviction score.
    high.sort(key=lambda r: (-((r.get("levels") or {}).get("ev") or 0), -(r.get("score") or 0)))
    res["buys"] = high[:free]
    res["slots"] = {"max": max_open, "open": len(opens), "free": free,
                    "opens": opens, "timeouts": timeouts, "candidates": len(full)}
    text = report(res)
    print(text)
    if _trading_day_ok():
        _persist(res)
    else:
        print("(not a trading day — ledger/watch not updated)", file=sys.stderr)
    push(text, res)


if __name__ == "__main__":
    main()
