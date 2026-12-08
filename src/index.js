import { Hono } from "hono";
import { cors } from "hono/cors";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import {
  getSolanaTokenSafety,
  getDexPulse,
  getDefiChains,
  checkEvmAddress,
  handleMcpJsonRpc,
  MCP_TOOL_NAMES,
  UpstreamError,
} from "./handlers.js";

const MAX_BODY_BYTES = 16 * 1024;
const SERVICE = {
  serviceName: "ChainIntel x402",
  tags: ["solana", "base", "defi", "dex", "security", "analytics"],
};

const DEFAULT_ENV = {
  PAY_TO_EVM: "0xF09230db86A38e6fA8bB47e4736E6370Cfd0e064",
  NETWORK: "eip155:8453",
  PAY_TO_SOL: "9vukPnZVjyGdqxM3779QQh4AcGhC99oPsLhfg77gJW2Q",
  NETWORK_SOL: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  FACILITATOR_URL: "https://facilitator.payai.network",
};

function makeAccepts(env, price) {
  const list = [{ scheme: "exact", price, network: env.NETWORK, payTo: env.PAY_TO_EVM }];
  if (env.PAY_TO_SOL && env.NETWORK_SOL) {
    list.push({ scheme: "exact", price, network: env.NETWORK_SOL, payTo: env.PAY_TO_SOL });
  }
  return list;
}

function buildPaymentConfig(env) {
  const route = (price, description, discovery) => ({
    accepts: makeAccepts(env, price),
    description,
    mimeType: "application/json",
    ...SERVICE,
    extensions: declareDiscoveryExtension(discovery),
  });

  return {
    "GET /v1/solana/token-safety/:mint": route(
      "$0.003",
      "Solana token safety audit combining RugCheck risk flags with live Solana DEX liquidity and 24h volume.",
      {
        method: "GET",
        pathParams: { mint: "Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs" },
        pathParamsSchema: { properties: { mint: { type: "string", description: "Solana base58 token mint address" } }, required: ["mint"] },
        output: { example: { ok: true, mint: "Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs", rugcheck: { score: 51101, risk_count: 3 }, solana_dex: { pair_count: 8, total_liquidity_usd: 343932.59 } } },
      },
    ),
    "GET /v1/dex/pulse/:query": route(
      "$0.002",
      "Multi-chain DEX liquidity, 5m/1h/6h/24h price change, and buy/sell ratio across Base, Solana, Arbitrum, Ethereum, and BSC.",
      {
        method: "GET",
        pathParams: { query: "RENDER" },
        pathParamsSchema: { properties: { query: { type: "string", description: "Token symbol, name, or address" } }, required: ["query"] },
        input: { chain: "solana", limit: "5" },
        inputSchema: { properties: { chain: { type: "string" }, limit: { type: "string" } } },
        output: { example: { ok: true, query: "RENDER", total_pairs_found: 12, pairs: [{ chain: "solana", dex: "raydium", liquidity_usd: 227534.52, buy_sell_ratio_24h: 1.14 }] } },
      },
    ),
    "GET /v1/defi/chains": route(
      "$0.002",
      "Blockchain TVL rankings and market share from DeFiLlama, filterable by chain name and minimum TVL.",
      {
        method: "GET",
        input: { min_tvl: "1000000000", limit: "10" },
        inputSchema: { properties: { query: { type: "string" }, min_tvl: { type: "string" }, limit: { type: "string" } } },
        output: { example: { ok: true, total_defi_tvl_usd: 95000000000, chains: [{ name: "Ethereum", tvl_usd: 52000000000, tvl_share_pct: 54.7 }] } },
      },
    ),
    "GET /v1/evm/address-check/:address": route(
      "$0.001",
      "Check whether an EVM address is an EOA or Smart Contract, plus native balance and live gas price on Base, Ethereum, Arbitrum, Optimism, or Polygon.",
      {
        method: "GET",
        pathParams: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
        pathParamsSchema: { properties: { address: { type: "string", description: "0x-prefixed 40-hex EVM address" } }, required: ["address"] },
        input: { chain: "base" },
        inputSchema: { properties: { chain: { type: "string", enum: ["base", "ethereum", "arbitrum", "optimism", "polygon"] } } },
        output: { example: { ok: true, chain: "base", account_type: "smart_contract", bytecode_bytes: 1852, native_balance: 0, gas_price_gwei: 0.008 } },
      },
    ),
    "POST /mcp": {
      accepts: makeAccepts(env, "$0.002"),
      description: "Execute paid MCP tools (solana_token_safety, dex_pulse, defi_chain_tvl, evm_address_check).",
      mimeType: "application/json",
      ...SERVICE,
    },
  };
}

