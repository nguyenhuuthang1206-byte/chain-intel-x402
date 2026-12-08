import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/index.js";
import {
  getSolanaTokenSafety,
  getDexPulse,
  getDefiChains,
  checkEvmAddress,
  resetCaches,
} from "../src/handlers.js";

function makeMockFacilitator() {
  return {
    getSupported: async () => ({
      kinds: [
        { x402Version: 2, scheme: "exact", network: "eip155:8453" },
        { x402Version: 2, scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } },
      ],
      extensions: ["bazaar"],
      signers: {},
    }),
    verify: async () => ({ isValid: false, invalidReason: "mock_unpaid" }),
    settle: async () => ({ success: false, errorReason: "mock_unpaid" }),
  };
}

function makeMockFetcher() {
  return async (url) => {
    const u = String(url);
    if (u.includes("rugcheck.xyz")) {
      return new Response(JSON.stringify({ score: 1200, score_normalised: 12, lpLockedPct: 88.5, risks: [{ name: "Top holders", level: "warn", value: "42%", description: "Moderate concentration" }] }), { status: 200 });
    }
    if (u.includes("dexscreener.com")) {
      return new Response(JSON.stringify({
        pairs: [
          {
            chainId: "solana",
            dexId: "raydium",
            pairAddress: "pair1",
            baseToken: { symbol: "GRASS", name: "Grass", address: "Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs" },
            quoteToken: { symbol: "USDC" },
            priceUsd: "0.275",
            liquidity: { usd: 350000 },
            fdv: 275000000,
            volume: { h24: 1200000 },
            priceChange: { m5: 0.2, h1: 1.4, h6: -2.1, h24: 11.5 },
            txns: { h24: { buys: 420, sells: 300 } },
          },
        ],
      }), { status: 200 });
    }
    if (u.includes("api.llama.fi/v2/chains")) {
      return new Response(JSON.stringify([
        { name: "Ethereum", tokenSymbol: "ETH", chainId: 1, tvl: 52000000000 },
        { name: "Solana", tokenSymbol: "SOL", chainId: null, tvl: 9500000000 },
        { name: "Base", tokenSymbol: "ETH", chainId: 8453, tvl: 3800000000 },
      ]), { status: 200 });
    }
    if (u.includes("mainnet.base.org")) {
      return new Response(JSON.stringify([
        { jsonrpc: "2.0", id: 1, result: "0x6080604052" },
        { jsonrpc: "2.0", id: 2, result: "0x0" },
        { jsonrpc: "2.0", id: 3, result: "0x989680" },
      ]), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };
}

test("free discovery routes return 200 with multi-chain Base + Solana metadata", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  const root = await (await app.request("https://chain-intel.example.com/")).json();
  assert.equal(root.service, "chain-intel-x402");
  assert.equal(root.payTo.base, "0xF09230db86A38e6fA8bB47e4736E6370Cfd0e064");
  assert.equal(root.payTo.solana, "9vukPnZVjyGdqxM3779QQh4AcGhC99oPsLhfg77gJW2Q");
  assert.equal(root.paid_endpoints.length, 4);

  assert.equal((await app.request("https://chain-intel.example.com/v1/health")).status, 200);
  assert.equal((await app.request("https://chain-intel.example.com/openapi.json")).status, 200);
  const disc = await (await app.request("https://chain-intel.example.com/.well-known/x402.json")).json();
  assert.equal(disc.resources.length, 4);
});

test("all 4 paid endpoints return HTTP 402 with Base + Solana USDC accepts and Bazaar extension", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  for (const [path, expectedAmount] of [
    ["/v1/solana/token-safety/Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs", "3000"],
    ["/v1/dex/pulse/GRASS?chain=solana", "2000"],
    ["/v1/defi/chains?limit=5", "2000"],
    ["/v1/evm/address-check/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?chain=base", "1000"],
  ]) {
    const res = await app.request(`https://chain-intel.example.com${path}`);
    assert.equal(res.status, 402, `Expected 402 for ${path}, got ${res.status}`);
    const decoded = JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString("utf8"));
    assert.equal(decoded.x402Version, 2);
    assert.equal(decoded.accepts.length, 2);
    assert.equal(decoded.accepts[0].network, "eip155:8453");
    assert.equal(decoded.accepts[0].amount, expectedAmount);
    assert.equal(decoded.accepts[1].network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    assert.equal(decoded.accepts[1].payTo, "9vukPnZVjyGdqxM3779QQh4AcGhC99oPsLhfg77gJW2Q");
    assert.ok(decoded.extensions?.bazaar, `Missing Bazaar discovery extension on ${path}`);
  }
});

test("handler logic validates inputs and parses RugCheck, DexScreener, DeFiLlama, and EVM RPC", async () => {
  resetCaches();
  const fetcher = makeMockFetcher();

  const badMint = await getSolanaTokenSafety("not-valid!", fetcher);
  assert.equal(badMint.ok, false);

  const safe = await getSolanaTokenSafety("Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs", fetcher);
  assert.equal(safe.ok, true);
  assert.equal(safe.rugcheck.score, 1200);
  assert.equal(safe.solana_dex.total_liquidity_usd, 350000);

  const pulse = await getDexPulse("GRASS", { chain: "solana" }, fetcher);
  assert.equal(pulse.ok, true);
  assert.equal(pulse.pairs[0].buy_sell_ratio_24h, 1.4);

  const chains = await getDefiChains({ min_tvl: 5000000000 }, fetcher);
  assert.equal(chains.ok, true);
  assert.equal(chains.chains.length, 2);
  assert.equal(chains.chains[0].name, "Ethereum");

  const evm = await checkEvmAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", { chain: "base" }, fetcher);
  assert.equal(evm.ok, true);
  assert.equal(evm.account_type, "smart_contract");
  assert.equal(evm.bytecode_bytes, 5);
});

test("POST /mcp serves free discovery, rejects unknown tool without charging, and gates tools/call with 402", async () => {
  const app = createApp({ facilitatorClient: makeMockFacilitator(), fetcher: makeMockFetcher() });

  const list = await (await app.request("https://chain-intel.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).json();
  assert.equal(list.result.tools.length, 4);

  const unk = await app.request("https://chain-intel.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope" } }),
  });
  assert.equal(unk.status, 200);
  assert.ok((await unk.json()).error);

  const paid = await app.request("https://chain-intel.example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "defi_chain_tvl", arguments: {} } }),
  });
  assert.equal(paid.status, 402);
});
