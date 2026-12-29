use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, CreateAccount};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod reputation_snapshot;
pub mod risc0_groth16;
use crate::reputation_snapshot::{
    compute_snapshot_share_weight, decode_reputation_leaf_v1, is_poh_eligible,
    reputation_leaf_hash, verify_rfc6962_merkle_proof, SnapshotWinnerProof, FLAG_POH_ELIGIBLE,
    WEIGHTING_MODE_EQUAL, WEIGHTING_MODE_REPUTATION,
};
use crate::risc0_groth16::{
    build_risc0_public_inputs, decode_journal_strict, epoch_to_unix_day, is_valid_epoch_yyyymmdd,
    risc0_receipt_claim_digest, validate_verifying_key, verify_risc0_groth16_seal,
    DecodedJournalOnChain, Groth16VerifyingKeyData, BN254_FR_MODULUS, JOURNAL_TOTAL_LEN,
    MAX_JOURNAL_CHUNK_LEN, MAX_TOP_WINNERS, RISC0_GROTH16_SEAL_LEN,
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
/// Minimum 7-day on-chain audit retention window before a dripped & fully cleared
/// `ReputationSnapshotEpoch` PDA can be closed to reclaim its ~0.008491 SOL rent deposit.
pub const MIN_REPUTATION_EPOCH_RETENTION_SECONDS: i64 = 7 * 86_400;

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
        let pool_key = ctx.accounts.pool.key();
        assert_not_zk_enforced(
            &ctx.accounts.zk_config.to_account_info(),
            &pool_key,
            ctx.program_id,
        )?;
        assert_not_snapshot_enforced(
            &ctx.accounts.snapshot_state.to_account_info(),
            &pool_key,
            ctx.program_id,
        )?;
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
        let pool_key = ctx.accounts.pool.key();
        assert_not_zk_enforced(
            &ctx.accounts.zk_config.to_account_info(),
            &pool_key,
            ctx.program_id,
        )?;
        assert_not_snapshot_enforced(
            &ctx.accounts.snapshot_state.to_account_info(),
            &pool_key,
            ctx.program_id,
        )?;
        let count = shares_list.len();
        require!(count > 0, PrizeSplitterError::EmptyBatch);
        require!(
            ctx.remaining_accounts.len() == count * 2,
            PrizeSplitterError::InvalidBatchAccounts
        );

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

    /// Phase 3: Permissionless daily drip for ZK-enforced pools!
    /// Callable by anyone once `zk_config.zk_enforced == true`, gated by `MIN_DRIP_INTERVAL_SECS`,
    /// `proven_epoch.epoch_yyyymmdd == zk_config.last_proven_epoch`, and full `applied_mask` completion.
    pub fn drip_daily_zk(ctx: Context<DripDailyZk>, epoch_yyyymmdd: u32) -> Result<()> {
        validate_zk_drip_preconditions(
            &ctx.accounts.zk_config,
            &ctx.accounts.proven_epoch,
            epoch_yyyymmdd,
        )?;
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
    /// Blocked once `zk_config.zk_enforced == true` so admin recovery cannot bypass ZK enforcement.
    pub fn admin_propose_pool_owner(
        ctx: Context<AdminProposePoolOwner>,
        new_owner: Pubkey,
    ) -> Result<()> {
        assert_not_zk_enforced(
            &ctx.accounts.zk_config.to_account_info(),
            &ctx.accounts.pool.key(),
            ctx.program_id,
        )?;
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
    /// Blocked once `zk_config.zk_enforced == true`.
    pub fn execute_admin_owner_recovery(ctx: Context<ExecuteAdminOwnerRecovery>) -> Result<()> {
        assert_not_zk_enforced(
            &ctx.accounts.zk_config.to_account_info(),
            &ctx.accounts.pool.key(),
            ctx.program_id,
        )?;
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

    /// Phase 3: Configure or update the pinned RISC Zero Groth16 verifier parameters for this
    /// prize pool (companion PDA preserves existing mainnet layouts).
    /// Split from `set_zk_verifying_key` so both transactions stay well under Solana's 1,232B MTU.
    /// Blocked once `zk_config.zk_enforced == true` so verifier params become immutable.
    pub fn configure_zk_verifier(
        ctx: Context<ConfigureZkVerifier>,
        guest_image_id: [u8; 32],
        groth16_selector: [u8; 4],
        control_root: [u8; 32],
        bn254_control_id: [u8; 32],
        require_recorded_root: bool,
    ) -> Result<()> {
        let cfg = &mut ctx.accounts.zk_config;
        require!(!cfg.zk_enforced, PrizeSplitterError::ZkAlreadyEnforced);
        validate_zk_verifier_header(&guest_image_id, &control_root, &bn254_control_id)?;
        cfg.pool = ctx.accounts.pool.key();
        cfg.guest_image_id = guest_image_id;
        cfg.groth16_selector = groth16_selector;
        cfg.control_root = control_root;
        cfg.bn254_control_id = bn254_control_id;
        cfg.require_recorded_root = require_recorded_root;
        cfg.bump = ctx.bumps.zk_config;
        Ok(())
    }

    /// Phase 3: Upload or update the 832-byte BN254 Groth16 verifying key in its own transaction
    /// (~1,135 bytes total, well under Solana's 1,232-byte packet MTU).
    /// Blocked once `zk_config.zk_enforced == true` so the VK becomes immutable.
    pub fn set_zk_verifying_key(
        ctx: Context<SetZkVerifyingKey>,
        vk: Groth16VerifyingKeyData,
    ) -> Result<()> {
        require!(
            !ctx.accounts.zk_config.zk_enforced,
            PrizeSplitterError::ZkAlreadyEnforced
        );
        validate_verifying_key(&vk).map_err(|_| error!(PrizeSplitterError::InvalidZkConfig))?;
        let vk_acct = &mut ctx.accounts.zk_vk;
        vk_acct.pool = ctx.accounts.pool.key();
        vk_acct.vk = vk;
        vk_acct.bump = ctx.bumps.zk_vk;
        Ok(())
    }

    /// Phase 3: Irreversibly enables ZK-only share settlement for a pool.
    /// Requires a valid `PoolZkVerifyingKey` PDA to already exist on-chain.
    /// Keeps `pool.owner` (multisig) intact for keeper rotation & timelocked `daily_bps`,
    /// while hard-blocking `set_user_shares`, `set_user_shares_batch`, `admin_propose_pool_owner`,
    /// and `execute_admin_owner_recovery` via `assert_not_zk_enforced`.
    pub fn set_zk_enforced(ctx: Context<SetZkEnforced>, enforced: bool) -> Result<()> {
        validate_verifying_key(&ctx.accounts.zk_vk.vk)
            .map_err(|_| error!(PrizeSplitterError::InvalidZkConfig))?;
        activate_zk_enforcement(&mut ctx.accounts.zk_config, enforced)
    }

    /// Phase 3: Records an epoch's immutable `daily_vote_root` into `EpochBatchRegistry` PDA
    /// so `submit_risc0_epoch_proof` binds the ZK proof directly to the Solana/Arweave DA log.
    /// Callable by `pool.owner` (even before `PoolGovernance` is initialized) OR configured `keeper`.
    pub fn record_epoch_batch_root(
        ctx: Context<RecordEpochBatchRoot>,
        epoch_yyyymmdd: u32,
        daily_vote_root: [u8; 32],
    ) -> Result<()> {
        validate_root_recorder_authority(
            &ctx.accounts.pool,
            &ctx.accounts.governance.to_account_info(),
            &ctx.accounts.authority.key(),
            &ctx.accounts.pool.key(),
            ctx.program_id,
        )?;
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

    /// Phase 3: Initializes a `ProofBuffer` staging PDA to upload the 1,989-byte dual-chain
    /// RISC Zero journal across <=800-byte chunks (safely below Solana's 1,232-byte packet MTU).
    pub fn init_proof_buffer(ctx: Context<InitProofBuffer>, epoch_yyyymmdd: u32) -> Result<()> {
        require!(
            is_valid_epoch_yyyymmdd(epoch_yyyymmdd),
            PrizeSplitterError::InvalidEpoch
        );
        let buf = &mut ctx.accounts.proof_buffer;
        buf.pool = ctx.accounts.pool.key();
        buf.submitter = ctx.accounts.submitter.key();
        buf.epoch_yyyymmdd = epoch_yyyymmdd;
        buf.bytes_written = 0;
        buf.journal = vec![0u8; JOURNAL_TOTAL_LEN];
        buf.bump = ctx.bumps.proof_buffer;
        Ok(())
    }

    /// Phase 3: Appends a <=800-byte contiguous chunk of the 1,989-byte RISC Zero journal
    /// into the submitter's `ProofBuffer` staging PDA.
    pub fn write_journal_chunk(
        ctx: Context<WriteJournalChunk>,
        _epoch_yyyymmdd: u32,
        offset: u16,
        data: Vec<u8>,
    ) -> Result<()> {
        write_proof_buffer_chunk(&mut ctx.accounts.proof_buffer, offset, &data)
    }

    /// Phase 3: Closes a failed or abandoned `ProofBuffer` staging PDA and refunds rent to `submitter`.
    pub fn close_proof_buffer(
        _ctx: Context<CloseProofBuffer>,
        _epoch_yyyymmdd: u32,
    ) -> Result<()> {
        Ok(())
    }

    /// Phase 3: Permissionless RISC Zero Groth16 proof submission!
    /// Reads the staged 1,989-byte dual-chain journal from `proof_buffer` (closing it to refund
    /// rent to `submitter`), verifies the 260-byte BN254 Groth16 seal natively via Solana `alt_bn128`,
    /// enforces monotonic non-future epochs, topic hash, and immutable `EpochBatchRegistry` binding,
    /// and writes the proven Top-30 winners into `ProvenEpoch` PDA.
    pub fn submit_risc0_epoch_proof(
        ctx: Context<SubmitRisc0EpochProof>,
        epoch_yyyymmdd: u32,
        seal: [u8; RISC0_GROTH16_SEAL_LEN],
    ) -> Result<()> {
        let proof_buffer = &ctx.accounts.proof_buffer;
        require!(
            proof_buffer.bytes_written as usize == JOURNAL_TOTAL_LEN
                && proof_buffer.journal.len() == JOURNAL_TOTAL_LEN,
            PrizeSplitterError::IncompleteProofBuffer
        );
        let journal = proof_buffer.journal.as_slice();

        let pool = &ctx.accounts.pool;
        let pool_key = pool.key();
        let zk_config = &mut ctx.accounts.zk_config;
        let clock = Clock::get()?;

        let recorded_registry = load_optional_epoch_registry(
            &ctx.accounts.epoch_registry.to_account_info(),
            &pool_key,
            epoch_yyyymmdd,
            ctx.program_id,
        )?;

        let decoded = validate_risc0_epoch_submission(
            pool,
            pool_key,
            zk_config,
            epoch_yyyymmdd,
            journal,
            clock.unix_timestamp,
            recorded_registry.as_ref(),
        )?;

        let claim_digest = risc0_receipt_claim_digest(&zk_config.guest_image_id, journal);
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

        let prev_epoch = zk_config.last_proven_epoch;
        let proven = &mut ctx.accounts.proven_epoch;
        proven.pool = pool_key;
        proven.epoch_yyyymmdd = decoded.epoch_yyyymmdd;
        proven.prev_epoch_yyyymmdd = prev_epoch;
        proven.daily_vote_root = decoded.daily_vote_root;
        proven.claim_digest = claim_digest;
        proven.winner_count = decoded.winner_count;
        proven.winners = decoded.winners;
        proven.applied_mask = 0;
        proven.cleared_mask = 0;
        proven.submitted_at = clock.unix_timestamp;
        proven.bump = ctx.bumps.proven_epoch;

        zk_config.last_proven_epoch = decoded.epoch_yyyymmdd;
        Ok(())
    }

    /// Phase 3: Permissionless chunked clearing of previous epoch winners (`shares = 0`).
    /// Preserves all prior accrued USDC via `save_rps` + `save_accrual` before zeroing shares,
    /// eliminating permanent "zombie winner" dilution across epochs.
    /// `remaining_accounts` holds `[user_i, user_share_pda_i]` pairs matching `prev_proven_epoch.winners`.
    pub fn clear_previous_epoch_shares_chunk<'info>(
        ctx: Context<'_, '_, 'info, 'info, ClearPreviousEpochSharesChunk<'info>>,
        _prev_epoch_yyyymmdd: u32,
        start_idx: u8,
        count: u8,
    ) -> Result<()> {
        let prev_proven = &mut ctx.accounts.prev_proven_epoch;
        let chunk_mask = validate_proven_chunk_clear(
            &ctx.accounts.zk_config,
            prev_proven,
            start_idx,
            count,
        )?;
        let n = count as usize;
        require!(
            ctx.remaining_accounts.len() == n * 2,
            PrizeSplitterError::InvalidBatchAccounts
        );

        let pool_key = ctx.accounts.pool.key();
        let splitter_bal = ctx.accounts.splitter_vault.amount;

        // Validate every remaining account pair matches prev_proven.winners before mutating state
        for offset in 0..n {
            let winner_key = prev_proven.winners[start_idx as usize + offset];
            let user_info = &ctx.remaining_accounts[offset * 2];
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            require_keys_eq!(user_info.key(), winner_key, PrizeSplitterError::ProvenWinnerMismatch);
            let (expected_pda, _bump) = Pubkey::find_program_address(
                &[b"user_share", pool_key.as_ref(), winner_key.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                user_share_info.key(),
                expected_pda,
                PrizeSplitterError::InvalidUserSharePda
            );
            if !user_share_info.data_is_empty() {
                require!(
                    user_share_info.is_writable,
                    PrizeSplitterError::AccountNotWritable
                );
            }
        }

        // Step 1: Snapshot RPS once before mutating shares
        let pool = &mut ctx.accounts.pool;
        save_rps(pool, splitter_bal)?;

        // Step 2: Load initialized UserShareState accounts & snapshot accrual BEFORE changing total_shares
        let mut states: Vec<Option<UserShareState>> = Vec::with_capacity(n);
        for offset in 0..n {
            let winner_key = prev_proven.winners[start_idx as usize + offset];
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            if user_share_info.data_is_empty() {
                states.push(None);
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
                states.push(Some(state));
            }
        }

        // Step 3: Zero shares atomically and serialize back (preserving accrued USDC forever)
        for offset in 0..n {
            if let Some(ref mut state) = states[offset] {
                apply_share_delta(pool, state, 0)?;
                let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
                let mut data = user_share_info.try_borrow_mut_data()?;
                let mut dst: &mut [u8] = &mut data[..];
                state.try_serialize(&mut dst)?;
            }
        }

        prev_proven.cleared_mask |= chunk_mask;
        Ok(())
    }

    /// Phase 3: Permissionless chunked share application from a verified `ProvenEpoch` PDA!
    /// Anyone can push chunks of proven Top-30 winners (`[start_idx .. start_idx + count]`) into
    /// `UserShareState` PDAs (1 equal share each) using the constant-time RPS engine without any
    /// admin signature. Requires `proven_epoch.epoch_yyyymmdd == zk_config.last_proven_epoch`
    /// and (when `prev_epoch_yyyymmdd != 0`) full clearing of `prev_proven_epoch` first.
    /// `remaining_accounts` holds `[user_i, user_share_pda_i]` pairs.
    pub fn apply_proven_shares_chunk<'info>(
        ctx: Context<'_, '_, 'info, 'info, ApplyProvenSharesChunk<'info>>,
        _epoch_yyyymmdd: u32,
        start_idx: u8,
        count: u8,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        let proven = &mut ctx.accounts.proven_epoch;
        let prev_proven = if proven.prev_epoch_yyyymmdd != 0 {
            Some(load_required_prev_proven_epoch(
                &ctx.accounts.prev_proven_epoch.to_account_info(),
                &pool_key,
                proven.prev_epoch_yyyymmdd,
                ctx.program_id,
            )?)
        } else {
            None
        };
        let chunk_mask = validate_proven_chunk_application(
            &ctx.accounts.zk_config,
            proven,
            prev_proven.as_ref(),
            start_idx,
            count,
        )?;
        let n = count as usize;
        require!(
            ctx.remaining_accounts.len() == n * 2,
            PrizeSplitterError::InvalidBatchAccounts
        );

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

    /// Option 1: Owner-only configuration of the pool's on-chain reputation snapshot settlement
    /// mode (`weighting_mode`: 0 = Top-30 equal shares, 1 = reputation-weighted shares;
    /// `snapshot_enforced`: marks snapshot settlement as active for this pool).
    pub fn configure_snapshot_mode(
        ctx: Context<ConfigureSnapshotMode>,
        weighting_mode: u8,
        snapshot_enforced: bool,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        configure_pool_snapshot_mode(
            &mut ctx.accounts.snapshot_state,
            pool_key,
            ctx.bumps.snapshot_state,
            weighting_mode,
            snapshot_enforced,
        )
    }

    /// Option 1: Anchors a daily canonical RFC-6962 `reputation_root` on-chain for this prize pool.
    /// Callable by `pool.owner` (even before `PoolGovernance` exists) OR the configured `keeper`.
    pub fn record_reputation_snapshot(
        ctx: Context<RecordReputationSnapshot>,
        epoch_yyyymmdd: u32,
        reputation_root: [u8; 32],
        manifest_cid_hash: [u8; 32],
        leaf_count: u32,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        validate_root_recorder_authority(
            &ctx.accounts.pool,
            &ctx.accounts.governance.to_account_info(),
            &ctx.accounts.authority.key(),
            &pool_key,
            ctx.program_id,
        )?;
        let clock = Clock::get()?;
        init_pool_snapshot_state_if_needed(
            &mut ctx.accounts.snapshot_state,
            pool_key,
            ctx.bumps.snapshot_state,
        )?;
        record_reputation_snapshot_state(
            &mut ctx.accounts.snapshot_state,
            &mut ctx.accounts.snapshot_epoch,
            pool_key,
            epoch_yyyymmdd,
            reputation_root,
            manifest_cid_hash,
            leaf_count,
            clock.unix_timestamp,
            ctx.bumps.snapshot_epoch,
        )
    }

    /// Option 1: Authority-gated chunked clearing of previous snapshot epoch winners (`shares = 0`).
    /// Requires `pool.owner` or `governance.keeper` signer (`validate_root_recorder_authority`)
    /// so unprivileged attackers cannot front-run snapshot settlement using the global root.
    /// Snapshots RPS + past accrual before zeroing shares so prior days' USDC earnings are preserved
    /// forever without leaving zombie winners across epochs.
    /// `remaining_accounts` holds `[user_i, user_share_pda_i]` pairs matching `prev_snapshot_epoch.winners`.
    pub fn clear_previous_snapshot_shares_chunk<'info>(
        ctx: Context<'_, '_, 'info, 'info, ClearPreviousSnapshotSharesChunk<'info>>,
        _prev_epoch_yyyymmdd: u32,
        start_idx: u8,
        count: u8,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        validate_root_recorder_authority(
            &ctx.accounts.pool,
            &ctx.accounts.governance.to_account_info(),
            &ctx.accounts.authority.key(),
            &pool_key,
            ctx.program_id,
        )?;
        let prev_snapshot = &mut ctx.accounts.prev_snapshot_epoch;
        let chunk_mask = validate_snapshot_chunk_clear(
            &ctx.accounts.snapshot_state,
            prev_snapshot,
            start_idx,
            count,
        )?;
        let n = count as usize;
        require!(
            ctx.remaining_accounts.len() == n * 2,
            PrizeSplitterError::InvalidBatchAccounts
        );

        let splitter_bal = ctx.accounts.splitter_vault.amount;

        // Validate every remaining account pair matches prev_snapshot.winners before mutating state.
        for offset in 0..n {
            let winner_key = prev_snapshot.winners[start_idx as usize + offset];
            let user_info = &ctx.remaining_accounts[offset * 2];
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            require_keys_eq!(
                user_info.key(),
                winner_key,
                PrizeSplitterError::SnapshotWinnerMismatch
            );
            let (expected_pda, _bump) = Pubkey::find_program_address(
                &[b"user_share", pool_key.as_ref(), winner_key.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                user_share_info.key(),
                expected_pda,
                PrizeSplitterError::InvalidUserSharePda
            );
            if !user_share_info.data_is_empty() {
                require!(
                    user_share_info.is_writable,
                    PrizeSplitterError::AccountNotWritable
                );
            }
        }

        // Step 1: Snapshot RPS once before mutating shares.
        let pool = &mut ctx.accounts.pool;
        save_rps(pool, splitter_bal)?;

        // Step 2: Load initialized UserShareState accounts & snapshot accrual BEFORE changing total_shares.
        let mut states: Vec<Option<UserShareState>> = Vec::with_capacity(n);
        for offset in 0..n {
            let winner_key = prev_snapshot.winners[start_idx as usize + offset];
            let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
            if user_share_info.data_is_empty() {
                states.push(None);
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
                states.push(Some(state));
            }
        }

        // Step 3: Zero shares atomically and serialize back (preserving accrued USDC forever).
        for offset in 0..n {
            if let Some(ref mut state) = states[offset] {
                apply_share_delta(pool, state, 0)?;
                let user_share_info = &ctx.remaining_accounts[offset * 2 + 1];
                let mut data = user_share_info.try_borrow_mut_data()?;
                let mut dst: &mut [u8] = &mut data[..];
                state.try_serialize(&mut dst)?;
            }
        }

        prev_snapshot.cleared_mask |= chunk_mask;
        Ok(())
    }

    /// Option 1: Authority-gated chunked winner share application verified directly against the
    /// on-chain `ReputationSnapshotEpoch.reputation_root` via RFC-6962 SHA-256 Merkle inclusion
    /// proofs. Requires `pool.owner` or `governance.keeper` signer (`validate_root_recorder_authority`)
    /// so unprivileged attackers cannot front-run daily drips using arbitrary wallets from the global
    /// snapshot root. Enforces the 100-comment Proof-of-Humanity gate on-chain and computes
    /// deterministic share weights directly from each verified 77-byte leaf.
    /// `remaining_accounts` holds `[user_i, user_share_pda_i]` pairs matching `proofs`.
    pub fn apply_snapshot_winners_chunk<'info>(
        ctx: Context<'_, '_, 'info, 'info, ApplySnapshotWinnersChunk<'info>>,
        epoch_yyyymmdd: u32,
        proofs: Vec<SnapshotWinnerProof>,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        validate_root_recorder_authority(
            &ctx.accounts.pool,
            &ctx.accounts.governance.to_account_info(),
            &ctx.accounts.authority.key(),
            &pool_key,
            ctx.program_id,
        )?;
        let snapshot_epoch = &mut ctx.accounts.snapshot_epoch;
        let prev_snapshot = if snapshot_epoch.prev_epoch_yyyymmdd != 0 {
            Some(load_required_prev_snapshot_epoch(
                &ctx.accounts.prev_snapshot_epoch.to_account_info(),
                &pool_key,
                snapshot_epoch.prev_epoch_yyyymmdd,
                ctx.program_id,
            )?)
        } else {
            None
        };

        validate_snapshot_winners_chunk_preconditions(
            &ctx.accounts.snapshot_state,
            snapshot_epoch,
            prev_snapshot.as_deref(),
            epoch_yyyymmdd,
            proofs.len(),
            ctx.remaining_accounts.len(),
        )?;

        let n = proofs.len();
        let existing_count = snapshot_epoch.winner_count as usize;
        let splitter_bal = ctx.accounts.splitter_vault.amount;

        // Verify all leaves, RFC-6962 Merkle proofs, on-chain PoH gates, duplicates, and PDAs
        // BEFORE mutating any state.
        let mut verified_wallets: Vec<Pubkey> = Vec::with_capacity(n);
        let mut verified_weights: Vec<u64> = Vec::with_capacity(n);
        let mut bumps: Vec<u8> = Vec::with_capacity(n);

        for (i, proof) in proofs.iter().enumerate() {
            let (wallet_pk, share_weight) = verify_snapshot_winner_proof(snapshot_epoch, proof)?;

            let user_info = &ctx.remaining_accounts[i * 2];
            let user_share_info = &ctx.remaining_accounts[i * 2 + 1];
            require_keys_eq!(
                user_info.key(),
                wallet_pk,
                PrizeSplitterError::SnapshotWinnerMismatch
            );
            require!(
                user_share_info.is_writable,
                PrizeSplitterError::AccountNotWritable
            );

            require!(
                !snapshot_epoch.winners[..existing_count].contains(&wallet_pk)
                    && !verified_wallets.contains(&wallet_pk),
                PrizeSplitterError::DuplicateShareholder
            );

            let (expected_pda, bump) = Pubkey::find_program_address(
                &[b"user_share", pool_key.as_ref(), wallet_pk.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                user_share_info.key(),
                expected_pda,
                PrizeSplitterError::InvalidUserSharePda
            );

            verified_wallets.push(wallet_pk);
            verified_weights.push(share_weight);
            bumps.push(bump);
        }

        // Step 1: Snapshot RPS once before mutating shares.
        let pool = &mut ctx.accounts.pool;
        save_rps(pool, splitter_bal)?;

        // Step 2: Load or create UserShareState PDAs & snapshot accruals BEFORE changing total_shares.
        let rent = Rent::get()?;
        let lamports_needed = rent.minimum_balance(UserShareState::LEN);
        let mut states: Vec<UserShareState> = Vec::with_capacity(n);

        for i in 0..n {
            let wallet_pk = verified_wallets[i];
            let user_share_info = &ctx.remaining_accounts[i * 2 + 1];
            let bump = bumps[i];

            if user_share_info.data_is_empty() {
                let signer_seeds: &[&[u8]] = &[
                    b"user_share",
                    pool_key.as_ref(),
                    wallet_pk.as_ref(),
                    &[bump],
                ];
                let existing_lamports = user_share_info.lamports();
                let transfer_lamports = lamports_needed.saturating_sub(existing_lamports);
                if existing_lamports == 0 {
                    system_program::create_account(
                        CpiContext::new_with_signer(
                            ctx.accounts.system_program.to_account_info(),
                            CreateAccount {
                                from: ctx.accounts.authority.to_account_info(),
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
                                    from: ctx.accounts.authority.to_account_info(),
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
                    user: wallet_pk,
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
                    state.initialized && state.pool == pool_key && state.user == wallet_pk,
                    PrizeSplitterError::InvalidUserSharePda
                );
                save_accrual(pool, splitter_bal, &mut state)?;
                states.push(state);
            }
        }

        // Step 3: Apply computed share weights, persist UserShareState, and append winners.
        for i in 0..n {
            apply_share_delta(pool, &mut states[i], verified_weights[i])?;
            let user_share_info = &ctx.remaining_accounts[i * 2 + 1];
            let mut data = user_share_info.try_borrow_mut_data()?;
            let mut dst: &mut [u8] = &mut data[..];
            states[i].try_serialize(&mut dst)?;
            snapshot_epoch.winners[existing_count + i] = verified_wallets[i];
        }

        snapshot_epoch.winner_count = (existing_count + n) as u8;
        Ok(())
    }

    /// Option 1: Authority-gated daily drip backed by the latest on-chain `ReputationSnapshotEpoch`.
    /// Requires `pool.owner` or `governance.keeper` signer (`validate_root_recorder_authority`),
    /// `snapshot_epoch` matching `snapshot_state.last_snapshot_epoch`, not yet dripped,
    /// at least one verified winner, and the previous snapshot epoch fully cleared.
    /// Marks `snapshot_epoch.dripped = true` and invokes `execute_drip_daily(...)` (23h cooldown).
    pub fn drip_daily_from_snapshot(
        ctx: Context<DripDailyFromSnapshot>,
        epoch_yyyymmdd: u32,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        validate_root_recorder_authority(
            &ctx.accounts.pool,
            &ctx.accounts.governance.to_account_info(),
            &ctx.accounts.authority.key(),
            &pool_key,
            ctx.program_id,
        )?;
        let prev_snapshot = if ctx.accounts.snapshot_epoch.prev_epoch_yyyymmdd != 0 {
            Some(load_required_prev_snapshot_epoch(
                &ctx.accounts.prev_snapshot_epoch.to_account_info(),
                &pool_key,
                ctx.accounts.snapshot_epoch.prev_epoch_yyyymmdd,
                ctx.program_id,
            )?)
        } else {
            None
        };

        validate_snapshot_drip_preconditions(
            &ctx.accounts.snapshot_state,
            &ctx.accounts.snapshot_epoch,
            prev_snapshot.as_deref(),
            epoch_yyyymmdd,
        )?;
        ctx.accounts.snapshot_epoch.dripped = true;

        execute_drip_daily(
            &mut ctx.accounts.pool,
            &ctx.accounts.reserve_authority,
            &ctx.accounts.reserve_vault,
            &mut ctx.accounts.splitter_vault,
            &ctx.accounts.token_program,
        )
    }

    /// Reclaims the ~0.008491 SOL rent-exempt deposit of an archived `ReputationSnapshotEpoch`
    /// PDA back to `rent_recipient` once the epoch is superseded (dripped or skipped/undripped),
    /// all its winners' shares have been cleared, it is neither the active epoch nor the latest
    /// epoch's predecessor, and the 7-day on-chain audit retention window
    /// (`MIN_REPUTATION_EPOCH_RETENTION_SECONDS`) has elapsed.
    pub fn close_reputation_snapshot_epoch(
        ctx: Context<CloseReputationSnapshotEpoch>,
        epoch_yyyymmdd: u32,
    ) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        let authority_key = ctx.accounts.authority.key();
        let rent_recipient_key = ctx.accounts.rent_recipient.key();
        validate_root_recorder_authority(
            &ctx.accounts.pool,
            &ctx.accounts.governance.to_account_info(),
            &authority_key,
            &pool_key,
            ctx.program_id,
        )?;

        let now_ts = Clock::get()?.unix_timestamp;
        validate_close_reputation_snapshot_epoch(
            &ctx.accounts.pool,
            &pool_key,
            &ctx.accounts.snapshot_state,
            &ctx.accounts.latest_snapshot_epoch,
            &ctx.accounts.snapshot_epoch,
            epoch_yyyymmdd,
            &authority_key,
            &rent_recipient_key,
            now_ts,
        )?;

        let lamports_reclaimed = ctx.accounts.snapshot_epoch.to_account_info().lamports();
        emit!(ReputationSnapshotEpochClosed {
            pool: pool_key,
            epoch_yyyymmdd,
            authority: authority_key,
            rent_recipient: rent_recipient_key,
            lamports_reclaimed,
            closed_at: now_ts,
        });
        Ok(())
    }

    /// Reclaims the rent-exempt SOL deposit of a `UserShareState` PDA once the user holds zero
    /// active shares and zero unclaimed USDC rewards (`available_allotment == 0` and
    /// `accrual == withdrawn`). Callable by `pool.owner` (any non-default recipient),
    /// `governance.keeper` (`rent_recipient == keeper || pool.owner`), or `user_share.user`
    /// (self-close returning rent strictly to `pool.owner` to prevent keeper rent-drain).
    /// `pool.total_users` was already decremented when `shares` hit 0.
    pub fn close_user_share_state(ctx: Context<CloseUserShareState>) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        let authority_key = ctx.accounts.authority.key();
        let rent_recipient_key = ctx.accounts.rent_recipient.key();
        let user_key = ctx.accounts.user.key();
        let splitter_bal = ctx.accounts.splitter_vault.amount;

        let governance = load_optional_pool_governance(
            &ctx.accounts.governance.to_account_info(),
            &pool_key,
            ctx.program_id,
        )?;

        validate_close_user_share_state(
            &ctx.accounts.pool,
            &pool_key,
            governance.as_ref(),
            &ctx.accounts.user_share,
            &user_key,
            splitter_bal,
            &authority_key,
            &rent_recipient_key,
        )?;

        let lamports_reclaimed = ctx.accounts.user_share.to_account_info().lamports();
        emit!(UserShareStateClosed {
            pool: pool_key,
            user: user_key,
            authority: authority_key,
            rent_recipient: rent_recipient_key,
            lamports_reclaimed,
        });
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
        // C-4: Never succeed with a no-op drip when nothing moved from reserve or unallocated_usdc.
        require!(pool.unallocated_usdc > 0, PrizeSplitterError::ZeroAmount);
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

pub(crate) fn assert_zk_config_not_enforced(zk_config: Option<&PoolZkConfig>) -> Result<()> {
    if let Some(cfg) = zk_config {
        require!(!cfg.zk_enforced, PrizeSplitterError::ZkAlreadyEnforced);
    }
    Ok(())
}

/// Verifies the canonical `zk_config` PDA for `pool_key` is either uninitialized (empty)
/// or has `zk_enforced == false`. Hard-reverts with `ZkAlreadyEnforced` once ZK is enforced.
pub(crate) fn assert_not_zk_enforced(
    zk_config_info: &AccountInfo,
    pool_key: &Pubkey,
    program_id: &Pubkey,
) -> Result<()> {
    let (expected_pda, _bump) =
        Pubkey::find_program_address(&[b"zk_config", pool_key.as_ref()], program_id);
    require_keys_eq!(
        zk_config_info.key(),
        expected_pda,
        PrizeSplitterError::InvalidZkConfig
    );
    if zk_config_info.data_is_empty() {
        return Ok(());
    }
    require_keys_eq!(
        *zk_config_info.owner,
        *program_id,
        PrizeSplitterError::InvalidZkConfig
    );
    let data = zk_config_info.try_borrow_data()?;
    let cfg = PoolZkConfig::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::InvalidZkConfig))?;
    require_keys_eq!(cfg.pool, *pool_key, PrizeSplitterError::InvalidZkConfig);
    assert_zk_config_not_enforced(Some(&cfg))
}

pub(crate) fn validate_zk_verifier_header(
    guest_image_id: &[u8; 32],
    control_root: &[u8; 32],
    bn254_control_id: &[u8; 32],
) -> Result<()> {
    require!(
        *guest_image_id != [0u8; 32]
            && *control_root != [0u8; 32]
            && *bn254_control_id != [0u8; 32],
        PrizeSplitterError::InvalidZkConfig
    );
    let mut id_bn = *bn254_control_id;
    id_bn.reverse();
    require!(id_bn < BN254_FR_MODULUS, PrizeSplitterError::InvalidZkConfig);
    Ok(())
}

pub(crate) fn validate_zk_verifier_params(
    guest_image_id: &[u8; 32],
    control_root: &[u8; 32],
    bn254_control_id: &[u8; 32],
    vk: &Groth16VerifyingKeyData,
) -> Result<()> {
    validate_zk_verifier_header(guest_image_id, control_root, bn254_control_id)?;
    validate_verifying_key(vk).map_err(|_| error!(PrizeSplitterError::InvalidZkConfig))?;
    Ok(())
}

pub(crate) fn activate_zk_enforcement(
    zk_config: &mut PoolZkConfig,
    enforced: bool,
) -> Result<()> {
    require!(enforced, PrizeSplitterError::ZkAlreadyEnforced);
    require!(!zk_config.zk_enforced, PrizeSplitterError::ZkAlreadyEnforced);
    require!(
        zk_config.guest_image_id != [0u8; 32]
            && zk_config.control_root != [0u8; 32]
            && zk_config.bn254_control_id != [0u8; 32]
            && zk_config.require_recorded_root,
        PrizeSplitterError::InvalidZkConfig
    );
    zk_config.zk_enforced = true;
    Ok(())
}

pub(crate) fn assert_snapshot_state_not_enforced(
    snapshot_state: Option<&PoolSnapshotState>,
) -> Result<()> {
    if let Some(state) = snapshot_state {
        require!(
            !state.snapshot_enforced,
            PrizeSplitterError::SnapshotEnforced
        );
    }
    Ok(())
}

/// C-V4-05: Verifies the canonical `snapshot_state` PDA for `pool_key` is either uninitialized
/// (empty) or has `snapshot_enforced == false`. Rejects manual `set_user_shares` /
/// `set_user_shares_batch` edits once `snapshot_enforced == true`.
pub(crate) fn assert_not_snapshot_enforced(
    snapshot_state_info: &AccountInfo,
    pool_key: &Pubkey,
    program_id: &Pubkey,
) -> Result<()> {
    let (expected_pda, _bump) =
        Pubkey::find_program_address(&[b"snapshot_state", pool_key.as_ref()], program_id);
    require_keys_eq!(
        snapshot_state_info.key(),
        expected_pda,
        PrizeSplitterError::Unauthorized
    );
    if snapshot_state_info.data_is_empty() {
        return Ok(());
    }
    require_keys_eq!(
        *snapshot_state_info.owner,
        *program_id,
        PrizeSplitterError::Unauthorized
    );
    let data = snapshot_state_info.try_borrow_data()?;
    let state = PoolSnapshotState::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::Unauthorized))?;
    require_keys_eq!(state.pool, *pool_key, PrizeSplitterError::Unauthorized);
    assert_snapshot_state_not_enforced(Some(&state))
}

pub(crate) fn validate_snapshot_settlement_authority(
    pool: &PrizePoolState,
    governance: Option<&PoolGovernance>,
    authority: &Pubkey,
    pool_key: &Pubkey,
) -> Result<()> {
    if *authority == pool.owner {
        return Ok(());
    }
    let gov = governance.ok_or_else(|| error!(PrizeSplitterError::Unauthorized))?;
    require_keys_eq!(gov.pool, *pool_key, PrizeSplitterError::Unauthorized);
    validate_keeper_signer(gov, authority)
}

pub(crate) fn load_optional_pool_governance(
    governance_info: &AccountInfo,
    pool_key: &Pubkey,
    program_id: &Pubkey,
) -> Result<Option<PoolGovernance>> {
    let (expected_gov, _bump) =
        Pubkey::find_program_address(&[b"pool_governance", pool_key.as_ref()], program_id);
    require_keys_eq!(
        governance_info.key(),
        expected_gov,
        PrizeSplitterError::Unauthorized
    );
    if governance_info.data_is_empty() {
        return Ok(None);
    }
    require_keys_eq!(
        *governance_info.owner,
        *program_id,
        PrizeSplitterError::Unauthorized
    );
    let data = governance_info.try_borrow_data()?;
    let gov = PoolGovernance::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::Unauthorized))?;
    require_keys_eq!(gov.pool, *pool_key, PrizeSplitterError::Unauthorized);
    Ok(Some(gov))
}

pub(crate) fn validate_root_recorder_authority(
    pool: &PrizePoolState,
    governance_info: &AccountInfo,
    authority: &Pubkey,
    pool_key: &Pubkey,
    program_id: &Pubkey,
) -> Result<()> {
    if *authority == pool.owner {
        return Ok(());
    }
    let (expected_gov, _bump) =
        Pubkey::find_program_address(&[b"pool_governance", pool_key.as_ref()], program_id);
    require_keys_eq!(
        governance_info.key(),
        expected_gov,
        PrizeSplitterError::Unauthorized
    );
    require!(
        !governance_info.data_is_empty() && *governance_info.owner == *program_id,
        PrizeSplitterError::Unauthorized
    );
    let data = governance_info.try_borrow_data()?;
    let gov = PoolGovernance::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::Unauthorized))?;
    validate_snapshot_settlement_authority(pool, Some(&gov), authority, pool_key)
}

