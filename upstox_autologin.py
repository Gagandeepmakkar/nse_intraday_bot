"""Headless daily Upstox token via TOTP — no browser, no typing.

Generates the 2FA code from UPSTOX_TOTP_SECRET and logs in programmatically, then saves today's
token to .env as UPSTOX_TRADING_TOKEN. Meant to be scheduled pre-open (~8:45). Uses the reviewed
upstox-totp package ONLY for the login chain (it hits Upstox's own endpoints, nothing else), then
does the final token exchange here with a lenient parse — the package's strict response model
breaks on Upstox's current response (missing 'poa' field) even though the login succeeds.

Fallback: `./run.sh login` (manual browser flow) if Upstox ever changes the internal endpoints.
NOTE: needs full login creds in .env (UPSTOX_MOBILE / UPSTOX_PIN / UPSTOX_TOTP_SECRET) — this is
full access to the account; keep .env private (gitignored).
"""
import os
from urllib.parse import urlparse, parse_qs

import requests
from dotenv import load_dotenv

load_dotenv()

REDIRECT = "http://127.0.0.1:3000"
# map our .env names -> the names upstox-totp expects
for want, have in {"UPSTOX_USERNAME": "UPSTOX_MOBILE", "UPSTOX_PASSWORD": "UPSTOX_PIN",
                   "UPSTOX_PIN_CODE": "UPSTOX_PIN", "UPSTOX_TOTP_SECRET": "UPSTOX_TOTP_SECRET",
                   "UPSTOX_CLIENT_ID": "UPSTOX_API_KEY", "UPSTOX_CLIENT_SECRET": "UPSTOX_API_SECRET"}.items():
    os.environ[want] = os.getenv(have, "")
os.environ["UPSTOX_REDIRECT_URI"] = REDIRECT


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
    from upstox_totp import UpstoxTOTP
    client = UpstoxTOTP()
    # runs the whole chain (user_id -> OTP gen -> TOTP verify -> PIN -> OAuth) and returns the
    # redirect URL carrying the authorization code:
    oauth = client.app_token.oauth_authorization()
    code = parse_qs(urlparse(oauth.data.redirectUri).query)["code"][0]
    r = requests.post("https://api.upstox.com/v2/login/authorization/token",
                      data={"code": code, "client_id": os.getenv("UPSTOX_API_KEY"),
                            "client_secret": os.getenv("UPSTOX_API_SECRET"), "redirect_uri": REDIRECT,
                            "grant_type": "authorization_code"},
                      headers={"accept": "application/json", "Api-Version": "2.0",
                               "Content-Type": "application/x-www-form-urlencoded"}, timeout=20)
    d = r.json()
    tok = d.get("access_token") or (d.get("data") or {}).get("access_token")
    if not tok:
        print("auto-login FAILED at token exchange:", str(d)[:300])
        raise SystemExit(1)
    _save(tok)
    print("✓ headless auto-login OK — today's token saved to .env (UPSTOX_TRADING_TOKEN)")


if __name__ == "__main__":
    main()
