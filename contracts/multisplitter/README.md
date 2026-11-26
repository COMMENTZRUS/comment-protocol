# Comment Protocol Multi-Splitter Contracts (Solana USDC + Ethereum USDC)

This directory contains the dual-chain Constant-Time Multi-Splitter contracts powering **Comment Protocol Prize Pools** — where every domain name or discussion topic gets a USDC prize pool that distributes **1% per day (100 bps)** to its **Top 30 commenters**, with donations and rewards supported in **both Solana USDC and Ethereum USDC**.

## Architecture

Each prize pool uses a **2-vault constant-time split** pattern:
1. **Reserve Vault (USDC):** Holds 100% of donated USDC for a given domain or discussion topic.
2. **Multi-Splitter Vault (USDC):** Once per 24 hours, the daily distributor updates the Top 30 commenter share weights (snapshotting all prior accruals in O(1)) and drips **1% (`100 bps`)** of the Reserve Vault into the Multi-Splitter. Commenters claim accumulated USDC anytime in a single transaction.

> **Token Compatibility Note:** Rebasing and fee-on-transfer ERC-20 tokens are unsupported. Only standard SPL USDC / ERC-20 USDC (and standard non-rebasing tokens) should be configured.

## 1. Solana USDC Multi-Splitter (`solana/`)
Built on the `multisplitter-solana-admin` O(1) accounting model upgraded to SPL USDC with fixed-point `u128` (`1e18`) RPS precision and `u128` cumulative counters:
- `initialize_config()` — one-time singleton `ProtocolConfig` PDA (`seeds = [b"protocol_config"]`) storing `admin`, `pending_admin`, and canonical `usdc_mint`. Must be called immediately after deployment before any pool is created.
- `transfer_config_admin(new_admin)` / `accept_config_admin()` — two-step `ProtocolConfig` admin rotation.
- `initialize_pool(topic_hash, daily_bps)` — restricted to `config.admin` and `config.usdc_mint`; uses `init_if_needed` on vault ATAs with delegate/close-authority checks.
- `deposit_usdc(amount)`
- `set_user_shares(shares)` — ABI-compatible single-user update (safely parks zero-share funds in `unallocated_usdc` so the first shareholder cannot capture 100%).
- `set_user_shares_batch(shares_list)` — atomic multi-user share update via `remaining_accounts` pairs `[user_i, user_share_pda_i]`.
- `release_unallocated()` — owner-only distribution of any `unallocated_usdc` parked while `total_shares == 0`.
- `drip_daily()` — requires active shares & users, reloads `splitter_vault` after CPI, and only advances `last_drip_ts` when `drip > 0`.
- `withdraw_usdc(amount)` (`0` = withdraw all)
- `set_daily_bps(new_daily_bps)` (`1..=2000` bps)
- `transfer_ownership(new_owner)` / `accept_ownership()` — two-step pool ownership transfer.

### Deploy to Solana Mainnet
> **Important:** You MUST run `anchor keys sync` and replace the placeholder `declare_id!("11111111111111111111111111111111")` (and remove the `mainnet-deploy` `compile_error!` guard) before deploying to mainnet.

```bash
cd contracts/multisplitter/solana
anchor build
anchor keys sync
anchor build
anchor deploy --provider.cluster mainnet
```
Immediately after deployment, call `initialize_config()` with the protocol admin signer and mainnet USDC mint (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`).

Then set in Vercel:
- `NEXT_PUBLIC_SOLANA_PRIZE_SPLITTER_PROGRAM_ID=<deployed_program_id>`
- `NEXT_PUBLIC_SOLANA_PRIZE_TREASURY_ADDRESS=<pool_treasury_or_operator_pubkey>`
- `PRIZE_POOL_SOLANA_OPERATOR_KEYPAIR=<json_secret_key_array>` *(optional: enables automated on-chain payouts & daily splitter sync)*

## 2. Ethereum USDC Multi-Splitter (`eth/`)
Uses hardened `AdminControlledSplitter.sol` (with clone-safe `ReentrancyGuard`, `SafeERC20`, `.call` ETH transfers, atomic `setSharesMulti`, `activeShareholders`, two-step ownership, and safe `AutoPullSplitter` upstream pulling/disconnect) paired with `PrizePoolVault.sol` and `PrizePoolFactory.sol`:
- `PrizePoolFactory.createPool(topicKey, operator)` deploys deterministic `(PrizePoolVault, AdminControlledSplitter)` clones for Ethereum USDC (`0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`) with `CONFIG_REQUIRE_SELF_WITHDRAW` enabled.
- `PrizePoolVault.deposit(amount)` accepts USDC donations.
- `PrizePoolVault.syncSharesAndDrip(top30)` atomically sets Top 30 shares on `AdminControlledSplitter`, reads `splitter.activeShareholders()` and `splitter.totalShares()`, and drips 1% of the USDC reserve.
- `PrizePoolVault.updateShares(updates)`, `rescueToken(...)`, and `recoverSplitterFrozenTokens(...)` provide owner-only emergency share adjustment and non-USDC token rescue.
- Commenters call `AdminControlledSplitter.withdraw(user, usdc, amount)` or `withdrawAll(user, usdc)` to claim accrued ETH USDC.

### Deploy to Ethereum (or Base)
1. Deploy `AdminControlledSplitter` implementation contract (constructor automatically locks `_initialized = true` on the template; pass the deployer/factory or `0x0` which defaults template owner to `0xdead` so the template cannot be hijacked).
2. Deploy `PrizePoolFactory(initialOwner, USDC_ADDRESS, splitterTemplate)` (all three addresses must be non-zero).
3. If using `SplitterFactory`, allowlist approved `AdminControlledSplitter` / `ERC20SharesSplitter` / `MintableSplitterShare` templates via `setApprovedSplitterTemplate` and `setApprovedSharesTemplate`.
4. Set in Vercel:
   - `NEXT_PUBLIC_ETH_PRIZE_FACTORY_ADDRESS=<deployed_factory_address>`
   - `NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS=<pool_treasury_or_operator_0x_address>`
   - `NEXT_PUBLIC_ETH_CHAIN_ID=1` *(or `8453` for Base)*
   - `ETH_RPC_URL=<ethereum_rpc_url>`
   - `PRIZE_POOL_ETH_OPERATOR_PRIVATE_KEY=<0x_operator_key>` *(optional: enables automated on-chain ETH USDC payouts & daily splitter sync)*