pub(crate) fn validate_epoch_not_in_future(epoch_yyyymmdd: u32, now_ts: i64) -> Result<()> {
    require!(now_ts >= 0, PrizeSplitterError::InvalidEpoch);
    let epoch_unix_day =
        epoch_to_unix_day(epoch_yyyymmdd).map_err(|_| error!(PrizeSplitterError::InvalidEpoch))?;
    let current_utc_day = now_ts / 86_400;
    require!(
        epoch_unix_day <= current_utc_day,
        PrizeSplitterError::FutureEpochNotAllowed
    );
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
    validate_epoch_not_in_future(epoch_yyyymmdd, now_ts)?;
    require!(
        daily_vote_root != [0u8; 32],
        PrizeSplitterError::InvalidZkConfig
    );
    require!(
        epoch_yyyymmdd > zk_config.last_proven_epoch
            && epoch_yyyymmdd > zk_config.last_recorded_epoch,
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

pub(crate) fn write_proof_buffer_chunk(
    buf: &mut ProofBuffer,
    offset: u16,
    data: &[u8],
) -> Result<()> {
    require!(
        buf.journal.len() == JOURNAL_TOTAL_LEN,
        PrizeSplitterError::InvalidProofBufferChunk
    );
    require!(
        !data.is_empty() && data.len() <= MAX_JOURNAL_CHUNK_LEN,
        PrizeSplitterError::InvalidProofBufferChunk
    );
    require!(
        offset == buf.bytes_written,
        PrizeSplitterError::InvalidProofBufferChunk
    );
    let end = (offset as usize)
        .checked_add(data.len())
        .ok_or(PrizeSplitterError::MathOverflow)?;
    require!(
        end <= JOURNAL_TOTAL_LEN,
        PrizeSplitterError::InvalidProofBufferChunk
    );
    buf.journal[offset as usize..end].copy_from_slice(data);
    buf.bytes_written = end as u16;
    Ok(())
}

pub(crate) fn load_optional_epoch_registry(
    epoch_registry_info: &AccountInfo,
    pool_key: &Pubkey,
    epoch_yyyymmdd: u32,
    program_id: &Pubkey,
) -> Result<Option<EpochBatchRegistry>> {
    let (expected_pda, _bump) = Pubkey::find_program_address(
        &[
            b"epoch_registry",
            pool_key.as_ref(),
            &epoch_yyyymmdd.to_le_bytes(),
        ],
        program_id,
    );
    require_keys_eq!(
        epoch_registry_info.key(),
        expected_pda,
        PrizeSplitterError::DailyVoteRootMismatch
    );
    if epoch_registry_info.data_is_empty() {
        return Ok(None);
    }
    require_keys_eq!(
        *epoch_registry_info.owner,
        *program_id,
        PrizeSplitterError::DailyVoteRootMismatch
    );
    let data = epoch_registry_info.try_borrow_data()?;
    let reg = EpochBatchRegistry::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::DailyVoteRootMismatch))?;
    Ok(Some(reg))
}

