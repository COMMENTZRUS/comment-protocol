use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, CreateAccount};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod risc0_groth16;
use crate::risc0_groth16::{
    build_risc0_public_inputs, decode_journal_strict, is_valid_epoch_yyyymmdd,
    risc0_receipt_claim_digest, verify_risc0_groth16_seal, DecodedJournalOnChain,
    Groth16VerifyingKeyData, MAX_TOP_WINNERS, RISC0_GROTH16_SEAL_LEN,
};

declare_id!("DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB");

/// TN-L1: Compile-time authorized deployer/factory wallet allowed to invoke `initialize_config`
/// on fresh deployments, preventing front-running of the singleton `ProtocolConfig` PDA.
pub const CONFIG_FACTORY: Pubkey = pubkey!("4gABtW8PD8chWvGgW32KxHMPF3L4rv2qqSRUFY96XSet");

/// Fixed-point precision for reward-per-share accounting (1e18) — avoids f64 rounding drift.
pub const RPS_SCALE: u128 = 1_000_000_000_000_000_000;
pub const BPS_DENOMINATOR: u64 = 10_000;
pub const MAX_DAILY_BPS: u16 = 2_000;
pub const MAX_TOP_SLOTS: u64 = 30;
pub const MIN_DRIP_INTERVAL_SECS: i64 = 23 * 60 * 60; // 23h guard for daily cron jitter
/// TN-L2: 48-hour timelock required for any increase to `pool.daily_bps` (decreases remain instant).
pub const DAILY_BPS_TIMELOCK_SECS: i64 = 48 * 60 * 60;
/// TN-L3: 72-hour timelock required for `ProtocolConfig.admin` emergency pool owner recovery.
pub const OWNER_RECOVERY_TIMELOCK_SECS: i64 = 72 * 60 * 60;

#[program]
pub mod usdc_prize_splitter {
    use super::*;

    /// SC-01 / TN-L1: One-time global protocol configuration storing the authorized pool-creation
    /// admin and canonical USDC mint. Restricted to `CONFIG_FACTORY` to prevent fresh-deploy
    /// front-running.
    pub fn initialize_config(ctx: Context<InitializeConfig>) -> Result<()> {
        validate_config_factory(&ctx.accounts.admin.key())?;
        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.pending_admin = Pubkey::default();
        config.usdc_mint = ctx.accounts.usdc_mint.key();
        config.bump = ctx.bumps.config;
        Ok(())
    }

    /// SC-01 / SC-13: Step 1 of two-step ProtocolConfig admin transfer.
    pub fn transfer_config_admin(
        ctx: Context<TransferConfigAdmin>,
        new_admin: Pubkey,
    ) -> Result<()> {
        propose_config_admin(&mut ctx.accounts.config, new_admin)
    }

    /// SC-01 / SC-13: Step 2 of two-step ProtocolConfig admin transfer.
    pub fn accept_config_admin(ctx: Context<AcceptConfigAdmin>) -> Result<()> {
        finalize_config_admin(&mut ctx.accounts.config, &ctx.accounts.pending_admin.key())
    }

    /// Initialize a per-domain / per-topic USDC prize pool with paired Reserve & Splitter vaults.
    /// SC-01: Restricted to `config.admin` and canonical `config.usdc_mint`.
    /// SC-04: Uses `init_if_needed` on vault ATAs and verifies no delegate/close_authority is set.
    pub fn initialize_pool(
        ctx: Context<InitializePool>,
        topic_hash: [u8; 32],
        daily_bps: u16,
    ) -> Result<()> {
        require!(
            daily_bps > 0 && daily_bps <= MAX_DAILY_BPS,
            PrizeSplitterError::InvalidBps
        );
        require!(
            ctx.accounts.reserve_vault.delegate.is_none()
                && ctx.accounts.reserve_vault.close_authority.is_none(),
            PrizeSplitterError::InvalidVaultAccount
        );
        require!(
            ctx.accounts.splitter_vault.delegate.is_none()
                && ctx.accounts.splitter_vault.close_authority.is_none(),
            PrizeSplitterError::InvalidVaultAccount
        );

        let pool = &mut ctx.accounts.pool;
        pool.owner = ctx.accounts.owner.key();
        pool.pending_owner = Pubkey::default();
        pool.usdc_mint = ctx.accounts.usdc_mint.key();
        pool.topic_hash = topic_hash;
        pool.daily_bps = daily_bps;
        pool.total_users = 0;
        pool.total_shares = 0;
        pool.total_donated = 0;
        pool.total_distributed = 0;
        pool.total_withdrawn = 0;
        pool.last_recorded_total_received = 0;
        pool.unallocated_usdc = 0;
        pool.last_recorded_rps = 0;
        pool.last_drip_ts = 0;
        pool.bump = ctx.bumps.pool;
        pool.reserve_bump = ctx.bumps.reserve_authority;

        // SC-03: If any USDC was pre-transferred to the deterministic splitter ATA prior to
        // pool initialization, park it in `unallocated_usdc` so the first shareholder cannot
        // capture 100% of it.
        let pre_splitter_bal = ctx.accounts.splitter_vault.amount;
        if pre_splitter_bal > 0 {
            pool.unallocated_usdc = pre_splitter_bal as u128;
            pool.last_recorded_total_received = pre_splitter_bal as u128;
        }
        Ok(())
    }

