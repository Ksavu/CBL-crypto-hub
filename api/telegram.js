// Telegram webhook: POST /api/telegram  (set with setWebhook + secret_token, see TELEGRAM_SETUP.md)
const crypto = require("crypto");
const { runScan, detect } = require("./_lib/scanner");
const { card, auditCard, HELP, esc, cb, uncb, devReportMsg, radarMsg, lbMsg, callsMsg, shortA, chainName } = require("./_lib/format");
const Calls = require("./_lib/calls");
const WT = require("./_lib/wallets");
const { runAudit } = require("./audit");
const db = require("./_lib/db");
const W = require("./_lib/watch");
const TradeUI = require("./_lib/tradebot");
const TradeT = require("./_lib/trade");

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
const SITE = () => (process.env.SITE_URL || "https://cryptobarlounge.space").replace(/\/$/, "");
const AUDIT_CHAIN = { poly: "polygon", matic: "polygon", polygon: "polygon", arb: "arbitrum", arbitrum: "arbitrum", op: "optimism", optimism: "optimism", avax: "avalanche", avalanche: "avalanche",
  linea: "linea", scroll: "scroll", zksync: "zksync", blast: "blast", mantle: "mantle", gnosis: "gnosis", xdai: "gnosis", celo: "celo", ftm: "fantom", fantom: "fantom", sonic: "sonic", opbnb: "opbnb",
  cronos: "cronos", mode: "mode", uni: "unichain", unichain: "unichain", bera: "berachain", berachain: "berachain", abstract: "abstract", ink: "ink", taiko: "taiko", moonbeam: "moonbeam", kaia: "kaia", hyper: "hyperevm", hyperevm: "hyperevm", zkevm: "polygonzkevm", ely: "elysium", elysium: "elysium" };
const CHAIN = { eth: "ethereum", ethereum: "ethereum", bsc: "bsc", bnb: "bsc", base: "base", rh: "robinhood", robinhood: "robinhood", ely: "elysium", elysium: "elysium", sol: "solana", solana: "solana", lunc: "terraclassic", terra: "terraclassic", terraclassic: "terraclassic",
  arb: "arbitrum", arbitrum: "arbitrum", poly: "polygon", matic: "polygon", polygon: "polygon", op: "optimism", optimism: "optimism", avax: "avalanche", avalanche: "avalanche",
  linea: "linea", blast: "blast", zksync: "zksync", scroll: "scroll", mantle: "mantle", sonic: "sonic", uni: "unichain", unichain: "unichain", cro: "cronos", cronos: "cronos", xrpl: "xrpl", xrp: "xrpl" };
const TERRA_RE = /\bterra1(?:[02-9ac-hj-np-z]{58}|[02-9ac-hj-np-z]{38})\b/i, XRPL_RE = /\b(?:[A-Za-z0-9]{1,20}\.)?r[1-9A-HJ-NP-Za-km-z]{24,34}\b/, EVM_RE = /\b0x[a-fA-F0-9]{40}\b/, SOL_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;
const seen = new Map(), users = new Map(); // per warm instance

function tg(method, body) {
  return fetch(`https://api.telegram.org/bot${TOKEN()}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }).then((r) => r.json()).catch(() => null);
}
const TB = TradeUI.make(tg);
const BOT_USER = () => (process.env.TELEGRAM_BOT_USERNAME || "").replace(/^@/, "");
// Scan cards get trade buttons (DM) or a "trade in DM" link (groups).
async function withTrade(c, r, msg) {
  try {
    const dm = msg.chat.type === "private", row = dm && msg.from ? await TradeT.getRow(msg.from.id).catch(() => null) : null;
    const rows = TradeUI.tradeRows(r, dm, BOT_USER(), TradeT.settings(row));
    if (rows.length) c.reply_markup = { inline_keyboard: [...rows, ...((c.reply_markup && c.reply_markup.inline_keyboard) || [])] };
  } catch (e) {}
  return c;
}
function findCA(text) {
  const m = (text || "").match(TERRA_RE) || (text || "").match(XRPL_RE) || (text || "").match(EVM_RE) || (text || "").match(SOL_RE);
  return m && detect(m[0]) ? m[0] : null;
}
function limited(uid) {
  const now = Date.now(), a = (users.get(uid) || []).filter((t) => now - t < 60000);
  a.push(now); users.set(uid, a);
  if (users.size > 2000) users.delete(users.keys().next().value);
  return a.length > 10;
}
function safeEq(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function reply(msg, text, extra) {
  return tg("sendMessage", { chat_id: msg.chat.id, text, parse_mode: "HTML", disable_web_page_preview: true,
    reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, ...extra });
}

// Add a token to a user's watchlist. Alerts go to the user's DM, so the bot must be able to message them first.
async function watchFlow(user, ca, chain, say) {
  if (!db.on()) return say("Alerts are not set up yet.");
  if (limited(user.id)) return say("Slow down a little.");
  const ok = await tg("sendMessage", { chat_id: user.id, text: "👁 Setting up your alert..." });
  if (!ok || !ok.ok) return say("I can't message you privately yet. Open the bot, press Start, then try again.");
  try {
    const r = await W.addWatch(user.id, ca, chain);
    if (r.dup) return void (await tg("sendMessage", { chat_id: user.id, text: "Already on your watchlist." }));
    if (r.full) return void (await tg("sendMessage", { chat_id: user.id, text: `Your watchlist is full (${r.max}). Use /list to remove one.` }));
    const t = r.res.token;
    await tg("sendMessage", { chat_id: user.id, parse_mode: "HTML", text: `✅ Watching <b>${esc(t.name)}</b>${t.symbol ? ` (${esc(t.symbol)})` : ""}.\nI'll message you here if liquidity is pulled, the price crashes, the deployer sells, the token turns into a honeypot, the tax jumps or the risk score drops.` });
    return say("Added. Alerts will arrive in your DM.");
  } catch (e) { return say(e.status ? e.message : "Could not add it. Try again."); }
}