pub(crate) fn load_required_prev_proven_epoch(
    prev_proven_info: &AccountInfo,
    pool_key: &Pubkey,
    prev_epoch_yyyymmdd: u32,
    program_id: &Pubkey,
) -> Result<ProvenEpoch> {
    let (expected_pda, _bump) = Pubkey::find_program_address(
        &[
            b"proven_epoch",
            pool_key.as_ref(),
            &prev_epoch_yyyymmdd.to_le_bytes(),
        ],
        program_id,
    );
    require_keys_eq!(
        prev_proven_info.key(),
        expected_pda,
        PrizeSplitterError::PreviousEpochNotCleared
    );
    require!(
        !prev_proven_info.data_is_empty() && *prev_proven_info.owner == *program_id,
        PrizeSplitterError::PreviousEpochNotCleared
    );
    let data = prev_proven_info.try_borrow_data()?;
    let prev = ProvenEpoch::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::PreviousEpochNotCleared))?;
    Ok(prev)
}

#[inline(never)]
pub(crate) fn validate_risc0_epoch_submission(
    pool: &PrizePoolState,
    pool_key: Pubkey,
    zk_config: &PoolZkConfig,
    epoch_yyyymmdd: u32,
    journal: &[u8],
    now_ts: i64,
    recorded_registry: Option<&EpochBatchRegistry>,
) -> Result<DecodedJournalOnChain> {
    require!(
        zk_config.guest_image_id != [0u8; 32]
            && zk_config.control_root != [0u8; 32]
            && zk_config.bn254_control_id != [0u8; 32],
        PrizeSplitterError::InvalidZkConfig
    );
    let decoded = decode_journal_strict(journal)
        .map_err(|_| error!(PrizeSplitterError::InvalidJournal))?;
    require!(
        decoded.epoch_yyyymmdd == epoch_yyyymmdd,
        PrizeSplitterError::InvalidEpoch
    );
    validate_epoch_not_in_future(decoded.epoch_yyyymmdd, now_ts)?;
    require!(
        decoded.pool_topic_hash == pool.topic_hash,
        PrizeSplitterError::PoolTopicHashMismatch
    );
    require!(
        decoded.epoch_yyyymmdd > zk_config.last_proven_epoch,
        PrizeSplitterError::StaleEpoch
    );
    if zk_config.require_recorded_root {
        let reg = recorded_registry
            .ok_or_else(|| error!(PrizeSplitterError::DailyVoteRootMismatch))?;
        require!(
            reg.pool == pool_key
                && reg.epoch_yyyymmdd == epoch_yyyymmdd
                && reg.daily_vote_root != [0u8; 32]
                && decoded.daily_vote_root == reg.daily_vote_root,
            PrizeSplitterError::DailyVoteRootMismatch
        );
    }
    Ok(decoded)
}

pub(crate) fn expected_full_mask(winner_count: u8) -> Result<u32> {
    require!(
        winner_count as usize <= MAX_TOP_WINNERS,
        PrizeSplitterError::InvalidChunkRange
    );
    if winner_count == 0 {
        return Ok(0);
    }
    Ok((1u32 << winner_count) - 1)
}

pub(crate) fn validate_zk_drip_preconditions(
    zk_config: &PoolZkConfig,
    proven_epoch: &ProvenEpoch,
    epoch_yyyymmdd: u32,
) -> Result<()> {
    require!(zk_config.zk_enforced, PrizeSplitterError::ZkNotEnforced);
    require!(
        zk_config.last_proven_epoch != 0
            && proven_epoch.epoch_yyyymmdd == epoch_yyyymmdd
            && proven_epoch.epoch_yyyymmdd == zk_config.last_proven_epoch,
        PrizeSplitterError::StaleEpoch
    );
    require!(
        proven_epoch.winner_count > 0,
        PrizeSplitterError::NoActiveShareholders
    );
    let full_mask = expected_full_mask(proven_epoch.winner_count)?;
    require!(
        proven_epoch.applied_mask == full_mask,
        PrizeSplitterError::ProvenEpochIncomplete
    );
    Ok(())
}

pub(crate) fn validate_proven_chunk_clear(
    zk_config: &PoolZkConfig,
    prev_proven: &ProvenEpoch,
    start_idx: u8,
    count: u8,
) -> Result<u32> {
    // Only past epochs strictly older than `last_proven_epoch` may be cleared;
    // prevents griefing the currently active epoch's winners.
    require!(
        prev_proven.epoch_yyyymmdd < zk_config.last_proven_epoch,
        PrizeSplitterError::CannotClearActiveEpoch
    );
    require!(count > 0, PrizeSplitterError::EmptyBatch);
    let end = (start_idx as usize)
        .checked_add(count as usize)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    require!(
        end <= prev_proven.winner_count as usize && end <= MAX_TOP_WINNERS,
        PrizeSplitterError::InvalidChunkRange
    );
    let mut mask: u32 = 0;
    for idx in (start_idx as usize)..end {
        let bit = 1u32 << idx;
        require!(
            (prev_proven.cleared_mask & bit) == 0,
            PrizeSplitterError::ChunkAlreadyCleared
        );
        mask |= bit;
    }
    Ok(mask)
}