function buildOpenApi(origin) {
  return {
    openapi: "3.1.0",
    info: {
      title: "ChainIntel x402 API",
      version: "1.0.0",
      description: "Pay-per-call on-chain token safety, multi-chain DEX liquidity pulse, DeFi TVL rankings, and EVM address inspection settled via x402 (USDC on Base or Solana).",
    },
    servers: [{ url: origin }],
    paths: {
      "/v1/health": { get: { summary: "Health check", responses: { 200: { description: "OK" } } } },
      "/v1/solana/token-safety/{mint}": {
        get: {
          summary: "Solana token safety audit ($0.003 USDC)",
          parameters: [{ name: "mint", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "Safety report" }, 402: { description: "Payment Required" } },
        },
      },
      "/v1/dex/pulse/{query}": {
        get: {
          summary: "Multi-chain DEX liquidity & buy/sell pulse ($0.002 USDC)",
          parameters: [
            { name: "query", in: "path", required: true, schema: { type: "string" } },
            { name: "chain", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
          ],
          responses: { 200: { description: "DEX pairs" }, 402: { description: "Payment Required" } },
        },
      },
      "/v1/defi/chains": {
        get: {
          summary: "DeFiLlama chain TVL rankings ($0.002 USDC)",
          parameters: [
            { name: "query", in: "query", schema: { type: "string" } },
            { name: "min_tvl", in: "query", schema: { type: "number" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
          ],
          responses: { 200: { description: "Chain TVL list" }, 402: { description: "Payment Required" } },
        },
      },
      "/v1/evm/address-check/{address}": {
        get: {
          summary: "EVM EOA vs Smart Contract, balance & gas ($0.001 USDC)",
          parameters: [
            { name: "address", in: "path", required: true, schema: { type: "string" } },
            { name: "chain", in: "query", schema: { type: "string", enum: ["base", "ethereum", "arbitrum", "optimism", "polygon"] } },
          ],
          responses: { 200: { description: "Address check" }, 402: { description: "Payment Required" } },
        },
      },
      "/mcp": { post: { summary: "MCP JSON-RPC 2.0 endpoint", responses: { 200: { description: "JSON-RPC response" }, 402: { description: "Payment Required on tools/call" } } } },
    },
  };
}

export function createApp(overrides = {}) {
  const app = new Hono();
  const fetcher = overrides.fetcher || fetch;

  app.use("*", cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-PAYMENT", "PAYMENT-SIGNATURE", "Authorization"],
    exposeHeaders: ["X-PAYMENT-RESPONSE", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
  }));

  let cachedMw = null;
  let cachedKey = "";

  async function getX402Middleware(c) {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const key = `${env.FACILITATOR_URL}|${env.NETWORK}|${env.PAY_TO_EVM}|${env.NETWORK_SOL}|${env.PAY_TO_SOL}`;
    if (!cachedMw || cachedKey !== key) {
      const facilitator = overrides.facilitatorClient || new HTTPFacilitatorClient({ url: env.FACILITATOR_URL });
      const server = new x402ResourceServer(facilitator)
        .register(env.NETWORK, new ExactEvmScheme())
        .registerExtension(bazaarResourceServerExtension);
      if (env.PAY_TO_SOL && env.NETWORK_SOL) {
        server.register(env.NETWORK_SOL, new ExactSvmScheme());
      }
      await server.initialize();
      cachedMw = paymentMiddleware(buildPaymentConfig(env), server, undefined, undefined, false);
      cachedKey = key;
    }
    return cachedMw;
  }

  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/v1/health") return next();
    const mw = await getX402Middleware(c);
    return mw(c, next);
  });

  app.use("/mcp", async (c, next) => {
    if (c.req.method !== "POST") return next();
    const cl = Number(c.req.header("content-length") || "0");
    if (cl > MAX_BODY_BYTES) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } }, 413);
    }
    let raw;
    try {
      raw = await c.req.raw.clone().text();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
    }
    if (raw.length > MAX_BODY_BYTES) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
    }
    if (body?.method === "tools/call") {
      if (!MCP_TOOL_NAMES.has(body?.params?.name)) {
        return c.json({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32601, message: `Unknown tool: ${body?.params?.name}` } }, 200);
      }
      const mw = await getX402Middleware(c);
      return mw(c, next);
    }
    return next();
  });

  app.get("/", (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    return c.json({
      service: "chain-intel-x402",
      version: "1.0.0",
      protocol: "x402",
      networks: [env.NETWORK, env.NETWORK_SOL].filter(Boolean),
      payTo: { base: env.PAY_TO_EVM, solana: env.PAY_TO_SOL },
      facilitator: env.FACILITATOR_URL,
      discovery: "/.well-known/x402.json",
      openapi: "/openapi.json",
      mcp: "/mcp",
      paid_endpoints: [
        { method: "GET", path: "/v1/solana/token-safety/:mint", price: "$0.003", example: "/v1/solana/token-safety/Grass7B4RdKfBCjTKgSqnXkqjwiGvQyFbuSCUJr3XXjs" },
        { method: "GET", path: "/v1/dex/pulse/:query", price: "$0.002", example: "/v1/dex/pulse/RENDER?chain=solana&limit=5" },
        { method: "GET", path: "/v1/defi/chains", price: "$0.002", example: "/v1/defi/chains?limit=10" },
        { method: "GET", path: "/v1/evm/address-check/:address", price: "$0.001", example: "/v1/evm/address-check/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?chain=base" },
      ],
    });
  });

  app.get("/v1/health", (c) => c.json({ ok: true, service: "chain-intel-x402" }));

  app.get("/openapi.json", (c) => c.json(buildOpenApi(new URL(c.req.url).origin)));

  app.get("/.well-known/x402.json", (c) => {
    const env = { ...DEFAULT_ENV, ...(c.env || {}), ...(overrides.env || {}) };
    const origin = new URL(c.req.url).origin;
    return c.json({
      version: 1,
      protocol: "x402",
      name: "ChainIntel x402",
      description: "Pay-per-call Solana token safety audit, multi-chain DEX liquidity pulse, DeFi TVL rankings, and EVM address inspection.",
      networks: [env.NETWORK, env.NETWORK_SOL].filter(Boolean),
      payTo: { base: env.PAY_TO_EVM, solana: env.PAY_TO_SOL },
      openapi: `${origin}/openapi.json`,
      mcp: `${origin}/mcp`,
      resources: [
        { url: `${origin}/v1/solana/token-safety/{mint}`, method: "GET", price: "$0.003", networks: [env.NETWORK, env.NETWORK_SOL] },
        { url: `${origin}/v1/dex/pulse/{query}`, method: "GET", price: "$0.002", networks: [env.NETWORK, env.NETWORK_SOL] },
        { url: `${origin}/v1/defi/chains`, method: "GET", price: "$0.002", networks: [env.NETWORK, env.NETWORK_SOL] },
        { url: `${origin}/v1/evm/address-check/{address}`, method: "GET", price: "$0.001", networks: [env.NETWORK, env.NETWORK_SOL] },
      ],
    });
  });

  app.get("/v1/solana/token-safety/:mint", async (c) => {
    const res = await getSolanaTokenSafety(c.req.param("mint"), fetcher);
    return c.json(res, res.ok ? 200 : (res.status || 400));
  });

  app.get("/v1/dex/pulse/:query", async (c) => {
    const res = await getDexPulse(c.req.param("query"), {
      chain: c.req.query("chain"),
      limit: c.req.query("limit"),
    }, fetcher);
    return c.json(res, res.ok ? 200 : (res.status || 400));
  });

  app.get("/v1/defi/chains", async (c) => {
    const res = await getDefiChains({
      query: c.req.query("query"),
      min_tvl: c.req.query("min_tvl"),
      limit: c.req.query("limit"),
    }, fetcher);
    return c.json(res);
  });

  app.get("/v1/evm/address-check/:address", async (c) => {
    const res = await checkEvmAddress(c.req.param("address"), { chain: c.req.query("chain") }, fetcher);
    return c.json(res, res.ok ? 200 : (res.status || 400));
  });

  app.post("/mcp", async (c) => {
    const body = await c.req.json();
    if (typeof body?.method === "string" && body.method.startsWith("notifications/")) {
      return c.body(null, 202);
    }
    const rpcRes = await handleMcpJsonRpc(body, fetcher);
    return c.json(rpcRes);
  });

  app.onError((err, c) => {
    if (err instanceof UpstreamError) {
      return c.json({ ok: false, reason: err.message }, err.status);
    }
    return c.json({ ok: false, reason: "Internal server error" }, 500);
  });

  return app;
}

export default createApp();