// Radar rows for /radar; the bonding-curve list rides along as rows.curve.
async function radarRows(mode) {
  if (mode === "curve") { const rows = []; rows.curve = (await require("./_lib/curves").read({ refresh: false })).rows; return rows; }
  return (await require("./_lib/radar").read({ refresh: false })).rows;
}
// Wallet tracker: alerts go to the user's DM.
const walletArg = (args) => args.find((a) => WT.familyOf(a));
async function trackFlow(user, addr, chain, label, say) {
  if (!db.on()) return say("Alerts are not set up yet.");
  if (limited(user.id)) return say("Slow down a little.");
  const ok = await tg("sendMessage", { chat_id: user.id, text: "👤 Setting up wallet tracking… (checking which chains it uses)" });
  if (!ok || !ok.ok) return say("I can't message you privately yet. Open the bot, press Start, then try again.");
  try {
    const r = await WT.addTrack(user.id, addr, label, chain);
    if (r.dup) return void (await tg("sendMessage", { chat_id: user.id, text: "You already track this wallet." }));
    if (r.full) return void (await tg("sendMessage", { chat_id: user.id, text: `You track ${r.max} wallets already. Use /wallets to remove one.` }));
    const where = r.family === "evm" ? r.chains.map(chainName).join(", ") : chainName(r.family);
    await tg("sendMessage", { chat_id: user.id, parse_mode: "HTML", disable_web_page_preview: true, text: `✅ Tracking ${label ? "<b>" + esc(label) + "</b> " : ""}<code>${esc(r.address)}</code>\nChains: ${esc(where)}\n\nI'll message you here when it buys, sells, creates a new token or sends tokens out. Checks run every few minutes.${r.family === "evm" ? "\n<i>Wrong chain? Use</i> <code>/track " + esc(r.address) + " base</code> <i>to add one.</i>" : ""}` });
    return say("Tracking. Alerts will arrive in your DM.");
  } catch (e) {
    if (e.status) return say(e.message);
    console.error("track error", e && e.stack || e);
    const m = String((e && e.message) || "");
    if (/PGRST20|schema cache|does not exist|DB 404/i.test(m)) return say("Wallet tracking isn't set up yet: the wallets/tracked tables are missing in Supabase (run the end of supabase.sql).");
    return say("Could not track it. Try again." + (/^DB \d+/.test(m) ? " (" + m.slice(0, 60) + ")" : ""));
  }
}
async function doWallet(msg, addr, chain) {
  if (limited(msg.from.id)) return void (await reply(msg, "⏳ Slow down a little. Try again in a minute."));
  tg("sendChatAction", { chat_id: msg.chat.id, action: "typing" });
  try {
    const r = await WT.devReport(addr, chain, Date.now() + 35000);
    const tracked = db.on() ? (await WT.listTracks(msg.from.id).catch(() => [])).some((t) => t.address === r.address) : false;
    const c = devReportMsg(r, SITE(), tracked);
    await reply(msg, c.text, { reply_markup: c.reply_markup });
  } catch (e) { if (!e.status) console.error("wallet error", e && e.stack || e); await reply(msg, "⚠️ " + esc(e.status ? e.message : "Could not load this wallet. Try again.")); }
}

async function doAudit(msg, ca, chain) {
  if (limited(msg.from.id)) return void (await reply(msg, "⏳ Slow down a little. Try again in a minute."));
  tg("sendChatAction", { chat_id: msg.chat.id, action: "typing" });
  try {
    const r = await runAudit({ ca, chain });
    const c = auditCard(r, SITE());
    await reply(msg, c.text, { reply_markup: c.reply_markup });
  } catch (e) { await reply(msg, esc(e.status ? e.message : "Audit failed. Try again.")); }
}

