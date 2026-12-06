//! Lockout: a SOL timelock vault (spec: ../../../SPEC.md). On-chain account layout version 1.
//!
//! - State lives in `vault` (PDA ["vault", owner, vault_id]); it is never closed, so it can never be re-created.
//! - SOL lives in `sol` (PDA ["sol", vault]), a data-less system account. Deposits are plain SOL transfers
//!   to it; payouts are system transfers signed by the program.
//! - Three keys: `owner` (hot), `guardian` (separate wallet), `recovery` (cold, receive-only).
//! - Instant moves only ever go to `recovery`. Every other destination waits `delay` seconds and can be
//!   cancelled by owner or guardian. Config changes wait max(delay, CONFIG_MIN_WAIT).
//! - `rescue` sends everything to `recovery` and terminates the vault for good.
//! - Sweeps (SOL or tokens that arrived by mistake) also only go to `recovery`; before termination
//!   they need the owner or guardian, so a stolen recovery key alone can never move anything.
//! - There is no admin.

use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("5juQxJn5rLfNFqpVgD9eBXfiwGd5ub1z2RLCDDzjJKHB");

pub const VAULT_SEED: &[u8] = b"vault";
pub const SOL_SEED: &[u8] = b"sol";
pub const VERSION: u8 = 1;

#[cfg(feature = "devnet")]
pub const MIN_DELAY: i64 = 600;
#[cfg(not(feature = "devnet"))]
pub const MIN_DELAY: i64 = 24 * 60 * 60;

#[cfg(feature = "devnet")]
pub const CONFIG_MIN_WAIT: i64 = 600;
#[cfg(not(feature = "devnet"))]
pub const CONFIG_MIN_WAIT: i64 = 48 * 60 * 60;

pub const MAX_DELAY: i64 = 30 * 24 * 60 * 60;
/// A matured withdrawal or config change must be used within this window, or it is void.
pub const EXECUTE_WINDOW: i64 = 7 * 24 * 60 * 60;

#[program]
pub mod lockout {
    use super::*;

    pub fn create_vault(
        ctx: Context<CreateVault>,
        vault_id: u64,
        guardian: Pubkey,
        recovery: Pubkey,
        delay: i64,
    ) -> Result<()> {
        let owner = ctx.accounts.owner.key();
        let vault_key = ctx.accounts.vault.key();
        let sol_key = ctx.accounts.sol.key();
        validate_keys(&owner, &guardian, &recovery, &vault_key, &sol_key)?;
        validate_delay(delay)?;
        check_receiver(&ctx.accounts.recovery_account, &vault_key, &sol_key)?;

        let v = &mut ctx.accounts.vault;
        v.version = VERSION;
        v.owner = owner;
        v.guardian = guardian;
        v.recovery = recovery;
        v.vault_id = vault_id;
        v.delay = delay;
        v.bump = ctx.bumps.vault;
        v.sol_bump = ctx.bumps.sol;
        v.guardian_accepted = false;
        v.recovery_accepted = false;
        v.terminated = false;
        v.nonce = 0;
        v.clear_withdrawal();
        v.clear_config();
        v.reserved = [0; 48];
        emit!(VaultCreated { vault: vault_key, sol: sol_key, owner, guardian, recovery, delay });
        Ok(())
    }

    pub fn accept_guardian(ctx: Context<AcceptGuardian>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.guardian_accepted = true;
        emit!(GuardianAccepted { vault: v.key(), guardian: v.guardian });
        Ok(())
    }

    pub fn accept_recovery(ctx: Context<AcceptRecovery>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.recovery_accepted = true;
        emit!(RecoveryAccepted { vault: v.key(), recovery: v.recovery });
        Ok(())
    }

    pub fn request_withdrawal(ctx: Context<RequestWithdrawal>, amount: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let sol_key = ctx.accounts.sol.key();
        let balance = ctx.accounts.sol.lamports();
        require!(!ctx.accounts.vault.terminated, VaultError::Terminated);
        require!(!ctx.accounts.vault.w_active, VaultError::WithdrawalPending);
        let dest = &ctx.accounts.destination;
        check_receiver(dest, &vault_key, &sol_key)?;
        require!(amount > 0, VaultError::ZeroAmount);
        check_leftover(balance, amount)?;
        if dest.lamports() == 0 {
            require!(amount >= Rent::get()?.minimum_balance(0), VaultError::BelowRentForNewAccount);
        }
        let destination = dest.key();

        let v = &mut ctx.accounts.vault;
        let unlock_at = now.checked_add(v.delay).ok_or(VaultError::Overflow)?;
        v.nonce = v.nonce.checked_add(1).ok_or(VaultError::Overflow)?;
        v.w_nonce = v.nonce;
        v.w_active = true;
        v.w_amount = amount;
        v.w_destination = destination;
        v.w_requested_at = now;
        v.w_unlock_at = unlock_at;
        emit!(WithdrawalRequested { vault: vault_key, nonce: v.w_nonce, amount, destination, unlock_at });
        Ok(())
    }

