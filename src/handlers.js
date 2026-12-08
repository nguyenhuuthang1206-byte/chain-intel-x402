const UPSTREAM_TIMEOUT_MS = 8000;
const CHAINS_CACHE_TTL_MS = 10 * 60 * 1000;

let chainsCache = { fetchedAt: 0, data: null };

export class UpstreamError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function round(n, digits = 4) {
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

async function fetchJson(url, options = {}, fetcher = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetcher(url, {
      ...options,
      signal: controller.signal,
      headers: { Accept: "application/json", ...(options.headers || {}) },
    });
    if (!res.ok) {
      throw new UpstreamError(`Upstream ${new URL(url).hostname} returned HTTP ${res.status}`, res.status === 404 ? 404 : 502);
    }
    return await res.json();
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    throw new UpstreamError(`Upstream fetch failed: ${err?.message || "timeout"}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

const SOLANA_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

/**
 * 1. Solana token safety audit (RugCheck summary + DexScreener liquidity).
 */
export async function getSolanaTokenSafety(mint, fetcher = fetch) {
  const clean = String(mint || "").trim();
  if (!SOLANA_MINT_RE.test(clean)) {
    return { ok: false, status: 400, reason: "Invalid Solana mint address (expected 32-44 base58 characters)." };
  }

  const [rugRes, dexRes] = await Promise.allSettled([
    fetchJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(clean)}/report/summary`, {}, fetcher),
    fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(clean)}`, {}, fetcher),
  ]);

  const rug = rugRes.status === "fulfilled" ? rugRes.value : null;
  const dex = dexRes.status === "fulfilled" ? dexRes.value : null;

  if (!rug && !dex) {
    throw new UpstreamError("Both RugCheck and DexScreener upstreams failed.", 502);
  }

  const pairs = Array.isArray(dex?.pairs) ? dex.pairs.filter((p) => p.chainId === "solana") : [];
  pairs.sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0));
  const topPairs = pairs.slice(0, 5).map((p) => ({
    dex: p.dexId,
    pair_address: p.pairAddress,
    quote_symbol: p.quoteToken?.symbol || null,
    price_usd: p.priceUsd ? Number(p.priceUsd) : null,
    liquidity_usd: round(p.liquidity?.usd, 2),
    volume_24h_usd: round(p.volume?.h24, 2),
    buys_24h: p.txns?.h24?.buys ?? null,
    sells_24h: p.txns?.h24?.sells ?? null,
  }));

  const totalLiqUsd = pairs.reduce((acc, p) => acc + (Number(p?.liquidity?.usd) || 0), 0);
  const risks = Array.isArray(rug?.risks)
    ? rug.risks.map((r) => ({ name: r.name, level: r.level, value: r.value || null, description: r.description || "" }))
    : [];

  return {
    ok: true,
    mint: clean,
    checked_at: new Date().toISOString(),
    token: {
      symbol: pairs[0]?.baseToken?.symbol || null,
      name: pairs[0]?.baseToken?.name || null,
      price_usd: topPairs[0]?.price_usd ?? null,
    },
    rugcheck: rug
      ? {
          score: rug.score ?? null,
          score_normalised: rug.score_normalised ?? null,
          token_program: rug.tokenProgram || null,
          lp_locked_pct: round(rug.lpLockedPct, 2),
          risk_count: risks.length,
          risks,
        }
      : { available: false },
    solana_dex: {
      pair_count: pairs.length,
      total_liquidity_usd: round(totalLiqUsd, 2),
      top_pairs: topPairs,
    },
  };
}

/**
 * 2. Multi-chain DEX liquidity & buy/sell pulse from DexScreener.
 */
export async function getDexPulse(query, params = {}, fetcher = fetch) {
  const q = String(query || "").trim();
  if (!q || q.length > 64) {
    return { ok: false, status: 400, reason: "Provide a token symbol, name, or address (1-64 characters)." };
  }

  const data = await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`, {}, fetcher);
  let pairs = Array.isArray(data?.pairs) ? data.pairs : [];

  const chainFilter = typeof params.chain === "string" && params.chain.trim()
    ? params.chain.trim().toLowerCase()
    : null;
  if (chainFilter) {
    pairs = pairs.filter((p) => (p.chainId || "").toLowerCase() === chainFilter);
  }

  pairs.sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0));
  const limit = Math.min(Math.max(Number.parseInt(String(params.limit ?? "8"), 10) || 8, 1), 20);

  return {
    ok: true,
    query: q,
    chain_filter: chainFilter,
    checked_at: new Date().toISOString(),
    total_pairs_found: pairs.length,
    pairs: pairs.slice(0, limit).map((p) => {
      const buys = p.txns?.h24?.buys ?? 0;
      const sells = p.txns?.h24?.sells ?? 0;
      const ratio = sells > 0 ? round(buys / sells, 3) : (buys > 0 ? null : 0);
      return {
        chain: p.chainId,
        dex: p.dexId,
        base_symbol: p.baseToken?.symbol || null,
        base_address: p.baseToken?.address || null,
        quote_symbol: p.quoteToken?.symbol || null,
        price_usd: p.priceUsd ? Number(p.priceUsd) : null,
        liquidity_usd: round(p.liquidity?.usd, 2),
        fdv_usd: round(p.fdv, 2),
        volume_24h_usd: round(p.volume?.h24, 2),
        change_5m_pct: round(p.priceChange?.m5, 2),
        change_1h_pct: round(p.priceChange?.h1, 2),
        change_6h_pct: round(p.priceChange?.h6, 2),
        change_24h_pct: round(p.priceChange?.h24, 2),
        buys_24h: buys,
        sells_24h: sells,
        buy_sell_ratio_24h: ratio,
        url: p.url || null,
      };
    }),
  };
}

