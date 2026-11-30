"""Tiny localhost publisher — serve the bot's latest picks to the browser extension.

The extension (extension/) fetches http://127.0.0.1:8787/picks to auto-load the two
stocks the bot selected, then runs its own live algorithms on their charts. Reads the
most recent run from signals.db; no new dependencies (stdlib http.server).

Run: python serve_picks.py      (or ./run.sh serve)
"""
import json
import os
import sqlite3
from datetime import datetime, timezone
from urllib.parse import urlparse, parse_qs
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import analyze as analyzer
import oi as oimod
import swing as swingmod
import swing_audit as swingaudit

DB = "signals.db"
PORT = 8787
JOURNAL = "journal.jsonl"   # append-only record of every signal/outcome the extension emits
_NEWS_CACHE = {}            # { "SYMBOL|YYYY-MM-DD": {sentiment, caution, headlines} }


import time
_MOVERS_CACHE = {"t": 0.0, "data": None}
_SWINGBOOK_CACHE = {"t": 0.0, "data": None}


POSITIONS_FILE = "my_positions.json"
POS_CAPITAL = 10000  # ₹ deployed per position, for the P&L display


def _load_positions():
    try:
        with open(POSITIONS_FILE, encoding="utf-8") as f:
            return json.load(f).get("positions", [])
    except Exception:
        return []


def _save_positions(poss):
    with open(POSITIONS_FILE + ".tmp", "w", encoding="utf-8") as f:
        json.dump({"positions": poss}, f, default=str)
    os.replace(POSITIONS_FILE + ".tmp", POSITIONS_FILE)


def _pos_key(d):
    return (d.get("symbol"), d.get("side"), d.get("date"))


def add_position(d):
    """Record a call the user actually ENTERED (opted in). Dedup by symbol+side+date."""
    poss = [p for p in _load_positions() if _pos_key(p) != _pos_key(d)]
    poss.append(d)
    _save_positions(poss)
    return len(poss)


def remove_position(d):
    poss = [p for p in _load_positions() if _pos_key(p) != _pos_key(d)]
    _save_positions(poss)
    return len(poss)


def mybook():
    """The user's opted-in positions with live price, R, ₹ P&L (₹10k/position) and
    near-target/near-SL status. This is what they actually hold — tracked closely."""
    out, total = [], 0.0
    for p in _load_positions():
        sym, side = p.get("symbol"), p.get("side")
        entry, stop, t1 = p.get("entry"), p.get("stop"), p.get("t1")
        px = None
        try:
            ik = oimod.instrument_key(sym)
            if ik:
                px = swingmod._ltp(ik)   # LIVE Upstox LTP — the system's single source of truth
                if px is None:           # market closed / no tick -> last completed daily close
                    df = swingmod._daily(ik, days=30)
                    px = float(df["close"].iloc[-1]) if (df is not None and not df.empty) else None
        except Exception:
            px = None
        if px is None:
            px = entry
        long = side == "LONG"
        risk = abs(entry - stop) if (entry and stop) else 0
        R = round(((px - entry) / risk) if long else ((entry - px) / risk), 2) if risk else 0.0
        shares = POS_CAPITAL / entry if entry else 0
        pnl = round(shares * ((px - entry) if long else (entry - px)))
        total += pnl
        to_sl = round((px - stop) / px * 100 if long else (stop - px) / px * 100, 1) if (px and stop) else None
        to_t1 = round((t1 - px) / px * 100 if long else (px - t1) / px * 100, 1) if (px and t1) else None
        status = "near_target" if (to_t1 is not None and to_t1 <= 1.5) else \
                 "near_sl" if (to_sl is not None and to_sl <= 1.5) else "running"
        out.append({**p, "price": round(px, 2), "R": R, "pnl": pnl,
                    "to_sl": to_sl, "to_t1": to_t1, "status": status})
    out.sort(key=lambda x: (x["to_t1"] if x["to_t1"] is not None else 99))
    return {"positions": out, "total_pnl": round(total), "capital_each": POS_CAPITAL}