    /// No-op when nothing is pending, so retries and automation are always safe.
    pub fn cancel_withdrawal(ctx: Context<OwnerOrGuardian>) -> Result<()> {
        let by = ctx.accounts.signer.key();
        let v = &mut ctx.accounts.vault;
        if v.w_active {
            let nonce = v.w_nonce;
            v.clear_withdrawal();
            emit!(WithdrawalCancelled { vault: v.key(), nonce, by });
        }
        Ok(())
    }

    pub fn execute_withdrawal(ctx: Context<ExecuteWithdrawal>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let sol_key = ctx.accounts.sol.key();
        check_receiver(&ctx.accounts.destination, &vault_key, &sol_key)?;
        let (amount, destination, nonce, sol_bump) = {
            let v = &ctx.accounts.vault;
            require!(!v.terminated, VaultError::Terminated);
            require!(v.w_active, VaultError::NothingPending);
            require!(now >= v.w_unlock_at, VaultError::StillLocked);
            let expires = v.w_unlock_at.checked_add(EXECUTE_WINDOW).ok_or(VaultError::Overflow)?;
            require!(now <= expires, VaultError::Expired);
            (v.w_amount, v.w_destination, v.w_nonce, v.sol_bump)
        };
        check_leftover(ctx.accounts.sol.lamports(), amount)?;
        if ctx.accounts.destination.lamports() == 0 {
            require!(amount >= Rent::get()?.minimum_balance(0), VaultError::BelowRentForNewAccount);
        }
        ctx.accounts.vault.clear_withdrawal();
        pay_from_sol(
            &ctx.accounts.system_program,
            &ctx.accounts.sol,
            &ctx.accounts.destination,
            &vault_key,
            sol_bump,
            amount,
        )?;
        emit!(WithdrawalExecuted { vault: vault_key, nonce, amount, destination });
        Ok(())
    }

    pub fn propose_config(
        ctx: Context<ProposeConfig>,
        guardian: Pubkey,
        recovery: Pubkey,
        delay: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let sol_key = ctx.accounts.sol.key();
        require_keys_eq!(ctx.accounts.recovery_account.key(), recovery, VaultError::BadKeys);
        check_receiver(&ctx.accounts.recovery_account, &vault_key, &sol_key)?;
        validate_delay(delay)?;
        let v = &mut ctx.accounts.vault;
        validate_keys(&v.owner, &guardian, &recovery, &vault_key, &sol_key)?;
        require!(!v.terminated, VaultError::Terminated);
        require!(!v.c_active, VaultError::ConfigPending);
        // Waits the CURRENT delay (never shorter than CONFIG_MIN_WAIT), so a stolen owner key
        // cannot shorten it first.
        let wait = v.delay.max(CONFIG_MIN_WAIT);
        let unlock_at = now.checked_add(wait).ok_or(VaultError::Overflow)?;
        v.nonce = v.nonce.checked_add(1).ok_or(VaultError::Overflow)?;
        v.c_nonce = v.nonce;
        v.c_active = true;
        v.c_guardian = guardian;
        v.c_recovery = recovery;
        v.c_delay = delay;
        v.c_unlock_at = unlock_at;
        emit!(ConfigProposed { vault: vault_key, nonce: v.c_nonce, guardian, recovery, delay, unlock_at });
        Ok(())
    }

    /// No-op when nothing is pending.
    pub fn cancel_config(ctx: Context<OwnerOrGuardian>) -> Result<()> {
        let by = ctx.accounts.signer.key();
        let v = &mut ctx.accounts.vault;
        if v.c_active {
            let nonce = v.c_nonce;
            v.clear_config();
            emit!(ConfigCancelled { vault: v.key(), nonce, by });
        }
        Ok(())
    }