    /// Anyone can donate SPL USDC into a domain/topic's reserve vault.
    pub fn deposit_usdc(ctx: Context<DepositUsdc>, amount: u64) -> Result<()> {
        require!(amount > 0, PrizeSplitterError::ZeroAmount);
        let pre_reserve_bal = ctx.accounts.reserve_vault.amount;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.donor_usdc_ata.to_account_info(),
                    to: ctx.accounts.reserve_vault.to_account_info(),
                    authority: ctx.accounts.donor.to_account_info(),
                },
            ),
            amount,
        )?;
        ctx.accounts.reserve_vault.reload()?;
        let received = ctx
            .accounts
            .reserve_vault
            .amount
            .checked_sub(pre_reserve_bal)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        let pool = &mut ctx.accounts.pool;
        pool.total_donated = pool
            .total_donated
            .checked_add(received as u128)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        Ok(())
    }

    /// Admin updates a commenter's share weight (e.g. Top 30 daily ranking).
    /// Automatically snapshots RPS and past accrual so prior days' USDC earnings are preserved forever.
    /// SC-03: When `total_shares == 0`, any pre-existing unaccounted balance is parked in
    /// `pool.unallocated_usdc` rather than awarded 100% to the first shareholder added, and is
    /// distributed pro-rata once shareholders are populated (in `drip_daily` or `release_unallocated`).
    pub fn set_user_shares(ctx: Context<SetUserShares>, shares: u64) -> Result<()> {
        require!(
            ctx.accounts.user.key() != Pubkey::default(),
            PrizeSplitterError::InvalidOwner
        );
        let pool = &mut ctx.accounts.pool;
        let splitter_bal = ctx.accounts.splitter_vault.amount;
        save_rps(pool, splitter_bal)?;

        let user_share = &mut ctx.accounts.user_share;
        if !user_share.initialized {
            user_share.initialized = true;
            user_share.pool = pool.key();
            user_share.user = ctx.accounts.user.key();
            user_share.shares = 0;
            user_share.accrual = 0;
            user_share.withdrawn = 0;
            user_share.rps_at_last_change = pool.last_recorded_rps;
            user_share.bump = ctx.bumps.user_share;
        } else {
            save_accrual(pool, splitter_bal, user_share)?;
        }

        apply_share_delta(pool, user_share, shares)?;
        Ok(())
    }

    /// SC-03: Atomic batch share update. Snapshots RPS once, snapshots accrual for every account
    /// in the batch, rejects duplicate users, and applies all share mutations atomically.
    /// `remaining_accounts` must contain pairs of `[user_i, user_share_pda_i]` matching `shares_list`.
    pub fn set_user_shares_batch<'info>(
        ctx: Context<'_, '_, 'info, 'info, SetUserSharesBatch<'info>>,
        shares_list: Vec<u64>,
    ) -> Result<()> {
        let count = shares_list.len();
        require!(count > 0, PrizeSplitterError::EmptyBatch);
        require!(
            ctx.remaining_accounts.len() == count * 2,
            PrizeSplitterError::InvalidBatchAccounts
        );

        let pool_key = ctx.accounts.pool.key();
        let splitter_bal = ctx.accounts.splitter_vault.amount;

        // Validate distinct non-zero users and canonical user_share PDAs before mutating state.
        let mut bumps: Vec<u8> = Vec::with_capacity(count);
        for i in 0..count {
            let user_info = &ctx.remaining_accounts[i * 2];
            let user_share_info = &ctx.remaining_accounts[i * 2 + 1];
            let user_key = user_info.key();
            require!(user_key != Pubkey::default(), PrizeSplitterError::InvalidOwner);
            require!(
                user_share_info.is_writable,
                PrizeSplitterError::AccountNotWritable
            );
            for j in (i + 1)..count {
                require!(
                    user_key != ctx.remaining_accounts[j * 2].key(),
                    PrizeSplitterError::DuplicateShareholder
                );
            }
            let (expected_pda, bump) = Pubkey::find_program_address(
                &[b"user_share", pool_key.as_ref(), user_key.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                user_share_info.key(),
                expected_pda,
                PrizeSplitterError::InvalidUserSharePda
            );
            bumps.push(bump);
        }

        // Step 1: Snapshot RPS once before any share changes.
        let pool = &mut ctx.accounts.pool;
        save_rps(pool, splitter_bal)?;

        // Step 2: Load/create all user_share accounts and snapshot accruals BEFORE changing total_shares.
        let rent = Rent::get()?;
        let lamports_needed = rent.minimum_balance(UserShareState::LEN);
        let mut states: Vec<UserShareState> = Vec::with_capacity(count);

        for i in 0..count {
            let user_info = &ctx.remaining_accounts[i * 2];
            let user_share_info = &ctx.remaining_accounts[i * 2 + 1];
            let user_key = user_info.key();
            let bump = bumps[i];

            if user_share_info.data_is_empty() {
                let signer_seeds: &[&[u8]] = &[
                    b"user_share",
                    pool_key.as_ref(),
                    user_key.as_ref(),
                    &[bump],
                ];
                let existing_lamports = user_share_info.lamports();
                let transfer_lamports = lamports_needed.saturating_sub(existing_lamports);
                if existing_lamports == 0 {
                    system_program::create_account(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            CreateAccount {
                                from: ctx.accounts.owner.to_account_info(),
                                to: user_share_info.clone(),
                            },
                            &[signer_seeds],
                        ),
                        lamports_needed,
                        UserShareState::LEN as u64,
                        ctx.program_id,
                    )?;
                } else {
                    if transfer_lamports > 0 {
                        system_program::transfer(
                            CpiContext::new(
                                ctx.accounts.system_program.to_account_info(),
                                system_program::Transfer {
                                    from: ctx.accounts.owner.to_account_info(),
                                    to: user_share_info.clone(),
                                },
                            ),
                            transfer_lamports,
                        )?;
                    }
                    system_program::allocate(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            system_program::Allocate {
                                account_to_allocate: user_share_info.clone(),
                            },
                            &[signer_seeds],
                        ),
                        UserShareState::LEN as u64,
                    )?;
                    system_program::assign(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            system_program::Assign {
                                account_to_assign: user_share_info.clone(),
                            },
                            &[signer_seeds],
                        ),
                        ctx.program_id,
                    )?;
                }

                states.push(UserShareState {
                    initialized: true,
                    pool: pool_key,
                    user: user_key,
                    shares: 0,
                    accrual: 0,
                    withdrawn: 0,
                    rps_at_last_change: pool.last_recorded_rps,
                    bump,
                });
            } else {
                require_keys_eq!(
                    *user_share_info.owner,
                    *ctx.program_id,
                    PrizeSplitterError::InvalidUserSharePda
                );
                let mut state = {
                    let data = user_share_info.try_borrow_data()?;
                    UserShareState::try_deserialize(&mut &data[..])?
                };
                require!(
                    state.initialized && state.pool == pool_key && state.user == user_key,
                    PrizeSplitterError::InvalidUserSharePda
                );
                save_accrual(pool, splitter_bal, &mut state)?;
                states.push(state);
            }
        }

        // Step 3: Apply all share mutations atomically and persist each UserShareState.
        for i in 0..count {
            apply_share_delta(pool, &mut states[i], shares_list[i])?;
            let user_share_info = &ctx.remaining_accounts[i * 2 + 1];
            let mut data = user_share_info.try_borrow_mut_data()?;
            let mut dst: &mut [u8] = &mut data[..];
            states[i].try_serialize(&mut dst)?;
        }
        Ok(())
    }

    /// SC-03: Owner-only instruction to release any USDC parked while `total_shares == 0`
    /// pro-rata across all currently active shareholders.
    pub fn release_unallocated(ctx: Context<ReleaseUnallocated>) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        require!(
            pool.total_shares > 0 && pool.total_users > 0,
            PrizeSplitterError::NoActiveShareholders
        );
        let splitter_bal = ctx.accounts.splitter_vault.amount;
        release_unallocated_internal(pool, splitter_bal)?;
        Ok(())
    }

    /// Drip `daily_bps` (default 100 bps = 1%) of the reserve USDC vault into the splitter vault.
    /// Splits across all current shareholders in O(1) time.
    /// SC-06: Requires active shares & users and only advances `last_drip_ts` when `drip_amount > 0`.
    /// SC-11: Reloads `splitter_vault` after CPI transfer before calling `save_rps`.
    /// SC-16: Multiplies before dividing for pro-rata active slot scaling.
    pub fn drip_daily(ctx: Context<DripDaily>) -> Result<()> {
        execute_drip_daily(
            &mut ctx.accounts.pool,
            &ctx.accounts.reserve_authority,
            &ctx.accounts.reserve_vault,
            &mut ctx.accounts.splitter_vault,
            &ctx.accounts.token_program,
        )
    }

    /// TN-L2: Lower-privilege keeper entrypoint limited strictly to triggering `drip_daily`.
    /// A keeper CANNOT modify shares, adjust `daily_bps`, or transfer pool ownership.
    pub fn drip_daily_as_keeper(ctx: Context<DripDailyAsKeeper>) -> Result<()> {
        validate_keeper_signer(&ctx.accounts.governance, &ctx.accounts.keeper.key())?;
        execute_drip_daily(
            &mut ctx.accounts.pool,
            &ctx.accounts.reserve_authority,
            &ctx.accounts.reserve_vault,
            &mut ctx.accounts.splitter_vault,
            &ctx.accounts.token_program,
        )
    }

    /// Commenter withdraws accrued USDC from the splitter vault (`amount == 0` withdraws all).
    /// SC-11: Reloads `splitter_vault` after CPI and updates widened `u128` lifetime totals.
    pub fn withdraw_usdc(ctx: Context<WithdrawUsdc>, amount: u64) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let pre_splitter_bal = ctx.accounts.splitter_vault.amount;
        let user_share = &mut ctx.accounts.user_share;

        let available = available_allotment(pool, pre_splitter_bal, user_share)?;
        let to_withdraw = compute_withdraw_amount(available, pre_splitter_bal, amount)?;

        let topic_hash = pool.topic_hash;
        let pool_bump = pool.bump;
        let signer_seeds: &[&[u8]] = &[b"splitter", topic_hash.as_ref(), &[pool_bump]];

        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.splitter_vault.to_account_info(),
                    to: ctx.accounts.user_usdc_ata.to_account_info(),
                    authority: pool.to_account_info(),
                },
                &[signer_seeds],
            ),
            to_withdraw,
        )?;

        ctx.accounts.splitter_vault.reload()?;
        let post_splitter_bal = ctx.accounts.splitter_vault.amount;
        let actual_debited = pre_splitter_bal
            .checked_sub(post_splitter_bal)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        require!(
            actual_debited == to_withdraw,
            PrizeSplitterError::TransferMismatch
        );

        user_share.withdrawn = user_share
            .withdrawn
            .checked_add(actual_debited as u128)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        pool.total_withdrawn = pool
            .total_withdrawn
            .checked_add(actual_debited as u128)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        Ok(())
    }

    /// SC-14 / TN-L2: Owner-only instant decrease (or no-op) of `daily_bps`.
    /// Increasing `daily_bps` is blocked here and MUST go through the 48-hour timelock
    /// (`propose_daily_bps_increase` -> `execute_daily_bps_increase`).
    pub fn set_daily_bps(ctx: Context<SetDailyBps>, new_daily_bps: u16) -> Result<()> {
        apply_immediate_daily_bps(&mut ctx.accounts.pool, new_daily_bps)
    }

    /// TN-L2: Step 1 of 48-hour timelocked `daily_bps` increase (owner-only).
    pub fn propose_daily_bps_increase(
        ctx: Context<ProposeDailyBpsIncrease>,
        new_daily_bps: u16,
    ) -> Result<()> {
        let clock = Clock::get()?;
        let pool_key = ctx.accounts.pool.key();
        let gov = &mut ctx.accounts.governance;
        init_pool_governance_if_needed(gov, pool_key, ctx.bumps.governance)?;
        schedule_daily_bps_increase(&ctx.accounts.pool, gov, new_daily_bps, clock.unix_timestamp)
    }

    /// TN-L2: Step 2 of 48-hour timelocked `daily_bps` increase (owner-only, after ETA).
    pub fn execute_daily_bps_increase(ctx: Context<ExecuteDailyBpsIncrease>) -> Result<()> {
        let clock = Clock::get()?;
        finalize_daily_bps_increase(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.governance,
            clock.unix_timestamp,
        )
    }

    /// TN-L2: Cancel a pending timelocked `daily_bps` increase (owner-only).
    pub fn cancel_daily_bps_increase(ctx: Context<CancelDailyBpsIncrease>) -> Result<()> {
        abort_daily_bps_increase(&mut ctx.accounts.governance)
    }

    /// TN-L2: Owner-only setter for the lower-privilege automation `keeper` key
    /// (pass `Pubkey::default()` to revoke the keeper).
    pub fn set_pool_keeper(ctx: Context<SetPoolKeeper>, new_keeper: Pubkey) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        let gov = &mut ctx.accounts.governance;
        init_pool_governance_if_needed(gov, pool_key, ctx.bumps.governance)?;
        gov.keeper = new_keeper;
        Ok(())
    }

    /// TN-L3: Step 1 of 72-hour timelocked emergency pool owner recovery, callable ONLY by
    /// `ProtocolConfig.admin` (intended to be held by a governance multisig) if a pool owner key
    /// is lost. An active `pool.owner` may cancel via `cancel_admin_owner_recovery`.
    pub fn admin_propose_pool_owner(
        ctx: Context<AdminProposePoolOwner>,
        new_owner: Pubkey,
    ) -> Result<()> {
        let clock = Clock::get()?;
        let pool_key = ctx.accounts.pool.key();
        let gov = &mut ctx.accounts.governance;
        init_pool_governance_if_needed(gov, pool_key, ctx.bumps.governance)?;
        schedule_owner_recovery(&ctx.accounts.pool, gov, new_owner, clock.unix_timestamp)
    }

    /// TN-L3: Cancel a pending emergency owner recovery proposal. Callable by EITHER the active
    /// `pool.owner` (veto protection) OR `ProtocolConfig.admin`.
    pub fn cancel_admin_owner_recovery(ctx: Context<CancelAdminOwnerRecovery>) -> Result<()> {
        validate_recovery_canceller(
            &ctx.accounts.pool,
            &ctx.accounts.config,
            &ctx.accounts.authority.key(),
        )?;
        abort_owner_recovery(&mut ctx.accounts.governance)
    }

    /// TN-L3: Step 2 of 72-hour timelocked emergency pool owner recovery. Requires the proposed
    /// `new_owner` to sign (proving key custody) after the 72-hour delay has elapsed, and wipes
    /// any stale pending owner, keeper, or pending `daily_bps` increase.
    pub fn execute_admin_owner_recovery(ctx: Context<ExecuteAdminOwnerRecovery>) -> Result<()> {
        let clock = Clock::get()?;
        finalize_owner_recovery(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.governance,
            &ctx.accounts.new_owner.key(),
            clock.unix_timestamp,
        )
    }

    /// SC-13: Step 1 of two-step pool ownership transfer (rejects default/zero pubkey).
    pub fn transfer_ownership(ctx: Context<TransferOwnership>, new_owner: Pubkey) -> Result<()> {
        propose_pool_owner(&mut ctx.accounts.pool, new_owner)
    }

    /// SC-13: Step 2 of two-step pool ownership transfer.
    pub fn accept_ownership(ctx: Context<AcceptOwnership>) -> Result<()> {
        finalize_pool_owner(&mut ctx.accounts.pool, &ctx.accounts.pending_owner.key())
    }

    /// Phase 3: Configure or update the pinned RISC Zero Groth16 verifier parameters & BN254
    /// verifying key for this prize pool (companion PDAs preserve existing mainnet layouts).
    /// Blocked once `zk_config.zk_enforced == true` so verifier params become immutable.
    pub fn configure_zk_verifier(
        ctx: Context<ConfigureZkVerifier>,
        guest_image_id: [u8; 32],
        groth16_selector: [u8; 4],
        control_root: [u8; 32],
        bn254_control_id: [u8; 32],
        require_recorded_root: bool,
        vk: Groth16VerifyingKeyData,
    ) -> Result<()> {
        let cfg = &mut ctx.accounts.zk_config;
        require!(!cfg.zk_enforced, PrizeSplitterError::ZkAlreadyEnforced);
        require!(
            guest_image_id != [0u8; 32] && control_root != [0u8; 32],
            PrizeSplitterError::InvalidZkConfig
        );
        cfg.pool = ctx.accounts.pool.key();
        cfg.guest_image_id = guest_image_id;
        cfg.groth16_selector = groth16_selector;
        cfg.control_root = control_root;
        cfg.bn254_control_id = bn254_control_id;
        cfg.require_recorded_root = require_recorded_root;
        cfg.bump = ctx.bumps.zk_config;

        let vk_acct = &mut ctx.accounts.zk_vk;
        vk_acct.pool = ctx.accounts.pool.key();
        vk_acct.vk = vk;
        vk_acct.bump = ctx.bumps.zk_vk;
        Ok(())
    }

    /// Phase 3: Irreversibly enables ZK-only share settlement for a pool.
    /// Transfers `pool.owner` to the keyless `PoolZkConfig` PDA so admin `set_user_shares`
    /// and `set_user_shares_batch` can NEVER be called again; only permissionless RISC Zero
    /// Groth16 proofs (`submit_risc0_epoch_proof` + `apply_proven_shares_chunk`) can update shares.
    pub fn set_zk_enforced(ctx: Context<SetZkEnforced>, enforced: bool) -> Result<()> {
        let zk_cfg_key = ctx.accounts.zk_config.key();
        activate_zk_enforcement(
            &mut ctx.accounts.pool,
            &mut ctx.accounts.zk_config,
            zk_cfg_key,
            enforced,
        )
    }

    /// Phase 3: Records an epoch's anchored `daily_vote_root` into `EpochBatchRegistry` PDA
    /// so `submit_risc0_epoch_proof` can bind the ZK proof directly to the Solana/Arweave DA log.
    pub fn record_epoch_batch_root(
        ctx: Context<RecordEpochBatchRoot>,
        epoch_yyyymmdd: u32,
        daily_vote_root: [u8; 32],
    ) -> Result<()> {
        let clock = Clock::get()?;
        record_epoch_root_state(
            &mut ctx.accounts.zk_config,
            &mut ctx.accounts.epoch_registry,
            ctx.accounts.pool.key(),
            epoch_yyyymmdd,
            daily_vote_root,
            clock.unix_timestamp,
            ctx.bumps.epoch_registry,
        )
    }

    /// Phase 3: Permissionless RISC Zero Groth16 proof submission!
    /// Anyone can submit a valid 260-byte BN254 Groth16 seal + 1,989-byte dual-chain journal.
    /// Verifies the proof natively on-chain via Solana `alt_bn128`, enforces monotonic epochs
    /// and topic hash binding, and writes the proven Top-30 winners into `ProvenEpoch` PDA.
    pub fn submit_risc0_epoch_proof(
        ctx: Context<SubmitRisc0EpochProof>,
        epoch_yyyymmdd: u32,
        seal: [u8; RISC0_GROTH16_SEAL_LEN],
        journal: Vec<u8>,
    ) -> Result<()> {
        let pool = &ctx.accounts.pool;
        let zk_config = &mut ctx.accounts.zk_config;
        let decoded = validate_risc0_epoch_submission(
            pool,
            zk_config,
            epoch_yyyymmdd,
            &journal,
        )?;

        let claim_digest = risc0_receipt_claim_digest(&zk_config.guest_image_id, &journal);
        let public_inputs = build_risc0_public_inputs(
            &zk_config.control_root,
            &zk_config.bn254_control_id,
            &claim_digest,
        );
        verify_risc0_groth16_seal(
            &seal,
            &zk_config.groth16_selector,
            &ctx.accounts.zk_vk.vk,
            &public_inputs,
        )
        .map_err(|_| error!(PrizeSplitterError::InvalidGroth16Proof))?;

        let clock = Clock::get()?;
        let proven = &mut ctx.accounts.proven_epoch;
        proven.pool = pool.key();
        proven.epoch_yyyymmdd = decoded.epoch_yyyymmdd;
        proven.daily_vote_root = decoded.daily_vote_root;
        proven.claim_digest = claim_digest;
        proven.winner_count = decoded.winner_count;
        proven.winners = decoded.winners;
        proven.applied_mask = 0;
        proven.submitted_at = clock.unix_timestamp;
        proven.bump = ctx.bumps.proven_epoch;

        zk_config.last_proven_epoch = decoded.epoch_yyyymmdd;
        Ok(())
    }

    /// Phase 3: Permissionless chunked share application from a verified `ProvenEpoch` PDA!
    /// Anyone can push chunks of proven Top-30 winners (`[start_idx .. start_idx + count]`) into
    /// `UserShareState` PDAs (1 equal share each) using the constant-time RPS engine without any
    /// admin signature. `remaining_accounts` holds `[user_i, user_share_pda_i]` pairs.
    pub fn apply_proven_shares_chunk<'info>(
        ctx: Context<'_, '_, 'info, 'info, ApplyProvenSharesChunk<'info>>,
        _epoch_yyyymmdd: u32,
        start_idx: u8,
        count: u8,
    ) -> Result<()> {
        let proven = &mut ctx.accounts.proven_epoch;
        let chunk_mask = validate_proven_chunk_application(proven, start_idx, count)?;
        let n = count as usize;
        require!(
            ctx.remaining_accounts.len() == n * 2,
            PrizeSplitterError::InvalidBatchAccounts
        );

        let pool_key = ctx.accounts.pool.key();
        let splitter_bal = ctx.accounts.splitter_vault.amount;

        let mut bumps: Vec<u8> = Vec::with_capacity(n);
        for offset in 0..n {
            let winner_key = proven.winners[start_idx as usize + offset];
            let user_info = &ctx.remaining_accounts[offset * 2];
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            require_keys_eq!(user_info.key(), winner_key, PrizeSplitterError::ProvenWinnerMismatch);
            require!(
                user_share_info.is_writable,
                PrizeSplitterError::AccountNotWritable
            );
            let (expected_pda, bump) = Pubkey::find_program_address(
                &[b"user_share", pool_key.as_ref(), winner_key.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                user_share_info.key(),
                expected_pda,
                PrizeSplitterError::InvalidUserSharePda
            );
            bumps.push(bump);
        }

        // Snapshot RPS once before mutating shares
        let pool = &mut ctx.accounts.pool;
        save_rps(pool, splitter_bal)?;

        let rent = Rent::get()?;
        let lamports_needed = rent.minimum_balance(UserShareState::LEN);
        let mut states: Vec<UserShareState> = Vec::with_capacity(n);

        for offset in 0..n {
            let winner_key = proven.winners[start_idx as usize + offset];
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            let bump = bumps[offset];

            if user_share_info.data_is_empty() {
                let signer_seeds: &[&[u8]] = &[
                    b"user_share",
                    pool_key.as_ref(),
                    winner_key.as_ref(),
                    &[bump],
                ];
                let existing_lamports = user_share_info.lamports();
                let transfer_lamports = lamports_needed.saturating_sub(existing_lamports);
                if existing_lamports == 0 {
                    system_program::create_account(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            CreateAccount {
                                from: ctx.accounts.payer.to_account_info(),
                                to: user_share_info.clone(),
                            },
                            &[signer_seeds],
                        ),
                        lamports_needed,
                        UserShareState::LEN as u64,
                        ctx.program_id,
                    )?;
                } else {
                    if transfer_lamports > 0 {
                        system_program::transfer(
                            CpiContext::new(
                                ctx.accounts.system_program.to_account_info(),
                                system_program::Transfer {
                                    from: ctx.accounts.payer.to_account_info(),
                                    to: user_share_info.clone(),
                                },
                            ),
                            transfer_lamports,
                        )?;
                    }
                    system_program::allocate(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            system_program::Allocate {
                                account_to_allocate: user_share_info.clone(),
                            },
                            &[signer_seeds],
                        ),
                        UserShareState::LEN as u64,
                    )?;
                    system_program::assign(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            system_program::Assign {
                                account_to_assign: user_share_info.clone(),
                            },
                            &[signer_seeds],
                        ),
                        ctx.program_id,
                    )?;
                }
                states.push(UserShareState {
                    initialized: true,
                    pool: pool_key,
                    user: winner_key,
                    shares: 0,
                    accrual: 0,
                    withdrawn: 0,
                    rps_at_last_change: pool.last_recorded_rps,
                    bump,
                });
            } else {
                require_keys_eq!(
                    *user_share_info.owner,
                    *ctx.program_id,
                    PrizeSplitterError::InvalidUserSharePda
                );
                let mut state = {
                    let data = user_share_info.try_borrow_data()?;
                    UserShareState::try_deserialize(&mut &data[..])?
                };
                require!(
                    state.initialized && state.pool == pool_key && state.user == winner_key,
                    PrizeSplitterError::InvalidUserSharePda
                );
                save_accrual(pool, splitter_bal, &mut state)?;
                states.push(state);
            }
        }

        // Apply 1 equal share to each proven Top-30 winner and serialize atomically
        for offset in 0..n {
            apply_share_delta(pool, &mut states[offset], 1)?;
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            let mut data = user_share_info.try_borrow_mut_data()?;
            let mut dst: &mut [u8] = &mut data[..];
            states[offset].try_serialize(&mut dst)?;
        }

        proven.applied_mask |= chunk_mask;
        Ok(())
    }
}