def swingbook_list():
    """The user's active swing positions (open book) with live proximity to stop/target.
    Grading the ledger is slow, so cache ~2 min — the panel polls, this won't re-grade each time."""
    now = time.time()
    if _SWINGBOOK_CACHE["data"] is not None and now - _SWINGBOOK_CACHE["t"] < 120:
        return _SWINGBOOK_CACHE["data"]
    try:
        book = swingaudit.open_book()
    except Exception:
        book = []
    _SWINGBOOK_CACHE["t"], _SWINGBOOK_CACHE["data"] = now, book
    return book


def movers_list():
    """Live top movers for the extension, cached ~3 min so we don't hammer NSE."""
    now = time.time()
    if _MOVERS_CACHE["data"] is not None and now - _MOVERS_CACHE["t"] < 180:
        return _MOVERS_CACHE["data"]
    try:
        import movers
        state, picks = movers.scan()
        data = {"state": state, "picks": picks}
    except Exception as e:
        data = {"state": "", "picks": [], "error": str(e)}
    _MOVERS_CACHE["t"] = now
    _MOVERS_CACHE["data"] = data
    return data


def write_status(obj):
    """Persist the extension's live heartbeat so we can diagnose it without the browser."""
    try:
        obj = dict(obj or {})
        obj["server_time"] = datetime.now(timezone.utc).isoformat()
        with open("vim_status.json", "w", encoding="utf-8") as f:
            json.dump(obj, f, indent=2)
    except Exception:
        pass


def news_verdict(symbol):
    """Per-symbol news read for the extension's confluence signal: Gemini (if a key is
    set) else keyword sentiment, plus an event-risk caution. Cached per symbol per day
    so we don't refetch on every signal. Deterministic-safe: never predicts price."""
    from datetime import date
    key = f"{symbol}|{date.today().isoformat()}"
    if key in _NEWS_CACHE:
        return _NEWS_CACHE[key]
    out = {"sentiment": "neutral", "caution": "none", "headlines": []}
    try:
        import briefing
        heads = briefing.fetch_news(symbol)
        out["headlines"] = heads[:5]
        ai = briefing.ai_news(symbol, heads)
        if ai:
            out["sentiment"], out["caution"] = ai[0], ai[1]
        else:
            out["sentiment"] = briefing.sentiment(heads)[0].split()[0]  # "bullish"/"bearish"/"mixed"
    except Exception as e:
        out["caution"] = f"(news unavailable: {e})"
    _NEWS_CACHE[key] = out
    return out


def append_log(events):
    """Append one or more event dicts as JSON lines, de-duplicated by (event,t,sym)."""
    if isinstance(events, dict):
        events = [events]
    seen = set()
    try:
        with open(JOURNAL, "r", encoding="utf-8") as f:
            for line in f:
                try:
                    e = json.loads(line)
                    seen.add((e.get("event"), e.get("t"), e.get("sym")))
                except Exception:
                    pass
    except FileNotFoundError:
        pass
    wrote = 0
    with open(JOURNAL, "a", encoding="utf-8") as f:
        for e in events:
            if not isinstance(e, dict):
                continue
            k = (e.get("event"), e.get("t"), e.get("sym"))
            if k in seen:
                continue
            seen.add(k)
            e.setdefault("logged_at", datetime.now(timezone.utc).isoformat())
            f.write(json.dumps(e) + "\n")
            wrote += 1
    return wrote