    pub fn apply_config(ctx: Context<ApplyConfig>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let sol_key = ctx.accounts.sol.key();
        {
            let v = &ctx.accounts.vault;
            require!(!v.terminated, VaultError::Terminated);
            require!(v.c_active, VaultError::NothingPending);
            require!(now >= v.c_unlock_at, VaultError::StillLocked);
            let expires = v.c_unlock_at.checked_add(EXECUTE_WINDOW).ok_or(VaultError::Overflow)?;
            require!(now <= expires, VaultError::Expired);
        }
        check_receiver(&ctx.accounts.recovery_account, &vault_key, &sol_key)?;
        let v = &mut ctx.accounts.vault;
        validate_keys(&v.owner, &v.c_guardian, &v.c_recovery, &vault_key, &sol_key)?;
        validate_delay(v.c_delay)?;
        if v.c_guardian != v.guardian {
            v.guardian_accepted = false;
        }
        if v.c_recovery != v.recovery {
            v.recovery_accepted = false;
        }
        v.guardian = v.c_guardian;
        v.recovery = v.c_recovery;
        v.delay = v.c_delay;
        v.clear_config();
        emit!(ConfigApplied { vault: vault_key, guardian: v.guardian, recovery: v.recovery, delay: v.delay });
        Ok(())
    }

    /// Emergency: everything to `recovery`, and the vault is terminated for good.
    /// Never reverts because of the transfer: if it is impossible, it is skipped (see `sweep`).
    pub fn rescue(ctx: Context<Rescue>) -> Result<()> {
        let by = ctx.accounts.signer.key();
        let vault_key = ctx.accounts.vault.key();
        let sol_bump = ctx.accounts.vault.sol_bump;
        {
            let v = &mut ctx.accounts.vault;
            v.terminated = true;
            v.clear_withdrawal();
            v.clear_config();
        }
        let amount = sweep_sol(
            &ctx.accounts.system_program,
            &ctx.accounts.sol,
            &ctx.accounts.recovery,
            &vault_key,
            sol_bump,
        )?;
        emit!(Rescued { vault: vault_key, amount, recovery: ctx.accounts.recovery.key(), by });
        Ok(())
    }

    /// Anyone may call this on a terminated vault: it can only send SOL to `recovery`.
    pub fn sweep(ctx: Context<Sweep>) -> Result<()> {
        require!(ctx.accounts.vault.terminated, VaultError::NotTerminated);
        let vault_key = ctx.accounts.vault.key();
        let amount = sweep_sol(
            &ctx.accounts.system_program,
            &ctx.accounts.sol,
            &ctx.accounts.recovery,
            &vault_key,
            ctx.accounts.vault.sol_bump,
        )?;
        emit!(Swept { vault: vault_key, amount, recovery: ctx.accounts.recovery.key() });
        Ok(())
    }

    /// Tokens sent to the vault by mistake (to the SOL address or to the state account) can only go to a
    /// token account owned by `recovery`. Before termination the owner or guardian must sign; after it, anyone.
    pub fn sweep_token(ctx: Context<SweepToken>) -> Result<()> {
        check_sweeper(&ctx.accounts.vault, &ctx.accounts.signer.key())?;
        let vault_key = ctx.accounts.vault.key();
        let sol_key = ctx.accounts.sol.key();
        let owner_key = ctx.accounts.vault.owner;
        let id_bytes = ctx.accounts.vault.vault_id.to_le_bytes();
        let sol_bump = [ctx.accounts.vault.sol_bump];
        let vault_bump = [ctx.accounts.vault.bump];
        let from_owner = ctx.accounts.from.owner;
        let (seeds, authority): (Vec<&[u8]>, AccountInfo) = if from_owner == sol_key {
            (vec![SOL_SEED, vault_key.as_ref(), &sol_bump], ctx.accounts.sol.to_account_info())
        } else if from_owner == vault_key {
            (vec![VAULT_SEED, owner_key.as_ref(), &id_bytes, &vault_bump], ctx.accounts.vault.to_account_info())
        } else {
            return err!(VaultError::BadSource);
        };
        let amount = ctx.accounts.from.amount;
        if amount > 0 {
            token_interface::transfer_checked(
                CpiContext::new(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: ctx.accounts.from.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                        to: ctx.accounts.to.to_account_info(),
                        authority,
                    },
                )
                .with_signer(&[&seeds]),
                amount,
                ctx.accounts.mint.decimals,
            )?;
        }
        emit!(TokenSwept {
            vault: vault_key,
            mint: ctx.accounts.mint.key(),
            amount,
            to: ctx.accounts.to.key(),
        });
        Ok(())
    }

    /// SOL sent by mistake to the state account (not the SOL address): everything above its rent-exempt
    /// minimum goes to `recovery`. Before termination the owner or guardian must sign; after it, anyone.
    pub fn sweep_vault_excess(ctx: Context<SweepVaultExcess>) -> Result<()> {
        check_sweeper(&ctx.accounts.vault, &ctx.accounts.signer.key())?;
        let info = ctx.accounts.vault.to_account_info();
        let min = Rent::get()?.minimum_balance(info.data_len());
        let amount = info.lamports().saturating_sub(min);
        let recovery = &ctx.accounts.recovery;
        let possible = amount > 0
            && recovery.lamports().saturating_add(amount) >= Rent::get()?.minimum_balance(recovery.data_len());
        if possible {
            info.sub_lamports(amount)?;
            recovery.add_lamports(amount)?;
        }
        emit!(Swept { vault: info.key(), amount: if possible { amount } else { 0 }, recovery: recovery.key() });
        Ok(())
    }
}