pub(crate) fn validate_proven_chunk_application(
    zk_config: &PoolZkConfig,
    proven: &ProvenEpoch,
    prev_proven: Option<&ProvenEpoch>,
    start_idx: u8,
    count: u8,
) -> Result<u32> {
    require!(
        zk_config.last_proven_epoch != 0
            && proven.epoch_yyyymmdd == zk_config.last_proven_epoch,
        PrizeSplitterError::StaleEpoch
    );
    if proven.prev_epoch_yyyymmdd != 0 {
        let prev = prev_proven
            .ok_or_else(|| error!(PrizeSplitterError::PreviousEpochNotCleared))?;
        require!(
            prev.pool == proven.pool && prev.epoch_yyyymmdd == proven.prev_epoch_yyyymmdd,
            PrizeSplitterError::PreviousEpochNotCleared
        );
        let prev_full_mask = expected_full_mask(prev.winner_count)?;
        require!(
            prev.cleared_mask == prev_full_mask,
            PrizeSplitterError::PreviousEpochNotCleared
        );
    }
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

pub(crate) fn init_pool_snapshot_state_if_needed(
    state: &mut PoolSnapshotState,
    pool_key: Pubkey,
    bump: u8,
) -> Result<()> {
    if state.pool == Pubkey::default() {
        state.pool = pool_key;
        state.last_snapshot_epoch = 0;
        state.snapshot_enforced = false;
        state.weighting_mode = WEIGHTING_MODE_EQUAL;
        state.bump = bump;
    } else {
        require_keys_eq!(state.pool, pool_key, PrizeSplitterError::Unauthorized);
    }
    Ok(())
}

pub(crate) fn configure_pool_snapshot_mode(
    state: &mut PoolSnapshotState,
    pool_key: Pubkey,
    bump: u8,
    weighting_mode: u8,
    snapshot_enforced: bool,
) -> Result<()> {
    require!(
        weighting_mode <= WEIGHTING_MODE_REPUTATION,
        PrizeSplitterError::InvalidWeightingMode
    );
    init_pool_snapshot_state_if_needed(state, pool_key, bump)?;
    state.weighting_mode = weighting_mode;
    state.snapshot_enforced = snapshot_enforced;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn record_reputation_snapshot_state(
    snapshot_state: &mut PoolSnapshotState,
    snapshot_epoch: &mut ReputationSnapshotEpoch,
    pool_key: Pubkey,
    epoch_yyyymmdd: u32,
    reputation_root: [u8; 32],
    manifest_cid_hash: [u8; 32],
    leaf_count: u32,
    now_ts: i64,
    bump: u8,
) -> Result<()> {
    validate_epoch_not_in_future(epoch_yyyymmdd, now_ts)?;
    require!(
        epoch_yyyymmdd > snapshot_state.last_snapshot_epoch,
        PrizeSplitterError::StaleEpoch
    );
    require!(
        reputation_root != [0u8; 32],
        PrizeSplitterError::InvalidReputationRoot
    );
    require!(leaf_count > 0, PrizeSplitterError::InvalidLeafCount);

    let prev_epoch = snapshot_state.last_snapshot_epoch;
    snapshot_epoch.pool = pool_key;
    snapshot_epoch.epoch_yyyymmdd = epoch_yyyymmdd;
    snapshot_epoch.prev_epoch_yyyymmdd = prev_epoch;
    snapshot_epoch.reputation_root = reputation_root;
    snapshot_epoch.manifest_cid_hash = manifest_cid_hash;
    snapshot_epoch.leaf_count = leaf_count;
    snapshot_epoch.weighting_mode = snapshot_state.weighting_mode;
    snapshot_epoch.winner_count = 0;
    for slot in snapshot_epoch.winners.iter_mut() {
        *slot = Pubkey::default();
    }
    snapshot_epoch.cleared_mask = 0;
    snapshot_epoch.dripped = false;
    snapshot_epoch.recorded_at = now_ts;
    snapshot_epoch.bump = bump;

    snapshot_state.last_snapshot_epoch = epoch_yyyymmdd;
    Ok(())
}

#[inline(never)]
pub(crate) fn load_required_prev_snapshot_epoch(
    prev_snapshot_info: &AccountInfo,
    pool_key: &Pubkey,
    prev_epoch_yyyymmdd: u32,
    program_id: &Pubkey,
) -> Result<Box<ReputationSnapshotEpoch>> {
    let (expected_pda, _bump) = Pubkey::find_program_address(
        &[
            b"rep_snapshot",
            pool_key.as_ref(),
            &prev_epoch_yyyymmdd.to_le_bytes(),
        ],
        program_id,
    );
    require_keys_eq!(
        prev_snapshot_info.key(),
        expected_pda,
        PrizeSplitterError::PreviousEpochNotCleared
    );
    require!(
        !prev_snapshot_info.data_is_empty() && *prev_snapshot_info.owner == *program_id,
        PrizeSplitterError::PreviousEpochNotCleared
    );
    let data = prev_snapshot_info.try_borrow_data()?;
    let prev = ReputationSnapshotEpoch::try_deserialize(&mut &data[..])
        .map_err(|_| error!(PrizeSplitterError::PreviousEpochNotCleared))?;
    Ok(Box::new(prev))
}

pub(crate) fn validate_snapshot_chunk_clear(
    snapshot_state: &PoolSnapshotState,
    prev_snapshot: &ReputationSnapshotEpoch,
    start_idx: u8,
    count: u8,
) -> Result<u32> {
    // Only past snapshot epochs strictly older than `last_snapshot_epoch` may be cleared;
    // prevents griefing the currently active epoch's winners.
    require!(
        prev_snapshot.epoch_yyyymmdd < snapshot_state.last_snapshot_epoch,
        PrizeSplitterError::CannotClearActiveEpoch
    );
    require!(count > 0, PrizeSplitterError::EmptyBatch);
    let end = (start_idx as usize)
        .checked_add(count as usize)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    require!(
        end <= prev_snapshot.winner_count as usize && end <= MAX_TOP_WINNERS,
        PrizeSplitterError::InvalidChunkRange
    );
    let mut mask: u32 = 0;
    for idx in (start_idx as usize)..end {
        let bit = 1u32 << idx;
        require!(
            (prev_snapshot.cleared_mask & bit) == 0,
            PrizeSplitterError::ChunkAlreadyCleared
        );
        mask |= bit;
    }
    Ok(mask)
}

pub(crate) fn validate_prev_snapshot_fully_cleared(
    snapshot_epoch: &ReputationSnapshotEpoch,
    prev_snapshot: Option<&ReputationSnapshotEpoch>,
) -> Result<()> {
    if snapshot_epoch.prev_epoch_yyyymmdd != 0 {
        let prev = prev_snapshot
            .ok_or_else(|| error!(PrizeSplitterError::PreviousEpochNotCleared))?;
        require!(
            prev.pool == snapshot_epoch.pool
                && prev.epoch_yyyymmdd == snapshot_epoch.prev_epoch_yyyymmdd,
            PrizeSplitterError::PreviousEpochNotCleared
        );
        let prev_full_mask = expected_full_mask(prev.winner_count)?;
        require!(
            prev.cleared_mask == prev_full_mask,
            PrizeSplitterError::PreviousEpochNotCleared
        );
    }
    Ok(())
}

pub(crate) fn validate_snapshot_winners_chunk_preconditions(
    snapshot_state: &PoolSnapshotState,
    snapshot_epoch: &ReputationSnapshotEpoch,
    prev_snapshot: Option<&ReputationSnapshotEpoch>,
    epoch_yyyymmdd: u32,
    proof_count: usize,
    remaining_accounts_len: usize,
) -> Result<()> {
    require!(
        snapshot_state.last_snapshot_epoch != 0
            && snapshot_epoch.epoch_yyyymmdd == epoch_yyyymmdd
            && snapshot_epoch.epoch_yyyymmdd == snapshot_state.last_snapshot_epoch,
        PrizeSplitterError::StaleEpoch
    );
    require!(
        !snapshot_epoch.dripped,
        PrizeSplitterError::SnapshotAlreadyDripped
    );
    validate_prev_snapshot_fully_cleared(snapshot_epoch, prev_snapshot)?;
    require!(proof_count > 0, PrizeSplitterError::EmptyBatch);
    require!(
        remaining_accounts_len == proof_count * 2,
        PrizeSplitterError::InvalidBatchAccounts
    );
    let new_total = (snapshot_epoch.winner_count as usize)
        .checked_add(proof_count)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    require!(
        new_total <= MAX_TOP_SLOTS as usize,
        PrizeSplitterError::SnapshotWinnersFull
    );
    Ok(())
}

pub(crate) fn verify_snapshot_winner_proof(
    snapshot_epoch: &ReputationSnapshotEpoch,
    proof: &SnapshotWinnerProof,
) -> Result<(Pubkey, u64)> {
    let leaf = decode_reputation_leaf_v1(&proof.leaf_bytes)?;
    require!(
        leaf.epoch_yyyymmdd == snapshot_epoch.epoch_yyyymmdd,
        PrizeSplitterError::SnapshotEpochMismatch
    );
    require!(
        proof.leaf_index < snapshot_epoch.leaf_count,
        PrizeSplitterError::InvalidMerkleProof
    );
    let leaf_hash = reputation_leaf_hash(&proof.leaf_bytes);
    require!(
        verify_rfc6962_merkle_proof(
            leaf_hash,
            proof.leaf_index,
            snapshot_epoch.leaf_count,
            &proof.merkle_proof,
            snapshot_epoch.reputation_root,
        ),
        PrizeSplitterError::InvalidMerkleProof
    );
    require!(
        (leaf.flags & FLAG_POH_ELIGIBLE) != 0 && is_poh_eligible(leaf.comment_count, leaf.flags),
        PrizeSplitterError::PohVerificationRequired
    );
    let share_weight = compute_snapshot_share_weight(&leaf, snapshot_epoch.weighting_mode)?;
    Ok((Pubkey::new_from_array(leaf.wallet), share_weight))
}

pub(crate) fn validate_snapshot_drip_preconditions(
    snapshot_state: &PoolSnapshotState,
    snapshot_epoch: &ReputationSnapshotEpoch,
    prev_snapshot: Option<&ReputationSnapshotEpoch>,
    epoch_yyyymmdd: u32,
) -> Result<()> {
    require!(
        snapshot_state.last_snapshot_epoch != 0
            && snapshot_epoch.epoch_yyyymmdd == epoch_yyyymmdd
            && snapshot_epoch.epoch_yyyymmdd == snapshot_state.last_snapshot_epoch,
        PrizeSplitterError::StaleEpoch
    );
    require!(
        !snapshot_epoch.dripped,
        PrizeSplitterError::SnapshotAlreadyDripped
    );
    require!(
        snapshot_epoch.winner_count > 0,
        PrizeSplitterError::NoActiveShareholders
    );
    validate_prev_snapshot_fully_cleared(snapshot_epoch, prev_snapshot)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_close_reputation_snapshot_epoch(
    pool: &PrizePoolState,
    pool_key: &Pubkey,
    snapshot_state: &PoolSnapshotState,
    latest_snapshot_epoch: &ReputationSnapshotEpoch,
    snapshot_epoch: &ReputationSnapshotEpoch,
    epoch_yyyymmdd: u32,
    authority: &Pubkey,
    rent_recipient: &Pubkey,
    now_ts: i64,
) -> Result<()> {
    // Defense-in-depth recipient validation: never allow default pubkey, and keepers may only
    // reclaim rent back to themselves (for recycling) or to `pool.owner`.
    require!(
        *rent_recipient != Pubkey::default(),
        PrizeSplitterError::Unauthorized
    );
    if *authority != pool.owner {
        require!(
            *rent_recipient == *authority || *rent_recipient == pool.owner,
            PrizeSplitterError::Unauthorized
        );
    }

    require_keys_eq!(snapshot_state.pool, *pool_key, PrizeSplitterError::Unauthorized);
    require_keys_eq!(
        latest_snapshot_epoch.pool,
        *pool_key,
        PrizeSplitterError::Unauthorized
    );
    require_keys_eq!(snapshot_epoch.pool, *pool_key, PrizeSplitterError::Unauthorized);
    require!(
        snapshot_epoch.epoch_yyyymmdd == epoch_yyyymmdd,
        PrizeSplitterError::SnapshotEpochMismatch
    );
    require!(
        snapshot_state.last_snapshot_epoch != 0
            && latest_snapshot_epoch.epoch_yyyymmdd == snapshot_state.last_snapshot_epoch,
        PrizeSplitterError::StaleEpoch
    );

    // M-19: Undripped superseded epochs (e.g., 23h guard, empty reserve, or 0 winners) can never
    // drip once superseded (`StaleEpoch`), so strict predecessor + cleared_mask + 7-day retention
    // checks below guarantee safety without stranding rent on skipped epochs.

    // Must be strictly older than the active/latest epoch AND never the immediate predecessor
    // referenced by `latest_snapshot_epoch.prev_epoch_yyyymmdd`
    require!(
        snapshot_epoch.epoch_yyyymmdd < snapshot_state.last_snapshot_epoch
            && snapshot_epoch.epoch_yyyymmdd != latest_snapshot_epoch.prev_epoch_yyyymmdd,
        PrizeSplitterError::CannotCloseActiveEpoch
    );

    // Must have all winners' shares cleared (`clear_previous_snapshot_shares_chunk` finished)
    let full_mask = expected_full_mask(snapshot_epoch.winner_count)?;
    require!(
        snapshot_epoch.cleared_mask == full_mask,
        PrizeSplitterError::PreviousEpochNotCleared
    );

    // Enforce 7-day on-chain audit retention window before reclaiming rent
    let unlock_ts = snapshot_epoch
        .recorded_at
        .saturating_add(MIN_REPUTATION_EPOCH_RETENTION_SECONDS);
    require!(
        now_ts >= unlock_ts,
        PrizeSplitterError::SnapshotRetentionNotElapsed
    );

    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_close_user_share_state(
    pool: &PrizePoolState,
    pool_key: &Pubkey,
    governance: Option<&PoolGovernance>,
    user_share: &UserShareState,
    user_key: &Pubkey,
    splitter_bal: u64,
    authority: &Pubkey,
    rent_recipient: &Pubkey,
) -> Result<()> {
    require!(
        *rent_recipient != Pubkey::default(),
        PrizeSplitterError::Unauthorized
    );

    let is_owner = *authority == pool.owner;
    let is_keeper = !is_owner
        && governance
            .map(|gov| gov.pool == *pool_key && validate_keeper_signer(gov, authority).is_ok())
            .unwrap_or(false);
    let is_user = *authority == user_share.user;

    // H-21: Callable by pool.owner, governance.keeper, or user_share.user.
    // Rent is paid by pool.owner / governance.keeper when initializing UserShareState:
    // - `pool.owner` may direct rent to any non-default recipient.
    // - `governance.keeper` may reclaim rent only to itself (recycling) or `pool.owner`.
    // - `user_share.user` (when not owner/keeper) may self-close only with `rent_recipient == pool.owner`
    //   so users can NEVER pocket keeper-paid rent and farm SOL across epochs.
    require!(
        is_owner || is_keeper || is_user,
        PrizeSplitterError::Unauthorized
    );
    if is_owner {
        // Any non-default recipient is permitted for pool.owner.
    } else if is_keeper {
        require!(
            *rent_recipient == *authority || *rent_recipient == pool.owner,
            PrizeSplitterError::Unauthorized
        );
    } else {
        require!(
            *rent_recipient == pool.owner,
            PrizeSplitterError::Unauthorized
        );
    }

    require!(
        user_share.initialized,
        PrizeSplitterError::UninitializedUserShare
    );
    require_keys_eq!(user_share.pool, *pool_key, PrizeSplitterError::Unauthorized);
    require_keys_eq!(
        user_share.user,
        *user_key,
        PrizeSplitterError::InvalidUserSharePda
    );

    // Must hold zero active shares (pool.total_users was already decremented when shares hit 0)
    require!(user_share.shares == 0, PrizeSplitterError::NonZeroShares);

    // Must have zero unclaimed USDC rewards (never destroy even 1 micro-USDC of user rewards)
    let available = available_allotment(pool, splitter_bal, user_share)?;
    require!(
        available == 0 && user_share.accrual == user_share.withdrawn,
        PrizeSplitterError::UnclaimedRewardsRemaining
    );

    Ok(())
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
/// chunked share clearing & application via `clear_previous_epoch_shares_chunk` / `apply_proven_shares_chunk`.
#[account]
pub struct ProvenEpoch {
    pub pool: Pubkey,
    pub epoch_yyyymmdd: u32,
    pub prev_epoch_yyyymmdd: u32,
    pub daily_vote_root: [u8; 32],
    pub claim_digest: [u8; 32],
    pub winner_count: u8,
    pub winners: Vec<Pubkey>,
    pub applied_mask: u32,
    pub cleared_mask: u32,
    pub submitted_at: i64,
    pub bump: u8,
}

impl ProvenEpoch {
    pub const LEN: usize =
        8 + 32 + 4 + 4 + 32 + 32 + 1 + (4 + 32 * MAX_TOP_WINNERS) + 4 + 4 + 8 + 1;
}

/// Companion staging PDA
/// (`seeds = [b"proof_buffer", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes(), submitter.key().as_ref()]`)
/// allowing permissionless upload of the 1,989-byte dual-chain RISC Zero journal across <=800-byte
/// chunks (staying safely under Solana's 1,232-byte packet MTU) and closed on submission to refund rent.
#[account]
pub struct ProofBuffer {
    pub pool: Pubkey,
    pub submitter: Pubkey,
    pub epoch_yyyymmdd: u32,
    pub bytes_written: u16,
    pub journal: Vec<u8>,
    pub bump: u8,
}

impl ProofBuffer {
    pub const LEN: usize = 8 + 32 + 32 + 4 + 2 + (4 + JOURNAL_TOTAL_LEN) + 1;
}

/// Option 1 companion PDA (`seeds = [b"snapshot_state", pool.key().as_ref()]`) tracking the
/// latest on-chain reputation snapshot epoch, enforcement flag, and deterministic weighting mode
/// without altering any existing mainnet account layout.
#[account]
pub struct PoolSnapshotState {
    pub pool: Pubkey,
    pub last_snapshot_epoch: u32,
    pub snapshot_enforced: bool,
    pub weighting_mode: u8,
    pub bump: u8,
}

impl PoolSnapshotState {
    pub const LEN: usize = 8 + 32 + 4 + 1 + 1 + 1; // 47
}

/// Option 1 companion PDA (`seeds = [b"rep_snapshot", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()]`)
/// anchoring a daily RFC-6962 `reputation_root` and recording the verified Top-30 winners whose
/// shares were computed directly on-chain from canonical 77-byte reputation leaves.
#[account]
pub struct ReputationSnapshotEpoch {
    pub pool: Pubkey,
    pub epoch_yyyymmdd: u32,
    pub prev_epoch_yyyymmdd: u32,
    pub reputation_root: [u8; 32],
    pub manifest_cid_hash: [u8; 32],
    pub leaf_count: u32,
    pub weighting_mode: u8,
    pub winner_count: u8,
    pub winners: [Pubkey; 30],
    pub cleared_mask: u32,
    pub dripped: bool,
    pub recorded_at: i64,
    pub bump: u8,
}

impl ReputationSnapshotEpoch {
    pub const LEN: usize = 8 + 32 + 4 + 4 + 32 + 32 + 4 + 1 + 1 + (32 * 30) + 4 + 1 + 8 + 1; // 1092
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
    /// CHECK: canonical zk_config PDA verified by seed
    #[account(seeds = [b"zk_config", pool.key().as_ref()], bump)]
    pub zk_config: UncheckedAccount<'info>,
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
    /// CHECK: canonical snapshot_state PDA verified by seed (blocks manual edits when snapshot_enforced)
    #[account(seeds = [b"snapshot_state", pool.key().as_ref()], bump)]
    pub snapshot_state: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SetUserSharesBatch<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ PrizeSplitterError::Unauthorized)]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: canonical zk_config PDA verified by seed
    #[account(seeds = [b"zk_config", pool.key().as_ref()], bump)]
    pub zk_config: UncheckedAccount<'info>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
    /// CHECK: canonical snapshot_state PDA verified by seed (blocks manual edits when snapshot_enforced)
    #[account(seeds = [b"snapshot_state", pool.key().as_ref()], bump)]
    pub snapshot_state: UncheckedAccount<'info>,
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
#[instruction(epoch_yyyymmdd: u32)]
pub struct DripDailyZk<'info> {
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        seeds = [b"proven_epoch", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump = proven_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub proven_epoch: Box<Account<'info, ProvenEpoch>>,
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
    /// CHECK: canonical zk_config PDA verified by seed
    #[account(seeds = [b"zk_config", pool.key().as_ref()], bump)]
    pub zk_config: UncheckedAccount<'info>,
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
    /// CHECK: canonical zk_config PDA verified by seed
    #[account(seeds = [b"zk_config", pool.key().as_ref()], bump)]
    pub zk_config: UncheckedAccount<'info>,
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
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetZkVerifyingKey<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump,
        has_one = owner @ PrizeSplitterError::Unauthorized
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        init_if_needed,
        payer = owner,
        seeds = [b"zk_vk", pool.key().as_ref()],
        bump,
        space = PoolZkVerifyingKey::LEN
    )]
    pub zk_vk: Box<Account<'info, PoolZkVerifyingKey>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetZkEnforced<'info> {
    pub owner: Signer<'info>,
    #[account(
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
    #[account(
        seeds = [b"zk_vk", pool.key().as_ref()],
        bump = zk_vk.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_vk: Box<Account<'info, PoolZkVerifyingKey>>,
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
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    #[account(
        init,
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
pub struct InitProofBuffer<'info> {
    #[account(mut)]
    pub submitter: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        init,
        payer = submitter,
        seeds = [
            b"proof_buffer",
            pool.key().as_ref(),
            &epoch_yyyymmdd.to_le_bytes(),
            submitter.key().as_ref()
        ],
        bump,
        space = ProofBuffer::LEN
    )]
    pub proof_buffer: Box<Account<'info, ProofBuffer>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct WriteJournalChunk<'info> {
    pub submitter: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        seeds = [
            b"proof_buffer",
            pool.key().as_ref(),
            &epoch_yyyymmdd.to_le_bytes(),
            submitter.key().as_ref()
        ],
        bump = proof_buffer.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        has_one = submitter @ PrizeSplitterError::Unauthorized,
        constraint = proof_buffer.epoch_yyyymmdd == epoch_yyyymmdd @ PrizeSplitterError::InvalidEpoch
    )]
    pub proof_buffer: Box<Account<'info, ProofBuffer>>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct CloseProofBuffer<'info> {
    #[account(mut)]
    pub submitter: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        mut,
        close = submitter,
        seeds = [
            b"proof_buffer",
            pool.key().as_ref(),
            &epoch_yyyymmdd.to_le_bytes(),
            submitter.key().as_ref()
        ],
        bump = proof_buffer.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        has_one = submitter @ PrizeSplitterError::Unauthorized
    )]
    pub proof_buffer: Box<Account<'info, ProofBuffer>>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct SubmitRisc0EpochProof<'info> {
    /// Permissionless relayer / user paying rent for the ProvenEpoch PDA and reclaiming ProofBuffer rent.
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
    pub zk_vk: Box<Account<'info, PoolZkVerifyingKey>>,
    /// CHECK: canonical EpochBatchRegistry PDA verified by seed; required initialized when zk_config.require_recorded_root == true
    #[account(
        seeds = [b"epoch_registry", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump
    )]
    pub epoch_registry: UncheckedAccount<'info>,
    #[account(
        mut,
        close = submitter,
        seeds = [
            b"proof_buffer",
            pool.key().as_ref(),
            &epoch_yyyymmdd.to_le_bytes(),
            submitter.key().as_ref()
        ],
        bump = proof_buffer.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        has_one = submitter @ PrizeSplitterError::Unauthorized,
        constraint = proof_buffer.epoch_yyyymmdd == epoch_yyyymmdd @ PrizeSplitterError::InvalidEpoch
    )]
    pub proof_buffer: Box<Account<'info, ProofBuffer>>,
    #[account(
        init,
        payer = submitter,
        seeds = [b"proven_epoch", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump,
        space = ProvenEpoch::LEN
    )]
    pub proven_epoch: Box<Account<'info, ProvenEpoch>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(prev_epoch_yyyymmdd: u32)]
