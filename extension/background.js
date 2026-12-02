/* MV3 service worker: the ONLY place allowed to fetch cross-origin (content scripts
 * on groww.in cannot, due to the page's CORS). The Groww overlay messages here for
 * live candles and the bot's picks. */
"use strict";

// Optional free Telegram push (content scripts can't call api.telegram.org due to CORS).
async function sendTelegram(token, chat, text) {
  const u = `https://api.telegram.org/bot${token}/sendMessage`;
  const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chat, text }) });
  return await r.json();   // { ok, description, ... } — the REAL Telegram result
}
// Find the chat id of whoever last messaged the bot (after they press Start).
async function telegramChatId(token) {
  const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
  const j = await r.json();
  const ups = (j && j.result) || [];
  for (let i = ups.length - 1; i >= 0; i--) {
    const m = ups[i].message || ups[i].edited_message || (ups[i].my_chat_member);
    const id = m && m.chat && m.chat.id;
    if (id) return String(id);
  }
  return "";
}

// Free phone push via ntfy.sh — no account, just a topic name.
async function sendNtfy(topic, title, text) {
  const r = await fetch("https://ntfy.sh/" + encodeURIComponent(topic), {
    method: "POST",
    headers: { "Title": title || "VIM", "Priority": "high", "Tags": "chart_with_upwards_trend" },
    body: text || ""
  });
  return r.ok;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.__log) {
        try {
          const r = await fetch("http://127.0.0.1:8787/log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ events: msg.events }) });
          sendResponse({ ok: r.ok });
        } catch (e) { sendResponse({ ok: false }); }   // server not running — kept in chrome.storage, synced later
        return;
      }
      if (msg.__watchlist) {
        try { const r = await fetch("http://127.0.0.1:8787/watchlist", { cache: "no-store" }); sendResponse(r.ok ? await r.json() : { picks: [] }); }
        catch (e) { sendResponse({ picks: [] }); }
        return;
      }
      if (msg.__mybook) {
        try { const r = await fetch("http://127.0.0.1:8787/mybook", { cache: "no-store" }); sendResponse(r.ok ? await r.json() : { positions: [] }); }
        catch (e) { sendResponse({ positions: [], error: String(e && e.message || e) }); }
        return;
      }
      if (msg.__posAdd || msg.__posRemove) {
        const ep = msg.__posAdd ? "add" : "remove";
        try { const r = await fetch("http://127.0.0.1:8787/position/" + ep, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg.pos || {}) }); sendResponse(r.ok ? await r.json() : { ok: false }); }
        catch (e) { sendResponse({ ok: false, error: String(e && e.message || e) }); }
        return;
      }
      if (msg.__status) {
        try { const r = await fetch("http://127.0.0.1:8787/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg.status) }); sendResponse({ ok: r.ok }); }
        catch (e) { sendResponse({ ok: false, error: String(e && e.message || e) }); }
        return;
      }
      if (msg.__news) {
        try {
          const r = await fetch("http://127.0.0.1:8787/news?symbol=" + encodeURIComponent(msg.symbol), { cache: "no-store" });
          sendResponse(r.ok ? await r.json() : { sentiment: "neutral", caution: "none" });
        } catch (e) { sendResponse({ sentiment: "neutral", caution: "none" }); }  // server off -> neutral
        return;
      }
      if (msg.__oi) {
        try {
          const r = await fetch("http://127.0.0.1:8787/oi?symbol=" + encodeURIComponent(msg.symbol), { cache: "no-store" });
          sendResponse(r.ok ? await r.json() : null);
        } catch (e) { sendResponse(null); }  // server off / no token -> no walls
        return;
      }
      if (msg.__swing) {
        try {
          const r = await fetch("http://127.0.0.1:8787/swing?symbol=" + encodeURIComponent(msg.symbol), { cache: "no-store" });
          sendResponse(r.ok ? await r.json() : null);
        } catch (e) { sendResponse(null); }  // server off -> no swing verdict
        return;
      }
      if (msg.__ntfy) { const ok = await sendNtfy(msg.topic, msg.title, msg.text); sendResponse({ ok }); return; }
      if (msg.__tgConnect) { const chat = await telegramChatId(msg.token); sendResponse({ ok: !!chat, chat }); return; }
      if (msg.__tg) { const res = await sendTelegram(msg.token, msg.chat, msg.text); sendResponse({ ok: !!(res && res.ok), desc: res && res.description }); return; }
      sendResponse({ ok: false, error: "unknown message" });
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message || e) });
    }
  })();
  return true; // keep the channel open for the async reply
});
