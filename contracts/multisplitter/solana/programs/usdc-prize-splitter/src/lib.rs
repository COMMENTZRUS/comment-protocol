use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, CreateAccount};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

// Replace with your own program ID via `anchor keys sync` before deploying to mainnet.
declare_id!("11111111111111111111111111111111");

#[cfg(feature = "mainnet-deploy")]
compile_error!(
    "SC-14 guard: Replace placeholder declare_id! via `anchor keys sync` and remove this guard before mainnet deployment."
);

/// Fixed-point precision for reward-per-share accounting (1e18) — avoids f64 rounding drift.
pub const RPS_SCALE: u128 = 1_000_000_000_000_000_000;
pub const BPS_DENOMINATOR: u64 = 10_000;
pub const MAX_DAILY_BPS: u16 = 2_000;
pub const MAX_TOP_SLOTS: u64 = 30;
pub const MIN_DRIP_INTERVAL_SECS: i64 = 23 * 60 * 60; // 23h guard for daily cron jitter

#[program]
pub mod usdc_prize_splitter {
    use super::*;

    /// SC-01: One-time global protocol configuration storing the authorized pool-creation admin
    /// and canonical USDC mint. Must be initialized immediately after program deployment.
    pub fn initialize_config(ctx: Context<InitializeConfig>) -> Result<()> {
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
        require!(new_admin != Pubkey::default(), PrizeSplitterError::InvalidOwner);
        ctx.accounts.config.pending_admin = new_admin;
        Ok(())
    }

    /// SC-01 / SC-13: Step 2 of two-step ProtocolConfig admin transfer.
    pub fn accept_config_admin(ctx: Context<AcceptConfigAdmin>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        require!(
            config.pending_admin != Pubkey::default(),
            PrizeSplitterError::Unauthorized
        );
        config.admin = ctx.accounts.pending_admin.key();
        config.pending_admin = Pubkey::default();
        Ok(())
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
        let clock = Clock::get()?;
        let pool = &mut ctx.accounts.pool;
        if pool.last_drip_ts != 0 {
            require!(
                clock.unix_timestamp >= pool.last_drip_ts + MIN_DRIP_INTERVAL_SECS,
                PrizeSplitterError::TooSoonToDrip
            );
        }
        require!(
            pool.total_shares > 0 && pool.total_users > 0,
            PrizeSplitterError::NoActiveShareholders
        );

        let reserve_bal = ctx.accounts.reserve_vault.amount;
        let full_daily = ((reserve_bal as u128)
            .checked_mul(pool.daily_bps as u128)
            .ok_or(PrizeSplitterError::MathOverflow)?
            / (BPS_DENOMINATOR as u128)) as u64;
        // If fewer than 30 commenters are active, scale pro-rata (multiply before divide — SC-16)
        // and leave unused slots in the reserve vault.
        let active_slots = pool.total_users.min(MAX_TOP_SLOTS);
        let drip_amount = if active_slots >= MAX_TOP_SLOTS {
            full_daily
        } else {
            ((full_daily as u128)
                .checked_mul(active_slots as u128)
                .ok_or(PrizeSplitterError::MathOverflow)?
                / (MAX_TOP_SLOTS as u128)) as u64
        };

        // SC-03: If funds were parked while total_shares == 0, release them across all active holders.
        if drip_amount == 0 {
            let cur_splitter_bal = ctx.accounts.splitter_vault.amount;
            release_unallocated_internal(pool, cur_splitter_bal)?;
            // SC-06: Do NOT advance `last_drip_ts` when nothing was dripped from reserve.
            return Ok(());
        }

        let topic_hash = pool.topic_hash;
        let reserve_bump = pool.reserve_bump;
        let signer_seeds: &[&[u8]] = &[b"reserve", topic_hash.as_ref(), &[reserve_bump]];
        let pre_splitter_bal = ctx.accounts.splitter_vault.amount;

        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.reserve_vault.to_account_info(),
                    to: ctx.accounts.splitter_vault.to_account_info(),
                    authority: ctx.accounts.reserve_authority.to_account_info(),
                },
                &[signer_seeds],
            ),
            drip_amount,
        )?;

        // SC-11: Reload splitter_vault after CPI to read the actual post-transfer balance.
        ctx.accounts.splitter_vault.reload()?;
        let post_splitter_bal = ctx.accounts.splitter_vault.amount;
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

    /// Commenter withdraws accrued USDC from the splitter vault (`amount == 0` withdraws all).
    /// SC-11: Reloads `splitter_vault` after CPI and updates widened `u128` lifetime totals.
    pub fn withdraw_usdc(ctx: Context<WithdrawUsdc>, amount: u64) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let pre_splitter_bal = ctx.accounts.splitter_vault.amount;
        let user_share = &mut ctx.accounts.user_share;

        let available = available_allotment(pool, pre_splitter_bal, user_share)?;
        require!(available > 0, PrizeSplitterError::InsufficientBalance);

        let max_withdrawable = available.min(pre_splitter_bal as u128);
        let to_withdraw = if amount == 0 {
            u64::try_from(max_withdrawable).map_err(|_| PrizeSplitterError::MathOverflow)?
        } else {
            require!(
                (amount as u128) <= max_withdrawable,
                PrizeSplitterError::InsufficientBalance
            );
            amount
        };
        require!(to_withdraw > 0, PrizeSplitterError::ZeroAmount);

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

    /// SC-14: Owner-only adjustment of `daily_bps` (bounded 1..=2000 bps for EVM parity).
    pub fn set_daily_bps(ctx: Context<SetDailyBps>, new_daily_bps: u16) -> Result<()> {
        require!(
            new_daily_bps > 0 && new_daily_bps <= MAX_DAILY_BPS,
            PrizeSplitterError::InvalidBps
        );
        ctx.accounts.pool.daily_bps = new_daily_bps;
        Ok(())
    }

    /// SC-13: Step 1 of two-step pool ownership transfer (rejects default/zero pubkey).
    pub fn transfer_ownership(ctx: Context<TransferOwnership>, new_owner: Pubkey) -> Result<()> {
        require!(new_owner != Pubkey::default(), PrizeSplitterError::InvalidOwner);
        ctx.accounts.pool.pending_owner = new_owner;
        Ok(())
    }

    /// SC-13: Step 2 of two-step pool ownership transfer.
    pub fn accept_ownership(ctx: Context<AcceptOwnership>) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        require!(
            pool.pending_owner != Pubkey::default(),
            PrizeSplitterError::Unauthorized
        );
        pool.owner = ctx.accounts.pending_owner.key();
        pool.pending_owner = Pubkey::default();
        Ok(())
    }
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

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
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
}