pub struct ClearPreviousEpochSharesChunk<'info> {
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        mut,
        seeds = [b"proven_epoch", pool.key().as_ref(), &prev_epoch_yyyymmdd.to_le_bytes()],
        bump = prev_proven_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub prev_proven_epoch: Box<Account<'info, ProvenEpoch>>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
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
        seeds = [b"zk_config", pool.key().as_ref()],
        bump = zk_config.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub zk_config: Account<'info, PoolZkConfig>,
    #[account(
        mut,
        seeds = [b"proven_epoch", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump = proven_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub proven_epoch: Box<Account<'info, ProvenEpoch>>,
    /// CHECK: canonical previous ProvenEpoch PDA verified in handler when proven_epoch.prev_epoch_yyyymmdd != 0
    pub prev_proven_epoch: UncheckedAccount<'info>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ConfigureSnapshotMode<'info> {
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
        seeds = [b"snapshot_state", pool.key().as_ref()],
        bump,
        space = PoolSnapshotState::LEN
    )]
    pub snapshot_state: Account<'info, PoolSnapshotState>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct RecordReputationSnapshot<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    #[account(
        init_if_needed,
        payer = authority,
        seeds = [b"snapshot_state", pool.key().as_ref()],
        bump,
        space = PoolSnapshotState::LEN
    )]
    pub snapshot_state: Account<'info, PoolSnapshotState>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    #[account(
        init,
        payer = authority,
        seeds = [b"rep_snapshot", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump,
        space = ReputationSnapshotEpoch::LEN
    )]
    pub snapshot_epoch: Box<Account<'info, ReputationSnapshotEpoch>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(prev_epoch_yyyymmdd: u32)]
pub struct ClearPreviousSnapshotSharesChunk<'info> {
    /// C-V4-05: Authorized `pool.owner` or `governance.keeper` signer.
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    #[account(
        seeds = [b"snapshot_state", pool.key().as_ref()],
        bump = snapshot_state.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub snapshot_state: Account<'info, PoolSnapshotState>,
    #[account(
        mut,
        seeds = [b"rep_snapshot", pool.key().as_ref(), &prev_epoch_yyyymmdd.to_le_bytes()],
        bump = prev_snapshot_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub prev_snapshot_epoch: Box<Account<'info, ReputationSnapshotEpoch>>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct ApplySnapshotWinnersChunk<'info> {
    /// C-V4-05: Authorized `pool.owner` or `governance.keeper` signer (also funds new UserShareState rent).
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    #[account(
        seeds = [b"snapshot_state", pool.key().as_ref()],
        bump = snapshot_state.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub snapshot_state: Account<'info, PoolSnapshotState>,
    #[account(
        mut,
        seeds = [b"rep_snapshot", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump = snapshot_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub snapshot_epoch: Box<Account<'info, ReputationSnapshotEpoch>>,
    /// CHECK: canonical previous ReputationSnapshotEpoch PDA verified in handler when snapshot_epoch.prev_epoch_yyyymmdd != 0
    pub prev_snapshot_epoch: UncheckedAccount<'info>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch_yyyymmdd: u32)]
pub struct DripDailyFromSnapshot<'info> {
    /// C-V4-05: Authorized `pool.owner` or `governance.keeper` signer.
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    #[account(
        seeds = [b"snapshot_state", pool.key().as_ref()],
        bump = snapshot_state.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub snapshot_state: Account<'info, PoolSnapshotState>,
    #[account(
        mut,
        seeds = [b"rep_snapshot", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump = snapshot_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub snapshot_epoch: Box<Account<'info, ReputationSnapshotEpoch>>,
    /// CHECK: canonical previous ReputationSnapshotEpoch PDA verified in handler when snapshot_epoch.prev_epoch_yyyymmdd != 0
    pub prev_snapshot_epoch: UncheckedAccount<'info>,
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
#[instruction(epoch_yyyymmdd: u32)]
pub struct CloseReputationSnapshotEpoch<'info> {
    /// Authorized `pool.owner` or `governance.keeper` signer (`validate_root_recorder_authority`).
    pub authority: Signer<'info>,
    /// System-owned account receiving the reclaimed ~0.008491 SOL rent deposit.
    /// Compatible with System-owned EOAs and Squads v4 Vault PDAs (L-8: non-System
    /// program-owned treasury PDAs are intentionally rejected by `SystemAccount`).
    #[account(mut)]
    pub rent_recipient: SystemAccount<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    #[account(
        seeds = [b"snapshot_state", pool.key().as_ref()],
        bump = snapshot_state.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized
    )]
    pub snapshot_state: Account<'info, PoolSnapshotState>,
    #[account(
        seeds = [
            b"rep_snapshot",
            pool.key().as_ref(),
            &snapshot_state.last_snapshot_epoch.to_le_bytes()
        ],
        bump = latest_snapshot_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        constraint = latest_snapshot_epoch.epoch_yyyymmdd == snapshot_state.last_snapshot_epoch @ PrizeSplitterError::StaleEpoch
    )]
    pub latest_snapshot_epoch: Box<Account<'info, ReputationSnapshotEpoch>>,
    #[account(
        mut,
        close = rent_recipient,
        seeds = [b"rep_snapshot", pool.key().as_ref(), &epoch_yyyymmdd.to_le_bytes()],
        bump = snapshot_epoch.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        constraint = snapshot_epoch.epoch_yyyymmdd == epoch_yyyymmdd @ PrizeSplitterError::SnapshotEpochMismatch
    )]
    pub snapshot_epoch: Box<Account<'info, ReputationSnapshotEpoch>>,
}

#[derive(Accounts)]
pub struct CloseUserShareState<'info> {
    /// Authorized `pool.owner`, `governance.keeper`, or `user_share.user` (self-close to `pool.owner`).
    pub authority: Signer<'info>,
    /// System-owned account receiving the reclaimed `UserShareState` rent deposit.
    /// Compatible with System-owned EOAs and Squads v4 Vault PDAs (L-8: non-System
    /// program-owned treasury PDAs are intentionally rejected by `SystemAccount`).
    #[account(mut)]
    pub rent_recipient: SystemAccount<'info>,
    #[account(
        seeds = [b"splitter", pool.topic_hash.as_ref()],
        bump = pool.bump
    )]
    pub pool: Account<'info, PrizePoolState>,
    /// CHECK: canonical PoolGovernance PDA verified by seed; optional when authority == pool.owner or user_share.user
    #[account(seeds = [b"pool_governance", pool.key().as_ref()], bump)]
    pub governance: UncheckedAccount<'info>,
    /// CHECK: User wallet pubkey verified against `user_share.user` and PDA seeds.
    pub user: UncheckedAccount<'info>,
    #[account(
        mut,
        close = rent_recipient,
        seeds = [b"user_share", pool.key().as_ref(), user.key().as_ref()],
        bump = user_share.bump,
        has_one = pool @ PrizeSplitterError::Unauthorized,
        has_one = user @ PrizeSplitterError::InvalidUserSharePda
    )]
    pub user_share: Account<'info, UserShareState>,
    #[account(
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = pool
    )]
    pub splitter_vault: Account<'info, TokenAccount>,
}

#[event]
pub struct ReputationSnapshotEpochClosed {
    pub pool: Pubkey,
    pub epoch_yyyymmdd: u32,
    pub authority: Pubkey,
    pub rent_recipient: Pubkey,
    pub lamports_reclaimed: u64,
    pub closed_at: i64,
}

