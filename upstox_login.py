"""Daily Upstox trading-token helper — one command, no copy-paste.

Opens the Upstox login in your browser; a tiny local server on 127.0.0.1:3000 catches the
redirect code automatically, exchanges it for today's access token, and writes it into .env
as UPSTOX_TRADING_TOKEN. Run each trading morning:

    python upstox_login.py        (or ./run.sh login)

You only log in (Upstox + 2FA) in the browser — the token is handled for you.
"""
import os
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

import requests
from dotenv import load_dotenv

load_dotenv()
KEY = os.getenv("UPSTOX_API_KEY", "").strip()
SECRET = os.getenv("UPSTOX_API_SECRET", "").strip()
REDIRECT = "http://127.0.0.1:3000"
_code = {}


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        _code["code"] = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("code", [None])[0]
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<h2>Login captured. You can close this tab and go back to the terminal.</h2>")

    def log_message(self, *a):
        pass


def _save(tok):
    lines = open(".env", encoding="utf-8").read().splitlines()
    out, found = [], False
    for l in lines:
        if l.startswith("UPSTOX_TRADING_TOKEN="):
            out.append("UPSTOX_TRADING_TOKEN=" + tok)
            found = True
        else:
            out.append(l)
    if not found:
        out.append("UPSTOX_TRADING_TOKEN=" + tok)
    open(".env", "w", encoding="utf-8").write("\n".join(out) + "\n")


def main():
    if not KEY or not SECRET:
        print("UPSTOX_API_KEY / UPSTOX_API_SECRET missing in .env")
        return
    url = ("https://api.upstox.com/v2/login/authorization/dialog?response_type=code"
           f"&client_id={KEY}&redirect_uri={urllib.parse.quote(REDIRECT, safe='')}")
    srv = HTTPServer(("127.0.0.1", 3000), _Handler)
    print("Opening Upstox login in your browser — complete login + 2FA...")
    print("(if it doesn't open, paste this into your browser:)\n" + url)
    try:
        webbrowser.open(url)
    except Exception:
        pass
    while "code" not in _code:
        srv.handle_request()
    code = _code["code"]
    if not code:
        print("No code received — try again.")
        return
    r = requests.post("https://api.upstox.com/v2/login/authorization/token",
                      data={"code": code, "client_id": KEY, "client_secret": SECRET,
                            "redirect_uri": REDIRECT, "grant_type": "authorization_code"},
                      headers={"accept": "application/json", "Api-Version": "2.0",
                               "Content-Type": "application/x-www-form-urlencoded"}, timeout=20)
    d = r.json()
    tok = d.get("access_token") or (d.get("data") or {}).get("access_token")
    if not tok:
        print("Token exchange failed:", str(d)[:300])
        return
    _save(tok)
    print("✓ Today's trading token saved to .env (UPSTOX_TRADING_TOKEN). Ready to trade.")


if __name__ == "__main__":
    main()