// ---------------- helpers ----------------

/// Before termination only the owner or guardian may sweep to recovery (a stolen recovery key alone moves
/// nothing); after termination anyone may, because the destination is fixed.
fn check_sweeper(vault: &Vault, signer: &Pubkey) -> Result<()> {
    require!(
        vault.terminated || *signer == vault.owner || *signer == vault.guardian,
        VaultError::Unauthorized
    );
    Ok(())
}

fn validate_delay(delay: i64) -> Result<()> {
    require!((MIN_DELAY..=MAX_DELAY).contains(&delay), VaultError::BadDelay);
    Ok(())
}

fn validate_keys(owner: &Pubkey, guardian: &Pubkey, recovery: &Pubkey, vault: &Pubkey, sol: &Pubkey) -> Result<()> {
    for k in [guardian, recovery] {
        require_keys_neq!(*k, Pubkey::default(), VaultError::BadKeys);
        require_keys_neq!(*k, *vault, VaultError::BadKeys);
        require_keys_neq!(*k, *sol, VaultError::BadKeys);
    }
    require_keys_neq!(*owner, *guardian, VaultError::BadKeys);
    require_keys_neq!(*owner, *recovery, VaultError::BadKeys);
    require_keys_neq!(*guardian, *recovery, VaultError::BadKeys);
    Ok(())
}

/// An address that may receive SOL from the vault: a plain wallet (system-owned, no data, not executable)
/// or an address with no account yet. Rejects programs, sysvars, token accounts and program-owned accounts.
fn check_receiver(acc: &AccountInfo, vault: &Pubkey, sol: &Pubkey) -> Result<()> {
    let k = acc.key();
    require!(k != Pubkey::default() && k != *vault && k != *sol, VaultError::BadDestination);
    require!(
        acc.owner == &system_program::ID && !acc.executable && acc.data_is_empty(),
        VaultError::BadDestination
    );
    Ok(())
}

/// What stays in `sol` must be 0 or rent-exempt, or the system transfer fails.
fn check_leftover(balance: u64, amount: u64) -> Result<()> {
    let left = balance.checked_sub(amount).ok_or(VaultError::InsufficientFunds)?;
    require!(left == 0 || left >= Rent::get()?.minimum_balance(0), VaultError::WouldLeaveDust);
    Ok(())
}

fn pay_from_sol<'info>(
    system: &Program<'info, System>,
    sol: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    vault: &Pubkey,
    sol_bump: u8,
    amount: u64,
) -> Result<()> {
    let seeds: &[&[u8]] = &[SOL_SEED, vault.as_ref(), &[sol_bump]];
    system_program::transfer(
        CpiContext::new(system.key(), Transfer { from: sol.clone(), to: to.clone() }).with_signer(&[seeds]),
        amount,
    )
}