async function doScan(msg, ca, chain, explicit, noCall) {
  const group = msg.chat.type !== "private";
  if (limited(msg.from.id)) { if (!group || explicit) await reply(msg, "⏳ Slow down a little. Try again in a minute."); return; }
  const k = msg.chat.id + "|" + ca.toLowerCase();
  if (group && !explicit && Date.now() - (seen.get(k) || 0) < 45000) return; // avoid group spam
  seen.set(k, Date.now()); if (seen.size > 2000) seen.delete(seen.keys().next().value);
  tg("sendChatAction", { chat_id: msg.chat.id, action: "typing" });
  try {
    const deep = detect(ca) === "sol" && !!process.env.HELIUS_API_KEY;
    const r = await runScan(ca, chain, deep ? { noDeep: true } : undefined); // fast first answer
    require("./_lib/points").scan(msg.from, ca).catch(() => {});
    // Groups: the first person to post a token gets the call (shown on the card, tracked for X alerts and /lb).
    const call = group && !noCall && db.on() ? await Calls.record(msg.chat, msg.from, r, msg.message_id).catch((e) => { console.error("call record", e && e.message); return null; }) : null;
    const c = await withTrade(card(r, SITE(), { pending: deep, call }), r, msg);
    const sent = await reply(msg, c.text, { reply_markup: c.reply_markup });
    if (!group && TradeT.on()) await TB.autoBuy(msg, r).catch((e) => console.error("auto buy", e && e.message)); // Settings → Auto buy
    if (deep && sent && sent.ok) { // then fill in the slow Solana deep scan
      const full = await runScan(ca, chain).catch(() => null);
      if (full) { const c2 = await withTrade(card(full, SITE(), { call }), full, msg);
        await tg("editMessageText", { chat_id: msg.chat.id, message_id: sent.result.message_id, text: c2.text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: c2.reply_markup }); }
      else await tg("editMessageText", { chat_id: msg.chat.id, message_id: sent.result.message_id, text: c.text.replace("🧬 Deep scan running… (holders, snipers, bundlers)", "🧬 Deep scan unavailable"), parse_mode: "HTML", disable_web_page_preview: true, reply_markup: c.reply_markup });
    }
  } catch (e) {
    if (!e.status) console.error("scan error", e && e.stack || e);
    if (e.status === 404 && WT.familyOf(ca) && (!group || explicit)) return void (await reply(msg, `⚠️ ${esc(e.message)}\n\nIf <code>${esc(shortA(ca))}</code> is a <b>wallet</b>, not a token, I can show its activity or track it.`,
      { reply_markup: { inline_keyboard: [[{ text: "📊 Wallet activity", callback_data: "v:" + cb(WT.normAddr(ca)) }, { text: "👤 Track wallet", callback_data: "t:" + cb(WT.normAddr(ca)) }]] } }));
    if (!group || explicit) await reply(msg, "⚠️ " + esc(e.status ? e.message : "Scan failed. Try again."));
  }
}

