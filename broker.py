"""Upstox order placement for the swing system — CONFIRM-THEN-PLACE, never silent.

This moves REAL money. It is deliberately NOT wired into any automated loop: a human calls
place_order() (or the confirm wrapper) on purpose. Uses UPSTOX_TRADING_TOKEN (a DAILY token —
regenerate each morning), kept separate from the 1-yr data token so expiry can't break the feed.

Reality check (2026-12-03): the swing edge is ~breakeven over 20 closed trades and untested in
a down market. Do NOT auto-fire this. It exists so that, when the edge is proven, execution is
one confirmed click — not so an AI trades your account unattended.
"""
import os
import requests

import oi

BASE = "https://api.upstox.com/v2"


def _headers():
    tok = os.getenv("UPSTOX_TRADING_TOKEN", "").strip()
    if not tok:
        raise RuntimeError("UPSTOX_TRADING_TOKEN missing in .env — generate today's token first")
    return {"Authorization": f"Bearer {tok}", "Accept": "application/json",
            "Content-Type": "application/json", "User-Agent": "Mozilla/5.0", "Api-Version": "2.0"}


def profile():
    """Read-only: who the token is logged in as. No order. Use to confirm the right account."""
    r = requests.get(BASE + "/user/profile", headers=_headers(), timeout=15)
    return r.json().get("data", {}) if r.status_code == 200 else {"error": r.text[:200]}


def available_funds():
    """Live available equity cash (₹) — what can ACTUALLY be deployed right now. Everything
    sizes off this real number, so the system never assumes money you don't have."""
    r = requests.get(BASE + "/user/get-funds-and-margin", params={"segment": "SEC"},
                     headers=_headers(), timeout=15)
    d = r.json()
    if r.status_code == 200 and d.get("status") == "success":
        eq = (d.get("data") or {}).get("equity") or {}
        return float(eq.get("available_margin", 0) or 0)
    return 0.0


def place_order(symbol, qty, side, order_type="MARKET", price=0.0, product="D", trigger_price=0.0):
    """Place ONE order. side='BUY'/'SELL'; product 'D'=delivery(CNC, for swings), 'I'=intraday;
    order_type 'MARKET'/'LIMIT'/'SL'/'SL-M'. price for LIMIT/SL, trigger_price for SL/SL-M.
    Returns the broker order_id, or raises with the error."""
    ik = oi.instrument_key(symbol)
    if not ik:
        raise RuntimeError(f"no Upstox instrument key for {symbol}")
    body = {"quantity": int(qty), "product": product, "validity": "DAY", "price": float(price),
            "instrument_token": ik, "order_type": order_type, "transaction_type": side,
            "disclosed_quantity": 0, "trigger_price": float(trigger_price), "is_amo": False}
    r = requests.post(BASE + "/order/place", json=body, headers=_headers(), timeout=15)
    d = r.json()
    if r.status_code == 200 and d.get("status") == "success":
        return d["data"]["order_id"]
    raise RuntimeError(f"order rejected ({r.status_code}): {d}")


def cancel_order(order_id):
    r = requests.delete(BASE + f"/order/cancel?order_id={order_id}", headers=_headers(), timeout=15)
    return r.status_code == 200, (r.json() if r.content else {})