/**
 * 3. DeFiLlama chain TVL rankings (cached 10 minutes on edge).
 */
export async function getDefiChains(params = {}, fetcher = fetch) {
  const now = Date.now();
  let rows = chainsCache.data;
  if (!rows || (now - chainsCache.fetchedAt) >= CHAINS_CACHE_TTL_MS) {
    try {
      const fresh = await fetchJson("https://api.llama.fi/v2/chains", {}, fetcher);
      if (Array.isArray(fresh)) {
        rows = fresh;
        chainsCache = { fetchedAt: now, data: fresh };
      }
    } catch (err) {
      if (!rows) throw err;
    }
  }

  let list = rows.filter((c) => typeof c.tvl === "number" && Number.isFinite(c.tvl) && c.tvl > 0);
  const totalTvl = list.reduce((acc, c) => acc + c.tvl, 0);

  if (typeof params.query === "string" && params.query.trim()) {
    const q = params.query.trim().toLowerCase();
    list = list.filter((c) => (c.name || "").toLowerCase().includes(q) || (c.tokenSymbol || "").toLowerCase().includes(q));
  }

  const minTvl = params.min_tvl !== undefined && params.min_tvl !== "" ? Number(params.min_tvl) : null;
  if (minTvl !== null && Number.isFinite(minTvl)) {
    list = list.filter((c) => c.tvl >= minTvl);
  }

  list.sort((a, b) => b.tvl - a.tvl);
  const limit = Math.min(Math.max(Number.parseInt(String(params.limit ?? "15"), 10) || 15, 1), 50);

  return {
    ok: true,
    checked_at: new Date().toISOString(),
    total_defi_tvl_usd: round(totalTvl, 2),
    total_matched: list.length,
    chains: list.slice(0, limit).map((c) => ({
      name: c.name,
      symbol: c.tokenSymbol || null,
      chain_id: c.chainId ?? null,
      tvl_usd: round(c.tvl, 2),
      tvl_share_pct: totalTvl > 0 ? round((c.tvl / totalTvl) * 100, 3) : null,
    })),
  };
}

const EVM_RPCS = {
  base: { url: "https://mainnet.base.org", chain_id: 8453, native_symbol: "ETH" },
  ethereum: { url: "https://ethereum-rpc.publicnode.com", chain_id: 1, native_symbol: "ETH" },
  arbitrum: { url: "https://arb1.arbitrum.io/rpc", chain_id: 42161, native_symbol: "ETH" },
  optimism: { url: "https://mainnet.optimism.io", chain_id: 10, native_symbol: "ETH" },
  polygon: { url: "https://polygon-bor-rpc.publicnode.com", chain_id: 137, native_symbol: "POL" },
};