async function onMessage(msg) {
  if (!msg || !msg.chat || !msg.from || msg.from.is_bot) return;
  const text = msg.text || msg.caption || "";
  if (msg.reply_to_message) { // answers to ✏️ buy/sell/withdraw/settings prompts
    const rp = await TB.replyPrompt(msg);
    if (rp && rp.ca) return void (await doScan(msg, rp.ca, rp.chain || "auto", true));
    if (rp) return;
  }
  const cmd = text.match(/^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/);
  const me = process.env.TELEGRAM_BOT_USERNAME;
  if (cmd) {
    if (cmd[2] && me && cmd[2].toLowerCase() !== me.toLowerCase().replace(/^@/, "")) return; // meant for another bot
    const name = cmd[1].toLowerCase(), args = (cmd[3] || "").trim().split(/\s+/).filter(Boolean);
    // Deep links from the website: t.me/<bot>?start=track_<wallet>[_<chain>] or ?start=w_<wallet>
    const sp = name === "start" && args[0] ? args[0].match(/^(track|w)_([A-Za-z0-9]{25,64})(?:_([a-z]+))?$/) : null;
    require("./_lib/points").seen(msg.from).catch(() => {});
    if (name === "liq" || name === "liquidation" || name === "dca") { const m = require("./_lib/coinmath")[name === "dca" ? "dca" : "liq"](args); return void (await reply(msg, m.text, m.reply_markup ? { reply_markup: m.reply_markup } : undefined)); }
    if (name === "mintmelt" || name === "bnb" || (name === "start" && args[0] === "mintmelt")) { const m = require("./_lib/promo").msg("mintmelt"); return void (await reply(msg, m.text, { reply_markup: m.reply_markup })); }
    if (name === "game" || name === "galaxy" || (name === "start" && args[0] === "game")) { const m = require("./_lib/promo").msg(); return void (await reply(msg, m.text, { reply_markup: m.reply_markup })); }
    if (name === "points" || (name === "start" && args[0] === "points")) { const m = await require("./_lib/points").pointsMsg(msg.from.id); return void (await reply(msg, m.text, { reply_markup: m.reply_markup })); }
    if (name === "rank") { const m = await require("./_lib/points").rankMsg(msg.chat.type === "private" ? null : msg.chat.id, tg); return void (await reply(msg, m.text)); }
    if (name === "start" && args[0] && await TB.start(args[0], msg)) return;
    if (await TB.command(name, args, msg, BOT_USER())) return;
    if (sp && WT.familyOf(sp[2])) {
      const ch = sp[3] && CHAIN[sp[3]] ? CHAIN[sp[3]] : undefined;
      if (sp[1] === "w") return void (await doWallet(msg, sp[2], ch));
      return void (await trackFlow(msg.from, sp[2], ch, null, (m) => reply(msg, esc(m))));
    }
    if (name === "start" || name === "help") return void (await reply(msg, HELP));
    if (name === "scan" || name === "s" || name === "check") {
      let ca = args.map(findCA).find(Boolean);
      if (!ca && msg.reply_to_message) ca = findCA(msg.reply_to_message.text || msg.reply_to_message.caption);
      if (!ca) return void (await reply(msg, "Send a contract address, for example:\n<code>/scan 0x… bsc</code>"));
      const ch = args.map((a) => CHAIN[a.toLowerCase()]).find(Boolean) || "auto";
      return void (await doScan(msg, ca, ch, true));
    }
    if (name === "audit" || name === "a") {
      let ca = args.map((a) => (/^0x[a-fA-F0-9]{40}$/.test(a) ? a : null)).find(Boolean);
      if (!ca && msg.reply_to_message) ca = ((msg.reply_to_message.text || msg.reply_to_message.caption || "").match(/0x[a-fA-F0-9]{40}/) || [])[0];
      if (!ca) return void (await reply(msg, "Send an EVM contract address, for example:\n<code>/audit 0x… bsc</code>"));
      return void (await doAudit(msg, ca, args.map((a) => AUDIT_CHAIN[a.toLowerCase()] || CHAIN[a.toLowerCase()]).find(Boolean) || "auto"));
    }
    if (name === "watch") {
      let ca = args.map(findCA).find(Boolean);
      if (!ca && msg.reply_to_message) ca = findCA(msg.reply_to_message.text || msg.reply_to_message.caption);
      if (!ca) return void (await reply(msg, "Usage: <code>/watch &lt;address&gt;</code>"));
      const ch = args.map((a) => CHAIN[a.toLowerCase()]).find(Boolean) || "auto";
      return void (await watchFlow(msg.from, ca, ch, (m) => reply(msg, esc(m))));
    }
    if (name === "unwatch") {
      const ca = args.map(findCA).find(Boolean);
      if (!ca || !db.on()) return void (await reply(msg, "Usage: <code>/unwatch &lt;address&gt;</code>"));
      await W.removeWatch(msg.from.id, ca);
      return void (await reply(msg, "Removed from your watchlist."));
    }
    if (name === "track" || name === "follow") {
      let w = walletArg(args);
      if (!w && msg.reply_to_message) w = ((msg.reply_to_message.text || "").split(/\s+/)).find((a) => WT.familyOf(a));
      if (!w) return void (await reply(msg, "Usage: <code>/track &lt;wallet&gt; [chain] [name]</code>\nExample: <code>/track 0xAbC… base Dev of PEPE</code>"));
      const ch = args.map((a) => CHAIN[a.toLowerCase()]).find(Boolean);
      const label = args.filter((a) => a !== w && !CHAIN[a.toLowerCase()]).join(" ").slice(0, 24) || null;
      return void (await trackFlow(msg.from, w, ch, label, (m) => reply(msg, esc(m))));
    }
    if (name === "untrack" || name === "unfollow") {
      const w = walletArg(args);
      if (!w || !db.on()) return void (await reply(msg, "Usage: <code>/untrack &lt;wallet&gt;</code>"));
      await WT.removeTrack(msg.from.id, w);
      return void (await reply(msg, "Stopped tracking that wallet."));
    }
    if (name === "wallets" || name === "tracked") {
      if (!db.on()) return void (await reply(msg, "Alerts are not set up yet."));
      const ws = await WT.listTracks(msg.from.id);
      if (!ws.length) return void (await reply(msg, "You don't track any wallets yet. Use <code>/track &lt;wallet&gt;</code> or tap 👤 Track dev on a scan."));
      return void (await reply(msg, `<b>Tracked wallets</b> (${ws.length}/${WT.MAX_TRACK})\nTap to stop tracking:`, { reply_markup: { inline_keyboard:
        ws.map((w) => [{ text: `❌ ${w.label ? w.label + " · " : ""}${shortA(w.address)} · ${WT.familyOf(w.address)}`, callback_data: "x:" + cb(w.address) }]) } }));
    }
    if (name === "wallet" || name === "w" || name === "dev") {
      const w = walletArg(args) || (msg.reply_to_message && (msg.reply_to_message.text || "").split(/\s+/).find((a) => WT.familyOf(a)));
      if (!w) return void (await reply(msg, "Usage: <code>/wallet &lt;wallet&gt; [chain]</code>"));
      return void (await doWallet(msg, w, args.map((a) => CHAIN[a.toLowerCase()]).find(Boolean)));
    }
    if (name === "alert" || name === "alerts" || name === "unalert") { // price / market-cap alerts by DM
      if (!db.on()) return void (await reply(msg, "Alerts need the database."));
      const O = require("./_lib/orders"), dmNote = msg.chat.type !== "private" ? `\n\n<i>Alerts arrive in DM: open @${esc(BOT_USER())} and press Start once.</i>` : "";
      try {
        if (name === "alerts") {
          const l = await O.alerts(msg.from.id);
          if (!l.length) return void (await reply(msg, "🔔 No alerts. Set one: <code>/alert &lt;address&gt; 2x</code>"));
          return void (await reply(msg, "🔔 <b>Your alerts</b>\n" + l.map((o, i) => `${i + 1}. ${esc(o.params.sym || shortA(o.token))} · ${esc(o.params.label)} ${o.params.dir === "up" ? "📈" : "📉"} · id ${o.id}`).join("\n") + "\n\nRemove: <code>/unalert &lt;id&gt;</code>"));
        }
        if (name === "unalert") {
          if (!/^\d+$/.test(args[0] || "")) return void (await reply(msg, "Usage: <code>/unalert &lt;id&gt;</code> (ids are in /alerts)"));
          await db.patch("bot_orders", `tg_id=eq.${msg.from.id}&kind=eq.alert&id=eq.${args[0]}`, { active: false });
          return void (await reply(msg, "✅ Alert removed."));
        }
        const ca = args[0], spec = args.slice(1).join(" ");
        if (!ca || !detect(ca) || !spec) return void (await reply(msg, "🔔 <b>Price alerts</b>\n<code>/alert &lt;address&gt; 2x</code> · price doubles\n<code>/alert &lt;address&gt; +50%</code> / <code>-30%</code>\n<code>/alert &lt;address&gt; mc 1m</code> · market cap hits $1M\n<code>/alert &lt;address&gt; $0.01</code> · price target\n\n/alerts · list · /unalert &lt;id&gt; · remove"));
        const r = await O.addAlert(msg.from.id, ca, spec);
        const f = (n) => (r.metric === "mc" ? "$" + (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : Math.round(n / 1e3) + "K") : "$" + Number(n).toPrecision(4));
        return void (await reply(msg, `🔔 Alert set: <b>${esc(r.sym || "token")}</b> ${esc(r.label)} ${r.dir === "up" ? "📈" : "📉"}\n${r.metric === "mc" ? "Market cap" : "Price"} now ${f(r.now)} → alert at ${f(r.target)}. Checked every 5 minutes.${dmNote}`));
      } catch (e) { return void (await reply(msg, "⚠️ " + esc(e.message))); }
    }
    if (name === "refpaid" || name === "refclaims") { // referral payouts queued for manual payment (admins)
      if (!require("./_lib/trendpost").isAdmin(msg.from.id)) return;
      try {
        if (name === "refclaims") { const l = (await db.select("bot_ref_claims", "status=eq.pending&select=*&order=id.asc&limit=20")) || []; return void (await reply(msg, l.length ? "💰 <b>Pending referral claims</b>\n" + l.map((c) => `#${c.id} · user <code>${c.tg_id}</code> · ${c.amount_raw} raw · ${c.chain}`).join("\n") : "No pending claims.")); }
        if (!args[0]) return void (await reply(msg, "Usage: <code>/refpaid &lt;id&gt; &lt;tx&gt;</code>"));
        const cl = await require("./_lib/refs").markPaid(args[0], args[1]);
        await tg("sendMessage", { chat_id: cl.tg_id, parse_mode: "HTML", text: `✅ Your referral claim #${cl.id} was paid to your Bartender wallet.${args[1] ? "\nTx: <code>" + esc(args[1]) + "</code>" : ""}` });
        return void (await reply(msg, `✅ Claim #${cl.id} marked paid.`));
      } catch (e) { return void (await reply(msg, "⚠️ " + esc(e.message))); }
    }
    if (name === "recap") { // daily recap: preview, or "/recap now" to post it in the channel (admins)
      if (!require("./_lib/trendpost").isAdmin(msg.from.id)) return;
      try {
        if ((args[0] || "").toLowerCase() === "now") { const r = await require("./_lib/recap").job(SITE(), tg, true); return void (await reply(msg, "☀️ Recap: " + esc(r.recap))); }
        const m = await require("./_lib/recap").build(SITE()); return void (await reply(msg, m.text, { reply_markup: m.reply_markup }));
      } catch (e) { return void (await reply(msg, "⚠️ " + esc(e.message))); }
    }
    if (["boost", "unboost", "boosts", "trendpost"].includes(name)) { // CBL Trending paid spots (admins only, set ADMIN_IDS)
      const TP = require("./_lib/trendpost");
      if (!TP.isAdmin(msg.from.id)) return void (await reply(msg, "🔥 Want your token in <b>CBL Trending</b>? " + (process.env.TRENDING_CONTACT ? "Contact " + esc(process.env.TRENDING_CONTACT) : "Contact the CBL team.")));
      try {
        if (name === "boosts") { const l = await TP.boosts(); return void (await reply(msg, l.length ? "🔥 <b>Active boosts</b>\n" + l.map((b) => `• <code>${esc(b.ca)}</code> ${b.sym ? "$" + esc(b.sym) : ""} · ${Math.max(1, Math.round((b.until - Date.now()) / 36e5))}h left`).join("\n") : "No active boosts.")); }
        if (name === "unboost") { if (!args[0]) return void (await reply(msg, "Usage: <code>/unboost &lt;address&gt;</code>")); await TP.removeBoost(args[0]); return void (await reply(msg, "✅ Removed. The channel post updates within 5 minutes.")); }
        if (name === "trendpost") { const m = await TP.build(SITE()); return void (await reply(msg, m.text, { reply_markup: m.reply_markup })); } // preview
        const ca = args[0], hours = Math.min(720, Math.max(1, Number(args[1]) || 24));
        if (!ca || !detect(ca)) return void (await reply(msg, "Usage: <code>/boost &lt;address&gt; [hours] [chain]</code>\nExample: <code>/boost 4eCe…tWTL 24</code>"));
        let chain = CHAIN[(args[2] || "").toLowerCase()] || null, sym = null;
        const r = await runScan(ca, chain || "auto", { noDeep: true }).catch(() => null);
        if (r) { chain = chain || r.chain; sym = r.token && r.token.symbol; }
        await TP.addBoost(ca, hours, chain, sym);
        return void (await reply(msg, `🔥 Boosted ${sym ? "$" + esc(sym) : esc(ca)} for ${hours}h. It shows on top of CBL Trending within 5 minutes.`));
      } catch (e) { return void (await reply(msg, "⚠️ " + esc(e.message))); }
    }
    if (name === "radar" || name === "trending") {
      if (limited(msg.from.id)) return void (await reply(msg, "⏳ Slow down a little. Try again in a minute."));
      const a0 = (args[0] || "").toLowerCase(), mode = /^(bond|pump|launch)/.test(a0) ? "curve" : ["safe", "trending", "new", "gainers", "curve"].find((m) => a0.startsWith(m.slice(0, 3))) || (name === "trending" ? "trending" : "safe");
      tg("sendChatAction", { chat_id: msg.chat.id, action: "typing" });
      try { const c = radarMsg(await radarRows(mode), mode, SITE()); return void (await reply(msg, c.text, { reply_markup: c.reply_markup })); }
      catch (e) { console.error("radar error", e && e.stack || e); return void (await reply(msg, "Radar is unavailable right now. Try again in a minute.")); }
    }
    if (name === "lb" || name === "leaderboard" || name === "top") {
      if (msg.chat.type === "private") return void (await reply(msg, "Leaderboards are per group. Add me to a group, post contract addresses there, then use /lb in the group."));
      if (!db.on()) return void (await reply(msg, "Calls are not set up yet."));
      const a = (args[0] || "7d").toLowerCase(), days = /^all/.test(a) ? 0 : /^24|^1d|^day/.test(a) ? 1 : /^30|^m/.test(a) ? 30 : 7;
      const c = lbMsg(await Calls.leaderboard(msg.chat.id, days), days, msg.chat.title);
      return void (await reply(msg, c.text, { reply_markup: c.reply_markup }));
    }
    if (name === "calls" || name === "mycalls") {
      if (msg.chat.type === "private") return void (await reply(msg, "Use /calls inside a group to see calls made there."));
      if (!db.on()) return void (await reply(msg, "Calls are not set up yet."));
      const u = msg.reply_to_message && msg.reply_to_message.from && !msg.reply_to_message.from.is_bot ? msg.reply_to_message.from : msg.from;
      return void (await reply(msg, callsMsg(await Calls.userCalls(msg.chat.id, u.id), u.username ? "@" + u.username : u.first_name || "you")));
    }
    if (name === "buybot") { // group buy-bot: post every buy of the group's token
      if (msg.chat.type === "private" || !db.on()) return void (await reply(msg, "🟢 <b>CBL Buy Bot</b>\nAdd me to your token's group, make me admin, then send there:\n<code>/buybot &lt;token address&gt;</code>"));
      const BB = require("./_lib/buybot"), m = await tg("getChatMember", { chat_id: msg.chat.id, user_id: msg.from.id });
      const g = await BB.get(msg.chat.id).catch(() => null), sub = (args[0] || "").toLowerCase();
      if (!sub) return void (await reply(msg, g ? `🟢 <b>Buy bot</b> ${g.active ? "on" : "off"} · <b>${esc(g.sym || "")}</b> (${esc(g.chain)})\n<code>${esc(g.token)}</code>\nMin buy: $${g.min_usd} · ${esc(g.emoji)} per $${g.step_usd}${g.media ? " · media set" : ""}\n\n<code>/buybot &lt;address&gt;</code> · change token\n<code>/buybot min 50</code> · only buys over $50\n<code>/buybot emoji 🚀</code> · <code>/buybot step 20</code> · one emoji per $20\n<code>/buybot media &lt;image/gif url&gt;</code> · <code>/buybot media off</code>\n<code>/buybot off</code> / <code>on</code>` : "🟢 Send <code>/buybot &lt;token address&gt;</code> to post every buy here."));
      if (!m || !m.ok || !["creator", "administrator"].includes(m.result.status)) return void (await reply(msg, "Only group admins can change the buy bot."));
      try {
        if (detect(args[0])) { const r = await BB.set(msg.chat.id, args[0]); return void (await reply(msg, `✅ Buy bot on for <b>${esc(r.sym)}</b> (${esc(r.chain)}). Every buy over $${g ? g.min_usd : 10} will be posted here${r.chain === "solana" ? " instantly" : " (checked every 5 minutes)"}.\nSettings: <code>/buybot</code>`)); }
        if (!g) return void (await reply(msg, "Set a token first: <code>/buybot &lt;token address&gt;</code>"));
        if (sub === "off" || sub === "on") { await BB.patch(msg.chat.id, { active: sub === "on" }); return void (await reply(msg, sub === "on" ? "✅ Buy bot on." : "⏸ Buy bot off.")); }
        if (sub === "min" && Number(args[1]) >= 0) { await BB.patch(msg.chat.id, { min_usd: Math.round(Number(args[1])) }); return void (await reply(msg, `✅ Posting buys over $${Math.round(Number(args[1]))}.`)); }
        if (sub === "step" && Number(args[1]) >= 1) { await BB.patch(msg.chat.id, { step_usd: Math.round(Number(args[1])) }); return void (await reply(msg, `✅ One emoji per $${Math.round(Number(args[1]))}.`)); }
        if (sub === "emoji" && args[1]) { await BB.patch(msg.chat.id, { emoji: String(args[1]).slice(0, 8) }); return void (await reply(msg, `✅ Emoji: ${esc(String(args[1]).slice(0, 8))}`)); }
        if (sub === "media") { const u = args[1] || ""; if (u !== "off" && !/^https:\/\/\S+$/i.test(u)) return void (await reply(msg, "Send an https link to an image or gif, or <code>/buybot media off</code>.")); await BB.patch(msg.chat.id, { media: u === "off" ? null : u }); return void (await reply(msg, u === "off" ? "✅ Media removed." : "✅ Media set.")); }
        return void (await reply(msg, "Unknown option. Send <code>/buybot</code> for help."));
      } catch (e) { return void (await reply(msg, "⚠️ " + esc(e.message))); }
    }
    if (name === "xalerts") {
      if (msg.chat.type === "private" || !db.on()) return void (await reply(msg, "Use this in a group."));
      const m = await tg("getChatMember", { chat_id: msg.chat.id, user_id: msg.from.id });
      if (!m || !m.ok || !["creator", "administrator"].includes(m.result.status)) return void (await reply(msg, "Only group admins can change this."));
      const on = !/^off|^0|^no/i.test(args[0] || "on");
      await Calls.setAlerts(msg.chat.id, on);
      return void (await reply(msg, on ? "🚀 X alerts are on: I'll post when a call hits 2x, 3x, 5x, 10x and more." : "🔕 X alerts are off for this group."));
    }
    if (name === "list" || name === "watchlist") {
      if (!db.on()) return void (await reply(msg, "Alerts are not set up yet."));
      const ws = await W.listWatches(msg.from.id);
      if (!ws.length) return void (await reply(msg, "Your watchlist is empty. Use <code>/watch &lt;address&gt;</code> or tap 👁 Watch on a scan."));
      return void (await reply(msg, `<b>Your watchlist</b> (${ws.length}/${W.MAX_WATCH})\nTap to stop watching:`, { reply_markup: { inline_keyboard:
        ws.map((w) => [{ text: `❌ ${(w.symbol || w.name || w.address).slice(0, 20)} · ${w.chain}`, callback_data: "u:" + cb(w.address) }]) } }));
    }
    return;
  }
  if (msg.chat.type === "private") { // links (pump.fun, DEX Screener, Birdeye, GMGN) and $TICKERS
    const ti = await TB.textInput(msg).catch(() => null);
    if (ti && ti.ca) return void (await doScan(msg, ti.ca, ti.chain || "auto", true));
    if (ti) return;
  }
  const ca = findCA(text);
  if (ca) await doScan(msg, ca, "auto", false);
}