/// Moves the whole `sol` balance to `recovery`, or nothing if the runtime would reject it
/// (an empty recovery account cannot receive less than the rent-exempt minimum). Returns the amount moved.
fn sweep_sol<'info>(
    system: &Program<'info, System>,
    sol: &AccountInfo<'info>,
    recovery: &AccountInfo<'info>,
    vault: &Pubkey,
    sol_bump: u8,
) -> Result<u64> {
    let amount = sol.lamports();
    if amount == 0 {
        return Ok(0);
    }
    // The runtime refuses to leave an account rent-paying, so skip instead of reverting.
    if recovery.lamports().saturating_add(amount) < Rent::get()?.minimum_balance(recovery.data_len()) {
        return Ok(0);
    }
    pay_from_sol(system, sol, recovery, vault, sol_bump, amount)?;
    Ok(amount)
}

// ---------------- state ----------------

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub version: u8,
    pub owner: Pubkey,
    pub guardian: Pubkey,
    pub recovery: Pubkey,
    pub vault_id: u64,
    pub delay: i64,
    pub bump: u8,
    pub sol_bump: u8,
    pub guardian_accepted: bool,
    pub recovery_accepted: bool,
    pub terminated: bool,
    /// Increases with every withdrawal request and config proposal.
    pub nonce: u64,
    // pending withdrawal
    pub w_active: bool,
    pub w_amount: u64,
    pub w_destination: Pubkey,
    pub w_requested_at: i64,
    pub w_unlock_at: i64,
    // pending config change
    pub c_active: bool,
    pub c_guardian: Pubkey,
    pub c_recovery: Pubkey,
    pub c_delay: i64,
    pub c_unlock_at: i64,
    /// `nonce` value of the pending withdrawal / config change.
    pub w_nonce: u64,
    pub c_nonce: u64,
    pub reserved: [u8; 48],
}

impl Vault {
    fn clear_withdrawal(&mut self) {
        self.w_active = false;
        self.w_amount = 0;
        self.w_destination = Pubkey::default();
        self.w_requested_at = 0;
        self.w_unlock_at = 0;
        self.w_nonce = 0;
    }
    fn clear_config(&mut self) {
        self.c_active = false;
        self.c_guardian = Pubkey::default();
        self.c_recovery = Pubkey::default();
        self.c_delay = 0;
        self.c_unlock_at = 0;
        self.c_nonce = 0;
    }
}

// ---------------- accounts ----------------

#[derive(Accounts)]
#[instruction(vault_id: u64, guardian: Pubkey, recovery: Pubkey)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, owner.key().as_ref(), &vault_id.to_le_bytes()],
        bump,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address; only its seeds are checked here.
    #[account(seeds = [SOL_SEED, vault.key().as_ref()], bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: must be `recovery`; checked to be a plain wallet in `check_receiver`.
    #[account(address = recovery @ VaultError::BadKeys)]
    pub recovery_account: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AcceptGuardian<'info> {
    pub guardian: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = guardian @ VaultError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct AcceptRecovery<'info> {
    pub recovery: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = recovery @ VaultError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct RequestWithdrawal<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, owner.key().as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ VaultError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address (seeds checked); only its balance is read.
    #[account(seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: checked to be a plain wallet in `check_receiver`.
    pub destination: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OwnerOrGuardian<'info> {
    #[account(
        constraint = signer.key() == vault.owner || signer.key() == vault.guardian
            @ VaultError::Unauthorized,
    )]
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct ExecuteWithdrawal<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, owner.key().as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ VaultError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address (seeds checked); pays via a signed system transfer.
    #[account(mut, seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: must be the address recorded in the request; re-checked in `check_receiver`.
    #[account(mut, address = vault.w_destination @ VaultError::BadDestination)]
    pub destination: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ProposeConfig<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, owner.key().as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ VaultError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address; only its key is used.
    #[account(seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: must equal the proposed recovery; checked to be a plain wallet in `check_receiver`.
    pub recovery_account: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ApplyConfig<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, owner.key().as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ VaultError::Unauthorized,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address; only its key is used.
    #[account(seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: must be the proposed recovery; re-checked in `check_receiver`.
    #[account(address = vault.c_recovery @ VaultError::BadKeys)]
    pub recovery_account: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Rescue<'info> {
    #[account(
        constraint = signer.key() == vault.owner || signer.key() == vault.guardian
            @ VaultError::Unauthorized,
    )]
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address (seeds checked).
    #[account(mut, seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: must be the vault's recovery address; only receives SOL.
    #[account(mut, address = vault.recovery @ VaultError::BadDestination)]
    pub recovery: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Sweep<'info> {
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address (seeds checked).
    #[account(mut, seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    /// CHECK: must be the vault's recovery address; only receives SOL.
    #[account(mut, address = vault.recovery @ VaultError::BadDestination)]
    pub recovery: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SweepToken<'info> {
    /// Owner or guardian, or anyone once the vault is terminated (checked in `check_sweeper`).
    pub signer: Signer<'info>,
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: the vault's SOL address (seeds checked); signs as the token owner.
    #[account(seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    /// Owned by `sol` or by `vault` (checked in the handler).
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        token::authority = vault.recovery,
        token::token_program = token_program,
    )]
    pub to: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct SweepVaultExcess<'info> {
    /// Owner or guardian, or anyone once the vault is terminated (checked in `check_sweeper`).
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, Vault>,
    /// CHECK: must be the vault's recovery address; only receives SOL.
    #[account(mut, address = vault.recovery @ VaultError::BadDestination)]
    pub recovery: UncheckedAccount<'info>,
}