fn execute_drip_daily<'info>(
    pool: &mut Account<'info, PrizePoolState>,
    reserve_authority: &UncheckedAccount<'info>,
    reserve_vault: &Account<'info, TokenAccount>,
    splitter_vault: &mut Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
) -> Result<()> {
    let clock = Clock::get()?;
    let drip_amount = compute_drip_daily_amount(pool, reserve_vault.amount, clock.unix_timestamp)?;

    // SC-03: If funds were parked while total_shares == 0, release them across all active holders.
    if drip_amount == 0 {
        let cur_splitter_bal = splitter_vault.amount;
        release_unallocated_internal(pool, cur_splitter_bal)?;
        // SC-06: Do NOT advance `last_drip_ts` when nothing was dripped from reserve.
        return Ok(());
    }

    let topic_hash = pool.topic_hash;
    let reserve_bump = pool.reserve_bump;
    let signer_seeds: &[&[u8]] = &[b"reserve", topic_hash.as_ref(), &[reserve_bump]];
    let pre_splitter_bal = splitter_vault.amount;

    token::transfer(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            Transfer {
                from: reserve_vault.to_account_info(),
                to: splitter_vault.to_account_info(),
                authority: reserve_authority.to_account_info(),
            },
            &[signer_seeds],
        ),
        drip_amount,
    )?;

    // SC-11: Reload splitter_vault after CPI to read the actual post-transfer balance.
    splitter_vault.reload()?;
    let post_splitter_bal = splitter_vault.amount;
    let actual_received = post_splitter_bal
        .checked_sub(pre_splitter_bal)
        .ok_or(PrizeSplitterError::MathOverflow)?;

    pool.last_drip_ts = clock.unix_timestamp;
    pool.total_distributed = pool
        .total_distributed
        .checked_add(actual_received as u128)
        .ok_or(PrizeSplitterError::MathOverflow)?;

    // Release any unallocated zero-share balance alongside the new drip so all current
    // shareholders receive it proportionally.
    if pool.unallocated_usdc > 0 {
        pool.last_recorded_total_received = pool
            .last_recorded_total_received
            .saturating_sub(pool.unallocated_usdc);
        pool.unallocated_usdc = 0;
    }
    save_rps(pool, post_splitter_bal)?;
    Ok(())
}

pub(crate) fn validate_config_factory(signer: &Pubkey) -> Result<()> {
    require_keys_eq!(*signer, CONFIG_FACTORY, PrizeSplitterError::Unauthorized);
    Ok(())
}

pub(crate) fn propose_config_admin(config: &mut ProtocolConfig, new_admin: Pubkey) -> Result<()> {
    require!(new_admin != Pubkey::default(), PrizeSplitterError::InvalidOwner);
    config.pending_admin = new_admin;
    Ok(())
}

