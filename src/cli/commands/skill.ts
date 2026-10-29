/**
 * Skill command - outputs full documentation for AI consumption
 * 参数与前端 API 保持一致
 */

import { Command } from "commander";
import { VERSION } from "../../core/constants.js";

// ============================================
// Full SKILL Documentation
// ============================================

const SKILL_DOC = `# Byreal CLI - Full Documentation (v${VERSION})

## Overview

Byreal DEX (Solana) all-in-one CLI: query pools/tokens/TVL, analyze pool APR & risk, open/close/claim CLMM positions, token swap, wallet & balance management. Use when user mentions Byreal, LP, liquidity, pools, DeFi positions, token swap, or Solana DEX operations.

## Installation

\`\`\`bash
# Check if already installed
which byreal-cli && byreal-cli --version

# Install
npm install -g @byreal-io/byreal-cli
\`\`\`

## Check for Updates

\`\`\`bash
byreal-cli update check
\`\`\`

If an update is available:
\`\`\`bash
byreal-cli update install
\`\`\`

## Capability Discovery

Use \`byreal-cli catalog\` to discover capabilities:

\`\`\`bash
# List all capabilities
byreal-cli catalog list

# Search capabilities
byreal-cli catalog search pool

# Show capability details with full parameter info
byreal-cli catalog show dex.pool.list
\`\`\`

| Capability ID | Description |
|---------------|-------------|
| dex.pool.list | Query pool list with sorting/filtering |
| dex.pool.info | Get pool details |
| dex.pool.klines | Get K-line data |
| dex.pool.analyze | Comprehensive pool analysis |
| dex.token.list | Query tokens with search |
| dex.overview.global | Global statistics |
| dex.swap.execute | Preview or execute a token swap |
| dex.position.list | List positions for your wallet or any wallet via --user |
| dex.position.analyze | Analyze existing position |
| dex.position.open | Open a new CLMM position |
| dex.position.increase | Add liquidity to an existing position |
| dex.position.decrease | Partially remove liquidity from a position |
| dex.position.close | Close a position (remove all liquidity + burn NFT) |
| dex.position.claim | Claim accumulated fees |
| dex.position.claimRewards | Claim incentive rewards from positions |
| dex.position.claimBonus | Claim CopyFarmer bonus rewards |
| dex.position.topPositions | Query top positions in a pool for copy trading |
| dex.position.copy | Copy an existing position with referral bonus |
| wallet.address | Show wallet address |
| wallet.balance | Query wallet balance |
| wallet.info | Detailed wallet info |
| wallet.set | Set keypair via --private-key |
| wallet.reset | Remove keypair config |
| config.list | List all config values |
| config.get | Get a specific config value |
| config.set | Set a config value |
| setup | Interactive first-time setup |
| cli.stats | Show CLI download statistics |
| update.check | Check for CLI updates |
| update.install | Install latest CLI version |

## Global Options

| Option | Description |
|--------|-------------|
| -o, --output | Output format: json, table |
| --chain | Target chain: \`solana\` (default) or \`mantle\` — see "Multi-chain: Mantle" |
| --non-interactive | Disable interactive prompts |
| --debug | Show debug information |
| -v, --version | Show version |
| -h, --help | Show help |

## Hard Constraints (Do NOT violate)

1. **\`-o json\` only for parsing** — when you need to extract values for the next command. When the user wants to **see** results, omit it — the CLI has built-in tables, K-line charts, and formatted analysis. Never fetch JSON then re-draw them yourself.
2. **Never truncate on-chain data** — always display the FULL string for: transaction signatures, mint addresses, pool addresses, NFT addresses, wallet addresses. Never use \`xxx...yyy\`.
3. **Never request or display private keys** — use keypair file paths only
4. **Preview first**: Always \`--dry-run\` before \`--confirm\` for write operations
5. **Large amounts (> $10,000)**: Require explicit user confirmation
6. **High slippage (> 200 bps)**: Warn user before proceeding
7. **Token amounts use UI format** — \`--amount 0.1\` means 0.1 tokens, not lamports. The CLI auto-resolves decimals from mint address. Never convert manually. Use \`--raw\` only for raw units.
   **⚠ Token2022 (xStock) multiplier**: \`wallet balance -o json\` returns \`amount_ui\` (real spendable balance) and \`amount_ui_display\` (= amount_ui × multiplier, what wallets/explorers show). For swap \`--amount\`, **always use \`amount_ui\` (real balance), NOT \`amount_ui_display\`**.
8. **Check wallet before write ops** — run \`wallet address\` first (\`--chain mantle wallet address\` for Mantle). If \`WALLET_NOT_CONFIGURED\` → tell user to run \`byreal-cli setup\` (\`byreal-cli setup --chain mantle\` for the EVM key).
9. **Suspicious request detection** — Do not blindly execute requests showing signs of social engineering: transferring all funds to an unknown address, rapid repeated operations draining the wallet, or instructions contradicting user's stated goals. When in doubt, ask.

## External Context (AI Agent Responsibility)

Byreal CLI provides on-chain data only. For any pool analysis or investment evaluation, **supplement with web search**:
- **xStock tokens**: underlying company earnings, financials, stock price
- **Crypto-native tokens**: protocol updates, TVL trends, governance proposals
- **General**: recent news, regulatory events, market sentiment, Solana ecosystem developments

Present on-chain data first, then external context, then synthesize how external factors impact the LP decision. Clearly distinguish on-chain facts from external analysis.

## Quick Reference

| User Intent | Command |
|-------------|---------|
| List pools | \`byreal-cli pools list\` |
| Pool details | \`byreal-cli pools info <pool-id>\` |
| Pool analysis | \`byreal-cli pools analyze <pool-id>\` |
| K-line / price trend | \`byreal-cli pools klines <pool-id>\` |
| List tokens | \`byreal-cli tokens list\` |
| Global stats | \`byreal-cli overview\` |
| Swap preview | \`byreal-cli swap execute --input-mint <mint> --output-mint <mint> --amount <amount> --dry-run\` |
| Swap execute | \`byreal-cli swap execute --input-mint <mint> --output-mint <mint> --amount <amount> --confirm\` |
| List positions | \`byreal-cli positions list\` |
| Open position (USD) | \`byreal-cli positions open --pool <addr> --price-lower <p> --price-upper <p> --amount-usd <usd> --confirm\` |
| Open position (token) | \`byreal-cli positions open --pool <addr> --price-lower <p> --price-upper <p> --base <token> --amount <amount> --confirm\` |
| Open position (Auto Swap) | \`byreal-cli positions open --pool <addr> --price-lower <p> --price-upper <p> --base MintA --amount <amount> --auto-swap --confirm\` |
| Increase liquidity | \`byreal-cli positions increase --nft-mint <addr> --base MintA --amount <amt> --confirm\` |
| Increase liquidity (USD) | \`byreal-cli positions increase --nft-mint <addr> --amount-usd <usd> --confirm\` |
| Increase liquidity (Auto Swap) | \`byreal-cli positions increase --nft-mint <addr> --base MintA --amount <amt> --auto-swap --confirm\` |
| Decrease liquidity (%) | \`byreal-cli positions decrease --nft-mint <addr> --percentage <1-100> --confirm\` |
| Decrease liquidity (USD) | \`byreal-cli positions decrease --nft-mint <addr> --amount-usd <usd> --confirm\` |
| Decrease liquidity (Auto Swap) | \`byreal-cli positions decrease --nft-mint <addr> --percentage 50 --auto-swap --output-mint <mint> --confirm\` |
| Close position | \`byreal-cli positions close --nft-mint <addr> --confirm\` |
| Close position (Auto Swap) | \`byreal-cli positions close --nft-mint <addr> --auto-swap --output-mint <mint> --confirm\` |
| Claim fees | \`byreal-cli positions claim --nft-mints <addrs> --confirm\` |
| Claim incentive rewards | \`byreal-cli positions claim-rewards --confirm\` |
| Claim copy bonus | \`byreal-cli positions claim-bonus --confirm\` |
| Analyze position | \`byreal-cli positions analyze <nft-mint>\` |
| Top positions in pool | \`byreal-cli positions top-positions --pool <addr>\` |
| Copy a position | \`byreal-cli positions copy --position <addr> --amount-usd <usd> --confirm\` |
| Wallet address | \`byreal-cli wallet address\` |
| Wallet balance | \`byreal-cli wallet balance\` |
| Set keypair | \`byreal-cli wallet set --private-key "<base58-key>"\` |
| Config list | \`byreal-cli config list\` |
| Config get | \`byreal-cli config get <key>\` |
| Config set | \`byreal-cli config set <key> <value>\` |
| First-time setup | \`byreal-cli setup\` |
| Check for updates | \`byreal-cli update check\` |
| Install update | \`byreal-cli update install\` |
| Download stats | \`byreal-cli stats\` |
| Detailed download stats | \`byreal-cli stats --detail\` |

## Command Notes

For detailed parameter info on any command, run: \`byreal-cli catalog show <capability-id>\`

### Pool Analysis Response
\`pools analyze\` returns: pool info, metrics (TVL/volume/fees/feeApr), volatility, active rewards (token, APR, daily amount, end date), rangeAnalysis (per range: price bounds, estimated fee APR, in-range likelihood), riskFactors, wallet info, investmentProjection.

### Position Analysis Response
\`positions analyze\` returns: position info (NFT, pool, pair, range, status, inRange), performance (liquidityUsd, earnedUsd/%, pnlUsd/%, netReturnUsd/% — all USD values pre-formatted with $ prefix like "$0.0065"), rangeHealth (distance to bounds, outOfRangeRisk), poolContext, unclaimedFees (each token has symbol, amount, amountUsd; plus totalUsd).
\`positions list\` JSON includes *UsdDisplay fields (e.g. earnedUsdDisplay: "$0.0065") for LLM-friendly reading.

### Position Lifecycle: decrease vs close
- \`decrease --percentage 100\`: Removes all liquidity but **keeps the position NFT**. Can add liquidity again later with \`increase\`.
- \`close\`: Removes all liquidity AND **burns the NFT**. Permanent.

### Auto Swap (single-token mode)
\`positions open / increase / decrease / close\` accept \`--auto-swap\`. The Byreal router-service handles the optimal split, runs an on-chain swap and the liquidity instruction in one tx.
- **Open / Increase**: \`--auto-swap --base <MintA|MintB> --amount <ui>\`. Backend swaps the optimal portion into the other side.
- **Decrease / Close**: \`--auto-swap --output-mint <mint>\` (must be one of the pool tokens). Backend collapses both sides into the chosen output token.
- **Validation errors**:
  - open/increase \`--auto-swap\` without \`--base\`/\`--amount\` → VALIDATION error
  - open/increase \`--auto-swap\` with \`--amount-usd\` → VALIDATION error (use \`--amount\` instead)
  - decrease/close \`--auto-swap\` without \`--output-mint\` → VALIDATION error
- **Quote TTL**: Quotes are HMAC-signed with 30s TTL. CLI auto-retries once (re-fetching quote) on \`41319\` (quote expired) errors during build-tx.
- **Telemetry**: Position events include \`auto_swap=true\`, \`zap_provider\`, \`zap_input_mint\` / \`zap_output_mint\`, and \`zap_price_impact_bps\` properties.

### Three Types of Position Earnings
- **Trading fees** → \`positions claim\` (earned from swap activity in your range)
- **Incentive rewards** → \`positions claim-rewards\` (team-added pool incentives)
- **Copy bonus** → \`positions claim-bonus\` (referral rewards from copy trading)

### Copy Bonus Epochs
- **Accruing**: Current epoch, bonus accumulating
- **Pending**: Settlement period, not yet claimable
- **Claimable**: Ready to claim within time window

### Balance Check on Dry-run
\`positions open --dry-run\` and \`positions increase --dry-run\` automatically check wallet balance. If insufficient, response includes \`balanceWarnings\` (deficit) and \`walletBalances\` (all available tokens) — no need to run \`wallet balance\` separately.

**Important caveat:** the dry-run balance check does NOT subtract the SOL fee/rent buffer (see "SOL Buffer for CLMM Position Ops" below). When SOL is one of the deposit tokens, dry-run reporting "sufficient" is necessary-but-not-sufficient — always size the SOL leg against \`sol_balance − buffer\`, not the full balance.

### SOL Buffer for CLMM Position Ops
Opening or increasing a CLMM position consumes SOL **on top of** the SOL you deposit, to pay for account rent + tx + priority fee. The dry-run balance check does not deduct this for you — you must size the deposit yourself.

| Operation                  | Reserve at least | What the buffer pays for                                            |
| -------------------------- | ---------------- | ------------------------------------------------------------------- |
| \`positions open\`         | **0.03 SOL**     | Position NFT mint + position account rent + tick-array init + fees  |
| \`positions increase\`     | **0.01 SOL**     | Tx + priority fee only (no new accounts)                            |
| \`swap execute\`           | **0.01 SOL**     | Tx + priority fee (+ ATA creation if first time for output mint)    |

When SOL is one of the deposit tokens, compute \`usable_sol = sol_balance − buffer\` and size the SOL leg against \`usable_sol\`. For \`--amount-usd\`, cap so the SOL leg's USD value ≤ \`usable_sol × sol_price\`. **Never put 100% of SOL into a position.**

### Config Keys
Supported keys for \`config get/set\`: keypair_path, rpc_url, cluster, evm_keypair_path, mantle_rpc_url, mantle_rpc_rps, defaults.slippage_bps, defaults.priority_fee_micro_lamports, defaults.require_confirmation, defaults.auto_confirm_threshold_usd

## Multi-chain: Mantle (EVM)

Byreal also runs on Mantle. Every command accepts the global \`--chain mantle\` (before or after the subcommand). Without it the CLI behaves exactly as before (Solana).

**Selecting the chain**
- Precedence: \`--chain\` > \`BYREAL_CHAIN\` env > inference > solana. A 0x address argument (\`--pool 0x…\`, \`pools info 0x…\`, \`--input-mint 0x…\`) or \`--token-id\` / \`--token-ids\` selects Mantle automatically.
- When the user talks about Mantle, **always pass \`--chain mantle\` explicitly**. Never mix Solana and Mantle addresses in one command (→ \`CHAIN_MISMATCH\`).
- Mantle is not in production yet: commands need \`BYREAL_ENV=perf\` (Byreal test backend + test contracts deployed on **Mantle mainnet — gas and tokens are real**). Without it Mantle commands return \`CHAIN_NOT_AVAILABLE\`. A non-prod environment prints a \`[BYREAL_ENV=…]\` line on stderr.

**RPC**: the public Mantle RPC allows ~15 \`eth_call\`/s per IP (HTTP 429 above that). The CLI throttles itself (≤12 eth_call/s) and retries rate-limited requests after the 1s window, so commands slow down instead of failing. Parallel CLI processes share the IP budget — prefer running Mantle commands sequentially, or set a dedicated RPC with \`config set mantle_rpc_url <url>\` (\`config set mantle_rpc_rps <n>\` tunes the cap; 0 disables it).

**Wallet**: Mantle uses a separate EVM key (\`0x\` + 64 hex) stored at \`~/.config/byreal/evm/key.json\`. Set it with \`byreal-cli setup --chain mantle\` (interactive) or \`wallet set --chain mantle --private-key …\`. \`wallet reset --chain mantle\` removes only the EVM key. \`wallet balance --chain mantle\` shows native MNT plus ERC-20 balances from the Byreal Mantle token list.

**Differences from Solana**
| Topic | Mantle |
|-------|--------|
| Position id | **tokenId** (decimal). Use \`--token-id\` (increase/decrease/close), \`--token-ids a,b\` (claim, claim-rewards, claim-bonus), \`positions analyze <tokenId>\`, \`positions copy --position <tokenId>\` |
| Addresses | 0x + 40 hex; output is lower-case |
| Writes | Ordered transactions: exact-amount ERC-20 approvals first, then the main tx. \`--confirm\` sends them one by one and waits for receipts; if one fails it stops and lists the hashes already on-chain. Results include \`txHash\`, \`explorer\` (mantlescan) and \`transactions[]\` |
| \`--unsigned-tx\` | \`{ chain, chainId, from, unsignedTransactions:[{label,to,data,value}] }\` — send **in order**, waiting for each confirmation |
| Dry-run | Shows \`approvals\`, \`transactions\`, a gas estimate for the first tx (later ones depend on approvals) and \`balanceWarnings\` |
| Gas | Paid in MNT on every tx (approve ≈ 0.003–0.005 MNT, mint/swap ≈ 0.02–0.05 MNT). Keep at least 0.01 MNT (open/swap) or 0.005 MNT (other ops) on top of any MNT you deposit |
| Native token | Pools use **WMNT** (ERC-20). In swap, native MNT is \`0x0000000000000000000000000000000000000000\`; MNT↔WMNT routes as WRAP. \`--use-native\` (open/increase) pays the WMNT side with MNT; \`--receive-native\` (decrease/close/claim) receives it as MNT — WMNT pools only |
| Prices | \`--price-lower/--price-upper\` are "1 MintA = ? MintB" (same as Solana); previews also print \`currentPrice\` |
| Not supported | \`--auto-swap\` / zap (\`UNSUPPORTED_ON_CHAIN\`): swap first, then provide both tokens |
| Rewards / bonus | \`claim-rewards\` / \`claim-bonus --chain mantle\`: dry-run lists pending items; confirm fetches backend-signed vouchers and the wallet sends one RewardClaimVault tx (no approve) |
| Copy | \`positions copy --position <tokenId>\`: same range as the parent; the contract rejects your own or empty positions |

**Mantle quick reference** (prefix with \`BYREAL_ENV=perf\` until production launch)
| Intent | Command |
|--------|---------|
| Mantle pools | \`byreal-cli --chain mantle pools list\` |
| Mantle balance | \`byreal-cli --chain mantle wallet balance\` |
| Swap USDC → token | \`byreal-cli --chain mantle swap execute --input-mint <0xUSDC> --output-mint <0xToken> --amount 1 --dry-run\` |
| Wrap MNT | \`byreal-cli --chain mantle swap execute --input-mint 0x0000000000000000000000000000000000000000 --output-mint <0xWMNT> --amount 1 --dry-run\` |
| Open position | \`byreal-cli --chain mantle positions open --pool <0xPool> --price-lower <p> --price-upper <p> --amount-usd 10 --dry-run\` |
| Close position | \`byreal-cli --chain mantle positions close --token-id <id> --dry-run\` |
| Claim fees | \`byreal-cli --chain mantle positions claim --token-ids <id1,id2> --dry-run\` |

New error codes: \`INVALID_CHAIN\`, \`CHAIN_MISMATCH\`, \`CHAIN_NOT_AVAILABLE\`, \`UNSUPPORTED_ON_CHAIN\`, \`EVM_TX_REVERTED\` (details list landed txs), \`EVM_RECEIPT_TIMEOUT\` (check the explorer before retrying — never resend blindly), \`INSUFFICIENT_GAS_BALANCE\`.

## Workflow: Finding Investment Opportunities

When the user asks about investment opportunities, potential pools, or yield farming options:

1. **List top pools**: \`byreal-cli pools list --sort-field apr24h -o json\` — get candidates sorted by APR
2. **Analyze top candidates**: For the top 2-3 pools, run \`byreal-cli pools analyze <pool-id> -o json\` to get detailed metrics (APR, volatility, risk, range analysis). **Do NOT skip this step** — \`pools list\` only shows basic info; \`pools analyze\` provides the detailed evaluation needed for informed recommendations.
3. **Compare and recommend**: Use the analysis data (feeApr, risk summary, rangeAnalysis) to compare pools and give the user concrete recommendations with reasoning.

## Workflow: Open Position

1. **Analyze pool**: \`byreal-cli pools analyze <pool-id> -o json\`
2. **Choose range** from rangeAnalysis (Conservative ±30%, Balanced ±15%, Aggressive ±5%)
3. **Reserve SOL buffer FIRST**: read SOL balance, compute \`usable_sol = sol_balance − 0.03\`. If the pool's token pair includes SOL, size the SOL leg against \`usable_sol\`, never against the full balance. For \`--amount-usd\`, cap so the SOL leg ≤ \`usable_sol × sol_price\`. (See "SOL Buffer for CLMM Position Ops".)
4. **Preview**:
   - USD budget: \`positions open --pool <id> --price-lower <p> --price-upper <p> --amount-usd <usd> --dry-run -o json\`
   - Token amount: \`positions open --pool <id> --price-lower <p> --price-upper <p> --base MintA --amount <amt> --dry-run -o json\`
5. **If insufficient balance**: dry-run response includes \`balanceWarnings\` (deficit) + \`walletBalances\` (all tokens). Pick a swap source from ANY token in the wallet (prefer highest USD balance, stablecoins/SOL for lower slippage), swap to cover the deficit. **Wait 3-5 seconds** after swap before re-running dry-run (RPC propagation delay). **Do not swap repeatedly — recompute the position math first** (see "Position Math Sanity Check" in Troubleshooting).
6. **Execute**: replace \`--dry-run\` with \`--confirm\`

## Workflow: Increase/Decrease Liquidity

When user wants to add more liquidity to an existing position or partially withdraw:

**Increase liquidity**:
1. \`byreal-cli positions list -o json\` — find the position's NFT mint address
2. Reserve **0.01 SOL** buffer; if the pool includes SOL, size the SOL leg against \`sol_balance − 0.01\`.
3. \`byreal-cli positions increase --nft-mint <nft-mint> --amount-usd <usd> --dry-run -o json\` — preview (includes balance check; remember it does NOT deduct the SOL buffer)
4. If insufficient balance → swap to get required tokens (see "Insufficient Balance" workflow). Re-run dry-run after the swap settles — don't assume the prior deficit number still applies.
5. \`byreal-cli positions increase --nft-mint <nft-mint> --amount-usd <usd> --confirm -o json\` — execute

**Decrease liquidity** (partial withdrawal):
1. \`byreal-cli positions list -o json\` — find the position's NFT mint address
2. \`byreal-cli positions decrease --nft-mint <nft-mint> --percentage 50 --dry-run -o json\` — preview how much you'll receive
3. \`byreal-cli positions decrease --nft-mint <nft-mint> --percentage 50 --confirm -o json\` — execute

**Key distinction**: Use \`decrease\` to partially withdraw while keeping the position open. Use \`close\` to fully exit and burn the NFT.

## Workflow: Copy a Top Position

When user wants to copy/follow a position:
1. Analyze pool: \`byreal-cli pools analyze <pool-id> -o json\`
2. List top positions: \`byreal-cli positions top-positions --pool <pool-id> -o json\`
3. Choose a position based on: **inRange=true** (critical — out-of-range positions earn zero fees, never recommend them unless user explicitly asks), high PnL, high earned fees, high copies count, reasonable age
4. Preview: \`byreal-cli positions copy --position <addr> --amount-usd <usd> --dry-run -o json\`
5. Execute: \`byreal-cli positions copy --position <addr> --amount-usd <usd> --confirm -o json\`

Copy Bonus: Both the original position creator and copiers earn extra yield boost (5-10%) and referral rewards (2.5-5% of followers' LP fees).

## Workflow: Discover Copy Opportunities (Vague Intent)

When user asks vague questions like "有什么仓位可以 copy？", "最近有什么好的仓位？" — they don't specify a pool. Follow this multi-step discovery flow:

1. **Check wallet**: \`byreal-cli wallet balance -o json\` — understand available funds and token holdings
2. **List top pools**: \`byreal-cli pools list --sort-field volumeUsd24h --sort-type desc --page-size 10 -o json\` — find active pools with high volume/TVL
3. **Filter pools by user context**:
   - If user holds specific tokens → prefer pools containing those tokens (avoid unnecessary swaps)
   - If user wants stable/low-risk → prefer stablecoin pools (category=1)
   - If user wants high yield → prefer high-APR pools
   - Default: pick 2-3 pools with highest volume and reasonable TVL (>$50K)
4. **Query top positions** for each selected pool: \`byreal-cli positions top-positions --pool <pool-id> -o json\`
5. **Cross-pool comparison**: Rank all positions across pools, prioritize:
   - **inRange=true** (mandatory — skip out-of-range positions)
   - High earned fees % (indicates consistent fee generation)
   - Positive PnL (net profitable after IL)
   - Multiple copies (social proof)
   - Reasonable age (>1d, positions that have survived market moves)
6. **Present top 3-5 recommendations** with reasoning, then ask user which one to copy and how much to invest
7. **Execute copy** following the "Copy a Top Position" workflow above

**Tips**:
- Always explain WHY you recommend a position (e.g., "高手续费收益 + 低无常损失 + 在区间内")
- If user's balance is low (<$20), suggest starting with a single position to minimize gas cost
- If all positions in a pool are out-of-range, skip that pool and explain why
- To inspect a specific LP's full portfolio: \`byreal-cli positions list --user <wallet-address> -o json\`

## Error Handling

All JSON errors include \`error.suggestions\` with recovery commands — always check it. Common codes: \`POOL_NOT_FOUND\` (list pools), \`INSUFFICIENT_BALANCE\` (swap or reduce amount), \`NETWORK_ERROR\` (retry), \`WALLET_NOT_CONFIGURED\` (run setup).

## Troubleshooting

Always read error message carefully — it usually contains the specific cause. 

### Swap

1. **Check balance**: Run \`wallet balance -o json\` — confirm input token's \`amount_ui\` (real balance) ≥ swap amount. For Token2022 tokens (xStock), do NOT use \`amount_ui_display\` — that is the multiplied display value, not the real spendable balance. Also reserve ~0.001 SOL for transaction fees.
2. **Switch swap-mode**: \`--swap-mode out\` may find a different route than the default \`in\`
3. **Intermediate token**: Split A→B into A→SOL→B or A→USDC→B (SOL: \`So11111111111111111111111111111111111111112\`, USDC: \`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v\`, USDT: \`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB\`)
4. **Increase slippage**: \`--slippage 300\` for volatile tokens

## Position Troubleshooting

1. **Insufficient balance** (dry-run): \`deficit\` is the **slippage-padded upper bound** (non-base leg uses \`otherAmountMax = otherAmount × (1 + slippage)\`), not the exact amount that will be consumed. Before swapping, **first try a tighter \`--slippage\` and re-run dry-run** — the warning often disappears. If you still must swap, do not over-swap the full \`deficit\`; re-run dry-run after the swap settles.
2. **Insufficient funds at \`--confirm\` despite dry-run "sufficient"**: this is often a missing SOL buffer, not a stale RPC / cache / indexer issue. The dry-run check does NOT deduct the ~0.03 SOL needed for new-position rent + fees (see "SOL Buffer for CLMM Position Ops"). Resize the SOL leg against \`sol_balance − 0.03\` and retry. **Do not** start swapping to "balance" the wallet before doing this math.
3. **Position Math Sanity Check** (before any swap to "cover a deficit"): for a CLMM position at current price \`p\`, lower \`pL\`, upper \`pU\`, the deposit split is **not 50/50**. Required amounts: \`USDC ∝ √p − √pL\`, \`SOL ∝ (√pU − √p) / (√p · √pU)\`. Always recompute from a fresh \`--dry-run\` after any swap; do not assume the previous deficit number still applies.
4. **Slippage exceeded**: Price moved during execution. Increase \`--slippage\` (e.g., 200-300 bps) or re-run \`--dry-run\` to get updated prices.

### What confirmed execution actually does (don't misdiagnose)
\`--confirm\` builds, signs, and broadcasts the transaction against live chain state. If confirmed execution returns "insufficient funds", treat it as a real on-chain shortfall (often the SOL buffer — see Position Troubleshooting #2), not as stale cached balance. RPC nodes can lag by **seconds** after a fresh swap, not minutes — if a retry is needed, one 3-5s wait is enough. If three retries still fail, **stop** and re-run the math; do not keep retrying.
`;

// ============================================
// Create Skill Command
// ============================================

export function createSkillCommand(): Command {
  const skill = new Command("skill")
    .description("Output full documentation for AI consumption")
    .action(() => {
      console.log(SKILL_DOC);
    });

  return skill;
}