// ---------------- events ----------------

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub sol: Pubkey,
    pub owner: Pubkey,
    pub guardian: Pubkey,
    pub recovery: Pubkey,
    pub delay: i64,
}
#[event]
pub struct GuardianAccepted {
    pub vault: Pubkey,
    pub guardian: Pubkey,
}
#[event]
pub struct RecoveryAccepted {
    pub vault: Pubkey,
    pub recovery: Pubkey,
}
#[event]
pub struct WithdrawalRequested {
    pub vault: Pubkey,
    pub nonce: u64,
    pub amount: u64,
    pub destination: Pubkey,
    pub unlock_at: i64,
}
#[event]
pub struct WithdrawalCancelled {
    pub vault: Pubkey,
    pub nonce: u64,
    pub by: Pubkey,
}
#[event]
pub struct WithdrawalExecuted {
    pub vault: Pubkey,
    pub nonce: u64,
    pub amount: u64,
    pub destination: Pubkey,
}
#[event]
pub struct ConfigProposed {
    pub vault: Pubkey,
    pub nonce: u64,
    pub guardian: Pubkey,
    pub recovery: Pubkey,
    pub delay: i64,
    pub unlock_at: i64,
}
#[event]
pub struct ConfigCancelled {
    pub vault: Pubkey,
    pub nonce: u64,
    pub by: Pubkey,
}
#[event]
pub struct ConfigApplied {
    pub vault: Pubkey,
    pub guardian: Pubkey,
    pub recovery: Pubkey,
    pub delay: i64,
}
#[event]
pub struct Rescued {
    pub vault: Pubkey,
    pub amount: u64,
    pub recovery: Pubkey,
    pub by: Pubkey,
}
#[event]
pub struct Swept {
    pub vault: Pubkey,
    pub amount: u64,
    pub recovery: Pubkey,
}
#[event]
pub struct TokenSwept {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub to: Pubkey,
}

// ---------------- errors ----------------

#[error_code]
pub enum VaultError {
    #[msg("Signer is not allowed to do this")]
    Unauthorized,
    #[msg("Delay is outside the allowed range")]
    BadDelay,
    #[msg("Owner, guardian and recovery must be different, valid addresses")]
    BadKeys,
    #[msg("A withdrawal is already pending")]
    WithdrawalPending,
    #[msg("A config change is already pending")]
    ConfigPending,
    #[msg("Nothing is pending")]
    NothingPending,
    #[msg("The delay has not passed yet")]
    StillLocked,
    #[msg("This request expired; cancel it and make a new one")]
    Expired,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Not enough SOL in the vault")]
    InsufficientFunds,
    #[msg("What stays in the vault must be zero or at least the rent-exempt minimum")]
    WouldLeaveDust,
    #[msg("The destination has no account yet, so it needs at least the rent-exempt minimum")]
    BelowRentForNewAccount,
    #[msg("Destination must be a plain wallet address")]
    BadDestination,
    #[msg("The vault is terminated; only sweeping to recovery is possible")]
    Terminated,
    #[msg("Only a terminated vault can be swept")]
    NotTerminated,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The token account does not belong to this vault")]
    BadSource,
}

#[cfg(all(test, not(feature = "devnet")))]
mod mainnet_constants {
    use super::*;
    #[test]
    fn mainnet_build_has_long_delays() {
        assert_eq!(MIN_DELAY, 24 * 60 * 60);
        assert_eq!(CONFIG_MIN_WAIT, 48 * 60 * 60);
    }
}