pub(crate) fn finalize_config_admin(config: &mut ProtocolConfig, signer: &Pubkey) -> Result<()> {
    require!(
        config.pending_admin != Pubkey::default(),
        PrizeSplitterError::Unauthorized
    );
    require_keys_eq!(*signer, config.pending_admin, PrizeSplitterError::Unauthorized);
    config.admin = *signer;
    config.pending_admin = Pubkey::default();
    Ok(())
}

pub(crate) fn propose_pool_owner(pool: &mut PrizePoolState, new_owner: Pubkey) -> Result<()> {
    require!(new_owner != Pubkey::default(), PrizeSplitterError::InvalidOwner);
    pool.pending_owner = new_owner;
    Ok(())
}

pub(crate) fn finalize_pool_owner(pool: &mut PrizePoolState, signer: &Pubkey) -> Result<()> {
    require!(
        pool.pending_owner != Pubkey::default(),
        PrizeSplitterError::Unauthorized
    );
    require_keys_eq!(*signer, pool.pending_owner, PrizeSplitterError::Unauthorized);
    pool.owner = *signer;
    pool.pending_owner = Pubkey::default();
    Ok(())
}

pub(crate) fn compute_drip_daily_amount(
    pool: &PrizePoolState,
    reserve_bal: u64,
    now_ts: i64,
) -> Result<u64> {
    if pool.last_drip_ts != 0 {
        let earliest = pool
            .last_drip_ts
            .checked_add(MIN_DRIP_INTERVAL_SECS)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        require!(now_ts >= earliest, PrizeSplitterError::TooSoonToDrip);
    }
    require!(
        pool.total_shares > 0 && pool.total_users > 0,
        PrizeSplitterError::NoActiveShareholders
    );

    let full_daily = ((reserve_bal as u128)
        .checked_mul(pool.daily_bps as u128)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / (BPS_DENOMINATOR as u128)) as u64;
    // Scale pro-rata directly from on-chain `pool.total_users` (multiply before divide — SC-16).
    let active_slots = pool.total_users.min(MAX_TOP_SLOTS);
    let drip_amount = if active_slots >= MAX_TOP_SLOTS {
        full_daily
    } else {
        ((full_daily as u128)
            .checked_mul(active_slots as u128)
            .ok_or(PrizeSplitterError::MathOverflow)?
            / (MAX_TOP_SLOTS as u128)) as u64
    };
    Ok(drip_amount)
}

pub(crate) fn compute_withdraw_amount(
    available: u128,
    pre_splitter_bal: u64,
    requested_amount: u64,
) -> Result<u64> {
    require!(available > 0, PrizeSplitterError::InsufficientBalance);
    let max_withdrawable = available.min(pre_splitter_bal as u128);
    let to_withdraw = if requested_amount == 0 {
        u64::try_from(max_withdrawable).map_err(|_| PrizeSplitterError::MathOverflow)?
    } else {
        require!(
            (requested_amount as u128) <= max_withdrawable,
            PrizeSplitterError::InsufficientBalance
        );
        requested_amount
    };
    require!(to_withdraw > 0, PrizeSplitterError::ZeroAmount);
    Ok(to_withdraw)
}

pub(crate) fn init_pool_governance_if_needed(
    gov: &mut PoolGovernance,
    pool_key: Pubkey,
    bump: u8,
) -> Result<()> {
    if gov.pool == Pubkey::default() {
        gov.pool = pool_key;
        gov.keeper = Pubkey::default();
        gov.pending_daily_bps = 0;
        gov.daily_bps_eta = 0;
        gov.recovery_proposed_owner = Pubkey::default();
        gov.recovery_eta = 0;
        gov.bump = bump;
    } else {
        require_keys_eq!(gov.pool, pool_key, PrizeSplitterError::Unauthorized);
    }
    Ok(())
}

pub(crate) fn validate_keeper_signer(gov: &PoolGovernance, signer: &Pubkey) -> Result<()> {
    require!(
        gov.keeper != Pubkey::default(),
        PrizeSplitterError::Unauthorized
    );
    require_keys_eq!(*signer, gov.keeper, PrizeSplitterError::Unauthorized);
    Ok(())
}

pub(crate) fn apply_immediate_daily_bps(
    pool: &mut PrizePoolState,
    new_daily_bps: u16,
) -> Result<()> {
    require!(
        new_daily_bps > 0 && new_daily_bps <= MAX_DAILY_BPS,
        PrizeSplitterError::InvalidBps
    );
    require!(
        new_daily_bps <= pool.daily_bps,
        PrizeSplitterError::BpsIncreaseRequiresTimelock
    );
    pool.daily_bps = new_daily_bps;
    Ok(())
}

pub(crate) fn schedule_daily_bps_increase(
    pool: &PrizePoolState,
    gov: &mut PoolGovernance,
    new_daily_bps: u16,
    now_ts: i64,
) -> Result<()> {
    require!(
        new_daily_bps > 0 && new_daily_bps <= MAX_DAILY_BPS,
        PrizeSplitterError::InvalidBps
    );
    require!(
        new_daily_bps > pool.daily_bps,
        PrizeSplitterError::InvalidBps
    );
    gov.pending_daily_bps = new_daily_bps;
    gov.daily_bps_eta = now_ts
        .checked_add(DAILY_BPS_TIMELOCK_SECS)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    Ok(())
}

pub(crate) fn finalize_daily_bps_increase(
    pool: &mut PrizePoolState,
    gov: &mut PoolGovernance,
    now_ts: i64,
) -> Result<()> {
    require!(
        gov.pending_daily_bps > 0 && gov.pending_daily_bps <= MAX_DAILY_BPS,
        PrizeSplitterError::NoPendingBpsIncrease
    );
    require!(
        now_ts >= gov.daily_bps_eta,
        PrizeSplitterError::TimelockNotElapsed
    );
    pool.daily_bps = gov.pending_daily_bps;
    gov.pending_daily_bps = 0;
    gov.daily_bps_eta = 0;
    Ok(())
}

pub(crate) fn abort_daily_bps_increase(gov: &mut PoolGovernance) -> Result<()> {
    require!(
        gov.pending_daily_bps > 0,
        PrizeSplitterError::NoPendingBpsIncrease
    );
    gov.pending_daily_bps = 0;
    gov.daily_bps_eta = 0;
    Ok(())
}

pub(crate) fn schedule_owner_recovery(
    pool: &PrizePoolState,
    gov: &mut PoolGovernance,
    new_owner: Pubkey,
    now_ts: i64,
) -> Result<()> {
    require!(new_owner != Pubkey::default(), PrizeSplitterError::InvalidOwner);
    require!(new_owner != pool.owner, PrizeSplitterError::InvalidOwner);
    gov.recovery_proposed_owner = new_owner;
    gov.recovery_eta = now_ts
        .checked_add(OWNER_RECOVERY_TIMELOCK_SECS)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    Ok(())
}

pub(crate) fn validate_recovery_canceller(
    pool: &PrizePoolState,
    config: &ProtocolConfig,
    authority: &Pubkey,
) -> Result<()> {
    require!(
        *authority == pool.owner || *authority == config.admin,
        PrizeSplitterError::Unauthorized
    );
    Ok(())
}

pub(crate) fn abort_owner_recovery(gov: &mut PoolGovernance) -> Result<()> {
    require!(
        gov.recovery_proposed_owner != Pubkey::default(),
        PrizeSplitterError::NoPendingRecovery
    );
    gov.recovery_proposed_owner = Pubkey::default();
    gov.recovery_eta = 0;
    Ok(())
}

pub(crate) fn finalize_owner_recovery(
    pool: &mut PrizePoolState,
    gov: &mut PoolGovernance,
    signer: &Pubkey,
    now_ts: i64,
) -> Result<()> {
    require!(
        gov.recovery_proposed_owner != Pubkey::default(),
        PrizeSplitterError::NoPendingRecovery
    );
    require_keys_eq!(
        *signer,
        gov.recovery_proposed_owner,
        PrizeSplitterError::Unauthorized
    );
    require!(
        now_ts >= gov.recovery_eta,
        PrizeSplitterError::TimelockNotElapsed
    );
    pool.owner = *signer;
    pool.pending_owner = Pubkey::default();
    // Wipe any stale keeper or pending rate increase upon emergency recovery.
    gov.keeper = Pubkey::default();
    gov.pending_daily_bps = 0;
    gov.daily_bps_eta = 0;
    gov.recovery_proposed_owner = Pubkey::default();
    gov.recovery_eta = 0;
    Ok(())
}

pub(crate) fn activate_zk_enforcement(
    pool: &mut PrizePoolState,
    zk_config: &mut PoolZkConfig,
    zk_config_key: Pubkey,
    enforced: bool,
) -> Result<()> {
    require!(enforced, PrizeSplitterError::ZkAlreadyEnforced);
    require!(!zk_config.zk_enforced, PrizeSplitterError::ZkAlreadyEnforced);
    require!(
        zk_config.guest_image_id != [0u8; 32] && zk_config.control_root != [0u8; 32],
        PrizeSplitterError::InvalidZkConfig
    );
    zk_config.zk_enforced = true;
    // Permanently renounce EOA pool ownership to the keyless `PoolZkConfig` PDA so
    // admin `set_user_shares` / `set_user_shares_batch` can never override proven shares.
    pool.owner = zk_config_key;
    pool.pending_owner = Pubkey::default();
    Ok(())
}

pub(crate) fn record_epoch_root_state(
    zk_config: &mut PoolZkConfig,
    epoch_registry: &mut EpochBatchRegistry,
    pool_key: Pubkey,
    epoch_yyyymmdd: u32,
    daily_vote_root: [u8; 32],
    now_ts: i64,
    bump: u8,
) -> Result<()> {
    require!(
        is_valid_epoch_yyyymmdd(epoch_yyyymmdd),
        PrizeSplitterError::InvalidEpoch
    );
    require!(
        daily_vote_root != [0u8; 32],
        PrizeSplitterError::InvalidZkConfig
    );
    require!(
        epoch_yyyymmdd > zk_config.last_proven_epoch,
        PrizeSplitterError::StaleEpoch
    );
    epoch_registry.pool = pool_key;
    epoch_registry.epoch_yyyymmdd = epoch_yyyymmdd;
    epoch_registry.daily_vote_root = daily_vote_root;
    epoch_registry.recorded_at = now_ts;
    epoch_registry.bump = bump;

    zk_config.last_recorded_epoch = epoch_yyyymmdd;
    zk_config.last_recorded_vote_root = daily_vote_root;
    Ok(())
}

pub(crate) fn validate_risc0_epoch_submission(
    pool: &PrizePoolState,
    zk_config: &PoolZkConfig,
    epoch_yyyymmdd: u32,
    journal: &[u8],
) -> Result<DecodedJournalOnChain> {
    require!(
        zk_config.guest_image_id != [0u8; 32] && zk_config.control_root != [0u8; 32],
        PrizeSplitterError::InvalidZkConfig
    );
    let decoded = decode_journal_strict(journal)
        .map_err(|_| error!(PrizeSplitterError::InvalidJournal))?;
    require!(
        decoded.epoch_yyyymmdd == epoch_yyyymmdd,
        PrizeSplitterError::InvalidEpoch
    );
    require!(
        decoded.pool_topic_hash == pool.topic_hash,
        PrizeSplitterError::PoolTopicHashMismatch
    );
    require!(
        decoded.epoch_yyyymmdd > zk_config.last_proven_epoch,
        PrizeSplitterError::StaleEpoch
    );
    if zk_config.require_recorded_root {
        require!(
            zk_config.last_recorded_epoch == epoch_yyyymmdd
                && decoded.daily_vote_root == zk_config.last_recorded_vote_root,
            PrizeSplitterError::DailyVoteRootMismatch
        );
    }
    Ok(decoded)
}