async function onCallback(q) {
  const data = q.data || "";
  if (data[0] === "T" && await TB.callback(q)) return;
  if (data.startsWith("lb:") && q.message) {
    await tg("answerCallbackQuery", { callback_query_id: q.id });
    if (q.message.chat.type === "private" || !db.on()) return;
    const days = Number(data.slice(3)) || 0;
    try { const c = lbMsg(await Calls.leaderboard(q.message.chat.id, days), days, q.message.chat.title);
      // From an X alert: post a new leaderboard; from a leaderboard: switch its period in place.
      if (/Top callers/.test(q.message.text || "")) await tg("editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text: c.text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: c.reply_markup });
      else await tg("sendMessage", { chat_id: q.message.chat.id, text: c.text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: c.reply_markup }); } catch (e) { /* unchanged */ }
    return;
  }
  if (data.startsWith("rd:") && q.message) {
    await tg("answerCallbackQuery", { callback_query_id: q.id });
    try { const c = radarMsg(await radarRows(data.slice(3)), data.slice(3), SITE());
      await tg("editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text: c.text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: c.reply_markup }); } catch (e) { /* unchanged */ }
    return;
  }
  if (/^[txvs]:/.test(data)) {
    const [raw, chain] = data.slice(2).split("|"), a = uncb(raw), k = data[0];
    if (k === "x") {
      if (db.on()) await WT.removeTrack(q.from.id, a).catch(() => {});
      return void (await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Stopped tracking that wallet." }));
    }
    if (k === "t") {
      if (!WT.familyOf(a)) return void (await tg("answerCallbackQuery", { callback_query_id: q.id }));
      await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Setting up wallet tracking..." });
      return void (await trackFlow(q.from, a, chain || undefined, null, (m) => tg("sendMessage", { chat_id: q.from.id, text: m })));
    }
    if (!q.message) return void (await tg("answerCallbackQuery", { callback_query_id: q.id }));
    const m = { chat: q.message.chat, from: q.from, message_id: q.message.message_id };
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: k === "v" ? "Loading wallet..." : "Scanning..." });
    if (k === "v") return void (await doWallet(m, a, chain));
    if (detect(a)) return void (await doScan(m, a, "auto", true, true));
    return;
  }
  if (data.startsWith("w:") || data.startsWith("u:")) {
    const ca = uncb(data.slice(2));
    if (!detect(ca)) return void (await tg("answerCallbackQuery", { callback_query_id: q.id }));
    if (data[0] === "u") {
      if (db.on()) await W.removeWatch(q.from.id, ca).catch(() => {});
      return void (await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Removed from your watchlist." }));
    }
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Setting up alerts..." });
    return void (await watchFlow(q.from, ca, "auto", (m) => tg("answerCallbackQuery", { callback_query_id: q.id, text: m.slice(0, 190), show_alert: true })));
  }
  if (data.startsWith("a:") && q.message) {
    const ca = uncb(data.slice(2));
    if (!/^0x[a-fA-F0-9]{40}$/.test(ca)) return void (await tg("answerCallbackQuery", { callback_query_id: q.id }));
    if (limited(q.from.id)) return void (await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Slow down a little." }));
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Auditing contract..." });
    return void (await doAudit({ chat: q.message.chat, from: q.from, message_id: q.message.message_id }, ca, "auto"));
  }
  if (!data.startsWith("r:") || !q.message) return void (await tg("answerCallbackQuery", { callback_query_id: q.id }));
  const ca = uncb(data.slice(2));
  if (!detect(ca)) return void (await tg("answerCallbackQuery", { callback_query_id: q.id }));
  if (limited(q.from.id)) return void (await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Slow down a little.", show_alert: false }));
  await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Rescanning..." });
  try {
    const edit = (c) => tg("editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text: c.text,
      parse_mode: "HTML", disable_web_page_preview: true, reply_markup: c.reply_markup });
    const deep = detect(ca) === "sol" && !!process.env.HELIUS_API_KEY;
    const r = await runScan(ca, "auto", deep ? { noDeep: true, fresh: true } : undefined);
    const qm = { chat: q.message.chat, from: q.from };
    await edit(await withTrade(card(r, SITE(), { pending: deep }), r, qm));
    if (deep) { const full = await runScan(ca, "auto", { fresh: true }).catch(() => null); if (full) await edit(await withTrade(card(full, SITE()), full, qm)); }
  } catch (e) { /* message not modified or scan failed: ignore */ }
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(200).send("CBL scanner bot");
  if (!TOKEN() || !process.env.TELEGRAM_WEBHOOK_SECRET) return res.status(500).json({ ok: false, error: "Bot not configured" });
  if (!safeEq(req.headers["x-telegram-bot-api-secret-token"], process.env.TELEGRAM_WEBHOOK_SECRET)) return res.status(401).end();
  const u = req.body || {};
  try {
    if (u.callback_query) await onCallback(u.callback_query);
    else if (u.message) await onMessage(u.message);
  } catch (e) { /* always answer 200 so Telegram does not retry */ }
  return res.status(200).json({ ok: true });
};
