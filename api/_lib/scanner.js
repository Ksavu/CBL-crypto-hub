// Shared scan engine used by /api/scan (website) and /api/telegram (bot).
const { analyze } = require("./score");
const { deepSol } = require("./deep");
const { explorerEvm, evmLaunch, NET, EXPLORER_CHAINS } = require("./explorer");
const { fillSol } = require("./solmarket");
const { getOrders, dexPaid } = require("./dexpaid");
const EF = require("./evmfind");
const LP = require("./launchpads");

// DexScreener chain id -> EVM chain id (GoPlus / honeypot.is)
const EVM = { ethereum: 1, bsc: 56, base: 8453, arbitrum: 42161, polygon: 137, optimism: 10, avalanche: 43114, linea: 59144, blast: 81457,
  zksync: 324, scroll: 534352, mantle: 5000, sonic: 146, unichain: 130, cronos: 25, robinhood: 4663 };
const OK_CHAINS = [...Object.keys(EVM), "solana"];
const cache = new Map(); // best-effort, per warm instance

async function j(url, ms = 4000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal, headers: { accept: "application/json" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
function cleanUrl(u) {
  try { const x = new URL(String(u)); return x.protocol === "https:" ? x.href.slice(0, 300) : null; } catch (e) { return null; }
}
function extractLinks(pair) {
  const info = (pair && pair.info) || {}, L = {};
  for (const w of info.websites || []) { const u = cleanUrl(w && w.url); if (u && !L.web) L.web = u; }
  for (const s of info.socials || []) {
    const u = cleanUrl(s && s.url), t = String((s && s.type) || "").toLowerCase();
    if (!u) continue;
    if ((t === "twitter" || t === "x") && !L.x) L.x = u;
    else if (t === "telegram" && !L.tg) L.tg = u;
    else if (t === "discord" && !L.dc) L.dc = u;
  }
  return L;
}
const fail = (status, message) => Object.assign(new Error(message), { status });


const { runXrpl, isXrplId } = require("./xrpl");
const { runTerra, isTerraId } = require("./terra");
function detect(ca) {
  if (isTerraId(ca)) return "terra";
  if (isXrplId(ca)) return "xrpl";
  return /^0x[a-fA-F0-9]{40}$/.test(ca) ? "evm" : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca) ? "sol" : "";
}

async function runScan(caIn, selIn, opts) {
  opts = opts || {};
  const ca = String(caIn || "").trim(), sel = String(selIn || "auto").toLowerCase();
  const kind = detect(ca);
  if (!kind) throw fail(400, "Invalid contract address");
  if (kind === "xrpl") {
    const k = "x|" + ca, h = cache.get(k);
    if (h && !opts.fresh && Date.now() - h.t < 60000) return h.v;
    const v = await runXrpl(ca); cache.set(k, { t: Date.now(), v }); return v;
  }
  if (kind === "terra") {
    const k = "t|" + ca.toLowerCase(), h = cache.get(k);
    if (h && !opts.fresh && Date.now() - h.t < 60000) return h.v;
    const v = await runTerra(ca); cache.set(k, { t: Date.now(), v });
    if (v.address !== ca.toLowerCase()) cache.set("t|" + v.address, { t: Date.now(), v }); // pair address was pasted
    return v;
  }
  if (sel !== "auto" && !OK_CHAINS.includes(sel)) throw fail(400, "Unsupported network");
  if (kind === "sol" && sel !== "auto" && sel !== "solana") throw fail(400, "That is a Solana address");
  if (kind === "evm" && sel === "solana") throw fail(400, "That is an EVM address");

  const now = Date.now(), key = ca.toLowerCase() + "|" + sel + (opts.noDeep ? "|nd" : ""), hit = cache.get(key);
  if (hit && !opts.fresh && now - hit.t < 60000) return hit.v;

  const low = ca.toLowerCase(), sources = {};
  const dx = await j("https://api.dexscreener.com/latest/dex/tokens/" + ca).catch(() => null);
  sources.dexscreener = !!dx;
  const liq = (p) => (p.liquidity && p.liquidity.usd) || 0;
  let pairs = ((dx && dx.pairs) || []).filter((p) => OK_CHAINS.includes(p.chainId) &&
    (kind === "sol" ? p.chainId === "solana" : p.baseToken.address.toLowerCase() === low || p.quoteToken.address.toLowerCase() === low));
  let chain = kind === "sol" ? "solana" : sel !== "auto" ? sel : null;
  if (!chain && pairs.length) chain = pairs.sort((a, b) => liq(b) - liq(a))[0].chainId;
  // Not on DexScreener (yet): GeckoTerminal search, then "does this contract exist on Robinhood Chain?"
  // Catches brand-new tokens and launchpad tokens still on their bonding curve (e.g. Pons on Robinhood).
  if (kind === "evm" && !pairs.some((p) => !chain || p.chainId === chain)) {
    const f = await EF.find(ca, chain || undefined).catch(() => null);
    if (f) { chain = chain || f.chain; if (f.pair) pairs = [f.pair]; sources.geckoterminal = !!f.pair; }
  }
  if (!chain) throw fail(404, "No trading pair found. Choose the network and try again.");
  // Main pair = where the trading really is: liquidity plus a share of 24h volume. A dust pool someone made ($24 liquidity)
  // must not beat the pump.fun curve (which DexScreener lists with no liquidity but all the volume).
  const vol24 = (p) => (p.volume && p.volume.h24) || 0, rank = (p) => liq(p) + 0.3 * vol24(p);
  pairs = pairs.filter((p) => p.chainId === chain).sort((a, b) => rank(b) - rank(a));
  let pair = pairs[0] || null;
  // Solana: DexScreener often has no liquidity/volume/age for new and pump.fun tokens; fill from other sources.
  const pumpish = kind === "sol" && (/pump$/i.test(ca) || pairs.some((p) => /pump/i.test(p.dexId || "")));
  if (kind === "sol") pair = await fillSol(ca, pair, 4500, { pump: pumpish }).catch(() => pair);

  // DexScreener paid orders (profile, community takeover, ads). Hype info only, never affects the score.
  const ordersP = getOrders(chain, ca);
  let gp = null, hp = null, rc = null, deep = null, ex = null;
  if (kind === "evm") {
    const id = EVM[chain];
    [gp, hp] = await Promise.all([
      j(`https://api.gopluslabs.io/api/v1/token_security/${id}?contract_addresses=${low}`).then((r) => r.result && r.result[low]).catch(() => null),
      j(`https://api.honeypot.is/v2/IsHoneypot?address=${low}&chainID=${id}`).catch(() => null),
    ]);
    if (EXPLORER_CHAINS.includes(chain)) {
      ex = await Promise.race([explorerEvm(chain, low, pair && pair.pairAddress), new Promise((ok) => setTimeout(() => ok(null), 6000))]).catch(() => null);
      if (!opts.noDeep) {
        let err = null;
        const L = await Promise.race([
          evmLaunch(chain, low, pair && pair.pairCreatedAt, ex && ex.supplyRaw, ex && ex.creationTx),
          new Promise((ok) => setTimeout(() => ok({ traced: false, dbg: { why: "timeout" } }), 11000)),
        ]).catch((e) => { err = String(e && e.message || e); return null; });
        const dbg = Object.assign({ explorer: !!ex, error: err, net: NET.slice(0, 6) }, (L && L.dbg) || {});
        deep = { supply: null, deployerAmt: null, deployer: ex && ex.creator, deployerPct: ex ? ex.creatorPct : null, traced: !!(L && L.traced), debug: dbg, holderCount: ex ? ex.holders : null, top10Wallets: ex ? ex.top10 : null, bundlers: (L && L.bundlers) || null, snipers: (L && L.snipers) || null, notes: [] };
      }
    }
  } else {
    [gp, rc, deep] = await Promise.all([
      j(`https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${ca}`).then((r) => r.result && (r.result[ca] || r.result[Object.keys(r.result)[0]])).catch(() => null),
      j(`https://api.rugcheck.xyz/v1/tokens/${ca}/report/summary`).catch(() => null),
      opts.noDeep ? null : deepSol(ca).catch(() => null),
    ]);
    // PumpSwap LP burned at migration: RugCheck often reads 0% locked. Check the chain and override when it decodes.
    if (pair && /pumpswap/i.test(pair.dexId || "") && pair.pairAddress && pair.baseToken && pair.quoteToken) {
      const lp = await Promise.race([
        require("./lpcheck").lpCheck((m, p) => require("./trade")._.srpc(m, p, 4000), pair.pairAddress, pair.baseToken.address, pair.quoteToken.address),
        new Promise((ok) => setTimeout(() => ok(null), 5000)),
      ]).catch(() => null);
      if (lp) {
        rc = Object.assign({}, rc || {}, { lpLockedPct: lp.safePct, lpDetail: `On-chain: ${lp.burnedPct.toFixed(0)}% of LP burned, ${lp.lockedPct.toFixed(0)}% in lockers`, lpOnchain: true });
        rc.risks = ((rc.risks) || []).filter((r) => !/lp\s+unlocked|liquidity.*(locked|burn)/i.test(r.name || ""));
        sources.lp = true;
      }
    }
  }
  sources.goplus = !!(gp && Object.keys(gp).length);
  sources.honeypot = !!hp;
  sources.rugcheck = !!rc;
  sources.explorer = !!ex;
  sources.helius = !!deep && kind === "sol";
  if (!pair && !sources.goplus && !sources.honeypot && !sources.rugcheck && !sources.explorer) throw fail(404, "No data found for this address on " + chain);

  const dexInfo = dexPaid(await ordersP, pair);
  const stv = (x) => (x && typeof x === "object" && "status" in x ? x.status : x);
  const hasGp = !!(gp && Object.keys(gp).length), sim = hp && hp.simulationResult;
  const flags = kind === "sol"
    ? { mint: hasGp ? stv(gp.mintable) === "1" : null, freeze: hasGp ? stv(gp.freezable) === "1" : null }
    : { honeypot: hasGp || hp ? !!((hp && hp.honeypotResult && hp.honeypotResult.isHoneypot) || (gp && (gp.is_honeypot === "1" || gp.cannot_sell_all === "1"))) : null,
        sellTax: sim && Number.isFinite(parseFloat(sim.sellTax)) ? parseFloat(sim.sellTax) : hasGp && Number.isFinite(parseFloat(gp.sell_tax)) ? parseFloat(gp.sell_tax) * 100 : null,
        owner: hasGp && gp.owner_address ? String(gp.owner_address).toLowerCase() : ex && ex.ownerKnown ? ex.owner : null };
  const links = extractLinks(pair);
  // Launchpad origin: deployer contract (EVM), else DEX ids + vanity address endings (pump, bonk, LoL, 4444, b07...).
  const lpHit = (kind === "evm" && EF.launchpadByCreator(chain, ex && ex.creator)) || null;
  // only real pools count as "trades elsewhere = graduated" (dust pools under $1K are ignored)
  const lpGuess = LP.launchpadOf(chain, ca, pairs.filter((p) => liq(p) >= 1000 || /pumpfun|dbc|launchlab/i.test(p.dexId || "")).map((p) => p.dexId).concat(pair && pair.curve ? ["pumpfun"] : []), [].concat(...pairs.map((p) => p.labels || [])));
  let launchpad = lpHit || (lpGuess && lpGuess.n) || null;
  if (chain === "solana" && !/pump$|bonk$|LoL$/.test(ca) && (!launchpad || launchpad === "LaunchLab" || pairs.some((p) => /launchlab|raydium/i.test(p.dexId || "")))) {
    const hi = await LP.higherOf([ca]).catch(() => new Set()); if (hi.has(ca)) launchpad = "higher.fun";
  }
  let onCurve = pair ? !!pair.curve || (lpGuess && lpGuess.g === false) : !!launchpad;
  // pump.fun token still on its curve: the curve IS the market. Take MC / price / liquidity from the chain, not from a side pool.
  if (kind === "sol" && lpGuess && lpGuess.k === "pump") {
    const pc = await require("./solmarket").pumpChain(ca).catch(() => null);
    if (pc && pc.curve) {
      onCurve = true;
      const gt = await require("./solmarket")._gecko(ca).catch(() => null), gPump = gt && /pump/i.test(gt.dexId || ""); // GeckoTerminal's pump.fun pool = curve volume / 24h change
      const v = gPump && gt.volume && gt.volume.h24 ? gt.volume.h24 : Math.max((pair && pair.volume && pair.volume.h24) || 0, (gt && gt.volume && gt.volume.h24) || 0);
      // Price / MC / liquidity: GeckoTerminal's pump pool first (it knows the quote token: pump.fun curves can be paired with
      // other tokens, not only SOL), then pump.fun's API; the on-chain SOL maths only as a last resort. Progress is always on-chain.
      const pf = gPump ? null : await require("./solmarket")._pumpfun(ca).catch(() => null);
      const src = gPump && gt.fdv ? { priceUsd: gt.priceUsd, marketCap: gt.marketCap || gt.fdv, fdv: gt.fdv, liquidity: gt.liquidity }
        : pf && pf.marketCap ? { priceUsd: pf.marketCap / 1e9, marketCap: pf.marketCap, fdv: pf.fdv, liquidity: pc.sane ? pf.liquidity : (gt && gt.liquidity) || undefined }
        : pc.sane ? pc : { priceUsd: pair && pair.priceUsd, marketCap: pair && pair.marketCap, fdv: pair && pair.fdv, liquidity: pair && pair.liquidity };
      pair = Object.assign({}, pair || { baseToken: { address: ca }, quoteToken: { symbol: "SOL" } }, { dexId: "pumpfun", curve: true, curveProgress: pc.progress, curveSol: pc.sane ? pc.curveSol : null,
        priceUsd: src.priceUsd != null ? String(src.priceUsd) : undefined, marketCap: src.marketCap, fdv: src.fdv, liquidity: src.liquidity, volume: Object.assign({}, pair && pair.volume, { h24: v }), priceChange: gPump && gt.priceChange && typeof gt.priceChange.h24 === "number" ? Object.assign({}, pair && pair.priceChange, { h24: gt.priceChange.h24 }) : pair && pair.priceChange,
        url: (pair && pair.url) || "https://dexscreener.com/solana/" + ca });
    } else if (pc && pc.curve === false) onCurve = false;
  }
  // Meteora DBC: DexScreener tags the curve pool "DBC"; after graduation a DAMM pool appears. Only a DBC pool = still on the curve.
  let dbc = null;
  if (lpGuess && lpGuess.k === "dbc") {
    const isDbc = (p) => /dbc/i.test(p.dexId || "") || (p.labels || []).some((l) => /dbc/i.test(l));
    onCurve = pairs.some(isDbc) && !pairs.some((p) => !isDbc(p) && /meteora|raydium|orca|pump/i.test(p.dexId || ""));
    const dp = pairs.find(isDbc);
    if (dp && dp.pairAddress) { dbc = await LP.dbcState(dp.pairAddress, ca).catch(() => null); if (dbc) { onCurve = !dbc.migrated; if (pair && pair.curveProgress == null && typeof dbc.progress === "number") pair.curveProgress = dbc.progress; } }
  }
  if (launchpad === "higher.fun" || launchpad === "LaunchLab") { // Raydium LaunchLab pool status: 0 = still on the bonding curve
    const P = await LP.launchlabPools([ca]).catch(() => ({})); if (P[ca]) onCurve = P[ca].status === 0;
  }
  // Explorers/GoPlus don't always tag curve and vault contracts. Check the biggest holders on-chain (eth_getCode): code = contract, not a wallet.
  if (kind === "evm" && CODE_RPC[chain]) {
    const tops = [...new Set([...((gp && gp.holders) || []).slice(0, 6).map((x) => String(x.address || "").toLowerCase()), ...((ex && ex.topList) || []).slice(0, 6).map((x) => x.a)])].filter((x) => /^0x[0-9a-f]{40}$/.test(x));
    const isC = await contractsOf(chain, tops).catch(() => new Set());
    if (isC.size) {
      if (gp && gp.holders) gp.holders.forEach((x) => { if (isC.has(String(x.address || "").toLowerCase())) x.is_contract = "1"; });
      if (ex && ex.topList) { ex.topList = ex.topList.filter((x) => !isC.has(x.a)); const r = ex.topList.map((x) => x.p); ex.top1 = r.length ? r[0] : null; ex.top5 = r.slice(0, 5).reduce((x, y) => x + y, 0); ex.top10 = r.slice(0, 10).reduce((x, y) => x + y, 0); }
    }
  }
  // Pons (Robinhood): the bonding-curve contract holds the unsold supply — it's not a whale wallet.
  let pons = null, dev = null;
  if (chain === "robinhood" && kind === "evm") {
    pons = await Promise.race([require("./trade").ponsInfo(low), new Promise((ok) => setTimeout(() => ok(null), 5000))]).catch(() => null);
    if (pons) {
      launchpad = "Pons"; onCurve = !pons.graduated; if (!dev) dev = pons.deployer;
      if (gp && gp.holders) gp.holders.forEach((x) => { if ([pons.curve, pons.factory].includes(String(x.address || "").toLowerCase())) x.is_contract = "1"; });
      if (ex && ex.topList) {
        const skip = new Set([pons.curve, pons.factory]), rest = ex.topList.filter((x) => !skip.has(x.a)).map((x) => x.p);
        ex.top1 = rest.length ? rest[0] : null; ex.top5 = rest.slice(0, 5).reduce((x, y) => x + y, 0); ex.top10 = rest.slice(0, 10).reduce((x, y) => x + y, 0);
        const cp = ex.topList.find((x) => x.a === pons.curve); if (cp) ex.curvePct = cp.p;
      }
      if (pair && pair.curveProgress == null && typeof pons.progress === "number") pair.curveProgress = pons.progress;
    }
  }
  // xStocks (tokenized stocks by Backed): their mints start with "Xs"; confirm against the verified list before relaxing issuer-control flags.
  const xstock = kind === "sol" && /^Xs/.test(ca) ? await require("./stocks").list().then((l) => l.find((t) => t.mint === ca) || null).catch(() => null) : null;
  const a = analyze({ kind: kind === "sol" ? "sol" : "evm", chain, pair, gp, hp, rc, ex, sources, links, deep, onCurve, launchpad, xstock: !!xstock });
  if (xstock) { const mk = require("./stocks").market(); a.reasons.unshift({ sev: "info", title: `Official xStock: ${xstock.name} (${xstock.sym})`, detail: `Tokenized share by Backed. Pause / freeze / delegate are the issuer's legal controls. ${mk.label}: ${mk.note}` }); }
  // The launchpad contract deployed the token; the real dev is whoever sent the launch transaction.
  if (launchpad && ex && ex.creationTx && chain === "robinhood") {
    const tx = await j(`https://robinhoodchain.blockscout.com/api/v2/transactions/${ex.creationTx}`, 3500).catch(() => null);
    dev = tx && tx.from && /^0x[a-fA-F0-9]{40}$/.test(tx.from.hash || "") ? tx.from.hash.toLowerCase() : dev;
  }
  if (pons && ex && typeof ex.curvePct === "number") a.reasons.push({ sev: "info", title: `Bonding curve contract holds ${ex.curvePct.toFixed(1)}%`, detail: "Unsold supply waiting on the Pons curve. Not a wallet, so it's left out of the holder checks." });
  if (launchpad) a.reasons.unshift({ sev: "info", title: `Launched on ${launchpad}${onCurve ? " · still on the bonding curve" : ""}`, detail: EF.PAD_INFO[launchpad] || "" });
  const tok = pair ? (pair.baseToken.address.toLowerCase() === low ? pair.baseToken : pair.quoteToken) : {};
  const out = {
    ok: true, chain, address: ca, ts: now,
    token: { name: tok.name || (gp && (gp.token_name || (gp.metadata && gp.metadata.name))) || (ex && ex.name) || "Unknown token",
             symbol: tok.symbol || (gp && (gp.token_symbol || (gp.metadata && gp.metadata.symbol))) || (ex && ex.symbol) || "",
             logo: (pair && pair.info && pair.info.imageUrl) || null },
    market: pair ? { price: pair.priceUsd, liquidity: liq(pair), fdv: pair.fdv, marketCap: pair.marketCap,
             volume24h: pair.volume && pair.volume.h24, change24h: pair.priceChange && pair.priceChange.h24,
             pairCreatedAt: pair.pairCreatedAt || (deep && deep.launchTs ? deep.launchTs * 1000 : null), dex: pair.dexId, url: pair.url,
             curve: pair.curve || false, curveProgress: typeof pair.curveProgress === "number" ? Math.round(pair.curveProgress) : dbc && typeof dbc.progress === "number" ? Math.round(dbc.progress) : null, curveSol: pair.curveSol || null } : null,
    links, flags, dex: dexInfo, deep: deep ? { supply: deep.supply || null, deployerAmt: deep.deployerAmt != null ? deep.deployerAmt : null, deployer: deep.deployer || null, deployerPct: deep.deployerPct, traced: deep.traced, debug: deep.debug || null, holders: deep.holderCount, top10: deep.top10Wallets, bundlers: deep.bundlers || null, snipers: deep.snipers || null, insiders: deep.insiders || null, notes: deep.notes } : null,
    padProgress: pons && typeof pons.progress === "number" ? Math.round(pons.progress) : dbc && typeof dbc.progress === "number" ? Math.round(dbc.progress) : null,
    launchpad, onCurve, creator: ((lpHit || pons) && dev ? dev : (deep && deep.deployer) || (ex && ex.creator)) || (gp && typeof gp.creator_address === "string" && /^0x[a-fA-F0-9]{40}$/.test(gp.creator_address) ? gp.creator_address.toLowerCase() : null)
      || (kind === "sol" && gp && Array.isArray(gp.creators) && gp.creators[0] && gp.creators[0].address) || null,
    score: a.score, verdict: a.verdict, confidence: a.confidence, reasons: a.reasons, sources,
  };
  if (kind === "sol" && !out.creator) { const c = await require("./devstats").solCreator(ca, null, true).catch(() => null); if (c) out.creator = c.creator; } // pump.fun dev from the bonding-curve account
  if (kind === "sol" && !(opts && opts.noDeep)) await solExtras(ca, out).catch(() => {});
  cache.set(key, { t: now, v: out });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return out;
}

const CODE_RPC = { robinhood: "https://rpc.mainnet.chain.robinhood.com", ethereum: "https://ethereum-rpc.publicnode.com", bsc: "https://bsc-rpc.publicnode.com", base: "https://base-rpc.publicnode.com" };
async function contractsOf(chain, addrs) {
  const out = new Set(); if (!addrs.length) return out;
  const c = new AbortController(), t = setTimeout(() => c.abort(), 3500);
  try {
    const r = await fetch(CODE_RPC[chain], { method: "POST", signal: c.signal, headers: { "content-type": "application/json" }, body: JSON.stringify(addrs.map((a, i) => ({ jsonrpc: "2.0", id: i, method: "eth_getCode", params: [a, "latest"] }))) });
    const j = await r.json();
    (Array.isArray(j) ? j : []).forEach((x) => { if (x && typeof x.result === "string" && x.result.length > 2) out.add(addrs[x.id]); });
  } finally { clearTimeout(t); }
  return out;
}
// Jupiter token data (curve progress for any launchpad, dev mint count) + dev track record, in ~4.5 s.
async function solExtras(ca, out) {
  const stop = Date.now() + 4500;
  const jup = j(`https://lite-api.jup.ag/tokens/v2/search?query=${ca}`, 3500).then((a) => (Array.isArray(a) ? a.find((t) => t && t.id === ca) : null)).catch(() => null);
  const dev = out.creator ? require("./devstats").devSummary(out.creator, ca, stop).catch(() => null) : null;
  const [jt, dh] = await Promise.all([jup, dev]);
  if (jt) {
    const bc = Number(jt.bondingCurve);
    if (Number.isFinite(bc) && bc > 0 && bc < 100 && !jt.graduatedPool) {
      out.onCurve = true;
      if (out.market && out.market.curveProgress == null) out.market.curveProgress = Math.round(bc);
      if (!out.launchpad && jt.launchpad) out.launchpad = String(jt.launchpad).slice(0, 30);
    }
    if (jt.audit && Number.isFinite(Number(jt.audit.devMints))) out.devMints = Number(jt.audit.devMints);
  }
  if (dh) {
    out.devHistory = dh;
    const n = dh.launches || 0, g = dh.graduated || 0;
    if (n >= 10 && dh.graduated != null && g / n < 0.1)
      out.reasons.push({ sev: "medium", title: `Serial launcher: dev made ${n}${dh.done ? "" : "+"} tokens, ${g} graduated`, detail: "Most of this dev's tokens never left the bonding curve." });
  }
}

module.exports = { runScan, detect, OK_CHAINS, EVM };