pub(crate) fn validate_proven_chunk_application(
    proven: &ProvenEpoch,
    start_idx: u8,
    count: u8,
) -> Result<u32> {
    require!(count > 0, PrizeSplitterError::EmptyBatch);
    let end = (start_idx as usize)
        .checked_add(count as usize)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    require!(
        end <= proven.winner_count as usize && end <= MAX_TOP_WINNERS,
        PrizeSplitterError::InvalidChunkRange
    );
    let mut mask: u32 = 0;
    for idx in (start_idx as usize)..end {
        let bit = 1u32 << idx;
        require!(
            (proven.applied_mask & bit) == 0,
            PrizeSplitterError::ChunkAlreadyApplied
        );
        mask |= bit;
    }
    Ok(mask)
}

fn apply_share_delta(
    pool: &mut PrizePoolState,
    user_share: &mut UserShareState,
    shares: u64,
) -> Result<()> {
    let old_shares = user_share.shares;
    if old_shares == 0 && shares > 0 {
        pool.total_users = pool
            .total_users
            .checked_add(1)
            .ok_or(PrizeSplitterError::MathOverflow)?;
    } else if old_shares > 0 && shares == 0 {
        pool.total_users = pool.total_users.saturating_sub(1);
    }

    if shares >= old_shares {
        pool.total_shares = pool
            .total_shares
            .checked_add(shares - old_shares)
            .ok_or(PrizeSplitterError::MathOverflow)?;
    } else {
        pool.total_shares = pool
            .total_shares
            .checked_sub(old_shares - shares)
            .ok_or(PrizeSplitterError::MathOverflow)?;
    }
    user_share.shares = shares;
    Ok(())
}

fn current_rps(pool: &PrizePoolState, splitter_bal: u64) -> Result<u128> {
    if pool.total_shares == 0 {
        return Ok(pool.last_recorded_rps);
    }
    let total_received = (splitter_bal as u128)
        .checked_add(pool.total_withdrawn)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    let unaccounted = total_received.saturating_sub(pool.last_recorded_total_received);
    let delta_rps = unaccounted
        .checked_mul(RPS_SCALE)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / (pool.total_shares as u128);
    pool.last_recorded_rps
        .checked_add(delta_rps)
        .ok_or(PrizeSplitterError::MathOverflow.into())
}

fn save_rps(pool: &mut PrizePoolState, splitter_bal: u64) -> Result<()> {
    let total_received = (splitter_bal as u128)
        .checked_add(pool.total_withdrawn)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    let unaccounted = total_received.saturating_sub(pool.last_recorded_total_received);
    if unaccounted == 0 {
        return Ok(());
    }
    if pool.total_shares == 0 {
        // SC-03: Park tokens that arrived while total_shares == 0 so the first shareholder
        // added next cannot capture 100% of them.
        pool.unallocated_usdc = pool
            .unallocated_usdc
            .checked_add(unaccounted)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        pool.last_recorded_total_received = pool
            .last_recorded_total_received
            .checked_add(unaccounted)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        return Ok(());
    }
    let ts = pool.total_shares as u128;
    let delta_rps = unaccounted
        .checked_mul(RPS_SCALE)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / ts;
    // Preserve small payments that truncate delta_rps to 0 until enough accumulates,
    // and only mark ceiling(delta_rps * total_shares / RPS_SCALE) as accounted (idempotent & solvent).
    if delta_rps == 0 {
        return Ok(());
    }
    let accounted = delta_rps
        .checked_mul(ts)
        .ok_or(PrizeSplitterError::MathOverflow)?
        .checked_add(RPS_SCALE - 1)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / RPS_SCALE;
    pool.last_recorded_total_received = pool
        .last_recorded_total_received
        .checked_add(accounted)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    pool.last_recorded_rps = pool
        .last_recorded_rps
        .checked_add(delta_rps)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    Ok(())
}

fn release_unallocated_internal(pool: &mut PrizePoolState, splitter_bal: u64) -> Result<()> {
    if pool.unallocated_usdc > 0 && pool.total_shares > 0 {
        let to_release = pool.unallocated_usdc;
        pool.last_recorded_total_received = pool
            .last_recorded_total_received
            .saturating_sub(to_release);
        pool.unallocated_usdc = 0;
        save_rps(pool, splitter_bal)?;
    }
    Ok(())
}

fn unrecorded_allotment(
    pool: &PrizePoolState,
    splitter_bal: u64,
    user_share: &UserShareState,
) -> Result<u128> {
    let rps = current_rps(pool, splitter_bal)?;
    let rps_diff = rps.saturating_sub(user_share.rps_at_last_change);
    let earned = (user_share.shares as u128)
        .checked_mul(rps_diff)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / RPS_SCALE;
    Ok(earned)
}

fn save_accrual(
    pool: &PrizePoolState,
    splitter_bal: u64,
    user_share: &mut UserShareState,
) -> Result<()> {
    let earned = unrecorded_allotment(pool, splitter_bal, user_share)?;
    user_share.accrual = user_share
        .accrual
        .checked_add(earned)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    user_share.rps_at_last_change = current_rps(pool, splitter_bal)?;
    Ok(())
}

fn available_allotment(
    pool: &PrizePoolState,
    splitter_bal: u64,
    user_share: &UserShareState,
) -> Result<u128> {
    let earned = unrecorded_allotment(pool, splitter_bal, user_share)?;
    let total = user_share
        .accrual
        .checked_add(earned)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    Ok(total.saturating_sub(user_share.withdrawn))
}

#[account]
pub struct ProtocolConfig {
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub usdc_mint: Pubkey,
    pub bump: u8,
}

impl ProtocolConfig {
    pub const LEN: usize = 8 + 32 + 32 + 32 + 1;
}

#[account]
pub struct PrizePoolState {
    pub owner: Pubkey,
    pub pending_owner: Pubkey,
    pub usdc_mint: Pubkey,
    pub topic_hash: [u8; 32],
    pub daily_bps: u16,
    pub total_users: u64,
    pub total_shares: u64,
    pub total_donated: u128,
    pub total_distributed: u128,
    pub total_withdrawn: u128,
    pub last_recorded_total_received: u128,
    pub unallocated_usdc: u128,
    pub last_recorded_rps: u128,
    pub last_drip_ts: i64,
    pub bump: u8,
    pub reserve_bump: u8,
}

impl PrizePoolState {
    pub const LEN: usize = 8 + 32 * 4 + 2 + 8 * 2 + 16 * 6 + 8 + 1 + 1;
}

#[account]
pub struct UserShareState {
    pub initialized: bool,
    pub pool: Pubkey,
    pub user: Pubkey,
    pub shares: u64,
    pub accrual: u128,
    pub withdrawn: u128,
    pub rps_at_last_change: u128,
    pub bump: u8,
}

impl UserShareState {
    pub const LEN: usize = 8 + 1 + 32 + 32 + 8 + 16 + 16 + 16 + 1;
}

/// Companion governance PDA (`seeds = [b"pool_governance", pool.key().as_ref()]`) preserving
/// exact byte layout of existing mainnet `ProtocolConfig`, `PrizePoolState`, and `UserShareState`
/// accounts while adding TN-L2 (keeper separation + 48h `daily_bps` increase timelock) and
/// TN-L3 (72h `ProtocolConfig.admin` emergency pool owner recovery).
#[account]
pub struct PoolGovernance {
    pub pool: Pubkey,
    pub keeper: Pubkey,
    pub pending_daily_bps: u16,
    pub daily_bps_eta: i64,
    pub recovery_proposed_owner: Pubkey,
    pub recovery_eta: i64,
    pub bump: u8,
}

impl PoolGovernance {
    pub const LEN: usize = 8 + 32 + 32 + 2 + 8 + 32 + 8 + 1;
}

/// Phase 3 companion PDA (`seeds = [b"zk_config", pool.key().as_ref()]`) storing pinned
/// RISC Zero guest image ID, Groth16 selector, control root, monotonic proven epoch, and
/// irreversible `zk_enforced` switch without altering existing mainnet account layouts.
#[account]
pub struct PoolZkConfig {
    pub pool: Pubkey,
    pub zk_enforced: bool,
    pub require_recorded_root: bool,
    pub guest_image_id: [u8; 32],
    pub groth16_selector: [u8; 4],
    pub control_root: [u8; 32],
    pub bn254_control_id: [u8; 32],
    pub last_proven_epoch: u32,
    pub last_recorded_epoch: u32,
    pub last_recorded_vote_root: [u8; 32],
    pub bump: u8,
}

impl PoolZkConfig {
    pub const LEN: usize = 8 + 32 + 1 + 1 + 32 + 4 + 32 + 32 + 4 + 4 + 32 + 1;
}

/// Companion PDA (`seeds = [b"zk_vk", pool.key().as_ref()]`) storing the BN254 Groth16
/// verifying key used by `submit_risc0_epoch_proof`.
#[account]
pub struct PoolZkVerifyingKey {
    pub pool: Pubkey,
    pub vk: Groth16VerifyingKeyData,
    pub bump: u8,
}

impl PoolZkVerifyingKey {
    pub const LEN: usize = 8 + 32 + Groth16VerifyingKeyData::LEN + 1;
}

/// Companion PDA (`seeds = [b"epoch_registry", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()]`)
/// anchoring an epoch's `daily_vote_root` on-chain before permissionless ZK proof verification.
#[account]
pub struct EpochBatchRegistry {
    pub pool: Pubkey,
    pub epoch_yyyymmdd: u32,
    pub daily_vote_root: [u8; 32],
    pub recorded_at: i64,
    pub bump: u8,
}

impl EpochBatchRegistry {
    pub const LEN: usize = 8 + 32 + 4 + 32 + 8 + 1;
}

/// Companion PDA (`seeds = [b"proven_epoch", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()]`)
/// holding the verified Top-30 winners from a RISC Zero Groth16 proof, ready for permissionless
/// chunked share application via `apply_proven_shares_chunk`.
#[account]
pub struct ProvenEpoch {
    pub pool: Pubkey,
    pub epoch_yyyymmdd: u32,
    pub daily_vote_root: [u8; 32],
    pub claim_digest: [u8; 32],
    pub winner_count: u8,
    pub winners: [Pubkey; MAX_TOP_WINNERS],
    pub applied_mask: u32,
    pub submitted_at: i64,
    pub bump: u8,
}

impl ProvenEpoch {
    pub const LEN: usize = 8 + 32 + 4 + 32 + 32 + 1 + (32 * MAX_TOP_WINNERS) + 4 + 8 + 1;
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(
        mut,
        address = CONFIG_FACTORY @ PrizeSplitterError::Unauthorized
    )]
    pub admin: Signer<'info>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = admin,
        seeds = [b"protocol_config"],
        bump,
        space = ProtocolConfig::LEN
    )]
    pub config: Account<'info, ProtocolConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct TransferConfigAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [b"protocol_config"],
        bump = config.bump,
        has_one = admin @ PrizeSplitterError::Unauthorized
    )]
    pub config: Account<'info, ProtocolConfig>,
}

