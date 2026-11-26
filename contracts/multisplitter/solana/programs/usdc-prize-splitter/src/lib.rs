use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

// Replace with your own program ID via `anchor keys sync` before deploying to mainnet.
declare_id!("11111111111111111111111111111111");

/// Fixed-point precision for reward-per-share accounting (1e18) — avoids f64 rounding drift.
pub const RPS_SCALE: u128 = 1_000_000_000_000_000_000;
pub const BPS_DENOMINATOR: u64 = 10_000;
pub const MAX_TOP_SLOTS: u64 = 30;
pub const MIN_DRIP_INTERVAL_SECS: i64 = 23 * 60 * 60; // 23h guard for daily cron jitter

#[program]
pub mod usdc_prize_splitter {
    use super::*;

    /// Initialize a per-domain / per-topic USDC prize pool with paired Reserve & Splitter vaults.
    pub fn initialize_pool(
        ctx: Context<InitializePool>,
        topic_hash: [u8; 32],
        daily_bps: u16,
    ) -> Result<()> {
        require!(daily_bps > 0 && daily_bps <= 2_000, PrizeSplitterError::InvalidBps);
        let pool = &mut ctx.accounts.pool;
        pool.owner = ctx.accounts.owner.key();
        pool.usdc_mint = ctx.accounts.usdc_mint.key();
        pool.topic_hash = topic_hash;
        pool.daily_bps = daily_bps;
        pool.total_users = 0;
        pool.total_shares = 0;
        pool.total_donated = 0;
        pool.total_distributed = 0;
        pool.total_withdrawn = 0;
        pool.last_recorded_total_received = 0;
        pool.last_recorded_rps = 0;
        pool.last_drip_ts = 0;
        pool.bump = ctx.bumps.pool;
        pool.reserve_bump = ctx.bumps.reserve_authority;
        Ok(())
    }

    /// Anyone can donate SPL USDC into a domain/topic's reserve vault.
    pub fn deposit_usdc(ctx: Context<DepositUsdc>, amount: u64) -> Result<()> {
        require!(amount > 0, PrizeSplitterError::ZeroAmount);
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
        let pool = &mut ctx.accounts.pool;
        pool.total_donated = pool
            .total_donated
            .checked_add(amount)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        Ok(())
    }

    /// Admin updates a commenter's share weight (e.g. Top 30 daily ranking).
    /// Automatically snapshots RPS and past accrual so prior days' USDC earnings are preserved forever.
    pub fn set_user_shares(ctx: Context<SetUserShares>, shares: u64) -> Result<()> {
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

    /// Drip `daily_bps` (default 100 bps = 1%) of the reserve USDC vault into the splitter vault.
    /// Splits across all current shareholders in O(1) time.
    pub fn drip_daily(ctx: Context<DripDaily>) -> Result<()> {
        let clock = Clock::get()?;
        let pool = &mut ctx.accounts.pool;
        if pool.last_drip_ts != 0 {
            require!(
                clock.unix_timestamp >= pool.last_drip_ts + MIN_DRIP_INTERVAL_SECS,
                PrizeSplitterError::TooSoonToDrip
            );
        }
        require!(pool.total_shares > 0, PrizeSplitterError::NoActiveShareholders);

        let reserve_bal = ctx.accounts.reserve_vault.amount;
        let full_daily = ((reserve_bal as u128)
            .checked_mul(pool.daily_bps as u128)
            .ok_or(PrizeSplitterError::MathOverflow)?
            / (BPS_DENOMINATOR as u128)) as u64;
        // If fewer than 30 commenters are active, each gets 1/30th of 1% and the rest stays in reserve.
        let active_slots = pool.total_users.min(MAX_TOP_SLOTS);
        let drip_amount = if active_slots >= MAX_TOP_SLOTS {
            full_daily
        } else {
            (full_daily / MAX_TOP_SLOTS)
                .checked_mul(active_slots)
                .ok_or(PrizeSplitterError::MathOverflow)?
        };

        pool.last_drip_ts = clock.unix_timestamp;
        if drip_amount == 0 {
            return Ok(());
        }

        let topic_hash = pool.topic_hash;
        let reserve_bump = pool.reserve_bump;
        let signer_seeds: &[&[u8]] = &[b"reserve", topic_hash.as_ref(), &[reserve_bump]];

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

        pool.total_distributed = pool
            .total_distributed
            .checked_add(drip_amount)
            .ok_or(PrizeSplitterError::MathOverflow)?;

        let new_splitter_bal = ctx
            .accounts
            .splitter_vault
            .amount
            .checked_add(drip_amount)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        save_rps(pool, new_splitter_bal)?;
        Ok(())
    }

    /// Commenter withdraws accrued USDC from the splitter vault (`amount == 0` withdraws all).
    pub fn withdraw_usdc(ctx: Context<WithdrawUsdc>, amount: u64) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let splitter_bal = ctx.accounts.splitter_vault.amount;
        let user_share = &mut ctx.accounts.user_share;

        let available = available_allotment(pool, splitter_bal, user_share)?;
        require!(available > 0, PrizeSplitterError::InsufficientBalance);

        let to_withdraw = if amount == 0 { available } else { amount };
        require!(to_withdraw <= available, PrizeSplitterError::InsufficientBalance);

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

        user_share.withdrawn = user_share
            .withdrawn
            .checked_add(to_withdraw)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        pool.total_withdrawn = pool
            .total_withdrawn
            .checked_add(to_withdraw)
            .ok_or(PrizeSplitterError::MathOverflow)?;
        Ok(())
    }