def latest_picks():
    con = sqlite3.connect(DB)
    try:
        row = con.execute("SELECT created_at FROM signals_v2 ORDER BY created_at DESC LIMIT 1").fetchone()
        if not row:
            return []
        rows = con.execute(
            "SELECT symbol,side,entry,stop,target1,target2,label,score "
            "FROM signals_v2 WHERE created_at=?", (row[0],)).fetchall()
    finally:
        con.close()
    return [{"symbol": s, "side": side, "entry": entry, "stop": stop, "target1": t1,
             "target2": t2, "label": label, "score": score}
            for s, side, entry, stop, t1, t2, label, score in rows]


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body=b""):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self):
        # Full CORS preflight: the extension POSTs /log and /status with a JSON
        # Content-Type, which triggers a real preflight that needs these headers.
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_POST(self):
        parsed = urlparse(self.path)
        if not (parsed.path.startswith("/log") or parsed.path.startswith("/status")
                or parsed.path.startswith("/position/")):
            self._send(404, b'{"error":"not found"}')
            return
        try:
            n = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(n) or b"{}")
            if parsed.path.startswith("/position/add"):
                self._send(200, json.dumps({"ok": True, "count": add_position(payload)}).encode())
                return
            if parsed.path.startswith("/position/remove"):
                self._send(200, json.dumps({"ok": True, "count": remove_position(payload)}).encode())
                return
            if parsed.path.startswith("/status"):
                write_status(payload)
                self._send(200, b'{"ok":true}')
                return
            events = payload.get("events", payload)
            wrote = append_log(events)
            self._send(200, json.dumps({"ok": True, "wrote": wrote}).encode())
        except Exception as e:
            self._send(400, json.dumps({"ok": False, "error": str(e)}).encode())

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/picks"):
            self._send(200, json.dumps(latest_picks()).encode())
        elif parsed.path.startswith("/movers"):
            self._send(200, json.dumps(movers_list()).encode())
        elif parsed.path.startswith("/swingbook"):
            # The user's ACTIVE swing positions (open book) with live near-target/near-SL
            # status — what the extension's "My Active Swings" panel shows.
            self._send(200, json.dumps({"book": swingbook_list()}).encode())
        elif parsed.path.startswith("/mybook"):
            # Only the calls the user OPTED INTO (actually entered), with ₹ P&L — their
            # real book, tracked closely.
            self._send(200, json.dumps(mybook()).encode())
        elif parsed.path.startswith("/watchlist"):
            try:
                with open("watchlist.json", encoding="utf-8") as f:
                    self._send(200, f.read().encode())
            except Exception:
                self._send(200, b'{"picks":[]}')
        elif parsed.path.startswith("/news"):
            q = parse_qs(parsed.query)
            sym = (q.get("symbol") or [""])[0].strip().upper()
            if not sym:
                self._send(400, b'{"error":"symbol required"}')
                return
            self._send(200, json.dumps(news_verdict(sym)).encode())
        elif parsed.path.startswith("/analyze"):
            q = parse_qs(parsed.query)
            sym = (q.get("symbol") or [""])[0].strip().upper()
            side = (q.get("side") or [""])[0].strip()
            if not sym:
                self._send(400, b'{"error":"symbol required"}')
                return
            try:
                res = analyzer.analyze(sym, side)
            except Exception as e:
                res = {"symbol": sym, "action": "WAIT", "error": str(e), "evidence": {}}
            self._send(200, json.dumps(res).encode())
        elif parsed.path.startswith("/oi"):
            # Fast option-wall lookup for the extension panel (free Upstox). null if
            # no token / not an F&O name. Much lighter than /analyze (no backtest).
            q = parse_qs(parsed.query)
            sym = (q.get("symbol") or [""])[0].strip().upper()
            if not sym:
                self._send(400, b'{"error":"symbol required"}')
                return
            try:
                res = oimod.walls(sym)
            except Exception as e:
                res = {"error": str(e)}
            self._send(200, json.dumps(res).encode())
        elif parsed.path.startswith("/swing"):
            # The ONE brain's verdict for a stock — identical to the morning mail.
            # The extension panel shows this as the authoritative daily call.
            q = parse_qs(parsed.query)
            sym = (q.get("symbol") or [""])[0].strip().upper()
            if not sym:
                self._send(400, b'{"error":"symbol required"}')
                return
            try:
                res = swingmod.score(sym)
            except Exception as e:
                res = {"symbol": sym, "action": "WAIT", "error": str(e)}
            self._send(200, json.dumps(res, default=str).encode())
        else:
            self._send(404, b'{"error":"not found"}')

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    print(f"Serving on http://127.0.0.1:{PORT}  —  /picks and /analyze?symbol=SYM&side=LONG  (Ctrl-C to stop)")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