/**
 * 4. EVM address type (EOA vs Smart Contract), native balance, and live gas price.
 */
export async function checkEvmAddress(address, params = {}, fetcher = fetch) {
  const clean = String(address || "").trim();
  if (!EVM_ADDR_RE.test(clean)) {
    return { ok: false, status: 400, reason: "Invalid EVM address (expected 0x followed by 40 hex characters)." };
  }

  const chainKey = String(params.chain || "base").trim().toLowerCase();
  const cfg = EVM_RPCS[chainKey];
  if (!cfg) {
    return { ok: false, status: 400, reason: `Unsupported chain "${chainKey}". Supported: ${Object.keys(EVM_RPCS).join(", ")}.` };
  }

  const batch = [
    { jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [clean, "latest"] },
    { jsonrpc: "2.0", id: 2, method: "eth_getBalance", params: [clean, "latest"] },
    { jsonrpc: "2.0", id: 3, method: "eth_gasPrice", params: [] },
  ];

  const resp = await fetchJson(cfg.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(batch),
  }, fetcher);

  const byId = new Map((Array.isArray(resp) ? resp : []).map((r) => [r.id, r.result]));
  const code = String(byId.get(1) || "0x");
  const balanceHex = String(byId.get(2) || "0x0");
  const gasHex = String(byId.get(3) || "0x0");

  const isContract = code.length > 2 && code !== "0x0";
  const balanceWei = BigInt(balanceHex);
  const gasWei = BigInt(gasHex);
  const balanceNative = Number(balanceWei) / 1e18;
  const gasGwei = Number(gasWei) / 1e9;

  return {
    ok: true,
    checked_at: new Date().toISOString(),
    address: clean,
    chain: chainKey,
    chain_id: cfg.chain_id,
    account_type: isContract ? "smart_contract" : "eoa",
    bytecode_bytes: isContract ? Math.floor((code.length - 2) / 2) : 0,
    native_symbol: cfg.native_symbol,
    native_balance: round(balanceNative, 6),
    gas_price_gwei: round(gasGwei, 4),
  };
}

export function resetCaches() {
  chainsCache = { fetchedAt: 0, data: null };
}

export const MCP_TOOLS = [
  {
    name: "solana_token_safety",
    description: "Audit a Solana token mint for rug risk flags (RugCheck) and live Solana DEX liquidity/volume (DexScreener).",
    inputSchema: {
      type: "object",
      required: ["mint"],
      properties: { mint: { type: "string", description: "Solana token mint address (base58)." } },
    },
  },
  {
    name: "dex_pulse",
    description: "Fetch multi-chain DEX liquidity, 5m/1h/6h/24h price moves, and buy/sell ratio for any token query.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        chain: { type: "string", description: "Optional chainId filter (solana, base, ethereum, arbitrum, bsc)." },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
    },
  },
  {
    name: "defi_chain_tvl",
    description: "Rank blockchains by DeFi TVL and market share from DeFiLlama.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        min_tvl: { type: "number" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: "evm_address_check",
    description: "Check whether an EVM address is an EOA or Smart Contract, plus native balance and gas price.",
    inputSchema: {
      type: "object",
      required: ["address"],
      properties: {
        address: { type: "string" },
        chain: { type: "string", enum: ["base", "ethereum", "arbitrum", "optimism", "polygon"] },
      },
    },
  },
];

export const MCP_TOOL_NAMES = new Set(MCP_TOOLS.map((t) => t.name));

export async function handleMcpJsonRpc(body, fetcher = fetch) {
  const id = body?.id ?? null;
  const method = body?.method;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "chain-intel-x402", version: "1.0.0" },
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }
  if (method === "tools/call") {
    const name = body?.params?.name;
    const args = body?.params?.arguments || {};
    let payload;
    if (name === "solana_token_safety") payload = await getSolanaTokenSafety(args.mint, fetcher);
    else if (name === "dex_pulse") payload = await getDexPulse(args.query, args, fetcher);
    else if (name === "defi_chain_tvl") payload = await getDefiChains(args, fetcher);
    else if (name === "evm_address_check") payload = await checkEvmAddress(args.address, args, fetcher);
    else return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };

    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      },
    };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported MCP method: ${method}` } };
}