    pub fn transfer_ownership(ctx: Context<TransferOwnership>, new_owner: Pubkey) -> Result<()> {
        ctx.accounts.pool.owner = new_owner;
        Ok(())
    }
}

fn current_rps(pool: &PrizePoolState, splitter_bal: u64) -> Result<u128> {
    if pool.total_shares == 0 {
        return Ok(pool.last_recorded_rps);
    }
    let total_received = (splitter_bal as u128)
        .checked_add(pool.total_withdrawn as u128)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    let unaccounted = total_received.saturating_sub(pool.last_recorded_total_received as u128);
    let delta_rps = unaccounted
        .checked_mul(RPS_SCALE)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / (pool.total_shares as u128);
    pool.last_recorded_rps
        .checked_add(delta_rps)
        .ok_or(PrizeSplitterError::MathOverflow.into())
}

fn save_rps(pool: &mut PrizePoolState, splitter_bal: u64) -> Result<()> {
    if pool.total_shares == 0 {
        return Ok(());
    }
    let total_received = (splitter_bal as u64)
        .checked_add(pool.total_withdrawn)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    let unaccounted = total_received.saturating_sub(pool.last_recorded_total_received);
    if unaccounted == 0 {
        return Ok(());
    }
    let ts = pool.total_shares as u128;
    let delta_rps = (unaccounted as u128)
        .checked_mul(RPS_SCALE)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / ts;
    // Fix Bug #5: preserve small payments that truncate delta_rps to 0 until enough accumulates,
    // and only mark ceiling(delta_rps * total_shares / RPS_SCALE) as accounted (idempotent & solvent).
    if delta_rps == 0 {
        return Ok(());
    }
    let accounted_u128 = delta_rps
        .checked_mul(ts)
        .ok_or(PrizeSplitterError::MathOverflow)?
        .checked_add(RPS_SCALE - 1)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / RPS_SCALE;
    let accounted = u64::try_from(accounted_u128).map_err(|_| PrizeSplitterError::MathOverflow)?;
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

fn unrecorded_allotment(
    pool: &PrizePoolState,
    splitter_bal: u64,
    user_share: &UserShareState,
) -> Result<u64> {
    let rps = current_rps(pool, splitter_bal)?;
    let rps_diff = rps.saturating_sub(user_share.rps_at_last_change);
    let earned = (user_share.shares as u128)
        .checked_mul(rps_diff)
        .ok_or(PrizeSplitterError::MathOverflow)?
        / RPS_SCALE;
    Ok(u64::try_from(earned).map_err(|_| PrizeSplitterError::MathOverflow)?)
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
) -> Result<u64> {
    let earned = unrecorded_allotment(pool, splitter_bal, user_share)?;
    let total = user_share
        .accrual
        .checked_add(earned)
        .ok_or(PrizeSplitterError::MathOverflow)?;
    Ok(total.saturating_sub(user_share.withdrawn))
}

#[account]
pub struct PrizePoolState {
    pub owner: Pubkey,
    pub usdc_mint: Pubkey,
    pub topic_hash: [u8; 32],
    pub daily_bps: u16,
    pub total_users: u64,
    pub total_shares: u64,
    pub total_donated: u64,
    pub total_distributed: u64,
    pub total_withdrawn: u64,
    pub last_recorded_total_received: u64,
    pub last_recorded_rps: u128,
    pub last_drip_ts: i64,
    pub bump: u8,
    pub reserve_bump: u8,
}

impl PrizePoolState {
    pub const LEN: usize = 8 + 32 + 32 + 32 + 2 + 8 * 6 + 16 + 8 + 1 + 1;
}

#[account]
pub struct UserShareState {
    pub initialized: bool,
    pub pool: Pubkey,
    pub user: Pubkey,
    pub shares: u64,
    pub accrual: u64,
    pub withdrawn: u64,
    pub rps_at_last_change: u128,
    pub bump: u8,
}

impl UserShareState {
    pub const LEN: usize = 8 + 1 + 32 + 32 + 8 + 8 + 8 + 16 + 1;
}

#[derive(Accounts)]
#[instruction(topic_hash: [u8; 32])]
pub struct InitializePool<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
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
        init,
        payer = owner,
        associated_token::mint = usdc_mint,
        associated_token::authority = reserve_authority
    )]
    pub reserve_vault: Account<'info, TokenAccount>,
    #[account(
        init,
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
    #[account(mut, has_one = owner)]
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
pub struct DripDaily<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner)]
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
pub struct TransferOwnership<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner)]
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
}
