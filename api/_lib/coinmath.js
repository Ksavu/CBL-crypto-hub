// CoinMath (coinmath.me) promotion: calculator link under scan cards, /liq and /dca commands, menu button.
// Every link carries utm_source=cblbot (+ utm_medium per placement) so CoinMath can count the traffic.
// Env (all optional): COINMATH_URL (home), COINMATH_LIQ_URL, COINMATH_DCA_URL (exact calculator pages), COINMATH_OFF=1 hides everything.
const env = (k) => String(process.env[k] || "").trim();
const off = () => /^(1|true|yes)$/i.test(env("COINMATH_OFF"));
const base = () => (env("COINMATH_URL") || "https://coinmath.me").replace(/\/$/, "");
const page = (k) => env(k) || base();

/** Add utm tags (and optional prefill params) to a CoinMath URL. */
function link(u, medium, extra) {
  const x = new URL(u);
  x.searchParams.set("utm_source", "cblbot"); x.searchParams.set("utm_medium", medium); x.searchParams.set("utm_campaign", "cbl");
  Object.entries(extra || {}).forEach(([k, v]) => { if (v != null && v !== "") x.searchParams.set(k, String(v)); });
  return x.toString();
}
const liqUrl = (medium, extra) => link(page("COINMATH_LIQ_URL"), medium, extra);
const dcaUrl = (medium, extra) => link(page("COINMATH_DCA_URL"), medium, extra);

/** Button under a scan card: CoinMath prefilled with the token and its price. */
function scanButton(r) {
  if (off()) return null;
  const sym = r.token && r.token.symbol, price = r.market && r.market.price;
  return { text: "🧮 Position & liq calculator · CoinMath", url: link(base(), "scan", { symbol: sym, price, chain: r.chain }) };
}
/** Bartender menu row. */
const menuRow = () => (off() ? null : [{ text: "🧮 Crypto calculators · CoinMath", url: link(base(), "menu") }]);

const num = (s) => { const v = Number(String(s || "").replace(/[$,]/g, "").replace(/k$/i, "e3").replace(/m$/i, "e6")); return Number.isFinite(v) ? v : NaN; };
const fp = (v) => (v >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 2 }) : v >= 1 ? v.toFixed(4).replace(/\.?0+$/, "") : v.toPrecision(4));
const fm = (v) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // money
const kb = (u) => ({ inline_keyboard: [[{ text: "🧮 Full calculator · CoinMath", url: u }]] });

/** /liq <entry> <leverage> [long|short] [maintenance %] → isolated-margin liquidation estimate. */
function liq(args) {
  const side = (args.find((a) => /^(long|short|l|s)$/i.test(a)) || "long").toLowerCase()[0] === "s" ? "short" : "long";
  const nums = args.filter((a) => !/^(long|short|l|s)$/i.test(a)).map((a) => num(String(a).replace(/x$/i, "").replace(/%$/, "")));
  const [entry, lev, mmPct = 0.5] = nums;
  if (!(entry > 0) || !(lev >= 1 && lev <= 200)) return { text: "🧮 <b>Liquidation calculator</b>\n<code>/liq &lt;entry&gt; &lt;leverage&gt; [long|short] [maint %]</code>\nExample: <code>/liq 65000 10 long</code>", reply_markup: off() ? undefined : kb(liqUrl("cmd")) };
  const mm = Math.min(Math.max(mmPct, 0), 50) / 100;
  const p = side === "long" ? entry * (1 - 1 / lev + mm) : entry * (1 + 1 / lev - mm), move = Math.abs(p / entry - 1) * 100;
  const L = [`🧮 <b>Liquidation estimate</b> · ${side === "long" ? "🟢 Long" : "🔴 Short"} ${lev}x`, "",
    `Entry: <b>${fp(entry)}</b>`, `Liquidation ≈ <b>${fp(Math.max(p, 0))}</b>  (${side === "long" ? "−" : "+"}${move.toFixed(2)}% from entry)`, `Maintenance margin: ${(mm * 100).toFixed(2)}%`, "",
    "<i>Isolated margin, fees and funding not included. Each exchange calculates it a bit differently.</i>"];
  return { text: L.join("\n"), reply_markup: off() ? undefined : kb(liqUrl("liq", { entry, leverage: lev, side })) };
}

/** /dca <amount per buy> <price1> <price2> … → average entry, total invested, coins bought. Optional "now <price>" for PnL. */
function dca(args) {
  const i = args.findIndex((a) => /^now$/i.test(a)), now = i >= 0 ? num(args[i + 1]) : NaN;
  const vals = (i >= 0 ? args.slice(0, i) : args).map(num).filter((v) => v > 0);
  const [each, ...prices] = vals;
  if (!(each > 0) || prices.length < 1 || prices.length > 60) return { text: "🧮 <b>DCA calculator</b>\n<code>/dca &lt;amount per buy&gt; &lt;price1&gt; &lt;price2&gt; … [now &lt;price&gt;]</code>\nExample: <code>/dca 100 62000 58000 54000 now 60000</code>", reply_markup: off() ? undefined : kb(dcaUrl("cmd")) };
  const coins = prices.reduce((a, p) => a + each / p, 0), spent = each * prices.length, avg = spent / coins;
  const L = [`🧮 <b>DCA result</b> · ${prices.length} buys of ${fp(each)}`, "", `Total invested: <b>${fm(spent)}</b>`, `Coins bought: <b>${fp(coins)}</b>`, `Average entry: <b>${fp(avg)}</b>`];
  if (now > 0) { const val = coins * now, pnl = val - spent; L.push(`Value at ${fp(now)}: <b>${fm(val)}</b> (${pnl >= 0 ? "+" : ""}${fm(pnl)}, ${pnl >= 0 ? "+" : ""}${(pnl / spent * 100).toFixed(1)}%)`); }
  L.push("", "<i>Fees not included.</i>");
  return { text: L.join("\n"), reply_markup: off() ? undefined : kb(dcaUrl("dca", { amount: each, buys: prices.length, avg: +avg.toPrecision(6) })) };
}

module.exports = { scanButton, menuRow, liq, dca, link, off };