#[derive(Accounts)]
pub struct AcceptConfigAdmin<'info> {
    pub pending_admin: Signer<'info>,
    #[account(
        mut,
        seeds = [b"protocol_config"],
        bump = config.bump,
        has_one = pending_admin @ PrizeSplitterError::Unauthorized
    )]
    pub config: Account<'info, ProtocolConfig>,
}

#[derive(Accounts)]
#[instruction(topic_hash: [u8; 32])]
pub struct InitializePool<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [b"protocol_config"],
        bump = config.bump,
        constraint = owner.key() == config.admin @ PrizeSplitterError::Unauthorized,
        constraint = usdc_mint.key() == config.usdc_mint @ PrizeSplitterError::InvalidUsdcMint
    )]
    pub config: Account<'info, ProtocolConfig>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = owner,
        seeds = [b"splitter", topic_hash.as_ref()],
        bump,
        space = PrizePoolState::LEN
    )]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: PDA authority for the reserve USDC vault
    #[account(seeds = [b"reserve", topic_hash.as_ref()], bump)]
    pub reserve_authority: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = usdc_mint,
        associated_token::authority = reserve_authority
    )]
    pub reserve_vault: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DepositUsdc<'info> {
    #[account(mut)]
    pub donor: Signer<'info>,
    #[account(mut)]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: PDA authority for reserve vault
    #[account(seeds = [b"reserve", pool.topic_hash.as_ref()], bump = pool.reserve_bump)]
    pub reserve_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = reserve_authority
    )]
    pub reserve_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = pool.usdc_mint,
        token::authority = donor
    )]
    pub donor_usdc_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SetUserShares<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: Commenter wallet receiving shares
    pub user: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = owner,
        seeds = [b"user_share", pool.key().as_ref(), user.key().as_ref()],
        bump,
        space = UserShareState::LEN
    )]
    pub user_share: Account<'info, UserShareState>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetUserSharesBatch<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReleaseUnallocated<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct DripDaily<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: PDA authority for reserve vault
    #[account(seeds = [b"reserve", pool.topic_hash.as_ref()], bump = pool.reserve_bump)]
    pub reserve_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = reserve_authority
    )]
    pub reserve_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct DripDailyAsKeeper<'info> {
    pub keeper: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump = governance.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        constraint = governance.keeper != Pubkey::default() @ PrizeSplitterError::Unauthorized,
        constraint = governance.keeper == keeper.key() @ PrizeSplitterError::Unauthorized
    )]
    pub governance: Account<'info, PoolGovernance>,
    /// CHECK: PDA authority for reserve vault
    #[account(seeds = [b"reserve", pool.topic_hash.as_ref()], bump = pool.reserve_bump)]
    pub reserve_authority: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = reserve_authority
    )]
    pub reserve_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct WithdrawUsdc<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"user_share", pool.key().as_ref(), user.key().as_ref()],
        bump = user_share.bump,
        has_one = user,
        has_one = pool
    )]
    pub user_share: Account<'info, UserShareState>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = pool.usdc_mint,
        token::authority = user
    )]
    pub user_usdc_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SetDailyBps<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
}

#[derive(Accounts)]
pub struct ProposeDailyBpsIncrease<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        init_if_needed,
        payer = owner,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump,
        space = PoolGovernance::LEN
    )]
    pub governance: Account<'info, PoolGovernance>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteDailyBpsIncrease<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump = governance.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub governance: Account<'info, PoolGovernance>,
}

#[derive(Accounts)]
pub struct CancelDailyBpsIncrease<'info> {
    pub owner: Signer<'info>,
    #[account(has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump = governance.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub governance: Account<'info, PoolGovernance>,
}

#[derive(Accounts)]
pub struct SetPoolKeeper<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        init_if_needed,
        payer = owner,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump,
        space = PoolGovernance::LEN
    )]
    pub governance: Account<'info, PoolGovernance>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminProposePoolOwner<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [b"protocol_config"],
        bump = config.bump,
        has_one = admin @ PrizeSplitterError::Unauthorized
    )]
    pub config: Account<'info, ProtocolConfig>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        init_if_needed,
        payer = admin,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump,
        space = PoolGovernance::LEN
    )]
    pub governance: Account<'info, PoolGovernance>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelAdminOwnerRecovery<'info> {
    pub authority: Signer<'info>,
    #[account(
        seeds = [b"protocol_config"],
        bump = config.bump
    )]
    pub config: Account<'info, ProtocolConfig>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump = governance.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub governance: Account<'info, PoolGovernance>,
}

#[derive(Accounts)]
pub struct ExecuteAdminOwnerRecovery<'info> {
    pub new_owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump = governance.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        constraint = governance.recovery_proposed_owner != Pubkey::default() @ PrizeSplitterError::NoPendingRecovery,
        constraint = governance.recovery_proposed_owner == new_owner.key() @ PrizeSplitterError::Unauthorized
    )]
    pub governance: Account<'info, PoolGovernance>,
}

#[derive(Accounts)]
pub struct TransferOwnership<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
}

#[derive(Accounts)]
pub struct AcceptOwnership<'info> {
    pub pending_owner: Signer<'info>,
    #[account(
        mut,
        has_one = pending_owner @ PrizeSplitterError::Unauthorized
    )]
    pub pool: Account<'info, PrizePoolState>,
}

