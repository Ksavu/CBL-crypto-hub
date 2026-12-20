// On-chain LP lock / burn check for Solana PumpSwap pools.
// RugCheck often reports "0% locked" for PumpSwap pools whose LP was burned at migration, because a burn
// destroys the LP tokens instead of sending them to a dead address. This reads the chain directly:
//   1. Pool account: base mint, quote mint and LP mint sit next to each other; the pool's lp_supply field
//      (total LP ever minted, not reduced by SPL burns) follows the LP mint and the two pool vaults.
//   2. LP mint: current supply. Minted minus current = burned.
//   3. Largest LP holders: incinerator or known locker programs count as locked; wallets count as removable.
// Returns null when anything doesn't check out, so the caller can fall back to RugCheck.
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58enc(buf) {
  let n = 0n; for (const b of buf) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = "1" + s; }
  return s;
}
function b58dec(str) {
  let n = 0n; for (const ch of str) { const i = A.indexOf(ch); if (i < 0) throw new Error("bad base58"); n = n * 58n + BigInt(i); }
  const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const ch of str) { if (ch !== "1") break; out.unshift(0); }
  return Buffer.from(out);
}

const BURN = new Set(["1nc1nerator11111111111111111111111111111111", "11111111111111111111111111111111"]);
// Owner programs of known LP lockers (Streamflow, Raydium burn & earn, Jupiter Lock).
const LOCKERS = new Set(["strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m", "LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE", "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn"]);
const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";

/** rpc(method, params) → result. pool = pair address, base/quote = the two mints of the pair. */
async function lpCheck(rpc, pool, base, quote) {
  const acc = await rpc("getAccountInfo", [pool, { encoding: "base64", commitment: "confirmed" }]);
  const v = acc && acc.value;
  if (!v || v.owner !== PUMP_AMM || !Array.isArray(v.data)) return null;
  const d = Buffer.from(v.data[0], "base64"), bb = b58dec(base), qb = b58dec(quote);
  const ib = d.indexOf(bb), iq = d.indexOf(qb);
  if (ib < 0 || iq < 0 || Math.abs(ib - iq) !== 32) return null;
  const at = Math.max(ib, iq) + 32;                       // LP mint follows base and quote mints
  if (d.length < at + 32 * 3 + 8) return null;
  const lpMint = b58enc(d.subarray(at, at + 32));
  const minted = d.readBigUInt64LE(at + 32 * 3);          // pool.lp_supply

  const m = await rpc("getAccountInfo", [lpMint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const mi = m && m.value && m.value.data && m.value.data.parsed;
  if (!mi || mi.type !== "mint") return null;
  const supply = BigInt(mi.info.supply);
  if (minted <= 0n || supply > minted) return null;      // field didn't decode as expected

  const burned = minted - supply;
  let locked = 0n;
  if (supply > 0n) {
    const big = await rpc("getTokenLargestAccounts", [lpMint, { commitment: "confirmed" }]);
    const rows = (big && big.value) || [];
    if (rows.length) {
      const tas = await rpc("getMultipleAccounts", [rows.map((r) => r.address), { encoding: "jsonParsed" }]);
      const owners = ((tas && tas.value) || []).map((x) => x && x.data && x.data.parsed && x.data.parsed.info.owner);
      const progs = await rpc("getMultipleAccounts", [owners.map((o) => o || "11111111111111111111111111111111"), { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
      rows.forEach((r, i) => {
        const o = owners[i], p = progs && progs.value && progs.value[i] && progs.value[i].owner;
        if (o && (BURN.has(o) || (p && LOCKERS.has(p)))) locked += BigInt(r.amount);
      });
    }
  }
  const pct = (x) => Number((x * 10000n) / minted) / 100;
  return { lpMint, burnedPct: pct(burned), lockedPct: pct(locked), safePct: Math.min(100, pct(burned + locked)) };
}

module.exports = { lpCheck, b58enc, b58dec, PUMP_AMM };
