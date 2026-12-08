# ChainIntel x402

Pay-per-call on-chain intelligence API and MCP server running on Cloudflare Workers, settled in **USDC on Base (`eip155:8453`)** or **USDC on Solana (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`)** via the **x402** protocol.

## Endpoints

| Route | Price (USDC) | Description |
| :--- | :---: | :--- |
| `GET /` | Free | Service overview, pricing, networks, and endpoint directory |
| `GET /v1/health` | Free | Edge health status |
| `GET /.well-known/x402.json` | Free | Machine-readable x402 discovery manifest |
| `GET /openapi.json` | Free | OpenAPI 3.1 schema for all routes |
| `GET /v1/solana/token-safety/:mint` | `$0.003` | Solana token risk report (RugCheck risk flags + DexScreener liquidity & volume) |
| `GET /v1/dex/pulse/:query` | `$0.002` | Multi-chain DEX liquidity, 5m/1h/6h/24h price change, and buy/sell ratio (DexScreener) |
| `GET /v1/defi/chains` | `$0.002` | Blockchain TVL rankings and market share from DeFiLlama |
| `GET /v1/evm/address-check/:address` | `$0.001` | EVM address validation, EOA vs. Smart Contract check, native balance, and live gas price |
| `POST /mcp` | Free discovery / `$0.002` calls | Streamable HTTP MCP JSON-RPC 2.0 endpoint (`initialize`, `tools/list`, `tools/call`) |

## Run & Test Locally

```bash
npm install
npm test
npm run dev
```

## Deploy

```bash
npm run deploy
```

## License

MIT