#[derive(Accounts)]
pub struct ConfigureZkVerifier<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump,
        has_one = owner @ PrizeSplitterError::Unauthorized
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        init_if_needed,
        payer = owner,
        seeds = [b"zk_config", pool.key().as_ref()],
        bump,
        space = PoolZkConfig::LEN
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        init_if_needed,
        payer = owner,
        seeds = [b"zk_vk", pool.key().as_ref()],
        bump,
        space = PoolZkVerifyingKey::LEN
    )]
    pub zk_vk: Account<'info, PoolZkVerifyingKey>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetZkEnforced<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump,
        has_one = owner @ PrizeSplitterError::Unauthorized
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct RecordEpochBatchRoot<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        constraint = authority.key() == pool.owner || governance.keeper == authority.key() @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        seeds = [b"pool_governance", pool.key().as_ref()],
        bump = governance.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub governance: Account<'info, PoolGovernance>,
    #[account(
        init_if_needed,
        payer = authority,
        seeds = [b"epoch_registry", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump,
        space = EpochBatchRegistry::LEN
    )]
    pub epoch_registry: Account<'info, EpochBatchRegistry>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct SubmitRisc0EpochProof<'info> {
    /// Permissionless relayer / user paying rent for the ProvenEpoch PDA.
    #[account(mut)]
    pub submitter: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        seeds = [b"zk_vk", pool.key().as_ref()],
        bump = zk_vk.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_vk: Account<'info, PoolZkVerifyingKey>,
    #[account(
        init,
        payer = submitter,
        seeds = [b"proven_epoch", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump,
        space = ProvenEpoch::LEN
    )]
    pub proven_epoch: Account<'info, ProvenEpoch>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct ApplyProvenSharesChunk<'info> {
    /// Permissionless relayer / commenter pushing proven shares on-chain.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [b"proven_epoch", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump = proven_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub proven_epoch: Account<'info, ProvenEpoch>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum PrizeSplitterError {
    #[msg("Daily distribution basis points must be between 1 and 2000 (0.01% - 20%)")]
    InvalidBps,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Insufficient available USDC balance to withdraw")]
    InsufficientBalance,
    #[msg("Daily distribution already ran within the last 23 hours")]
    TooSoonToDrip,
    #[msg("No active shareholders configured for this pool")]
    NoActiveShareholders,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Unauthorized signer")]
    Unauthorized,
    #[msg("Mint does not match protocol canonical USDC mint")]
    InvalidUsdcMint,
    #[msg("Owner or admin pubkey cannot be the default pubkey")]
    InvalidOwner,
    #[msg("Vault token account has unexpected delegate or close authority")]
    InvalidVaultAccount,
    #[msg("Batch must contain at least one shareholder update")]
    EmptyBatch,
    #[msg("Remaining accounts length must equal 2 * shares_list.len()")]
    InvalidBatchAccounts,
    #[msg("Duplicate shareholder in batch update")]
    DuplicateShareholder,
    #[msg("Invalid user share PDA or owner")]
    InvalidUserSharePda,
    #[msg("User share PDA account must be writable")]
    AccountNotWritable,
    #[msg("Token transfer debited an unexpected amount")]
    TransferMismatch,
    #[msg("Increasing daily_bps requires the 48-hour timelock (use propose_daily_bps_increase)")]
    BpsIncreaseRequiresTimelock,
    #[msg("Timelock delay has not elapsed yet")]
    TimelockNotElapsed,
    #[msg("No pending daily_bps increase is scheduled")]
    NoPendingBpsIncrease,
    #[msg("No pending emergency owner recovery is scheduled")]
    NoPendingRecovery,
    #[msg("ZK verifier configuration is invalid or uninitialized")]
    InvalidZkConfig,
    #[msg("ZK enforcement is already irreversibly enabled for this pool")]
    ZkAlreadyEnforced,
    #[msg("Epoch date is invalid or does not match journal")]
    InvalidEpoch,
    #[msg("Epoch is older than or equal to the last proven epoch")]
    StaleEpoch,
    #[msg("Journal failed strict binary decoding or trailing-zero validation")]
    InvalidJournal,
    #[msg("Journal pool_topic_hash does not match this prize pool")]
    PoolTopicHashMismatch,
    #[msg("Journal daily_vote_root does not match recorded EpochBatchRegistry root")]
    DailyVoteRootMismatch,
    #[msg("RISC Zero BN254 Groth16 proof verification failed")]
    InvalidGroth16Proof,
    #[msg("Chunk range out of bounds for ProvenEpoch winners")]
    InvalidChunkRange,
    #[msg("One or more winner slots in this chunk were already applied")]
    ChunkAlreadyApplied,
    #[msg("Remaining account pubkey does not match proven winner slot")]
    ProvenWinnerMismatch,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_pool(owner: Pubkey, daily_bps: u16) -> PrizePoolState {
        PrizePoolState {
            owner,
            pending_owner: Pubkey::default(),
            usdc_mint: pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
            topic_hash: [7u8; 32],
            daily_bps,
            total_users: 0,
            total_shares: 0,
            total_donated: 0,
            total_distributed: 0,
            total_withdrawn: 0,
            last_recorded_total_received: 0,
            unallocated_usdc: 0,
            last_recorded_rps: 0,
            last_drip_ts: 0,
            bump: 255,
            reserve_bump: 254,
        }
    }

    fn sample_governance(pool_key: Pubkey) -> PoolGovernance {
        PoolGovernance {
            pool: pool_key,
            keeper: Pubkey::default(),
            pending_daily_bps: 0,
            daily_bps_eta: 0,
            recovery_proposed_owner: Pubkey::default(),
            recovery_eta: 0,
            bump: 253,
        }
    }

    #[test]
    fn account_layouts_remain_mainnet_backwards_compatible() {
        // Deployed mainnet account sizes MUST remain bit-for-bit identical.
        assert_eq!(ProtocolConfig::LEN, 105);
        assert_eq!(PrizePoolState::LEN, 260);
        assert_eq!(UserShareState::LEN, 130);
        // Companion governance PDA layout size.
        assert_eq!(PoolGovernance::LEN, 123);
    }

    #[test]
    fn tn_l1_non_factory_cannot_initialize_config() {
        let attacker = Pubkey::new_unique();
        assert_ne!(attacker, CONFIG_FACTORY);
        let err = validate_config_factory(&attacker).unwrap_err();
        assert_eq!(err, error!(PrizeSplitterError::Unauthorized));
        assert!(validate_config_factory(&CONFIG_FACTORY).is_ok());
    }

    #[test]
    fn tn_l2_instant_daily_bps_increase_fails_and_48h_timelock_enforced() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let mut pool = sample_pool(owner, 100);
        let mut gov = sample_governance(pool_key);

        // Decreasing or keeping daily_bps is allowed immediately.
        assert!(apply_immediate_daily_bps(&mut pool, 100).is_ok());
        assert!(apply_immediate_daily_bps(&mut pool, 50).is_ok());
        assert_eq!(pool.daily_bps, 50);

        // Increasing daily_bps immediately MUST fail.
        let err = apply_immediate_daily_bps(&mut pool, 500).unwrap_err();
        assert_eq!(err, error!(PrizeSplitterError::BpsIncreaseRequiresTimelock));
        assert_eq!(pool.daily_bps, 50);

        // Proposing > MAX_DAILY_BPS or <= current daily_bps MUST fail.
        let now = 1_800_000_000_i64;
        assert_eq!(
            schedule_daily_bps_increase(&pool, &mut gov, MAX_DAILY_BPS + 1, now).unwrap_err(),
            error!(PrizeSplitterError::InvalidBps)
        );
        assert_eq!(
            schedule_daily_bps_increase(&pool, &mut gov, 50, now).unwrap_err(),
            error!(PrizeSplitterError::InvalidBps)
        );

        // Propose increase to 500 bps -> sets 48h ETA.
        assert!(schedule_daily_bps_increase(&pool, &mut gov, 500, now).is_ok());
        assert_eq!(gov.pending_daily_bps, 500);
        assert_eq!(gov.daily_bps_eta, now + DAILY_BPS_TIMELOCK_SECS);

        // Premature execution 1 second before ETA MUST fail.
        assert_eq!(
            finalize_daily_bps_increase(&mut pool, &mut gov, now + DAILY_BPS_TIMELOCK_SECS - 1)
                .unwrap_err(),
            error!(PrizeSplitterError::TimelockNotElapsed)
        );
        assert_eq!(pool.daily_bps, 50);

        // Execution at or after ETA succeeds and clears pending state.
        assert!(
            finalize_daily_bps_increase(&mut pool, &mut gov, now + DAILY_BPS_TIMELOCK_SECS).is_ok()
        );
        assert_eq!(pool.daily_bps, 500);
        assert_eq!(gov.pending_daily_bps, 0);
        assert_eq!(gov.daily_bps_eta, 0);

        // Re-executing or cancelling when nothing is pending MUST fail.
        assert_eq!(
            finalize_daily_bps_increase(&mut pool, &mut gov, now + DAILY_BPS_TIMELOCK_SECS + 10)
                .unwrap_err(),
            error!(PrizeSplitterError::NoPendingBpsIncrease)
        );
        assert_eq!(
            abort_daily_bps_increase(&mut gov).unwrap_err(),
            error!(PrizeSplitterError::NoPendingBpsIncrease)
        );

        // Propose and cancel cleanly.
        assert!(schedule_daily_bps_increase(&pool, &mut gov, 1000, now).is_ok());
        assert!(abort_daily_bps_increase(&mut gov).is_ok());
        assert_eq!(gov.pending_daily_bps, 0);
        assert_eq!(gov.daily_bps_eta, 0);
    }

    #[test]
    fn tn_l2_keeper_authorization_and_revocation() {
        let pool_key = Pubkey::new_unique();
        let keeper = Pubkey::new_unique();
        let attacker = Pubkey::new_unique();
        let mut gov = sample_governance(pool_key);

        // Unconfigured (default) keeper rejects all signers, including Pubkey::default().
        assert_eq!(
            validate_keeper_signer(&gov, &Pubkey::default()).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            validate_keeper_signer(&gov, &attacker).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // Configure keeper -> keeper passes, attacker fails.
        gov.keeper = keeper;
        assert!(validate_keeper_signer(&gov, &keeper).is_ok());
        assert_eq!(
            validate_keeper_signer(&gov, &attacker).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // Revoke keeper by setting Pubkey::default() -> former keeper fails.
        gov.keeper = Pubkey::default();
        assert_eq!(
            validate_keeper_signer(&gov, &keeper).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
    }

    #[test]
    fn tn_l3_admin_owner_recovery_timelock_and_owner_cancellation() {
        let admin = Pubkey::new_unique();
        let old_owner = Pubkey::new_unique();
        let new_owner = Pubkey::new_unique();
        let keeper = Pubkey::new_unique();
        let stranger = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let config = ProtocolConfig {
            admin,
            pending_admin: Pubkey::default(),
            usdc_mint: pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
            bump: 255,
        };

        let mut pool = sample_pool(old_owner, 100);
        pool.pending_owner = stranger;
        let mut gov = sample_governance(pool_key);
        gov.keeper = keeper;
        let now = 1_800_000_000_i64;
        assert!(schedule_daily_bps_increase(&pool, &mut gov, 300, now).is_ok());

        // Reject default or same-as-current owner.
        assert_eq!(
            schedule_owner_recovery(&pool, &mut gov, Pubkey::default(), now).unwrap_err(),
            error!(PrizeSplitterError::InvalidOwner)
        );
        assert_eq!(
            schedule_owner_recovery(&pool, &mut gov, old_owner, now).unwrap_err(),
            error!(PrizeSplitterError::InvalidOwner)
        );

        // Admin proposes recovery to new_owner -> 72h ETA.
        assert!(schedule_owner_recovery(&pool, &mut gov, new_owner, now).is_ok());
        assert_eq!(gov.recovery_proposed_owner, new_owner);
        assert_eq!(gov.recovery_eta, now + OWNER_RECOVERY_TIMELOCK_SECS);

        // Active owner OR admin may cancel; stranger may NOT.
        assert_eq!(
            validate_recovery_canceller(&pool, &config, &stranger).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert!(validate_recovery_canceller(&pool, &config, &old_owner).is_ok());
        assert!(validate_recovery_canceller(&pool, &config, &admin).is_ok());

        // Owner cancellation aborts recovery cleanly.
        assert!(abort_owner_recovery(&mut gov).is_ok());
        assert_eq!(gov.recovery_proposed_owner, Pubkey::default());
        assert_eq!(gov.recovery_eta, 0);
        assert_eq!(
            finalize_owner_recovery(&mut pool, &mut gov, &new_owner, now + OWNER_RECOVERY_TIMELOCK_SECS)
                .unwrap_err(),
            error!(PrizeSplitterError::NoPendingRecovery)
        );

        // Re-propose recovery and test premature execution + wrong signer rejection.
        assert!(schedule_owner_recovery(&pool, &mut gov, new_owner, now).is_ok());
        assert_eq!(
            finalize_owner_recovery(
                &mut pool,
                &mut gov,
                &stranger,
                now + OWNER_RECOVERY_TIMELOCK_SECS
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            finalize_owner_recovery(
                &mut pool,
                &mut gov,
                &new_owner,
                now + OWNER_RECOVERY_TIMELOCK_SECS - 1
            )
            .unwrap_err(),
            error!(PrizeSplitterError::TimelockNotElapsed)
        );

        // After 72h, new_owner executes recovery -> takes ownership & wipes stale pending/keeper state.
        assert!(
            finalize_owner_recovery(
                &mut pool,
                &mut gov,
                &new_owner,
                now + OWNER_RECOVERY_TIMELOCK_SECS
            )
            .is_ok()
        );
        assert_eq!(pool.owner, new_owner);
        assert_eq!(pool.pending_owner, Pubkey::default());
        assert_eq!(gov.keeper, Pubkey::default());
        assert_eq!(gov.pending_daily_bps, 0);
        assert_eq!(gov.daily_bps_eta, 0);
        assert_eq!(gov.recovery_proposed_owner, Pubkey::default());
        assert_eq!(gov.recovery_eta, 0);
    }

    #[test]
    fn sc03_unallocated_parking_and_pro_rata_rps_invariants() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let mut pool = sample_pool(owner, 100);

        // Funds arriving while total_shares == 0 are parked in unallocated_usdc.
        assert!(save_rps(&mut pool, 1_000_000).is_ok());
        assert_eq!(pool.unallocated_usdc, 1_000_000);
        assert_eq!(pool.last_recorded_rps, 0);

        // Adding first user does NOT let them capture parked funds until released across all holders.
        let mut u1 = UserShareState {
            initialized: true,
            pool: pool_key,
            user: Pubkey::new_unique(),
            shares: 0,
            accrual: 0,
            withdrawn: 0,
            rps_at_last_change: pool.last_recorded_rps,
            bump: 255,
        };
        let mut u2 = UserShareState {
            initialized: true,
            pool: pool_key,
            user: Pubkey::new_unique(),
            shares: 0,
            accrual: 0,
            withdrawn: 0,
            rps_at_last_change: pool.last_recorded_rps,
            bump: 254,
        };
        assert!(apply_share_delta(&mut pool, &mut u1, 100).is_ok());
        assert!(apply_share_delta(&mut pool, &mut u2, 300).is_ok());
        assert_eq!(pool.total_users, 2);
        assert_eq!(pool.total_shares, 400);

        // Release unallocated across 100 vs 300 shares -> 250k vs 750k micro-USDC.
        assert!(release_unallocated_internal(&mut pool, 1_000_000).is_ok());
        assert_eq!(pool.unallocated_usdc, 0);
        assert_eq!(available_allotment(&pool, 1_000_000, &u1).unwrap(), 250_000);
        assert_eq!(available_allotment(&pool, 1_000_000, &u2).unwrap(), 750_000);
    }

    #[test]
    fn sc01_sc13_two_step_config_admin_transfer() {
        let initial_admin = CONFIG_FACTORY;
        let next_admin = Pubkey::new_unique();
        let stranger = Pubkey::new_unique();
        let mut config = ProtocolConfig {
            admin: initial_admin,
            pending_admin: Pubkey::default(),
            usdc_mint: pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
            bump: 255,
        };

        // Cannot propose default pubkey or accept when no pending_admin is set.
        assert_eq!(
            propose_config_admin(&mut config, Pubkey::default()).unwrap_err(),
            error!(PrizeSplitterError::InvalidOwner)
        );
        assert_eq!(
            finalize_config_admin(&mut config, &next_admin).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // Step 1: Current admin proposes next_admin (admin does not change yet).
        assert!(propose_config_admin(&mut config, next_admin).is_ok());
        assert_eq!(config.admin, initial_admin);
        assert_eq!(config.pending_admin, next_admin);

        // Wrong signer cannot accept.
        assert_eq!(
            finalize_config_admin(&mut config, &stranger).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(config.admin, initial_admin);

        // Step 2: next_admin signs and accepts -> admin updated and pending_admin cleared.
        assert!(finalize_config_admin(&mut config, &next_admin).is_ok());
        assert_eq!(config.admin, next_admin);
        assert_eq!(config.pending_admin, Pubkey::default());
    }

    #[test]
    fn sc13_two_step_pool_ownership_transfer() {
        let old_owner = Pubkey::new_unique();
        let next_owner = Pubkey::new_unique();
        let stranger = Pubkey::new_unique();
        let mut pool = sample_pool(old_owner, 100);

        assert_eq!(
            propose_pool_owner(&mut pool, Pubkey::default()).unwrap_err(),
            error!(PrizeSplitterError::InvalidOwner)
        );
        assert_eq!(
            finalize_pool_owner(&mut pool, &next_owner).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        assert!(propose_pool_owner(&mut pool, next_owner).is_ok());
        assert_eq!(pool.owner, old_owner);
        assert_eq!(pool.pending_owner, next_owner);

        assert_eq!(
            finalize_pool_owner(&mut pool, &stranger).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        assert!(finalize_pool_owner(&mut pool, &next_owner).is_ok());
        assert_eq!(pool.owner, next_owner);
        assert_eq!(pool.pending_owner, Pubkey::default());
    }

    #[test]
    fn sc06_sc16_drip_daily_reads_onchain_total_users_and_enforces_23h_guard() {
        let owner = Pubkey::new_unique();
        let mut pool = sample_pool(owner, 100); // 1% daily
        let now = 1_800_000_000_i64;

        // Zero shareholders or shares MUST fail.
        assert_eq!(
            compute_drip_daily_amount(&pool, 30_000_000, now).unwrap_err(),
            error!(PrizeSplitterError::NoActiveShareholders)
        );

        // 15 active users out of 30 max slots -> half of 1% of 30 USDC = 150,000 micro-USDC ($0.15).
        pool.total_users = 15;
        pool.total_shares = 1_500;
        assert_eq!(
            compute_drip_daily_amount(&pool, 30_000_000, now).unwrap(),
            150_000
        );

        // >= 30 active users -> capped at 100% of daily_bps (300,000 micro-USDC = $0.30).
        pool.total_users = 45;
        assert_eq!(
            compute_drip_daily_amount(&pool, 30_000_000, now).unwrap(),
            300_000
        );

        // 23-hour cadence guard rejects premature drip and allows exact threshold.
        pool.last_drip_ts = now;
        assert_eq!(
            compute_drip_daily_amount(&pool, 30_000_000, now + MIN_DRIP_INTERVAL_SECS - 1)
                .unwrap_err(),
            error!(PrizeSplitterError::TooSoonToDrip)
        );
        assert_eq!(
            compute_drip_daily_amount(&pool, 30_000_000, now + MIN_DRIP_INTERVAL_SECS).unwrap(),
            300_000
        );
    }

    #[test]
    fn withdraw_usdc_enforces_bounds_and_partial_or_full_allotment() {
        // Zero available balance rejected.
        assert_eq!(
            compute_withdraw_amount(0, 1_000_000, 0).unwrap_err(),
            error!(PrizeSplitterError::InsufficientBalance)
        );
        // Vault balance 0 rejected even if available > 0.
        assert_eq!(
            compute_withdraw_amount(500_000, 0, 0).unwrap_err(),
            error!(PrizeSplitterError::ZeroAmount)
        );
        // Over-withdrawal rejected.
        assert_eq!(
            compute_withdraw_amount(500_000, 1_000_000, 500_001).unwrap_err(),
            error!(PrizeSplitterError::InsufficientBalance)
        );
        // Partial withdrawal succeeds.
        assert_eq!(
            compute_withdraw_amount(500_000, 1_000_000, 200_000).unwrap(),
            200_000
        );
        // Full withdrawal (`amount == 0`) withdraws min(available, pre_splitter_bal).
        assert_eq!(
            compute_withdraw_amount(500_000, 1_000_000, 0).unwrap(),
            500_000
        );
        assert_eq!(
            compute_withdraw_amount(500_000, 350_000, 0).unwrap(),
            350_000
        );
    }

    fn build_sample_journal(
        epoch: u32,
        topic_hash: [u8; 32],
        vote_root: [u8; 32],
        winners: &[Pubkey],
    ) -> Vec<u8> {
        let mut buf = vec![0u8; crate::risc0_groth16::JOURNAL_TOTAL_LEN];
        buf[0..4].copy_from_slice(&epoch.to_be_bytes());
        buf[4..36].copy_from_slice(&topic_hash);
        buf[36..68].copy_from_slice(&vote_root);
        buf[68] = winners.len() as u8;
        for (idx, pk) in winners.iter().enumerate() {
            let off = crate::risc0_groth16::JOURNAL_HEADER_LEN
                + idx * crate::risc0_groth16::WINNER_SLOT_LEN;
            buf[off..off + 32].copy_from_slice(pk.as_ref());
            buf[off + 52..off + 60].copy_from_slice(&10u64.to_be_bytes());
            buf[off + 60..off + 64].copy_from_slice(&1u32.to_be_bytes());
        }
        buf
    }

    fn sample_zk_config(pool_key: Pubkey) -> PoolZkConfig {
        PoolZkConfig {
            pool: pool_key,
            zk_enforced: false,
            require_recorded_root: true,
            guest_image_id: [0xAAu8; 32],
            groth16_selector: [0xDE, 0xAD, 0xBE, 0xEF],
            control_root: [0xBBu8; 32],
            bn254_control_id: [0xCCu8; 32],
            last_proven_epoch: 20261220,
            last_recorded_epoch: 0,
            last_recorded_vote_root: [0u8; 32],
            bump: 252,
        }
    }

    #[test]
    fn phase3_risc0_epoch_submission_validates_topic_epoch_and_vote_root() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let pool = sample_pool(owner, 100);
        let mut cfg = sample_zk_config(pool_key);
        let w1 = Pubkey::new_unique();
        let w2 = Pubkey::new_unique();
        let vote_root = [0x42u8; 32];

        let mut reg = EpochBatchRegistry {
            pool: pool_key,
            epoch_yyyymmdd: 0,
            daily_vote_root: [0u8; 32],
            recorded_at: 0,
            bump: 251,
        };
        record_epoch_root_state(&mut cfg, &mut reg, pool_key, 20261221, vote_root, 1_800_000_000, 251)
            .expect("record root");

        // Valid journal passes validation and produces deterministic claim digest + 5 BN254 inputs
        let good_journal = build_sample_journal(20261221, pool.topic_hash, vote_root, &[w1, w2]);
        let decoded = validate_risc0_epoch_submission(&pool, &cfg, 20261221, &good_journal)
            .expect("valid submission");
        assert_eq!(decoded.winner_count, 2);
        assert_eq!(decoded.winners[0], w1);
        assert_eq!(decoded.winners[1], w2);

        let claim = risc0_receipt_claim_digest(&cfg.guest_image_id, &good_journal);
        let pub_inputs = build_risc0_public_inputs(&cfg.control_root, &cfg.bn254_control_id, &claim);
        assert_eq!(pub_inputs.len(), 5);
        assert_ne!(claim, [0u8; 32]);

        // Wrong topic_hash rejected
        let wrong_topic = build_sample_journal(20261221, [0x99u8; 32], vote_root, &[w1]);
        assert_eq!(
            validate_risc0_epoch_submission(&pool, &cfg, 20261221, &wrong_topic).unwrap_err(),
            error!(PrizeSplitterError::PoolTopicHashMismatch)
        );

        // Stale epoch rejected
        let stale_epoch = build_sample_journal(20261220, pool.topic_hash, vote_root, &[w1]);
        assert_eq!(
            validate_risc0_epoch_submission(&pool, &cfg, 20261220, &stale_epoch).unwrap_err(),
            error!(PrizeSplitterError::StaleEpoch)
        );

        // Mismatched daily_vote_root rejected when require_recorded_root == true
        let wrong_root = build_sample_journal(20261221, pool.topic_hash, [0x77u8; 32], &[w1]);
        assert_eq!(
            validate_risc0_epoch_submission(&pool, &cfg, 20261221, &wrong_root).unwrap_err(),
            error!(PrizeSplitterError::DailyVoteRootMismatch)
        );

        // Non-zero trailing garbage in unused winner slot rejected
        let mut dirty_journal = good_journal.clone();
        dirty_journal[crate::risc0_groth16::JOURNAL_TOTAL_LEN - 1] = 1;
        assert_eq!(
            validate_risc0_epoch_submission(&pool, &cfg, 20261221, &dirty_journal).unwrap_err(),
            error!(PrizeSplitterError::InvalidJournal)
        );
    }

    #[test]
    fn phase3_chunked_share_application_and_zk_enforcement_lock() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let zk_cfg_key = Pubkey::new_unique();
        let mut pool = sample_pool(owner, 100);
        let mut cfg = sample_zk_config(pool_key);

        let mut winners = [Pubkey::default(); MAX_TOP_WINNERS];
        for i in 0..12 {
            winners[i] = Pubkey::new_unique();
        }
        let mut proven = ProvenEpoch {
            pool: pool_key,
            epoch_yyyymmdd: 20261221,
            daily_vote_root: [0x42u8; 32],
            claim_digest: [0x11u8; 32],
            winner_count: 12,
            winners,
            applied_mask: 0,
            submitted_at: 1_800_000_000,
            bump: 250,
        };

        // Chunk 1: indices 0..6
        let m1 = validate_proven_chunk_application(&proven, 0, 6).expect("chunk 1 valid");
        proven.applied_mask |= m1;
        // Replaying overlapping chunk 4..8 must fail
        assert_eq!(
            validate_proven_chunk_application(&proven, 4, 4).unwrap_err(),
            error!(PrizeSplitterError::ChunkAlreadyApplied)
        );
        // Chunk 2: indices 6..12 succeeds
        let m2 = validate_proven_chunk_application(&proven, 6, 6).expect("chunk 2 valid");
        proven.applied_mask |= m2;
        assert_eq!(proven.applied_mask, (1u32 << 12) - 1);
        // Out-of-bounds chunk rejected
        assert_eq!(
            validate_proven_chunk_application(&proven, 12, 1).unwrap_err(),
            error!(PrizeSplitterError::InvalidChunkRange)
        );

        // Activating zk_enforced permanently locks pool.owner to the keyless PoolZkConfig PDA
        activate_zk_enforcement(&mut pool, &mut cfg, zk_cfg_key, true).expect("lock zk");
        assert!(cfg.zk_enforced);
        assert_eq!(pool.owner, zk_cfg_key);
        // Trying to disable or re-enable fails
        assert_eq!(
            activate_zk_enforcement(&mut pool, &mut cfg, zk_cfg_key, false).unwrap_err(),
            error!(PrizeSplitterError::ZkAlreadyEnforced)
        );
        assert_eq!(
            activate_zk_enforcement(&mut pool, &mut cfg, zk_cfg_key, true).unwrap_err(),
            error!(PrizeSplitterError::ZkAlreadyEnforced)
        );
    }
}