#[event]
pub struct UserShareStateClosed {
    pub pool: Pubkey,
    pub user: Pubkey,
    pub authority: Pubkey,
    pub rent_recipient: Pubkey,
    pub lamports_reclaimed: u64,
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
    #[msg("ZK enforcement must be enabled to use permissionless ZK dripping")]
    ZkNotEnforced,
    #[msg("Epoch date is invalid or does not match journal")]
    InvalidEpoch,
    #[msg("Future epoch dates beyond the current UTC day are not allowed")]
    FutureEpochNotAllowed,
    #[msg("Epoch is older than or equal to the last proven or recorded epoch")]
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
    #[msg("One or more winner slots in this chunk were already cleared")]
    ChunkAlreadyCleared,
    #[msg("Cannot clear shares for the currently active proven epoch")]
    CannotClearActiveEpoch,
    #[msg("Previous proven epoch winners must be fully cleared before applying new winners")]
    PreviousEpochNotCleared,
    #[msg("ProvenEpoch winners have not all been applied yet")]
    ProvenEpochIncomplete,
    #[msg("ProofBuffer chunk is empty, exceeds 800-byte MTU limit, or is out of sequence")]
    InvalidProofBufferChunk,
    #[msg("ProofBuffer does not contain the complete 1,989-byte journal")]
    IncompleteProofBuffer,
    #[msg("Remaining account pubkey does not match proven winner slot")]
    ProvenWinnerMismatch,
    #[msg("Snapshot weighting mode must be 0 (equal) or 1 (reputation-weighted)")]
    InvalidWeightingMode,
    #[msg("Reputation snapshot Merkle root cannot be all zeros")]
    InvalidReputationRoot,
    #[msg("Reputation snapshot leaf_count must be greater than zero")]
    InvalidLeafCount,
    #[msg("Reputation snapshot leaf failed canonical 77-byte decoding or validation")]
    InvalidReputationLeaf,
    #[msg("RFC-6962 Merkle inclusion proof verification failed")]
    InvalidMerkleProof,
    #[msg("Reputation leaf epoch_yyyymmdd does not match snapshot epoch")]
    SnapshotEpochMismatch,
    #[msg("Winner with >= 100 comments must pass Proof-of-Humanity verification")]
    PohVerificationRequired,
    #[msg("Remaining account pubkey does not match reputation leaf wallet")]
    SnapshotWinnerMismatch,
    #[msg("Reputation snapshot epoch already reached maximum 30 winner slots")]
    SnapshotWinnersFull,
    #[msg("Reputation snapshot epoch has already been dripped")]
    SnapshotAlreadyDripped,
    #[msg("Snapshot settlement is enforced for this pool; manual share edits are disabled")]
    SnapshotEnforced,
    #[msg("Cannot close the active or immediate previous reputation snapshot epoch")]
    CannotCloseActiveEpoch,
    #[msg("Reputation snapshot epoch must be dripped before closing")]
    SnapshotNotDripped,
    #[msg("Reputation snapshot epoch 7-day retention window has not elapsed")]
    SnapshotRetentionNotElapsed,
    #[msg("Cannot close UserShareState while user still holds active shares")]
    NonZeroShares,
    #[msg("Cannot close UserShareState while unclaimed USDC rewards remain")]
    UnclaimedRewardsRemaining,
    #[msg("UserShareState account is not initialized")]
    UninitializedUserShare,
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
            bn254_control_id: [0x11u8; 32],
            last_proven_epoch: 20261220,
            last_recorded_epoch: 0,
            last_recorded_vote_root: [0u8; 32],
            bump: 252,
        }
    }

    fn sample_valid_vk() -> Groth16VerifyingKeyData {
        let mut g1 = [0u8; 64];
        g1[31] = 1;
        g1[63] = 2;
        let mut g2 = [0u8; 128];
        g2[31] = 1;
        Groth16VerifyingKeyData {
            alpha_g1: g1,
            beta_g2: g2,
            gamma_g2: g2,
            delta_g2: g2,
            ic: [g1; 6],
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
        let now_ts = 1_800_000_000_i64; // ~2027-01-15 UTC (> 2026-12-21)

        let mut reg = EpochBatchRegistry {
            pool: pool_key,
            epoch_yyyymmdd: 0,
            daily_vote_root: [0u8; 32],
            recorded_at: 0,
            bump: 251,
        };
        record_epoch_root_state(&mut cfg, &mut reg, pool_key, 20261221, vote_root, now_ts, 251)
            .expect("record root");

        // Valid journal passes validation and produces deterministic claim digest + 5 BN254 inputs
        let good_journal = build_sample_journal(20261221, pool.topic_hash, vote_root, &[w1, w2]);
        let decoded = validate_risc0_epoch_submission(
            &pool,
            pool_key,
            &cfg,
            20261221,
            &good_journal,
            now_ts,
            Some(&reg),
        )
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
            validate_risc0_epoch_submission(
                &pool,
                pool_key,
                &cfg,
                20261221,
                &wrong_topic,
                now_ts,
                Some(&reg),
            )
            .unwrap_err(),
            error!(PrizeSplitterError::PoolTopicHashMismatch)
        );

        // Stale epoch rejected
        let stale_epoch = build_sample_journal(20261220, pool.topic_hash, vote_root, &[w1]);
        assert_eq!(
            validate_risc0_epoch_submission(
                &pool,
                pool_key,
                &cfg,
                20261220,
                &stale_epoch,
                now_ts,
                Some(&reg),
            )
            .unwrap_err(),
            error!(PrizeSplitterError::StaleEpoch)
        );

        // Mismatched daily_vote_root rejected when require_recorded_root == true
        let wrong_root = build_sample_journal(20261221, pool.topic_hash, [0x77u8; 32], &[w1]);
        assert_eq!(
            validate_risc0_epoch_submission(
                &pool,
                pool_key,
                &cfg,
                20261221,
                &wrong_root,
                now_ts,
                Some(&reg),
            )
            .unwrap_err(),
            error!(PrizeSplitterError::DailyVoteRootMismatch)
        );

        // Missing EpochBatchRegistry when require_recorded_root == true rejected
        assert_eq!(
            validate_risc0_epoch_submission(
                &pool,
                pool_key,
                &cfg,
                20261221,
                &good_journal,
                now_ts,
                None,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::DailyVoteRootMismatch)
        );

        // Non-zero trailing garbage in unused winner slot rejected
        let mut dirty_journal = good_journal.clone();
        dirty_journal[crate::risc0_groth16::JOURNAL_TOTAL_LEN - 1] = 1;
        assert_eq!(
            validate_risc0_epoch_submission(
                &pool,
                pool_key,
                &cfg,
                20261221,
                &dirty_journal,
                now_ts,
                Some(&reg),
            )
            .unwrap_err(),
            error!(PrizeSplitterError::InvalidJournal)
        );
    }

    #[test]
    fn crit1_proof_buffer_chunking_under_solana_mtu() {
        let pool_key = Pubkey::new_unique();
        let submitter = Pubkey::new_unique();
        let w1 = Pubkey::new_unique();
        let full_journal = build_sample_journal(20261221, [7u8; 32], [0x42u8; 32], &[w1]);
        assert_eq!(full_journal.len(), JOURNAL_TOTAL_LEN);

        let mut buf = ProofBuffer {
            pool: pool_key,
            submitter,
            epoch_yyyymmdd: 20261221,
            bytes_written: 0,
            journal: vec![0u8; JOURNAL_TOTAL_LEN],
            bump: 249,
        };

        // Empty chunk or >800B chunk MUST fail
        assert_eq!(
            write_proof_buffer_chunk(&mut buf, 0, &[]).unwrap_err(),
            error!(PrizeSplitterError::InvalidProofBufferChunk)
        );
        assert_eq!(
            write_proof_buffer_chunk(&mut buf, 0, &vec![0u8; MAX_JOURNAL_CHUNK_LEN + 1]).unwrap_err(),
            error!(PrizeSplitterError::InvalidProofBufferChunk)
        );

        // Out-of-order offset MUST fail
        assert_eq!(
            write_proof_buffer_chunk(&mut buf, 10, &full_journal[0..100]).unwrap_err(),
            error!(PrizeSplitterError::InvalidProofBufferChunk)
        );

        // Upload 1,989-byte journal in 3 chunks (800 + 800 + 389 = 1,989)
        write_proof_buffer_chunk(&mut buf, 0, &full_journal[0..800]).expect("chunk 1");
        assert_eq!(buf.bytes_written, 800);
        write_proof_buffer_chunk(&mut buf, 800, &full_journal[800..1600]).expect("chunk 2");
        assert_eq!(buf.bytes_written, 1600);
        write_proof_buffer_chunk(&mut buf, 1600, &full_journal[1600..JOURNAL_TOTAL_LEN])
            .expect("chunk 3");
        assert_eq!(buf.bytes_written as usize, JOURNAL_TOTAL_LEN);
        assert_eq!(&buf.journal[..], &full_journal[..]);

        // Writing past JOURNAL_TOTAL_LEN MUST fail
        assert_eq!(
            write_proof_buffer_chunk(&mut buf, JOURNAL_TOTAL_LEN as u16, &[1u8]).unwrap_err(),
            error!(PrizeSplitterError::InvalidProofBufferChunk)
        );
    }

    #[test]
    fn crit3_crit6_zk_enforced_preserves_owner_blocks_admin_overrides_and_enables_zk_drip() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let pool = sample_pool(owner, 100);
        let mut cfg = sample_zk_config(pool_key);
        cfg.last_proven_epoch = 20261221;

        // Activating zk_enforced when require_recorded_root == false MUST fail
        cfg.require_recorded_root = false;
        assert_eq!(
            activate_zk_enforcement(&mut cfg, true).unwrap_err(),
            error!(PrizeSplitterError::InvalidZkConfig)
        );

        // Before enforcement, admin share & recovery guard passes
        cfg.require_recorded_root = true;
        assert!(assert_zk_config_not_enforced(None).is_ok());
        assert!(assert_zk_config_not_enforced(Some(&cfg)).is_ok());

        // Activating zk_enforced preserves pool.owner intact (multisig for keeper/daily_bps)
        activate_zk_enforcement(&mut cfg, true).expect("lock zk");
        assert!(cfg.zk_enforced);
        assert_eq!(pool.owner, owner);

        // Trying to disable or re-enable fails
        assert_eq!(
            activate_zk_enforcement(&mut cfg, false).unwrap_err(),
            error!(PrizeSplitterError::ZkAlreadyEnforced)
        );
        assert_eq!(
            activate_zk_enforcement(&mut cfg, true).unwrap_err(),
            error!(PrizeSplitterError::ZkAlreadyEnforced)
        );

        // Guard hard-reverts set_user_shares / set_user_shares_batch / admin_propose_pool_owner / execute_admin_owner_recovery
        assert_eq!(
            assert_zk_config_not_enforced(Some(&cfg)).unwrap_err(),
            error!(PrizeSplitterError::ZkAlreadyEnforced)
        );

        // Verify AccountInfo-level assert_not_zk_enforced allows empty PDA and blocks initialized enforced PDA
        let program_id = crate::id();
        let (zk_pda, bump) =
            Pubkey::find_program_address(&[b"zk_config", pool_key.as_ref()], &program_id);
        cfg.bump = bump;

        let mut empty_lamports = 0u64;
        let mut empty_data: Vec<u8> = vec![];
        let sys_id = system_program::ID;
        let empty_info = AccountInfo::new(
            &zk_pda,
            false,
            false,
            &mut empty_lamports,
            &mut empty_data,
            &sys_id,
            false,
            0,
        );
        assert!(assert_not_zk_enforced(&empty_info, &pool_key, &program_id).is_ok());

        let mut serialized = vec![0u8; PoolZkConfig::LEN];
        {
            let mut dst: &mut [u8] = &mut serialized[..];
            cfg.try_serialize(&mut dst).expect("serialize zk_config");
        }
        let mut lamports = 1_000_000u64;
        let enforced_info = AccountInfo::new(
            &zk_pda,
            false,
            false,
            &mut lamports,
            &mut serialized,
            &program_id,
            false,
            0,
        );
        assert_eq!(
            assert_not_zk_enforced(&enforced_info, &pool_key, &program_id).unwrap_err(),
            error!(PrizeSplitterError::ZkAlreadyEnforced)
        );

        // Permissionless drip_daily_zk requires zk_enforced, latest epoch, and full applied_mask
        let winners = vec![Pubkey::new_unique(), Pubkey::new_unique()];
        let mut proven = ProvenEpoch {
            pool: pool_key,
            epoch_yyyymmdd: 20261221,
            prev_epoch_yyyymmdd: 0,
            daily_vote_root: [0x42u8; 32],
            claim_digest: [0x11u8; 32],
            winner_count: 2,
            winners,
            applied_mask: 0b01, // incomplete
            cleared_mask: 0,
            submitted_at: 1_800_000_000,
            bump: 250,
        };
        assert_eq!(
            validate_zk_drip_preconditions(&cfg, &proven, 20261221).unwrap_err(),
            error!(PrizeSplitterError::ProvenEpochIncomplete)
        );
        proven.applied_mask = 0b11;
        assert!(validate_zk_drip_preconditions(&cfg, &proven, 20261221).is_ok());
        // Stale epoch rejected
        assert_eq!(
            validate_zk_drip_preconditions(&cfg, &proven, 20261220).unwrap_err(),
            error!(PrizeSplitterError::StaleEpoch)
        );
        // Non-enforced pool rejected
        cfg.zk_enforced = false;
        assert_eq!(
            validate_zk_drip_preconditions(&cfg, &proven, 20261221).unwrap_err(),
            error!(PrizeSplitterError::ZkNotEnforced)
        );
    }

    #[test]
    fn crit4_zombie_winner_clearing_preserves_accrual_and_gates_new_epoch() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let mut pool = sample_pool(owner, 100);
        let mut cfg = sample_zk_config(pool_key);
        cfg.last_proven_epoch = 20261221;

        let winners1: Vec<Pubkey> = (0..4).map(|_| Pubkey::new_unique()).collect();
        let mut proven1 = ProvenEpoch {
            pool: pool_key,
            epoch_yyyymmdd: 20261221,
            prev_epoch_yyyymmdd: 0,
            daily_vote_root: [0x41u8; 32],
            claim_digest: [0x11u8; 32],
            winner_count: 4,
            winners: winners1.clone(),
            applied_mask: 0,
            cleared_mask: 0,
            submitted_at: 1_800_000_000,
            bump: 250,
        };

        // Epoch 1 applies in 2 chunks (prev_epoch_yyyymmdd == 0 -> no prev epoch required)
        let m1 = validate_proven_chunk_application(&cfg, &proven1, None, 0, 2).expect("chunk 1");
        proven1.applied_mask |= m1;
        assert_eq!(
            validate_proven_chunk_application(&cfg, &proven1, None, 1, 2).unwrap_err(),
            error!(PrizeSplitterError::ChunkAlreadyApplied)
        );
        let m2 = validate_proven_chunk_application(&cfg, &proven1, None, 2, 2).expect("chunk 2");
        proven1.applied_mask |= m2;
        assert_eq!(proven1.applied_mask, expected_full_mask(4).unwrap());

        // Cannot clear currently active epoch 20261221 (prevents griefing today's winners)
        assert_eq!(
            validate_proven_chunk_clear(&cfg, &proven1, 0, 2).unwrap_err(),
            error!(PrizeSplitterError::CannotClearActiveEpoch)
        );

        // Simulate Epoch 1 winners earning 4,000,000 micro-USDC ($4 total = $1 each)
        let mut user_states: Vec<UserShareState> = (0..4)
            .map(|i| UserShareState {
                initialized: true,
                pool: pool_key,
                user: winners1[i],
                shares: 0,
                accrual: 0,
                withdrawn: 0,
                rps_at_last_change: pool.last_recorded_rps,
                bump: 240 - i as u8,
            })
            .collect();
        for st in &mut user_states {
            apply_share_delta(&mut pool, st, 1).unwrap();
        }
        assert_eq!(pool.total_users, 4);
        assert_eq!(pool.total_shares, 4);
        save_rps(&mut pool, 4_000_000).unwrap();

        // Advance to Epoch 2 (20261222) referencing prev_epoch_yyyymmdd = 20261221
        cfg.last_proven_epoch = 20261222;
        let winners2 = vec![Pubkey::new_unique(), Pubkey::new_unique()];
        let proven2 = ProvenEpoch {
            pool: pool_key,
            epoch_yyyymmdd: 20261222,
            prev_epoch_yyyymmdd: 20261221,
            daily_vote_root: [0x42u8; 32],
            claim_digest: [0x22u8; 32],
            winner_count: 2,
            winners: winners2,
            applied_mask: 0,
            cleared_mask: 0,
            submitted_at: 1_800_086_400,
            bump: 249,
        };

        // Applying stale Epoch 1 chunks is now blocked
        assert_eq!(
            validate_proven_chunk_application(&cfg, &proven1, None, 0, 1).unwrap_err(),
            error!(PrizeSplitterError::StaleEpoch)
        );

        // Applying Epoch 2 BEFORE Epoch 1 is fully cleared MUST fail
        assert_eq!(
            validate_proven_chunk_application(&cfg, &proven2, Some(&proven1), 0, 2).unwrap_err(),
            error!(PrizeSplitterError::PreviousEpochNotCleared)
        );

        // Clear Epoch 1 in 2 chunks -> saves accrual ($1 each) and zeros shares!
        let c1 = validate_proven_chunk_clear(&cfg, &proven1, 0, 2).expect("clear chunk 1");
        save_rps(&mut pool, 4_000_000).unwrap();
        for st in &mut user_states[0..2] {
            save_accrual(&pool, 4_000_000, st).unwrap();
            apply_share_delta(&mut pool, st, 0).unwrap();
        }
        proven1.cleared_mask |= c1;
        // Partially cleared still blocks Epoch 2
        assert_eq!(
            validate_proven_chunk_application(&cfg, &proven2, Some(&proven1), 0, 2).unwrap_err(),
            error!(PrizeSplitterError::PreviousEpochNotCleared)
        );
        // Re-clearing overlapping chunk fails
        assert_eq!(
            validate_proven_chunk_clear(&cfg, &proven1, 1, 2).unwrap_err(),
            error!(PrizeSplitterError::ChunkAlreadyCleared)
        );

        let c2 = validate_proven_chunk_clear(&cfg, &proven1, 2, 2).expect("clear chunk 2");
        for st in &mut user_states[2..4] {
            save_accrual(&pool, 4_000_000, st).unwrap();
            apply_share_delta(&mut pool, st, 0).unwrap();
        }
        proven1.cleared_mask |= c2;

        // Zero zombie shares left, while every Epoch 1 winner retains their full 1,000,000 micro-USDC!
        assert_eq!(pool.total_users, 0);
        assert_eq!(pool.total_shares, 0);
        for st in &user_states {
            assert_eq!(st.shares, 0);
            assert_eq!(available_allotment(&pool, 4_000_000, st).unwrap(), 1_000_000);
        }

        // Now Epoch 2 application succeeds!
        let apply2 = validate_proven_chunk_application(&cfg, &proven2, Some(&proven1), 0, 2)
            .expect("apply epoch 2 after epoch 1 cleared");
        assert_eq!(apply2, 0b11);
    }

    #[test]
    fn crit7_high9_future_epoch_rejected_and_epoch_registry_survives_next_epoch_recording() {
        let owner = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let pool = sample_pool(owner, 100);
        let mut cfg = sample_zk_config(pool_key);
        let w1 = Pubkey::new_unique();
        let now_2026_12_22 = 20_809_i64 * 86_400 + 3_600; // 2026-12-22 01:00 UTC

        // Future epoch (2026-12-23 or 2100-12-31) MUST fail in both record_epoch_root_state and submit
        let mut reg_future = EpochBatchRegistry {
            pool: pool_key,
            epoch_yyyymmdd: 0,
            daily_vote_root: [0u8; 32],
            recorded_at: 0,
            bump: 251,
        };
        assert_eq!(
            record_epoch_root_state(
                &mut cfg,
                &mut reg_future,
                pool_key,
                20261223,
                [0x11u8; 32],
                now_2026_12_22,
                251,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::FutureEpochNotAllowed)
        );
        let future_journal = build_sample_journal(21001231, pool.topic_hash, [0x11u8; 32], &[w1]);
        assert_eq!(
            validate_risc0_epoch_submission(
                &pool,
                pool_key,
                &cfg,
                21001231,
                &future_journal,
                now_2026_12_22,
                None,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::FutureEpochNotAllowed)
        );

        // Record epoch T (20261221) then epoch T+1 (20261222) while epoch T's proof is in flight
        let root_t = [0xA1u8; 32];
        let root_t1 = [0xA2u8; 32];
        let mut reg_t = EpochBatchRegistry {
            pool: pool_key,
            epoch_yyyymmdd: 0,
            daily_vote_root: [0u8; 32],
            recorded_at: 0,
            bump: 251,
        };
        record_epoch_root_state(&mut cfg, &mut reg_t, pool_key, 20261221, root_t, now_2026_12_22, 251)
            .expect("record T");

        // Re-recording same or older epoch fails with StaleEpoch
        assert_eq!(
            record_epoch_root_state(&mut cfg, &mut reg_t, pool_key, 20261221, root_t1, now_2026_12_22, 251)
                .unwrap_err(),
            error!(PrizeSplitterError::StaleEpoch)
        );

        let mut reg_t1 = EpochBatchRegistry {
            pool: pool_key,
            epoch_yyyymmdd: 0,
            daily_vote_root: [0u8; 32],
            recorded_at: 0,
            bump: 250,
        };
        record_epoch_root_state(&mut cfg, &mut reg_t1, pool_key, 20261222, root_t1, now_2026_12_22, 250)
            .expect("record T+1");
        assert_eq!(cfg.last_recorded_epoch, 20261222);

        // Epoch T proof STILL validates cleanly against its immutable `reg_t` PDA!
        let journal_t = build_sample_journal(20261221, pool.topic_hash, root_t, &[w1]);
        let decoded_t = validate_risc0_epoch_submission(
            &pool,
            pool_key,
            &cfg,
            20261221,
            &journal_t,
            now_2026_12_22,
            Some(&reg_t),
        )
        .expect("epoch T proof not stranded by T+1 root recording");
        assert_eq!(decoded_t.daily_vote_root, root_t);
    }

    #[test]
    fn high10_configure_zk_verifier_rejects_zero_vk_and_invalid_bn254_control_id() {
        let valid_vk = sample_valid_vk();
        assert!(validate_zk_verifier_params(
            &[0xAAu8; 32],
            &[0xBBu8; 32],
            &[0x11u8; 32],
            &valid_vk
        )
        .is_ok());

        // Zero bn254_control_id rejected
        assert_eq!(
            validate_zk_verifier_params(&[0xAAu8; 32], &[0xBBu8; 32], &[0u8; 32], &valid_vk)
                .unwrap_err(),
            error!(PrizeSplitterError::InvalidZkConfig)
        );

        // Reversed bn254_control_id >= BN254_FR_MODULUS rejected
        let mut oversized = BN254_FR_MODULUS;
        oversized.reverse();
        assert_eq!(
            validate_zk_verifier_params(&[0xAAu8; 32], &[0xBBu8; 32], &oversized, &valid_vk)
                .unwrap_err(),
            error!(PrizeSplitterError::InvalidZkConfig)
        );

        // Zero VK alpha_g1 / ic[0] rejected
        let mut zero_alpha = valid_vk;
        zero_alpha.alpha_g1 = [0u8; 64];
        assert_eq!(
            validate_zk_verifier_params(&[0xAAu8; 32], &[0xBBu8; 32], &[0x11u8; 32], &zero_alpha)
                .unwrap_err(),
            error!(PrizeSplitterError::InvalidZkConfig)
        );
    }

    fn build_snapshot_merkle(leaf_hashes: &[[u8; 32]]) -> ([u8; 32], Vec<Vec<[u8; 32]>>) {
        let mut layers: Vec<Vec<[u8; 32]>> = vec![leaf_hashes.to_vec()];
        while layers.last().unwrap().len() > 1 {
            let prev = layers.last().unwrap();
            let mut next = Vec::with_capacity((prev.len() + 1) / 2);
            let mut i = 0;
            while i < prev.len() {
                let left = &prev[i];
                let right = if i + 1 < prev.len() {
                    &prev[i + 1]
                } else {
                    &prev[i]
                };
                next.push(crate::reputation_snapshot::rfc6962_node_hash(left, right));
                i += 2;
            }
            layers.push(next);
        }
        (layers.last().unwrap()[0], layers)
    }

    fn extract_snapshot_proof(layers: &[Vec<[u8; 32]>], leaf_index: usize) -> Vec<[u8; 32]> {
        let mut proof = Vec::new();
        let mut idx = leaf_index;
        for layer in &layers[..layers.len() - 1] {
            let sibling_idx = if idx % 2 == 0 { idx + 1 } else { idx - 1 };
            let sibling = if sibling_idx < layer.len() {
                layer[sibling_idx]
            } else {
                layer[idx]
            };
            proof.push(sibling);
            idx /= 2;
        }
        proof
    }

    fn empty_snapshot_epoch() -> ReputationSnapshotEpoch {
        ReputationSnapshotEpoch {
            pool: Pubkey::default(),
            epoch_yyyymmdd: 0,
            prev_epoch_yyyymmdd: 0,
            reputation_root: [0u8; 32],
            manifest_cid_hash: [0u8; 32],
            leaf_count: 0,
            weighting_mode: 0,
            winner_count: 0,
            winners: [Pubkey::default(); 30],
            cleared_mask: 0,
            dripped: false,
            recorded_at: 0,
            bump: 0,
        }
    }

    #[test]
    fn option1_snapshot_account_sizes_and_borsh_serialization_match_exact_spec() {
        assert_eq!(PoolSnapshotState::LEN, 47);
        assert_eq!(ReputationSnapshotEpoch::LEN, 1092);

        let state = PoolSnapshotState {
            pool: Pubkey::new_unique(),
            last_snapshot_epoch: 20261226,
            snapshot_enforced: true,
            weighting_mode: WEIGHTING_MODE_REPUTATION,
            bump: 251,
        };
        let mut state_buf = vec![0u8; PoolSnapshotState::LEN];
        {
            let mut dst: &mut [u8] = &mut state_buf[..];
            state.try_serialize(&mut dst).expect("serialize PoolSnapshotState");
            assert_eq!(dst.len(), 0);
        }
        let decoded_state =
            PoolSnapshotState::try_deserialize(&mut &state_buf[..]).expect("deserialize state");
        assert_eq!(decoded_state.pool, state.pool);
        assert_eq!(decoded_state.last_snapshot_epoch, 20261226);
        assert!(decoded_state.snapshot_enforced);
        assert_eq!(decoded_state.weighting_mode, WEIGHTING_MODE_REPUTATION);

        let mut ep = empty_snapshot_epoch();
        ep.pool = state.pool;
        ep.epoch_yyyymmdd = 20261226;
        ep.reputation_root = [0xAAu8; 32];
        ep.manifest_cid_hash = [0xBBu8; 32];
        ep.leaf_count = 42;
        ep.weighting_mode = WEIGHTING_MODE_REPUTATION;
        ep.winner_count = 1;
        ep.winners[0] = Pubkey::new_unique();
        ep.bump = 250;
        let mut ep_buf = vec![0u8; ReputationSnapshotEpoch::LEN];
        {
            let mut dst: &mut [u8] = &mut ep_buf[..];
            ep.try_serialize(&mut dst)
                .expect("serialize ReputationSnapshotEpoch");
            assert_eq!(dst.len(), 0);
        }
        let decoded_ep = ReputationSnapshotEpoch::try_deserialize(&mut &ep_buf[..])
            .expect("deserialize snapshot epoch");
        assert_eq!(decoded_ep.epoch_yyyymmdd, 20261226);
        assert_eq!(decoded_ep.winners[0], ep.winners[0]);
    }

    #[test]
    fn option1_snapshot_lifecycle_poh_gate_clearing_and_drip_preconditions() {
        use crate::reputation_snapshot::{
            encode_reputation_leaf_v1, DecodedReputationLeafV1, FLAG_HUMANITY_VERIFIED,
            REPUTATION_LEAF_V1_VERSION,
        };

        let pool_key = Pubkey::new_unique();
        let mut state = PoolSnapshotState {
            pool: Pubkey::default(),
            last_snapshot_epoch: 0,
            snapshot_enforced: false,
            weighting_mode: 0,
            bump: 0,
        };

        // Reject invalid weighting mode (> 1)
        assert_eq!(
            configure_pool_snapshot_mode(&mut state, pool_key, 250, 2, true).unwrap_err(),
            error!(PrizeSplitterError::InvalidWeightingMode)
        );

        // Configure mode 1 (reputation-weighted) & enforced
        configure_pool_snapshot_mode(&mut state, pool_key, 250, WEIGHTING_MODE_REPUTATION, true)
            .expect("configure mode 1");
        assert_eq!(state.pool, pool_key);
        assert_eq!(state.weighting_mode, WEIGHTING_MODE_REPUTATION);
        assert!(state.snapshot_enforced);

        let now_2026_12_26 = 20_813_i64 * 86_400 + 3_600; // 2026-12-26 01:00 UTC

        // Build 3 leaves:
        // 0: < 100 comments, PoH eligible, karma=500, rep=$10 -> weight = 1 + 50 + 10 = 61
        // 1: >= 100 comments, Humanity verified -> PoH eligible, karma=100, rep=$0 -> weight = 1 + 10 = 11
        // 2: >= 100 comments, NOT verified -> FLAG_POH_ELIGIBLE = 0 (must fail on-chain PoH gate!)
        let w0 = Pubkey::new_unique();
        let w1 = Pubkey::new_unique();
        let w2 = Pubkey::new_unique();

        let leaf0_bytes = encode_reputation_leaf_v1(&DecodedReputationLeafV1 {
            version: REPUTATION_LEAF_V1_VERSION,
            epoch_yyyymmdd: 20261225,
            wallet: w0.to_bytes(),
            karma: 500,
            reputation_micro_usdc: 10_000_000,
            comment_count: 42,
            upvotes_received: 20,
            downvotes_received: 1,
            streak_days: 5,
            flags: FLAG_POH_ELIGIBLE,
        });
        let leaf1_bytes = encode_reputation_leaf_v1(&DecodedReputationLeafV1 {
            version: REPUTATION_LEAF_V1_VERSION,
            epoch_yyyymmdd: 20261225,
            wallet: w1.to_bytes(),
            karma: 100,
            reputation_micro_usdc: 0,
            comment_count: 250,
            upvotes_received: 100,
            downvotes_received: 2,
            streak_days: 12,
            flags: FLAG_HUMANITY_VERIFIED | FLAG_POH_ELIGIBLE,
        });
        let leaf2_bytes = encode_reputation_leaf_v1(&DecodedReputationLeafV1 {
            version: REPUTATION_LEAF_V1_VERSION,
            epoch_yyyymmdd: 20261225,
            wallet: w2.to_bytes(),
            karma: 9_000,
            reputation_micro_usdc: 50_000_000,
            comment_count: 100,
            upvotes_received: 300,
            downvotes_received: 0,
            streak_days: 20,
            flags: 0, // unverified at >= 100 comments
        });

        let hashes = [
            reputation_leaf_hash(&leaf0_bytes),
            reputation_leaf_hash(&leaf1_bytes),
            reputation_leaf_hash(&leaf2_bytes),
        ];
        let (root1, layers1) = build_snapshot_merkle(&hashes);

        let mut ep1 = empty_snapshot_epoch();
        // Reject future epoch, zero root, zero leaf_count
        assert_eq!(
            record_reputation_snapshot_state(
                &mut state,
                &mut ep1,
                pool_key,
                20261227,
                root1,
                [0x11u8; 32],
                3,
                now_2026_12_26,
                249
            )
            .unwrap_err(),
            error!(PrizeSplitterError::FutureEpochNotAllowed)
        );
        assert_eq!(
            record_reputation_snapshot_state(
                &mut state,
                &mut ep1,
                pool_key,
                20261225,
                [0u8; 32],
                [0x11u8; 32],
                3,
                now_2026_12_26,
                249
            )
            .unwrap_err(),
            error!(PrizeSplitterError::InvalidReputationRoot)
        );
        assert_eq!(
            record_reputation_snapshot_state(
                &mut state,
                &mut ep1,
                pool_key,
                20261225,
                root1,
                [0x11u8; 32],
                0,
                now_2026_12_26,
                249
            )
            .unwrap_err(),
            error!(PrizeSplitterError::InvalidLeafCount)
        );

        // Record epoch 1 (20261225)
        record_reputation_snapshot_state(
            &mut state,
            &mut ep1,
            pool_key,
            20261225,
            root1,
            [0x11u8; 32],
            3,
            now_2026_12_26,
            249,
        )
        .expect("record ep1");
        assert_eq!(state.last_snapshot_epoch, 20261225);
        assert_eq!(ep1.prev_epoch_yyyymmdd, 0);
        assert_eq!(ep1.weighting_mode, WEIGHTING_MODE_REPUTATION);

        // Verify valid PoH-eligible leaves 0 and 1
        let p0 = SnapshotWinnerProof {
            leaf_bytes: leaf0_bytes,
            leaf_index: 0,
            merkle_proof: extract_snapshot_proof(&layers1, 0),
        };
        let p1 = SnapshotWinnerProof {
            leaf_bytes: leaf1_bytes,
            leaf_index: 1,
            merkle_proof: extract_snapshot_proof(&layers1, 1),
        };
        let p2 = SnapshotWinnerProof {
            leaf_bytes: leaf2_bytes,
            leaf_index: 2,
            merkle_proof: extract_snapshot_proof(&layers1, 2),
        };

        assert_eq!(verify_snapshot_winner_proof(&ep1, &p0).unwrap(), (w0, 61));
        assert_eq!(verify_snapshot_winner_proof(&ep1, &p1).unwrap(), (w1, 11));

        // Leaf 2 (>= 100 comments, unverified) MUST fail on-chain PoH gate!
        assert_eq!(
            verify_snapshot_winner_proof(&ep1, &p2).unwrap_err(),
            error!(PrizeSplitterError::PohVerificationRequired)
        );

        // Trailing-duplicate leaf_index == leaf_count (3) MUST fail even with duplicated proof!
        let forged_dup_idx = SnapshotWinnerProof {
            leaf_bytes: leaf2_bytes,
            leaf_index: 3,
            merkle_proof: extract_snapshot_proof(&layers1, 2),
        };
        assert_eq!(
            verify_snapshot_winner_proof(&ep1, &forged_dup_idx).unwrap_err(),
            error!(PrizeSplitterError::InvalidMerkleProof)
        );

        // Cannot drip with 0 winners applied
        assert_eq!(
            validate_snapshot_drip_preconditions(&state, &ep1, None, 20261225).unwrap_err(),
            error!(PrizeSplitterError::NoActiveShareholders)
        );

        // Apply winners 0 & 1 and mark dripped
        validate_snapshot_winners_chunk_preconditions(&state, &ep1, None, 20261225, 2, 4)
            .expect("apply chunk");
        ep1.winners[0] = w0;
        ep1.winners[1] = w1;
        ep1.winner_count = 2;

        validate_snapshot_drip_preconditions(&state, &ep1, None, 20261225).expect("can drip ep1");
        ep1.dripped = true;

        // Re-dripping or adding more winners after drip MUST fail
        assert_eq!(
            validate_snapshot_drip_preconditions(&state, &ep1, None, 20261225).unwrap_err(),
            error!(PrizeSplitterError::SnapshotAlreadyDripped)
        );
        assert_eq!(
            validate_snapshot_winners_chunk_preconditions(&state, &ep1, None, 20261225, 1, 2)
                .unwrap_err(),
            error!(PrizeSplitterError::SnapshotAlreadyDripped)
        );

        // Cannot clear active epoch 20261225
        assert_eq!(
            validate_snapshot_chunk_clear(&state, &ep1, 0, 2).unwrap_err(),
            error!(PrizeSplitterError::CannotClearActiveEpoch)
        );

        // Record epoch 2 (20261226) -> chains prev_epoch_yyyymmdd = 20261225
        let mut ep2 = empty_snapshot_epoch();
        record_reputation_snapshot_state(
            &mut state,
            &mut ep2,
            pool_key,
            20261226,
            [0xCDu8; 32],
            [0x22u8; 32],
            1,
            now_2026_12_26,
            248,
        )
        .expect("record ep2");
        assert_eq!(ep2.prev_epoch_yyyymmdd, 20261225);

        // Applying ep2 before ep1 is cleared MUST fail
        assert_eq!(
            validate_snapshot_winners_chunk_preconditions(&state, &ep2, Some(&ep1), 20261226, 1, 2)
                .unwrap_err(),
            error!(PrizeSplitterError::PreviousEpochNotCleared)
        );

        // Clear ep1 winners -> now ep2 preconditions succeed!
        let clear_mask = validate_snapshot_chunk_clear(&state, &ep1, 0, 2).expect("clear ep1");
        ep1.cleared_mask |= clear_mask;
        assert_eq!(ep1.cleared_mask, 0b11);
        validate_snapshot_winners_chunk_preconditions(&state, &ep2, Some(&ep1), 20261226, 1, 2)
            .expect("ep2 unlocked after ep1 cleared");
    }

    #[test]
    fn c_v4_05_snapshot_settlement_authority_and_snapshot_enforced_gate() {
        // Confirm mainnet Program ID and all deployed PDA layouts remain byte-for-byte unchanged
        assert_eq!(
            crate::ID,
            pubkey!("DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB")
        );
        assert_eq!(ProtocolConfig::LEN, 8 + 32 + 32 + 32 + 1);
        assert_eq!(
            PrizePoolState::LEN,
            8 + 32 + 32 + 32 + 32 + 2 + 8 + 8 + 16 + 16 + 16 + 16 + 16 + 16 + 8 + 1 + 1
        );
        assert_eq!(UserShareState::LEN, 8 + 1 + 32 + 32 + 8 + 16 + 16 + 16 + 1);

        let owner = Pubkey::new_unique();
        let keeper = Pubkey::new_unique();
        let attacker = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let other_pool = Pubkey::new_unique();
        let pool = sample_pool(owner, 100);

        let gov = PoolGovernance {
            pool: pool_key,
            keeper,
            pending_daily_bps: 0,
            daily_bps_eta: 0,
            recovery_proposed_owner: Pubkey::default(),
            recovery_eta: 0,
            bump: 254,
        };

        // Pool owner succeeds with or without governance PDA
        assert!(validate_snapshot_settlement_authority(&pool, None, &owner, &pool_key).is_ok());
        assert!(validate_snapshot_settlement_authority(&pool, Some(&gov), &owner, &pool_key).is_ok());

        // Configured keeper succeeds when governance PDA belongs to this pool
        assert!(validate_snapshot_settlement_authority(&pool, Some(&gov), &keeper, &pool_key).is_ok());

        // Attacker / unprivileged relayer MUST be rejected (blocks C-V4-05 front-running!)
        assert_eq!(
            validate_snapshot_settlement_authority(&pool, None, &attacker, &pool_key).unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            validate_snapshot_settlement_authority(&pool, Some(&gov), &attacker, &pool_key)
                .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // Keeper from a different pool MUST be rejected
        assert_eq!(
            validate_snapshot_settlement_authority(&pool, Some(&gov), &keeper, &other_pool)
                .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // Default/unset keeper MUST be rejected
        let unset_gov = PoolGovernance {
            keeper: Pubkey::default(),
            ..gov
        };
        assert_eq!(
            validate_snapshot_settlement_authority(
                &pool,
                Some(&unset_gov),
                &Pubkey::default(),
                &pool_key
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // C-V4-05: snapshot_enforced gate for set_user_shares / set_user_shares_batch
        assert!(assert_snapshot_state_not_enforced(None).is_ok());
        let mut snap_state = PoolSnapshotState {
            pool: pool_key,
            last_snapshot_epoch: 20261226,
            snapshot_enforced: false,
            weighting_mode: WEIGHTING_MODE_EQUAL,
            bump: 252,
        };
        assert!(assert_snapshot_state_not_enforced(Some(&snap_state)).is_ok());

        snap_state.snapshot_enforced = true;
        assert_eq!(
            assert_snapshot_state_not_enforced(Some(&snap_state)).unwrap_err(),
            error!(PrizeSplitterError::SnapshotEnforced)
        );
    }

    #[test]
    fn rent_reclamation_close_reputation_snapshot_epoch_invariants() {
        assert_eq!(
            crate::ID,
            pubkey!("DtrDjzhjvxR3kRj5b9ss8xZ5YGSJxvzUBuQ7ffQBRJhB")
        );
        assert_eq!(MIN_REPUTATION_EPOCH_RETENTION_SECONDS, 7 * 86_400);
        assert_eq!(PoolSnapshotState::LEN, 47);
        assert_eq!(ReputationSnapshotEpoch::LEN, 1092);

        let owner = Pubkey::new_unique();
        let keeper = Pubkey::new_unique();
        let treasury = Pubkey::new_unique();
        let attacker = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let other_pool = Pubkey::new_unique();
        let pool = sample_pool(owner, 100);
        let gov = PoolGovernance {
            pool: pool_key,
            keeper,
            pending_daily_bps: 0,
            daily_bps_eta: 0,
            recovery_proposed_owner: Pubkey::default(),
            recovery_eta: 0,
            bump: 254,
        };

        let mut snap_state = PoolSnapshotState {
            pool: pool_key,
            last_snapshot_epoch: 0,
            snapshot_enforced: true,
            weighting_mode: WEIGHTING_MODE_EQUAL,
            bump: 252,
        };

        let day1_ts = 20_800_i64 * 86_400; // 2026-12-13 00:00 UTC
        let day2_ts = day1_ts + 86_400;
        let day9_ts = day1_ts + 8 * 86_400;

        // Record epoch 1 (20261213), apply 2 winners, drip, then advance through epoch 2 & epoch 3
        let mut ep1 = empty_snapshot_epoch();
        record_reputation_snapshot_state(
            &mut snap_state,
            &mut ep1,
            pool_key,
            20261213,
            [0x11u8; 32],
            [0xAAu8; 32],
            10,
            day1_ts,
            250,
        )
        .expect("record ep1");
        ep1.winner_count = 2;
        ep1.winners[0] = Pubkey::new_unique();
        ep1.winners[1] = Pubkey::new_unique();
        ep1.dripped = true;

        let mut ep2 = empty_snapshot_epoch();
        record_reputation_snapshot_state(
            &mut snap_state,
            &mut ep2,
            pool_key,
            20261214,
            [0x22u8; 32],
            [0xBBu8; 32],
            10,
            day2_ts,
            249,
        )
        .expect("record ep2");
        assert_eq!(ep2.prev_epoch_yyyymmdd, 20261213);

        // Clear ep1 winners so ep2 can apply & drip
        let ep1_clear = validate_snapshot_chunk_clear(&snap_state, &ep1, 0, 2).expect("clear ep1");
        ep1.cleared_mask |= ep1_clear;
        ep2.winner_count = 1;
        ep2.winners[0] = Pubkey::new_unique();
        ep2.dripped = true;

        // While ep2 is latest, closing ep1 MUST fail because ep1 == ep2.prev_epoch_yyyymmdd
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep2,
                &ep1,
                20261213,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::CannotCloseActiveEpoch)
        );

        // Record epoch 3 (20261221): now latest=ep3, latest.prev=ep2, and ep1 is strictly older
        let mut ep3 = empty_snapshot_epoch();
        record_reputation_snapshot_state(
            &mut snap_state,
            &mut ep3,
            pool_key,
            20261221,
            [0x33u8; 32],
            [0xCCu8; 32],
            10,
            day9_ts,
            248,
        )
        .expect("record ep3");
        assert_eq!(snap_state.last_snapshot_epoch, 20261221);
        assert_eq!(ep3.prev_epoch_yyyymmdd, 20261214);

        // 1. Authority gate rejects unauthorized attacker
        assert_eq!(
            validate_snapshot_settlement_authority(&pool, Some(&gov), &attacker, &pool_key)
                .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // 2. Reject closing active/latest epoch (ep3)
        ep3.dripped = true;
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep3,
                20261221,
                &owner,
                &owner,
                day9_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::CannotCloseActiveEpoch)
        );
        ep3.dripped = false;

        // 3. Reject closing immediate previous epoch (ep2 == ep3.prev_epoch_yyyymmdd)
        let ep2_clear = validate_snapshot_chunk_clear(&snap_state, &ep2, 0, 1).expect("clear ep2");
        ep2.cleared_mask |= ep2_clear;
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep2,
                20261214,
                &owner,
                &owner,
                day2_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::CannotCloseActiveEpoch)
        );

        // 4. M-19: Superseded undripped epoch (e.g., skipped due to 23h guard / empty reserve / 0 winners)
        //    MUST be closable once all winners are cleared and 7-day retention has elapsed, while
        //    active or immediate-predecessor undripped epochs MUST STILL be rejected!
        ep1.dripped = false;
        assert!(validate_close_reputation_snapshot_epoch(
            &pool,
            &pool_key,
            &snap_state,
            &ep3,
            &ep1,
            20261213,
            &owner,
            &owner,
            day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
        )
        .is_ok());
        // Undripped ep1 BEFORE 7-day retention still fails with SnapshotRetentionNotElapsed
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS - 1,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::SnapshotRetentionNotElapsed)
        );
        // Undripped ep1 with uncleared winners still fails with PreviousEpochNotCleared
        let saved_mask_undripped = ep1.cleared_mask;
        ep1.cleared_mask = 0b01;
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::PreviousEpochNotCleared)
        );
        ep1.cleared_mask = saved_mask_undripped;
        ep1.dripped = true;

        // 5. Reject closing an epoch whose winners are not fully cleared
        let saved_cleared_mask = ep1.cleared_mask;
        ep1.cleared_mask = 0b01; // missing bit 1
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::PreviousEpochNotCleared)
        );
        ep1.cleared_mask = saved_cleared_mask;

        // 6. Reject closing before 7-day retention window elapses (exact -1s boundary)
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS - 1,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::SnapshotRetentionNotElapsed)
        );

        // 7. Reject mismatched epoch_yyyymmdd or pool
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261212,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::SnapshotEpochMismatch)
        );
        ep1.pool = other_pool;
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &owner,
                &owner,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        ep1.pool = pool_key;

        // 8. Reject keeper diverting rent to arbitrary third party or default pubkey
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &keeper,
                &attacker,
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            validate_close_reputation_snapshot_epoch(
                &pool,
                &pool_key,
                &snap_state,
                &ep3,
                &ep1,
                20261213,
                &owner,
                &Pubkey::default(),
                day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // 9. Happy paths at exact 7-day boundary:
        //    - keeper reclaims to itself (rent recycling)
        //    - keeper sweeps to pool.owner
        //    - pool.owner reclaims to itself or custom treasury
        assert!(validate_snapshot_settlement_authority(&pool, Some(&gov), &keeper, &pool_key).is_ok());
        assert!(validate_close_reputation_snapshot_epoch(
            &pool,
            &pool_key,
            &snap_state,
            &ep3,
            &ep1,
            20261213,
            &keeper,
            &keeper,
            day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
        )
        .is_ok());
        assert!(validate_close_reputation_snapshot_epoch(
            &pool,
            &pool_key,
            &snap_state,
            &ep3,
            &ep1,
            20261213,
            &keeper,
            &owner,
            day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
        )
        .is_ok());
        assert!(validate_close_reputation_snapshot_epoch(
            &pool,
            &pool_key,
            &snap_state,
            &ep3,
            &ep1,
            20261213,
            &owner,
            &treasury,
            day1_ts + MIN_REPUTATION_EPOCH_RETENTION_SECONDS,
        )
        .is_ok());

        // 10. Closed historical epoch 20261213 can NEVER be replayed/re-recorded (monotonicity guard)
        let mut replay_ep = empty_snapshot_epoch();
        assert_eq!(
            record_reputation_snapshot_state(
                &mut snap_state,
                &mut replay_ep,
                pool_key,
                20261213,
                [0x44u8; 32],
                [0xDDu8; 32],
                5,
                day9_ts,
                250,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::StaleEpoch)
        );
    }

    #[test]
    fn rent_reclamation_close_user_share_state_invariants_and_reentry_safety() {
        assert_eq!(UserShareState::LEN, 130);

        let owner = Pubkey::new_unique();
        let keeper = Pubkey::new_unique();
        let treasury = Pubkey::new_unique();
        let user = Pubkey::new_unique();
        let other_user = Pubkey::new_unique();
        let attacker = Pubkey::new_unique();
        let pool_key = Pubkey::new_unique();
        let other_pool = Pubkey::new_unique();

        let mut pool = sample_pool(owner, 100);
        let mut gov = sample_governance(pool_key);
        gov.keeper = keeper;
        let mut splitter_bal: u64 = 0;

        let mut user_share = UserShareState {
            initialized: true,
            pool: pool_key,
            user,
            shares: 0,
            accrual: 0,
            withdrawn: 0,
            rps_at_last_change: 0,
            bump: 253,
        };

        // Assign 10 shares -> pool.total_users becomes 1, drip 5_000_000 micro-USDC ($5)
        apply_share_delta(&mut pool, &mut user_share, 10).expect("set 10 shares");
        assert_eq!(pool.total_users, 1);
        assert_eq!(pool.total_shares, 10);
        splitter_bal += 5_000_000;
        save_rps(&mut pool, splitter_bal).expect("save_rps");

        // 1. Reject closing while user holds active shares (even before accrual saved)
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::NonZeroShares)
        );

        // Save accrual & zero shares (as clear_previous_snapshot_shares_chunk / set_user_shares does)
        save_accrual(&pool, splitter_bal, &mut user_share).expect("save_accrual");
        apply_share_delta(&mut pool, &mut user_share, 0).expect("clear shares");
        assert_eq!(pool.total_users, 0);
        assert_eq!(pool.total_shares, 0);
        assert_eq!(user_share.shares, 0);
        assert_eq!(user_share.accrual, 5_000_000);
        assert_eq!(
            available_allotment(&pool, splitter_bal, &user_share).unwrap(),
            5_000_000
        );

        // 2. Reject closing while ANY unclaimed USDC remains (full 5_000_000)
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::UnclaimedRewardsRemaining)
        );

        // 3. Partial withdrawal leaving 1 micro-USDC MUST STILL reject closing!
        user_share.withdrawn = 4_999_999;
        pool.total_withdrawn = 4_999_999;
        splitter_bal -= 4_999_999;
        assert_eq!(
            available_allotment(&pool, splitter_bal, &user_share).unwrap(),
            1
        );
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &owner,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::UnclaimedRewardsRemaining)
        );

        // 4. Withdraw final 1 micro-USDC -> available == 0 and accrual == withdrawn
        user_share.withdrawn = 5_000_000;
        pool.total_withdrawn = 5_000_000;
        splitter_bal -= 1;
        assert_eq!(
            available_allotment(&pool, splitter_bal, &user_share).unwrap(),
            0
        );

        // 5. Reject unauthorized caller (attacker) and keeper with wrong pool governance
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &attacker,
                &attacker,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        let mut wrong_pool_gov = sample_governance(other_pool);
        wrong_pool_gov.keeper = keeper;
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&wrong_pool_gov),
                &user_share,
                &user,
                splitter_bal,
                &keeper,
                &keeper,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                None,
                &user_share,
                &user,
                splitter_bal,
                &keeper,
                &keeper,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // 6. H-21: User MUST NEVER pocket keeper-paid rent (self-close to user or attacker rejected!)
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &user,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &attacker,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        // Keeper MUST NOT divert rent to arbitrary third party or user
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &keeper,
                &attacker,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &keeper,
                &user,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        // Default pubkey recipient MUST always be rejected
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &owner,
                &Pubkey::default(),
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );

        // 7. Reject uninitialized account, wrong pool, wrong user, or corrupted withdrawn > accrual
        user_share.initialized = false;
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::UninitializedUserShare)
        );
        user_share.initialized = true;

        user_share.pool = other_pool;
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::Unauthorized)
        );
        user_share.pool = pool_key;

        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &other_user,
                splitter_bal,
                &user,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::InvalidUserSharePda)
        );

        let saved_withdrawn = user_share.withdrawn;
        user_share.withdrawn = user_share.accrual + 1;
        assert_eq!(
            validate_close_user_share_state(
                &pool,
                &pool_key,
                Some(&gov),
                &user_share,
                &user,
                splitter_bal,
                &user,
                &owner,
            )
            .unwrap_err(),
            error!(PrizeSplitterError::UnclaimedRewardsRemaining)
        );
        user_share.withdrawn = saved_withdrawn;

        // 8. Happy paths:
        //    - User self-closes returning rent strictly to pool.owner
        //    - Keeper reclaims rent to keeper (recycling) or pool.owner
        //    - Pool owner prunes zeroed dust account to owner, treasury, or user
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            None,
            &user_share,
            &user,
            splitter_bal,
            &user,
            &owner,
        )
        .is_ok());
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            Some(&gov),
            &user_share,
            &user,
            splitter_bal,
            &keeper,
            &keeper,
        )
        .is_ok());
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            Some(&gov),
            &user_share,
            &user,
            splitter_bal,
            &keeper,
            &owner,
        )
        .is_ok());
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            None,
            &user_share,
            &user,
            splitter_bal,
            &owner,
            &owner,
        )
        .is_ok());
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            None,
            &user_share,
            &user,
            splitter_bal,
            &owner,
            &treasury,
        )
        .is_ok());
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            None,
            &user_share,
            &user,
            splitter_bal,
            &owner,
            &user,
        )
        .is_ok());

        // Edge case: if keeper is ALSO the user, keeper privileges still allow reclaiming to keeper
        let keeper_as_user_share = UserShareState {
            initialized: true,
            pool: pool_key,
            user: keeper,
            shares: 0,
            accrual: 0,
            withdrawn: 0,
            rps_at_last_change: pool.last_recorded_rps,
            bump: 252,
        };
        assert!(validate_close_user_share_state(
            &pool,
            &pool_key,
            Some(&gov),
            &keeper_as_user_share,
            &keeper,
            splitter_bal,
            &keeper,
            &keeper,
        )
        .is_ok());

        // 9. Re-entry safety: after closing and later re-initializing UserShareState at
        //    `pool.last_recorded_rps`, user captures 0 historical rewards and earns fair future drips.
        let mut recreated = UserShareState {
            initialized: true,
            pool: pool_key,
            user,
            shares: 0,
            accrual: 0,
            withdrawn: 0,
            rps_at_last_change: pool.last_recorded_rps,
            bump: 253,
        };
        apply_share_delta(&mut pool, &mut recreated, 5).expect("re-enter with 5 shares");
        assert_eq!(pool.total_users, 1);
        assert_eq!(
            available_allotment(&pool, splitter_bal, &recreated).unwrap(),
            0
        );
        // Next drip of 2_000_000 micro-USDC goes cleanly to the recreated state
        splitter_bal += 2_000_000;
        save_rps(&mut pool, splitter_bal).expect("save_rps 2");
        assert_eq!(
            available_allotment(&pool, splitter_bal, &recreated).unwrap(),
            2_000_000
        );
    }
}
