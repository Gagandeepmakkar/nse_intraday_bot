// VIM Live — Groww trade assistant (content script), production build.
// Price + signals come from Groww's OWN candle feed (captured by inject_hook.js) — never
// from scraping the page. Signals are confirmed on CLOSED bars (no repaint); exits use the
// forming bar's high/low. Everything runs locally in your browser. Confirmation only.
(function () {
  "use strict";
  if (window.__vimLoaded) return;
  window.__vimLoaded = true;

  const IST = 19800;
  const BETTER_MARGIN = 10;

  const S = {
    url: "", auth: "", symbol: "", interval: 5,
    phase: 0, entry: 0, stop: 0, t1: 0, t2: 0, t1done: false, eScore: 0, entry0: 0, stop0: 0,
    chart: null, series: null, lines: [], ro: null, panel: null, hh: 0, ll: 0, atr0: 0,
    price: 0, shares: 0, lastOk: 0, blocked: false, news: {}, oi: null, swing: null, lastBetterAt: 0, unsupported: false, movers: [], watchlist: {}, watchlistPicks: [], mybook: null, lastRawUrl: ""
  };

  // ---- Persisted config + UI geometry ----
  const DEFAULTS = {
    strategy: "signals", minScore: 60, interval: 5, orMinutes: 20, minADX: 20,
    stopATR: 1.5, r1: 1.5, r2: 3.0, trailATR: 3.0, equity: 100000, riskPct: 0.5,
    sound: true, alerts: true, maxTrades: 3, maxLossR: 2.0,
    ntfyTopic: "", tgToken: "", tgChat: ""
  };
  let CFG = Object.assign({}, DEFAULTS), UI = null;
  function loadCfg(cb) {
    try { chrome.storage.local.get(["cfg", "ui"], (r) => { CFG = Object.assign({}, DEFAULTS, r.cfg || {}); UI = r.ui || null; S.interval = CFG.interval; if (cb) cb(); }); }
    catch (e) { if (cb) cb(); }
  }
  function saveCfg() { try { chrome.storage.local.set({ cfg: CFG }); } catch (e) {} }
  function saveGeom() {
    if (!S.panel) return;
    const r = S.panel.getBoundingClientRect();
    UI = { left: r.left, top: r.top, w: r.width, h: r.height };
    try { chrome.storage.local.set({ ui: UI }); } catch (e) {}
  }

  // ---- Stats + journal ----
  function todayStr() { const d = new Date(); return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate(); }
  function freshStats() { return { day: todayStr(), trades: 0, wins: 0, losses: 0, cumR: 0, sumWinR: 0, sumLossR: 0 }; }
  let STATS = freshStats(), JOURNAL = [];
  function loadStats(cb) {
    try { chrome.storage.local.get(["stats", "journal"], (r) => { STATS = (r.stats && r.stats.day === todayStr()) ? r.stats : freshStats(); JOURNAL = r.journal || []; if (cb) cb(); }); }
    catch (e) { if (cb) cb(); }
  }
  function saveStats() { try { chrome.storage.local.set({ stats: STATS, journal: JOURNAL.slice(-500) }); } catch (e) {} }
  function rolloverIfNewDay() { if (STATS.day !== todayStr()) { STATS = freshStats(); saveStats(); renderStats(); } }

  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== "local") return;
      if (ch.cfg) { CFG = Object.assign({}, DEFAULTS, ch.cfg.newValue || {}); S.interval = CFG.interval; syncSettingsUI(); }
      if (ch.stats && ch.stats.newValue) { STATS = ch.stats.newValue; renderStats(); }
      if (ch.journal) { JOURNAL = ch.journal.newValue || []; }
    });
  } catch (e) {}

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!(d && d.__nlcGroww && d.url && d.url.indexOf("charting_service") !== -1)) return;
    S.lastRawUrl = d.url;   // keep the raw URL for diagnosis even if we reject it
    // Identify an NSE equity chart. Capture the ticker after /CASH/ (lenient: any segment
    // up to the next / ? #, digit-start allowed e.g. 3MINDIA/5PAISA). Non-equity charts
    // (indices, F&O, MF) have no /CASH/<ticker> and are skipped to avoid garbage signals.
    const m = d.url.match(/\/CASH\/([^/?#]+)/i);
    const sym = m ? m[1].toUpperCase().trim() : "";
    if (sym && /^[A-Z0-9][A-Z0-9&._-]{0,24}$/.test(sym)) {
      S.unsupported = false;
      S.url = d.url; if (d.auth) S.auth = d.auth;
      if (sym !== S.symbol) {
        if (S.phase !== 0) closeTrade(floatingR(), "SWITCH");
        S.symbol = sym; S.price = 0; S.shares = 0; S.news = {}; S.oi = null; S.swing = null; reset(); fetchNews(); fetchOI(); fetchSwing();
      }
    } else {
      // a chart we can't identify as an NSE equity — stop signalling on it
      if (S.phase !== 0) closeTrade(floatingR(), "SWITCH");
      S.unsupported = true; S.symbol = ""; S.url = ""; S.price = 0; S.news = {}; S.oi = null; S.swing = null; reset();
    }
  });
  function fetchNews() {
    if (!S.symbol) return;
    const sym = S.symbol;
    try { chrome.runtime.sendMessage({ __news: true, symbol: sym }, (r) => { if (r && sym === S.symbol) S.news = r; }); } catch (e) {}
  }
  // Option-wall support/resistance for the current symbol (free Upstox, via server /oi).
  // null for non-F&O names or if the server/token is unavailable — the panel just omits it.
  function fetchOI() {
    if (!S.symbol) return;
    const sym = S.symbol;
    try { chrome.runtime.sendMessage({ __oi: true, symbol: sym }, (r) => { if (sym === S.symbol) S.oi = (r && r.call_wall) ? r : null; }); } catch (e) {}
  }
  // The ONE brain's swing (daily) verdict for this stock — IDENTICAL to the morning
  // mail. This is the authoritative call; the intraday Signals below are scratch.
  function fetchSwing() {
    if (!S.symbol) return;
    const sym = S.symbol;
    try { chrome.runtime.sendMessage({ __swing: true, symbol: sym }, (r) => { if (sym === S.symbol) { S.swing = (r && r.action) ? r : { empty: true }; renderSwing(); } }); } catch (e) {}
  }
  function renderSwing() {
    const el = $("vim-swing"); if (!el) return;
    const s = S.swing;
    if (!s || !s.action) { el.innerHTML = ""; return; }
    const lv = s.levels || {}, ev = s.evidence || {};
    const cls = s.action === "BUY" ? "BUY" : s.action === "SELL" ? "SELL" : "WAIT";
    const rs = ev.rel_strength_vs_nifty_pct;
    const rsTxt = (rs != null) ? ((rs > 0 ? "+" : "") + rs + "%") : "?";
    const why = (ev.trend || "?") + " · RSI " + (ev.rsi != null ? ev.rsi : "?") + " · RS " + rsTxt + " · regime " + (ev.nifty_regime || "?");
    const eta = lv.eta_days ? ' · ~' + lv.eta_days + 'd to T1' : '';
    const enter = lv.trigger ? ('Order <b>₹' + lv.trigger + '</b>') : ('Enter <b>₹' + (lv.entry != null ? lv.entry : '?') + '</b>');
    const levels = lv.entry ? ('<div style="font-size:12px;margin-top:4px">' + enter + ' · SL <b>₹' + lv.stop + '</b> · T1 <b>₹' + lv.target1 + '</b> · T2 <b>₹' + lv.target2 + '</b> · R:R <b>' + lv.rr + '</b>' + eta + '</div>') : "";
    const setup = lv.setup ? (' <span style="font-size:11px;opacity:.7">' + lv.setup + '</span>') : '';
    const actionable = (s.action === "BUY" || s.action === "SELL") && lv.entry != null;
    const iminBtn = actionable ? '<button id="vim-imin" class="vim-mini" style="margin-top:8px;width:100%">✓ I\'m in — track this as my position</button>' : '';
    el.innerHTML =
      '<div style="border:1px solid rgba(255,255,255,.15);border-radius:8px;padding:8px;margin:2px 0 10px;background:rgba(255,255,255,.04)">' +
        '<div style="font-size:10px;letter-spacing:.3px;opacity:.65;margin-bottom:3px">🎯 DAILY SWING CALL · same as your mail</div>' +
        '<div style="font-size:16px;font-weight:700" class="' + cls + '">' + s.action + (s.side ? ' · ' + s.side : '') + ' <span style="font-size:12px;opacity:.8">score ' + (s.score != null ? s.score : "?") + '</span>' + setup + '</div>' +
        levels +
        '<div style="font-size:11px;opacity:.75;margin-top:3px">' + why + '</div>' +
        '<div style="font-size:11px;opacity:.6;margin-top:2px">' + (s.note || "") + '</div>' +
        iminBtn +
      '</div>';
    const b = $("vim-imin");
    if (b) b.onclick = () => {
      const pos = { symbol: S.symbol, side: s.side, entry: lv.entry, stop: lv.stop, t1: lv.target1, t2: lv.target2, eta: lv.eta_days, setup: lv.setup, date: new Date().toISOString().slice(0, 10) };
      try { chrome.runtime.sendMessage({ __posAdd: true, pos: pos }, () => { b.textContent = "✓ added to My Positions"; b.disabled = true; fetchMyBook(); }); } catch (e) {}
    };
  }

  function reset() { S.phase = 0; S.t1done = false; S.eScore = 0; S.entry = S.stop = S.t1 = S.t2 = S.entry0 = S.stop0 = 0; }
  // NSE cash market hours: Mon–Fri, 09:15–15:30 IST. No signals outside this window.
  function marketOpen() {
    const ist = new Date(Date.now() + 330 * 60000);  // shift to IST wall-clock via UTC fields
    const day = ist.getUTCDay();
    if (day === 0 || day === 6) return false;
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    return mins >= 555 && mins <= 930;
  }
  function floatingR() {
    if (S.phase === 0 || !S.entry0) return 0;
    const px = S.price || S.entry0, risk = Math.abs(S.entry0 - S.stop0) || 1;
    const raw = S.phase === 1 ? (px - S.entry0) / risk : (S.entry0 - px) / risk;
    return +(S.t1done ? (CFG.r1 / 3 + (2 / 3) * raw) : raw).toFixed(2);
  }

  // ---- alerts ----
  function notify(title, body) {
    if (!CFG.alerts) return;
    try { if (window.Notification && Notification.permission === "granted") new Notification(title, { body, silent: !CFG.sound }); } catch (e) {}
    if (CFG.sound) beep();
    try { if (CFG.tgToken && CFG.tgChat) chrome.runtime.sendMessage({ __tg: true, token: CFG.tgToken, chat: CFG.tgChat, text: title + " — " + body }); } catch (e) {}
    try { if (CFG.ntfyTopic) chrome.runtime.sendMessage({ __ntfy: true, topic: CFG.ntfyTopic, title, text: body }); } catch (e) {}
  }
  function logEvent(ev) { try { chrome.runtime.sendMessage({ __log: true, events: [ev] }); } catch (e) {} }
  // Live heartbeat to the server (vim_status.json) so the extension's real state can be
  // diagnosed without the browser: version, symbol, strategy, action, scores, counts.
  function heartbeat(d, nCandles) {
    try {
      const v = (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "?";
      chrome.runtime.sendMessage({ __status: true, status: {
        version: v, symbol: S.symbol, strategy: CFG.strategy, interval: S.interval, minScore: CFG.minScore,
        action: d ? d.action : "?", score: d ? d.score : null, longScore: d ? d.longScore : null, shortScore: d ? d.shortScore : null,
        phase: S.phase, price: S.price, candles: nCandles || 0, hasUrl: !!S.url,
        trades: STATS.trades, journalLen: JOURNAL.length, news: (S.news && S.news.sentiment) || null,
        caution: (S.news && S.news.caution) || null, note: d ? d.note : null, blocked: S.blocked,
        unsupported: S.unsupported, rawUrlPath: (S.lastRawUrl || "").split("?")[0].slice(-120)
      } });
    } catch (e) {}
  }
  function syncJournal() { if (JOURNAL.length) try { chrome.runtime.sendMessage({ __log: true, events: JOURNAL.map(j => Object.assign({ event: "close" }, j)) }); } catch (e) {} }
  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination); o.type = "sine"; o.frequency.value = 880; g.gain.value = 0.08;
      o.start(); setTimeout(() => { o.stop(); ctx.close(); }, 170);
    } catch (e) {}
  }

  const $ = (id) => document.getElementById(id);
  const fnum = (id, label, val, step) => '<label class="vim-f"><span>' + label + '</span><input id="' + id + '" type="number" step="' + step + '" value="' + val + '"></label>';

  // ---- drag + resize (document handlers attached once) ----
  let DRAG = null, RZ = null;
  function onDocMove(e) {
    const p = S.panel; if (!p) return;
    if (DRAG) { p.style.left = (DRAG.ox + e.clientX - DRAG.sx) + "px"; p.style.top = (DRAG.oy + e.clientY - DRAG.sy) + "px"; p.style.right = "auto"; }
    else if (RZ) { p.style.width = Math.max(300, Math.min(innerWidth * 0.96, RZ.w + e.clientX - RZ.sx)) + "px"; p.style.height = Math.max(160, Math.min(innerHeight * 0.92, RZ.h + e.clientY - RZ.sy)) + "px"; resizeChart(); }
  }
  function onDocUp() { if (DRAG || RZ) saveGeom(); DRAG = null; RZ = null; }
  function resizeChart() { const dv = $("vim-chart"); if (S.chart && dv) S.chart.applyOptions({ width: dv.clientWidth }); }

  function build() {
    const p = document.createElement("div");
    p.id = "vim-panel";
    p.innerHTML =
      '<div id="vim-head">' +
        '<span id="vim-dot" class="off"></span><span id="vim-logo">VIM</span><span id="vim-sym">—</span>' +
        '<span id="vim-price">₹—</span><span id="vim-gear" class="ic" title="settings">⚙</span><span id="vim-min" class="ic" title="minimize">–</span>' +
      '</div>' +
      '<div id="vim-body">' +
        '<div id="vim-banner"></div>' +
        '<div id="vim-swing"></div>' +
        '<div id="vim-hero"><div id="vim-action" class="WAIT">—</div><div id="vim-score"><span id="vim-scoretext">0</span><div id="vim-scorebar"><div id="vim-scorefill"></div></div></div></div>' +
        '<div id="vim-reason"></div>' +
        '<div id="vim-factors"></div>' +
        '<div class="vim-grid" style="margin-bottom:11px">' +
          '<label class="vim-f"><span>Mode</span><select id="q-strat"><option value="signals">Signals</option><option value="vim">VIM</option><option value="scanner">Scanner</option></select></label>' +
          '<label class="vim-f"><span>Timeframe</span><select id="q-tf"><option value="3">3m</option><option value="5">5m</option><option value="15">15m</option></select></label>' +
        '</div>' +
        '<button id="vim-cta">🔔 Enable desktop alerts</button>' +
        '<div id="vim-levels"></div>' +
        '<div id="vim-chart"></div>' +
        '<div id="vim-meta"></div>' +
        '<div id="vim-stats"></div>' +
        '<div class="vim-sec open" id="sec-mybook"><div class="vim-sec-h" data-sec="mybook"><span>💼 My Positions</span><span class="act"><button id="vim-mbref" class="vim-mini">↻</button><span class="vim-caret">▾</span></span></div><div id="vim-mybook" class="vim-sec-b"></div></div>' +
        '<div class="vim-sec" id="sec-journal"><div class="vim-sec-h" data-sec="journal"><span>Journal</span><span class="act"><button id="vim-exp" class="vim-mini">Export</button><button id="vim-clr" class="vim-mini">Reset</button><span class="vim-caret">▾</span></span></div><div id="vim-journal" class="vim-sec-b"></div></div>' +
        '<div class="vim-sec" id="sec-settings"><div class="vim-sec-h" data-sec="settings"><span>Settings</span><span class="vim-caret">▾</span></div>' +
          '<div id="vim-settings" class="vim-sec-b hidden">' +
            '<div class="vim-grid">' +
              fnum("set-equity", "Capital ₹", CFG.equity, "1000") + fnum("set-risk", "Risk %", CFG.riskPct, "0.1") +
              fnum("set-score", "Min signal score", CFG.minScore, "5") + fnum("set-adx", "Min ADX", CFG.minADX, "1") +
              fnum("set-stop", "Stop ATR", CFG.stopATR, "0.1") + fnum("set-or", "OR min (VIM)", CFG.orMinutes, "5") +
              fnum("set-r1", "Target1 R", CFG.r1, "0.5") + fnum("set-r2", "Target2 R", CFG.r2, "0.5") +
              fnum("set-maxt", "Max trades/day", CFG.maxTrades, "1") + fnum("set-maxl", "Daily stop (−R)", CFG.maxLossR, "0.5") +
            '</div>' +
            '<label class="vim-chk"><input type="checkbox" id="set-sound"> Sound on alerts</label>' +
            '<label class="vim-chk"><input type="checkbox" id="set-alerts"> Desktop / phone alerts</label>' +
            '<div class="vim-note">📱 Phone push — ntfy (no login, just a topic name):<input id="set-ntfy" placeholder="your secret topic e.g. gagan-vim-9f3k2"><button id="set-ntfytest" class="vim-mini" style="margin-top:6px">Test phone</button></div>' +
            '<div class="vim-note">Telegram (optional):<input id="set-tgtoken" placeholder="bot token"><input id="set-tgchat" placeholder="chat id" style="margin-top:6px"><button id="set-tgtest" class="vim-mini" style="margin-top:6px">Test</button></div>' +
            '<button id="set-save" class="vim-save">Save settings</button>' +
          '</div>' +
        '</div>' +
        '<div id="vim-foot">Price & signals from your Groww candle feed · signals confirmed on closed bars · paper-trade · NOT advice — execute manually.</div>' +
      '</div>' +
      '<div id="vim-resize" title="drag to resize">⤡</div>';
    document.body.appendChild(p);
    S.panel = p;
    if (UI) { if (UI.left != null) { p.style.left = UI.left + "px"; p.style.top = UI.top + "px"; p.style.right = "auto"; } if (UI.w) { p.style.width = UI.w + "px"; p.style.height = UI.h + "px"; } }
    if (S.ro) { try { S.ro.disconnect(); } catch (e) {} }
    try { S.ro = new ResizeObserver(resizeChart); S.ro.observe(p); } catch (e) {}

    $("vim-resize").addEventListener("mousedown", (e) => { const r = p.getBoundingClientRect(); RZ = { sx: e.clientX, sy: e.clientY, w: r.width, h: r.height }; e.preventDefault(); e.stopPropagation(); });
    $("vim-head").addEventListener("mousedown", (e) => { if (e.target.classList.contains("ic")) return; const r = p.getBoundingClientRect(); DRAG = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top }; e.preventDefault(); });
    $("vim-min").onclick = () => p.classList.toggle("min");
    $("vim-gear").onclick = () => toggleSec("settings");
    p.querySelectorAll(".vim-sec-h").forEach((h) => h.onclick = (ev) => { if (ev.target.tagName === "BUTTON") return; toggleSec(h.getAttribute("data-sec")); });

    const qs = $("q-strat"); qs.value = CFG.strategy; qs.onchange = () => { CFG.strategy = qs.value; saveCfg(); reset(); refresh(); };
    const qt = $("q-tf"); qt.value = String(S.interval); qt.onchange = () => { CFG.interval = S.interval = parseInt(qt.value, 10) || 5; saveCfg(); reset(); refresh(); };
    const cta = $("vim-cta");
    if (window.Notification && Notification.permission === "granted") cta.style.display = "none";
    cta.onclick = () => { try { Notification.requestPermission().then((r) => { if (r === "granted") { cta.style.display = "none"; notify("Alerts on", "You'll be pinged on BUY / SELL / targets."); } }); } catch (e) {} };
    $("vim-exp").onclick = exportCsv;
    $("vim-mbref").onclick = (e) => { e.stopPropagation(); fetchMyBook(); };
    $("vim-clr").onclick = () => { if (confirm("Reset today's stats and journal?")) { STATS = freshStats(); JOURNAL = []; saveStats(); renderStats(); renderJournal(); } };
    $("set-save").onclick = readSettingsUI;
    $("set-ntfytest").onclick = () => {
      CFG.ntfyTopic = $("set-ntfy").value.trim(); if (!CFG.ntfyTopic) return; saveCfg();
      try { chrome.runtime.sendMessage({ __ntfy: true, topic: CFG.ntfyTopic, title: "VIM test", text: "✅ Phone alerts work — subscribe to this topic in the ntfy app." }, (r) => setStatus(r && r.ok ? "ntfy ✓ sent — check phone" : "ntfy failed")); } catch (e) {}
    };
    $("set-tgtest").onclick = () => {
      CFG.tgToken = $("set-tgtoken").value.trim(); CFG.tgChat = $("set-tgchat").value.trim();
      if (!CFG.tgToken) { setStatus("paste the bot token"); return; }
      const done = (r) => setStatus(r && r.ok ? "Telegram ✓ delivered" : "Telegram FAILED: " + ((r && r.desc) || "start the bot / chat id"));
      if (CFG.tgChat) { saveCfg(); try { chrome.runtime.sendMessage({ __tg: true, token: CFG.tgToken, chat: CFG.tgChat, text: "✅ VIM test alert — Telegram connected." }, done); } catch (e) {} return; }
      setStatus("connecting Telegram…");
      try { chrome.runtime.sendMessage({ __tgConnect: true, token: CFG.tgToken }, (r) => { if (r && r.ok && r.chat) { CFG.tgChat = r.chat; $("set-tgchat").value = r.chat; saveCfg(); setStatus("Telegram ✓ connected"); } else setStatus("press Start in your bot, then retry"); }); } catch (e) {}
    };
    syncSettingsUI(); S.chart = null; renderStats(); renderJournal(); fetchMyBook();
  }
  function toggleSec(name) {
    const sec = $("sec-" + name), body = $("vim-" + name);
    if (!sec || !body) return;
    body.classList.toggle("hidden"); sec.classList.toggle("open", !body.classList.contains("hidden"));
  }
  function setStatus(t) { const el = $("vim-sym"); if (el) { el.textContent = t; setTimeout(() => { if (el) el.textContent = S.symbol || "—"; }, 2500); } }

  function syncSettingsUI() {
    if (!$("set-equity")) return;
    $("set-equity").value = CFG.equity; $("set-risk").value = CFG.riskPct; $("set-score").value = CFG.minScore;
    $("set-adx").value = CFG.minADX; $("set-stop").value = CFG.stopATR; $("set-or").value = CFG.orMinutes;
    $("set-r1").value = CFG.r1; $("set-r2").value = CFG.r2; $("set-maxt").value = CFG.maxTrades; $("set-maxl").value = CFG.maxLossR;
    $("set-sound").checked = CFG.sound; $("set-alerts").checked = CFG.alerts;
    $("set-ntfy").value = CFG.ntfyTopic; $("set-tgtoken").value = CFG.tgToken; $("set-tgchat").value = CFG.tgChat;
    if ($("q-strat")) $("q-strat").value = CFG.strategy;
    if ($("q-tf")) $("q-tf").value = String(CFG.interval);
  }
  function readSettingsUI() {
    const n = (id, d) => { const v = parseFloat($(id).value); return isNaN(v) ? d : v; };
    CFG.equity = n("set-equity", CFG.equity); CFG.riskPct = n("set-risk", CFG.riskPct); CFG.minScore = n("set-score", CFG.minScore);
    CFG.minADX = n("set-adx", CFG.minADX); CFG.stopATR = n("set-stop", CFG.stopATR); CFG.orMinutes = n("set-or", CFG.orMinutes);
    CFG.r1 = n("set-r1", CFG.r1); CFG.r2 = n("set-r2", CFG.r2); CFG.maxTrades = n("set-maxt", CFG.maxTrades); CFG.maxLossR = n("set-maxl", CFG.maxLossR);
    CFG.sound = $("set-sound").checked; CFG.alerts = $("set-alerts").checked;
    CFG.ntfyTopic = $("set-ntfy").value.trim(); CFG.tgToken = $("set-tgtoken").value.trim(); CFG.tgChat = $("set-tgchat").value.trim();
    saveCfg(); toggleSec("settings"); refresh();
  }
  function ensurePanel() { if (!document.getElementById("vim-panel")) build(); }

  function ensureChart() {
    if (S.chart || !window.LightweightCharts) return;
    const div = $("vim-chart"); if (!div) return;
    S.chart = LightweightCharts.createChart(div, {
      height: 150, width: div.clientWidth,
      layout: { background: { color: "transparent" }, textColor: "#8b95a3" },
      grid: { vertLines: { color: "#141b24" }, horzLines: { color: "#141b24" } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#1b232e" },
      rightPriceScale: { borderColor: "#1b232e" }
    });
    S.series = S.chart.addCandlestickSeries({ upColor: "#3fcf6b", downColor: "#ff5b6b", borderVisible: false, wickUpColor: "#3fcf6b", wickDownColor: "#ff5b6b" });
  }
  function drawLevels() {
    if (!S.series) return;
    S.lines.forEach((l) => S.series.removePriceLine(l)); S.lines = [];
    const add = (price, color, title) => { if (price) S.lines.push(S.series.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title })); };
    // SWING_ONLY: draw the daily swing call's levels (phase is always 0, so the old
    // S.entry/S.stop path never ran — the chart showed no overlay lines).
    if (SWING_ONLY) {
      const lv = S.swing && S.swing.levels;
      if (!lv) return;
      add(lv.trigger != null ? lv.trigger : lv.entry, "#4cc2ff", lv.trigger != null ? "Order" : "Entry");
      add(lv.stop, "#ff5b6b", "SL"); add(lv.target1, "#e0b341", "T1"); add(lv.target2, "#3fcf6b", "T2");
      return;
    }
    if (S.phase === 0) return;
    add(S.entry, "#4cc2ff", "Entry"); add(S.stop, "#ff5b6b", "SL"); add(S.t1, "#e0b341", "T1"); add(S.t2, "#3fcf6b", "T2");
  }

  async function fetchCandles(interval) {
    let url = S.url.replace("minimal=true", "minimal=false");
    if (url.indexOf("minimal=") === -1) url += (url.indexOf("?") === -1 ? "?" : "&") + "minimal=false";
    if (interval) url = url.replace(/intervalInMinutes=\d+/, "intervalInMinutes=" + interval);
    const headers = { "Accept": "application/json" };
    if (S.auth) { headers["Authorization"] = S.auth; headers["X-APP-ID"] = "growwWeb"; headers["x-platform"] = "web"; }
    const r = await fetch(url, { headers, credentials: "include" });
    if (!r.ok) throw new Error("Groww " + r.status);
    const j = await r.json();
    return (j.candles || []).map((a) => ({ t: a[0], o: a[1], h: a[2], l: a[3], c: a[4], v: a[5] }));
  }

  // CONVEX exit (backtested: beats a fixed T2 cap): fixed stop → book 1/3 at T1 → then
  // ATR-TRAIL the runner so winners run instead of being capped. R is from the real stop.
  function checkExits(hi, lo) {
    const risk0 = Math.abs(S.entry0 - S.stop0) || 1;
    const tATR = CFG.trailATR || 3.0;
    if (S.phase === 1) {
      if (lo <= S.stop) {
        const remR = (S.stop - S.entry0) / risk0;
        const R = S.t1done ? (CFG.r1 / 3 + (2 / 3) * remR) : -1;
        const kind = !S.t1done ? "SL" : S.stop > S.entry0 + 1e-9 ? "TRAIL" : "BE";
        notify((R > 0 ? (kind === "TRAIL" ? "🟢 TRAIL " : "🟡 BE ") : "⛔ STOP ") + S.symbol, R > 0 ? ("Runner trailed out at +" + R.toFixed(2) + "R") : "Exit — stop hit");
        closeTrade(R, kind);
      } else {
        if (!S.t1done && hi >= S.t1) { S.t1done = true; S.stop = S.entry0; S.hh = hi; notify("🎯 +1R " + S.symbol, "Booked 1/3; now trailing the runner"); }
        if (S.t1done) { S.hh = Math.max(S.hh, hi); const tr = S.hh - tATR * S.atr0; if (tr > S.stop) S.stop = tr; }
      }
    } else if (S.phase === -1) {
      if (hi >= S.stop) {
        const remR = (S.entry0 - S.stop) / risk0;
        const R = S.t1done ? (CFG.r1 / 3 + (2 / 3) * remR) : -1;
        const kind = !S.t1done ? "SL" : S.stop < S.entry0 - 1e-9 ? "TRAIL" : "BE";
        notify((R > 0 ? (kind === "TRAIL" ? "🟢 TRAIL " : "🟡 BE ") : "⛔ STOP ") + S.symbol, R > 0 ? ("Runner trailed out at +" + R.toFixed(2) + "R") : "Exit — stop hit");
        closeTrade(R, kind);
      } else {
        if (!S.t1done && lo <= S.t1) { S.t1done = true; S.stop = S.entry0; S.ll = lo; notify("🎯 +1R " + S.symbol, "Booked 1/3; now trailing the runner"); }
        if (S.t1done) { S.ll = Math.min(S.ll, lo); const tr = S.ll + tATR * S.atr0; if (tr < S.stop) S.stop = tr; }
      }
    }
  }
  function closeTrade(R, reason) {
    STATS.trades++; STATS.cumR += R;
    if (R > 0) { STATS.wins++; STATS.sumWinR += R; } else { STATS.losses++; STATS.sumLossR += -R; }
    const rec = { t: Date.now(), sym: S.symbol, side: S.phase === 1 ? "LONG" : "SHORT", entry: +S.entry0.toFixed(2), stop: +S.stop0.toFixed(2), exit: reason, R: +R.toFixed(2) };
    JOURNAL.push(rec); logEvent(Object.assign({ event: "close", tf: S.interval, strat: CFG.strategy }, rec));
    saveStats(); renderStats(); renderJournal(); reset();
  }

  // Swing is the one engine now (the 🎯 DAILY SWING CALL box). The old intraday
  // auto-trader is disabled so it can't open trades, log to the journal, or show a
  // call that contradicts the swing verdict. Flip to false only to revive intraday.
  var SWING_ONLY = true;
  function machine(forming, d) {
    if (SWING_ONLY) return;  // intraday auto-trader off — no second engine
    S.blocked = STATS.trades >= CFG.maxTrades || STATS.cumR <= -Math.abs(CFG.maxLossR);
    if (S.phase === 0) {
      if (!S.blocked && S.symbol && d.levels && (d.action === "BUY" || d.action === "SELL")) {
        S.phase = d.action === "BUY" ? 1 : -1;
        S.entry = d.levels.entry; S.stop = d.levels.stop; S.t1 = d.levels.target1; S.t2 = d.levels.target2;
        S.entry0 = S.entry; S.stop0 = S.stop; S.t1done = false; S.eScore = d.score;
        S.hh = forming.h; S.ll = forming.l; S.atr0 = (Math.abs(S.entry - S.stop) || 1) / (CFG.stopATR || 1.5);
        logEvent({ event: "signal", t: Date.now(), sym: S.symbol, side: d.action === "BUY" ? "LONG" : "SHORT", entry: +S.entry.toFixed(2), stop: +S.stop.toFixed(2), t1: +S.t1.toFixed(2), t2: +S.t2.toFixed(2), score: d.score, news: d.news, tf: S.interval, strat: CFG.strategy });
        notify((d.action === "BUY" ? "🟢 BUY " : "🔴 SELL ") + S.symbol, "@" + S.entry.toFixed(2) + "  SL " + S.stop.toFixed(2) + "  T1 " + S.t1.toFixed(2) + "  T2 " + S.t2.toFixed(2) + "  · " + S.shares + " sh");
      }
    } else { checkExits(forming.h, forming.l); }
    const better = S.phase !== 0 && (d.action === "BUY" || d.action === "SELL") && d.score >= S.eScore + BETTER_MARGIN;
    const el = $("vim-banner");
    if (el && !(S.blocked && S.phase === 0)) {
      if (better) { el.textContent = "★ Stronger " + d.action + " setup forming (score " + d.score + ")"; el.className = "info show"; if (Date.now() - S.lastBetterAt > 60000) { S.lastBetterAt = Date.now(); notify("★ Stronger setup " + S.symbol, d.action + " score " + d.score); } }
      else el.className = "";
    }
  }

  // ---- render ----
  function renderStats() {
    const el = $("vim-stats"); if (!el) return;
    const n = STATS.trades, w = STATS.wins, l = STATS.losses, pr = n ? w / n : 0;
    const aw = w ? STATS.sumWinR / w : 0, al = l ? STATS.sumLossR / l : 0;
    const exp = n ? pr * aw - (1 - pr) * al : 0, payoff = al > 0 ? aw / al : 0, kelly = payoff > 0 ? pr - (1 - pr) / payoff : 0;
    const cls = (v) => v > 0 ? "pos" : v < 0 ? "neg" : "";
    el.innerHTML =
      `<div class="vim-st"><span>Day R</span><b class="${cls(STATS.cumR)}">${STATS.cumR.toFixed(2)}</b></div>` +
      `<div class="vim-st"><span>Trades</span><b>${n} (${w}/${l})</b></div>` +
      `<div class="vim-st"><span>Win%</span><b>${n ? Math.round(pr * 100) : "–"}</b></div>` +
      `<div class="vim-st"><span>Exp</span><b class="${cls(exp)}">${n ? exp.toFixed(2) + "R" : "–"}</b></div>` +
      `<div class="vim-st"><span>¼Kelly</span><b class="${cls(kelly)}">${n ? Math.round(Math.max(0, kelly) * 25) + "%" : "–"}</b></div>`;
  }
  function renderJournal() {
    const el = $("vim-journal"); if (!el) return;
    if (!JOURNAL.length) { el.innerHTML = '<div class="vim-je muted">No trades yet today.</div>'; return; }
    el.innerHTML = JOURNAL.slice(-8).reverse().map((j) => {
      const tm = new Date(j.t), hh = String(tm.getHours()).padStart(2, "0") + ":" + String(tm.getMinutes()).padStart(2, "0");
      return `<div class="vim-je"><span>${hh} ${j.side} ${j.sym}</span><b class="${j.R > 0 ? "pos" : j.R < 0 ? "neg" : ""}">${j.R > 0 ? "+" : ""}${j.R}R <i>${j.exit}</i></b></div>`;
    }).join("");
  }
  function fetchMovers() {
    try { chrome.runtime.sendMessage({ __movers: true }, (r) => { if (r && Array.isArray(r.picks)) { S.movers = r.picks; renderMovers(); } }); } catch (e) {}
  }
  function fetchMyBook() {
    const el = $("vim-mybook"); if (el && !S.mybook) el.innerHTML = '<div class="vim-je muted">Loading your positions…</div>';
    try { chrome.runtime.sendMessage({ __mybook: true }, (r) => { S.mybook = r || { positions: [], total_pnl: 0, capital_each: 10000 }; renderMyBook(); }); } catch (e) {}
  }
  function renderMyBook() {
    const el = $("vim-mybook"); if (!el) return;
    const d = S.mybook || { positions: [] };
    const ps = d.positions || [];
    if (!ps.length) { el.innerHTML = '<div class="vim-je muted">No positions yet. On a stock with a swing call, tap <b>✓ I\'m in</b> to track it here. (server must be running)</div>'; return; }
    const tcls = d.total_pnl > 0 ? "pos" : d.total_pnl < 0 ? "neg" : "muted";
    const head = '<div class="vim-mb-tot">Total P&L <b class="' + tcls + '">' + (d.total_pnl > 0 ? "+" : "") + '₹' + d.total_pnl + '</b> <span class="muted">(₹' + (d.capital_each || 10000) + '/position)</span></div>';
    const rows = ps.map((p) => {
      const tag = p.status === "near_target" ? '<b class="pos">🎯 NEAR T1</b>' : p.status === "near_sl" ? '<b class="neg">⚠️ NEAR SL</b>' : '<span class="muted">running</span>';
      const pcls = p.pnl > 0 ? "pos" : p.pnl < 0 ? "neg" : "muted";
      return '<div class="vim-sw" data-sym="' + p.symbol + '">'
        + '<div class="vim-sw-top"><b>' + (p.side === "LONG" ? "▲" : "▼") + ' ' + p.symbol + '</b> ' + tag
        + ' <b class="' + pcls + '">' + (p.pnl > 0 ? "+" : "") + '₹' + p.pnl + ' (' + (p.R > 0 ? "+" : "") + p.R + 'R)</b></div>'
        + '<div class="vim-sw-lv muted">now ₹' + p.price + ' · SL ₹' + p.stop + (p.to_sl != null ? ' (' + p.to_sl + '%)' : '') + ' · T1 ₹' + p.t1 + (p.to_t1 != null ? ' (' + p.to_t1 + '%)' : '')
        + ' <button class="vim-mini vim-out" data-sym="' + p.symbol + '" data-side="' + p.side + '" data-date="' + (p.date || '') + '">exit</button></div>'
        + '</div>';
    }).join("");
    el.innerHTML = head + rows;
    el.querySelectorAll(".vim-out").forEach((b) => b.onclick = (e) => {
      e.stopPropagation();
      const pos = { symbol: b.getAttribute("data-sym"), side: b.getAttribute("data-side"), date: b.getAttribute("data-date") };
      try { chrome.runtime.sendMessage({ __posRemove: true, pos: pos }, () => fetchMyBook()); } catch (err) {}
    });
    el.querySelectorAll(".vim-sw").forEach((row) => row.onclick = () => window.open("https://groww.in/search?q=" + encodeURIComponent(row.getAttribute("data-sym")), "_blank"));
  }
  function fetchWatchlist() {
    try { chrome.runtime.sendMessage({ __watchlist: true }, (r) => { const picks = (r && r.picks) || []; const m = {}; picks.forEach(p => { if (p.bias && p.bias !== "flat") m[p.symbol] = p.bias; }); S.watchlist = m; S.watchlistPicks = picks; renderWatchlist(); }); } catch (e) {}
  }
  function renderWatchlist() {
    const el = $("vim-watch"); if (!el) return;
    const ps = S.watchlistPicks || [];
    if (!ps.length) { el.innerHTML = '<div class="vim-je muted">No catalyst watchlist yet — builds at ~6pm &amp; ~9:10am.</div>'; return; }
    el.innerHTML = ps.map((p) => {
      const up = p.bias === "UP", dn = p.bias === "DOWN";
      const cls = up ? "pos" : dn ? "neg" : "muted", arr = up ? "▲" : dn ? "▼" : "•";
      const cat = p.catalyst ? ` · <i>${p.catalyst}</i>` : "";
      return `<div class="vim-mv" data-sym="${p.symbol}" title="open on Groww"><span><b class="${cls}">${arr} ${p.symbol}</b>${cat}</span><b class="${cls}">${p.bias}</b></div>`;
    }).join("");
    el.querySelectorAll(".vim-mv").forEach((row) => row.onclick = () => window.open("https://groww.in/search?q=" + encodeURIComponent(row.getAttribute("data-sym")), "_blank"));
  }
  function renderMovers() {
    const el = $("vim-movers"); if (!el) return;
    if (!S.movers.length) { el.innerHTML = '<div class="vim-je muted">No movers yet — opens at market hours (server must be running).</div>'; return; }
    el.innerHTML = S.movers.map((m) => {
      const up = m.side === "LONG", cat = m.catalyst ? ` · <i>${m.catalyst}</i>` : "";
      return `<div class="vim-mv" data-sym="${m.symbol}" title="open on Groww"><span><b class="${up ? "pos" : "neg"}">${up ? "▲" : "▼"} ${m.symbol}</b> <span class="muted">${m.stage}</span>${cat}</span><b class="${up ? "pos" : "neg"}">${m.pChange > 0 ? "+" : ""}${Number(m.pChange).toFixed(1)}%</b></div>`;
    }).join("");
    el.querySelectorAll(".vim-mv").forEach((row) => row.onclick = () => window.open("https://groww.in/search?q=" + encodeURIComponent(row.getAttribute("data-sym")), "_blank"));
  }
  function exportCsv() {
    const rows = [["datetime", "symbol", "side", "entry", "stop", "exit", "R"]];
    JOURNAL.forEach((j) => rows.push([new Date(j.t).toISOString(), j.sym, j.side, j.entry, j.stop, j.exit, j.R]));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([rows.map((r) => r.join(",")).join("\n")], { type: "text/csv" }));
    a.download = "vim_journal_" + todayStr() + ".csv"; a.click();
  }
  function fchips(f) {
    if (!f) return "";
    return [["trend", "Trend"], ["vwap", "VWAP"], ["adx", "ADX"], ["mom", "Mom"], ["trigger", "Trigger"], ["news", "News"]]
      .map(([k, lbl]) => `<span class="vim-chip ${f[k] ? "on" : "off"}">${f[k] ? "✓" : "✗"} ${lbl}</span>`).join("");
  }
  function setDot() {
    const dot = $("vim-dot"); if (!dot) return;
    const age = Date.now() - S.lastOk;
    dot.className = !S.lastOk ? "off" : age < 15000 ? "" : age < 60000 ? "stale" : "off";
    dot.title = !S.lastOk ? "no data" : age < 15000 ? "live" : "stale (" + Math.round(age / 1000) + "s)";
  }
  function render(candles, d, open) {
    $("vim-sym").textContent = S.symbol || "—";
    $("vim-price").textContent = S.price ? "₹" + S.price.toFixed(2) : "₹—";
    setDot();
    const bn = $("vim-banner");
    if (open === false && bn) { bn.textContent = "🌙 Market closed — signals resume 9:15 AM IST. (chart below is last session, not live)"; bn.className = "info show"; }
    else if (S.blocked && S.phase === 0 && bn) { bn.textContent = "🛑 Daily limit — no new trades (" + STATS.trades + "/" + CFG.maxTrades + ", " + STATS.cumR.toFixed(1) + "R)"; bn.className = "warn show"; }
    else if (bn) bn.className = "";
    const act = $("vim-action");
    if (SWING_ONLY) {
      // Hero mirrors the swing verdict (the one engine) — no intraday contradiction.
      const sw = S.swing;
      act.textContent = sw ? (sw.action + (sw.side ? " " + sw.side : "")) : (open === false ? "MARKET CLOSED" : "LOADING…");
      act.className = sw ? (sw.action === "BUY" ? "BUY" : sw.action === "SELL" ? "SELL" : "WAIT") : "WAIT";
    } else if (open === false && S.phase === 0) { act.textContent = "MARKET CLOSED"; act.className = "WAIT"; }
    else {
      act.textContent = S.phase === 1 ? "HOLDING LONG" : S.phase === -1 ? "HOLDING SHORT" : d.action === "BUY" ? "BUY NOW" : d.action === "SELL" ? "SELL NOW" : d.action === "HOLD" ? "HOLD" : "WAIT";
      act.className = S.phase === 1 ? "LONG" : S.phase === -1 ? "SHORT" : (d.action === "BUY" ? "BUY" : d.action === "SELL" ? "SELL" : "WAIT");
    }
    const sv = SWING_ONLY ? (S.swing && S.swing.score != null ? S.swing.score : 0) : (d.score != null ? d.score : 0);
    $("vim-scoretext").textContent = sv;
    const fill = $("vim-scorefill"); fill.style.width = Math.min(100, sv) + "%";
    fill.className = sv >= (SWING_ONLY ? 60 : (CFG.minScore || 60)) ? "hi" : sv >= 40 ? "mid" : "";
    const row = (k, v, c) => (v == null ? "" : `<div class="vim-lv ${c}"><div class="k">${k}</div><div class="v">₹${Number(v).toFixed(2)}</div></div>`);
    const ox = (S.oi && S.oi.call_wall && S.oi.put_wall)
      ? ` · OI <b class="neg">R ₹${Math.round(S.oi.call_wall)}</b>/<b class="pos">S ₹${Math.round(S.oi.put_wall)}</b> PCR ${S.oi.pcr}` : "";
    if (SWING_ONLY) {
      // One engine: reason / levels / meta all come from the swing call, never the
      // disabled intraday `d` — so nothing on the panel contradicts the swing box.
      const sw = S.swing, slv = sw && sw.levels, ev = (sw && sw.evidence) || {};
      $("vim-reason").textContent = sw ? (sw.note || "") : "loading daily swing call…";
      $("vim-factors").innerHTML = "";
      $("vim-levels").innerHTML = slv
        ? [row(slv.trigger != null ? "Order" : "Entry", slv.trigger != null ? slv.trigger : slv.entry, "en"),
           row("SL", slv.stop, "sl"), row("T1", slv.target1, "t1"), row("T2", slv.target2, "t2")].join("")
        : "";
      const rs = ev.rel_strength_vs_nifty_pct;
      $("vim-meta").innerHTML = "Trend <b>" + (ev.trend || "?") + "</b> · RSI <b>" + (ev.rsi != null ? ev.rsi : "?") +
        "</b> · RS <b>" + (rs != null ? (rs > 0 ? "+" : "") + rs + "%" : "?") + "</b> · R:R <b>" + (slv ? slv.rr : "?") + "</b>" + ox;
    } else {
      $("vim-reason").textContent = S.phase !== 0 ? ("In trade @ " + S.entry.toFixed(2) + " · " + S.shares + " sh" + (S.t1done ? " · +1/3 booked, stop at breakeven" : "")) : (d.note || ("trend " + (d.trend || "?")));
      $("vim-factors").innerHTML = (S.phase === 0 && d.factors) ? fchips(d.factors) : "";
      $("vim-levels").innerHTML = S.phase !== 0 ? [row("Entry", S.entry, "en"), row("SL", S.stop, "sl"), row("T1", S.t1, "t1"), row("T2", S.t2, "t2")].join("")
        : (d.levels ? [row("Entry", d.levels.entry, "en"), row("SL", d.levels.stop, "sl"), row("T1", d.levels.target1, "t1"), row("T2", d.levels.target2, "t2")].join("") : "");
      const nx = d.news ? ` · News <b class="${d.news === "bullish" ? "pos" : d.news === "bearish" ? "neg" : ""}">${d.news}${(d.warn || d.eventRisk) ? " ⚠" : ""}</b>` : "";
      const cx = d.catalystBias ? ` · 🎯 Catalyst <b class="${d.catalystBias === "UP" ? "pos" : "neg"}">${d.catalystBias}</b>` : "";
      $("vim-meta").innerHTML = `Trend <b>${d.regime || d.trend || "?"}</b> · ADX <b>${d.adx != null ? d.adx : "?"}</b> · RSI <b>${d.rsi != null ? d.rsi : "?"}</b> · Size <b>${S.shares}</b> sh${nx}${cx}${ox}`;
    }
    renderSwing();  // keep the authoritative daily-swing call painted each tick
    ensureChart();
    if (S.series && candles.length) { S.series.setData(candles.map((c) => ({ time: c.t + IST, open: c.o, high: c.h, low: c.l, close: c.c }))); drawLevels(); S.chart.timeScale().fitContent(); }
  }

  async function refresh() {
    ensurePanel(); rolloverIfNewDay(); setDot();
    if (S.unsupported || !S.url || !S.symbol) {
      const act = $("vim-action"); if (act) { act.textContent = S.unsupported ? "NOT A STOCK" : "OPEN A STOCK"; act.className = "WAIT"; }
      const rc = $("vim-reason"); if (rc) rc.textContent = S.unsupported
        ? "This chart isn't an NSE equity — open a stock (e.g. GRANULES) to get signals."
        : "Open an NSE stock chart on Groww to begin.";
      const sy = $("vim-sym"); if (sy) sy.textContent = S.unsupported ? "unsupported" : "—";
      const lv = $("vim-levels"); if (lv) lv.innerHTML = "";
      const fc = $("vim-factors"); if (fc) fc.innerHTML = "";
      const sw = $("vim-swing"); if (sw) sw.innerHTML = "";
      heartbeat(null, 0);
      return;
    }
    if (!S.news.sentiment && S.symbol) fetchNews();
    if (!S.swing && S.symbol) fetchSwing();
    renderSwing();  // swing call comes from the server (daily data) — show it even when the market is closed / no live candles
    try {
      const candles = await fetchCandles(S.interval);
      if (!candles.length) return;
      S.lastOk = Date.now();
      const forming = candles[candles.length - 1];
      const closed = candles.length > 1 ? candles.slice(0, -1) : candles;  // signal on CLOSED bars
      S.price = forming.c;
      const bias = S.watchlist[S.symbol];   // today's catalyst direction for this stock, if any
      const preferredSide = bias === "UP" ? "LONG" : bias === "DOWN" ? "SHORT" : null;
      let d;
      if (CFG.strategy === "scanner") {
        const htfInt = S.interval < 15 ? 15 : S.interval * 4;
        let htf = "FLAT"; try { htf = Algos.htfTrendOf(await fetchCandles(htfInt)); } catch (e) {}
        d = Algos.swingDecide(closed, { minScore: CFG.minScore, htfTrend: htf });
      } else if (CFG.strategy === "vim") {
        d = Algos.vimDecide(closed, { interval: S.interval, orMinutes: CFG.orMinutes, equity: CFG.equity, riskPct: CFG.riskPct, minADX: CFG.minADX, stopATR: CFG.stopATR, r1: CFG.r1, r2: CFG.r2 });
      } else {
        d = Algos.signalDecide(closed, { minScore: CFG.minScore, stopATR: CFG.stopATR, r1: CFG.r1, r2: CFG.r2, news: S.news, preferredSide });
      }
      d.catalystBias = bias || null;
      if (d.levels) { const risk = Math.abs(d.levels.entry - d.levels.stop) || 1; S.shares = d.shares || Math.floor((CFG.riskPct / 100 * CFG.equity) / risk); }
      else S.shares = 0;
      const open = marketOpen();
      if (open) machine(forming, d);           // only trade during market hours
      else if (S.phase !== 0) closeTrade(floatingR(), "EOD");  // square off at close
      render(candles, d, open);
      heartbeat(d, closed.length);
    } catch (err) { S.lastOk = 0; setDot(); heartbeat(null, 0); }
  }

  function init() {
    loadCfg(() => loadStats(() => {
      document.addEventListener("mousemove", onDocMove);
      document.addEventListener("mouseup", onDocUp);
      window.addEventListener("resize", resizeChart);
      build();
      setInterval(refresh, 4000);
      setInterval(ensurePanel, 3000);
      setInterval(setDot, 2000);
      setInterval(syncJournal, 120000);
      setInterval(fetchMovers, 120000);
      setInterval(fetchWatchlist, 300000);
      setTimeout(refresh, 1500);
    }));
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
