//! End-to-end tests of the vault program in litesvm, with the devnet constants (MIN_DELAY = 600 s).
//! Run with `build.sh test`.
#![cfg(feature = "devnet")]

use {
    anchor_lang::{
        prelude::Pubkey, solana_program::instruction::Instruction, AccountDeserialize,
        InstructionData, ToAccountMetas,
    },
    litesvm::LiteSVM,
    solana_clock::Clock,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_program_pack::Pack,
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    spl_token_interface::{instruction as tok, state::Account as TokenAccount, state::Mint, ID as TOKEN},
    lockout::{accounts as acc, instruction as ix, Vault, EXECUTE_WINDOW, SOL_SEED, VAULT_SEED},
};

const ONE: u64 = 1_000_000_000;
const START: i64 = 1_800_000_000;
const DAY: i64 = 86_400;
const SYSTEM: Pubkey = anchor_lang::solana_program::system_program::ID;
const CLOCK_SYSVAR: Pubkey = anchor_lang::pubkey!("SysvarC1ock11111111111111111111111111111111");

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    guardian: Keypair,
    recovery: Keypair,
    stranger: Keypair,
    vault: Pubkey,
    sol: Pubkey,
}

fn vault_pda(owner: &Pubkey, id: u64) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, owner.as_ref(), &id.to_le_bytes()], &lockout::ID).0
}
fn sol_pda(vault: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[SOL_SEED, vault.as_ref()], &lockout::ID).0
}

impl Env {
    /// Funded owner/guardian/stranger; recovery holds 0.01 SOL (as the website requires).
    fn bare() -> Self {
        let mut svm = LiteSVM::new();
        let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/test-sbf/lockout.so");
        svm.add_program_from_file(lockout::ID, so).unwrap();
        let (owner, guardian, recovery, stranger) =
            (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&owner, &guardian, &stranger] {
            svm.airdrop(&k.pubkey(), 1_000 * ONE).unwrap();
        }
        svm.airdrop(&recovery.pubkey(), ONE / 100).unwrap();
        let vault = vault_pda(&owner.pubkey(), 0);
        let sol = sol_pda(&vault);
        let mut env = Env { svm, owner, guardian, recovery, stranger, vault, sol };
        env.set_time(START);
        env
    }

    /// Vault 0 with a 1-day delay, both acceptances done, 100 SOL deposited.
    fn new() -> Self {
        let mut env = Env::bare();
        let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
        env.create(0, g, r, DAY).unwrap();
        env.accept_guardian(&env.guardian.insecure_clone()).unwrap();
        env.accept_recovery(&env.recovery.insecure_clone()).unwrap();
        env.deposit(100 * ONE);
        env
    }

    fn set_time(&mut self, ts: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = ts;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }

    fn send(&mut self, signer: &Keypair, ixs: &[Instruction]) -> Result<(), String> {
        self.send_multi(signer, &[], ixs)
    }
    fn send_multi(&mut self, payer: &Keypair, extra: &[&Keypair], ixs: &[Instruction]) -> Result<(), String> {
        self.svm.expire_blockhash();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &bh);
        let mut signers = vec![payer];
        signers.extend_from_slice(extra);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &signers).unwrap();
        self.svm
            .send_transaction(tx)
            .map(|_| ())
            .map_err(|e| format!("{:?}\n{}", e.err, e.meta.logs.join("\n")))
    }

    fn lamports(&self, k: &Pubkey) -> u64 {
        self.svm.get_account(k).map(|a| a.lamports).unwrap_or(0)
    }
    fn state(&self) -> Vault {
        let a = self.svm.get_account(&self.vault).expect("vault exists");
        Vault::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    fn rent0(&self) -> u64 {
        self.svm.minimum_balance_for_rent_exemption(0)
    }

    // ----- instructions -----

    fn create(&mut self, id: u64, guardian: Pubkey, recovery: Pubkey, delay: i64) -> Result<(), String> {
        let owner = self.owner.insecure_clone();
        let vault = vault_pda(&owner.pubkey(), id);
        let i = create_ix(&owner.pubkey(), id, guardian, recovery, delay, vault);
        let _ = vault;
        self.send(&owner, &[i])
    }
    fn deposit(&mut self, amount: u64) {
        let owner = self.owner.insecure_clone();
        let t = solana_system_interface::instruction::transfer(&owner.pubkey(), &self.sol, amount);
        self.send(&owner, &[t]).unwrap();
    }
    fn accept_guardian(&mut self, by: &Keypair) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::AcceptGuardian { guardian: by.pubkey(), vault: self.vault }.to_account_metas(None),
            data: ix::AcceptGuardian {}.data(),
        };
        self.send(by, &[i])
    }
    fn accept_recovery(&mut self, by: &Keypair) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::AcceptRecovery { recovery: by.pubkey(), vault: self.vault }.to_account_metas(None),
            data: ix::AcceptRecovery {}.data(),
        };
        self.send(by, &[i])
    }
    fn request(&mut self, by: &Keypair, amount: u64, destination: Pubkey) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::RequestWithdrawal { owner: by.pubkey(), vault: self.vault, sol: self.sol, destination }
                .to_account_metas(None),
            data: ix::RequestWithdrawal { amount }.data(),
        };
        self.send(by, &[i])
    }
    fn either_ix(&self, by: &Keypair, data: Vec<u8>) -> Instruction {
        Instruction {
            program_id: lockout::ID,
            accounts: acc::OwnerOrGuardian { signer: by.pubkey(), vault: self.vault }.to_account_metas(None),
            data,
        }
    }
    fn cancel(&mut self, by: &Keypair) -> Result<(), String> {
        let i = self.either_ix(by, ix::CancelWithdrawal {}.data());
        self.send(by, &[i])
    }
    fn execute(&mut self, by: &Keypair, destination: Pubkey) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::ExecuteWithdrawal {
                owner: by.pubkey(),
                vault: self.vault,
                sol: self.sol,
                destination,
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::ExecuteWithdrawal {}.data(),
        };
        self.send(by, &[i])
    }
    fn propose(&mut self, by: &Keypair, guardian: Pubkey, recovery: Pubkey, delay: i64) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::ProposeConfig {
                owner: by.pubkey(),
                vault: self.vault,
                sol: self.sol,
                recovery_account: recovery,
            }
            .to_account_metas(None),
            data: ix::ProposeConfig { guardian, recovery, delay }.data(),
        };
        self.send(by, &[i])
    }
    fn cancel_config(&mut self, by: &Keypair) -> Result<(), String> {
        let i = self.either_ix(by, ix::CancelConfig {}.data());
        self.send(by, &[i])
    }
    fn apply(&mut self, by: &Keypair) -> Result<(), String> {
        let recovery_account = self.state().c_recovery;
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::ApplyConfig { owner: by.pubkey(), vault: self.vault, sol: self.sol, recovery_account }
                .to_account_metas(None),
            data: ix::ApplyConfig {}.data(),
        };
        self.send(by, &[i])
    }
    fn rescue(&mut self, by: &Keypair, recovery: Pubkey) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::Rescue {
                signer: by.pubkey(),
                vault: self.vault,
                sol: self.sol,
                recovery,
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::Rescue {}.data(),
        };
        self.send(by, &[i])
    }
    fn sweep(&mut self, by: &Keypair, recovery: Pubkey) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::Sweep { vault: self.vault, sol: self.sol, recovery, system_program: SYSTEM }
                .to_account_metas(None),
            data: ix::Sweep {}.data(),
        };
        self.send(by, &[i])
    }

    // ----- SPL helpers -----

    fn make_mint(&mut self) -> Pubkey {
        let mint = Keypair::new();
        let p = self.stranger.insecure_clone();
        let rent = self.svm.minimum_balance_for_rent_exemption(Mint::LEN);
        let ixs = [
            solana_system_interface::instruction::create_account(&p.pubkey(), &mint.pubkey(), rent, Mint::LEN as u64, &TOKEN),
            tok::initialize_mint2(&TOKEN, &mint.pubkey(), &p.pubkey(), None, 6).unwrap(),
        ];
        self.send_multi(&p, &[&mint], &ixs).unwrap();
        mint.pubkey()
    }
    fn make_token_account(&mut self, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
        let ta = Keypair::new();
        let p = self.stranger.insecure_clone();
        let rent = self.svm.minimum_balance_for_rent_exemption(TokenAccount::LEN);
        let ixs = [
            solana_system_interface::instruction::create_account(&p.pubkey(), &ta.pubkey(), rent, TokenAccount::LEN as u64, &TOKEN),
            tok::initialize_account3(&TOKEN, &ta.pubkey(), mint, owner).unwrap(),
        ];
        self.send_multi(&p, &[&ta], &ixs).unwrap();
        ta.pubkey()
    }
    fn mint_to(&mut self, mint: &Pubkey, to: &Pubkey, amount: u64) {
        let p = self.stranger.insecure_clone();
        let i = tok::mint_to(&TOKEN, mint, to, &p.pubkey(), &[], amount).unwrap();
        self.send(&p, &[i]).unwrap();
    }
    fn token_balance(&self, ta: &Pubkey) -> u64 {
        TokenAccount::unpack(&self.svm.get_account(ta).unwrap().data).unwrap().amount
    }
    fn sweep_token(&mut self, by: &Keypair, mint: Pubkey, from: Pubkey, to: Pubkey) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::SweepToken {
                signer: by.pubkey(),
                vault: self.vault,
                sol: self.sol,
                mint,
                from,
                to,
                token_program: TOKEN,
            }
            .to_account_metas(None),
            data: ix::SweepToken {}.data(),
        };
        self.send(by, &[i])
    }
    fn sweep_excess(&mut self, by: &Keypair, recovery: Pubkey) -> Result<(), String> {
        let i = Instruction {
            program_id: lockout::ID,
            accounts: acc::SweepVaultExcess { signer: by.pubkey(), vault: self.vault, recovery }.to_account_metas(None),
            data: ix::SweepVaultExcess {}.data(),
        };
        self.send(by, &[i])
    }
}

fn create_ix(owner: &Pubkey, id: u64, guardian: Pubkey, recovery: Pubkey, delay: i64, vault: Pubkey) -> Instruction {
    Instruction {
        program_id: lockout::ID,
        accounts: acc::CreateVault {
            owner: *owner,
            vault,
            sol: sol_pda(&vault),
            recovery_account: recovery,
            system_program: SYSTEM,
        }
        .to_account_metas(None),
        data: ix::CreateVault { vault_id: id, guardian, recovery, delay }.data(),
    }
}

#[track_caller]
fn fails_with(r: Result<(), String>, code: &str) {
    match r {
        Ok(()) => panic!("expected failure {code}, but it succeeded"),
        Err(e) => assert!(e.contains(code), "expected {code}, got:\n{e}"),
    }
}

// ---------------- create ----------------

#[test]
fn create_sets_state_and_acceptances_need_the_right_keys() {
    let mut env = Env::bare();
    let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
    env.create(0, g, r, DAY).unwrap();
    let s = env.state();
    assert_eq!((s.owner, s.guardian, s.recovery, s.delay, s.version), (env.owner.pubkey(), g, r, DAY, 1));
    assert!(!s.guardian_accepted && !s.recovery_accepted && !s.terminated && !s.w_active && !s.c_active);
    assert_eq!(sol_pda(&env.vault), Pubkey::create_program_address(
        &[SOL_SEED, env.vault.as_ref(), &[s.sol_bump]], &lockout::ID).unwrap());

    let (owner, guardian, recovery, stranger) = (
        env.owner.insecure_clone(), env.guardian.insecure_clone(),
        env.recovery.insecure_clone(), env.stranger.insecure_clone(),
    );
    fails_with(env.accept_guardian(&stranger), "Unauthorized");
    fails_with(env.accept_guardian(&owner), "Unauthorized");
    fails_with(env.accept_guardian(&recovery), "Unauthorized");
    fails_with(env.accept_recovery(&guardian), "Unauthorized");
    fails_with(env.accept_recovery(&owner), "Unauthorized");
    env.accept_guardian(&guardian).unwrap();
    env.accept_recovery(&recovery).unwrap();
    let s = env.state();
    assert!(s.guardian_accepted && s.recovery_accepted);
}

#[test]
fn create_rejects_bad_delay_keys_and_recovery_accounts() {
    let mut env = Env::bare();
    let (o, g, r) = (env.owner.pubkey(), env.guardian.pubkey(), env.recovery.pubkey());
    let (vault, sol) = (env.vault, env.sol);
    fails_with(env.create(0, g, r, 599), "BadDelay");
    fails_with(env.create(0, g, r, 30 * DAY + 1), "BadDelay");
    fails_with(env.create(0, g, r, -1), "BadDelay");
    fails_with(env.create(0, g, r, i64::MAX), "BadDelay");
    fails_with(env.create(0, o, r, DAY), "BadKeys");
    fails_with(env.create(0, g, o, DAY), "BadKeys");
    fails_with(env.create(0, g, g, DAY), "BadKeys");
    fails_with(env.create(0, vault, r, DAY), "BadKeys");
    fails_with(env.create(0, sol, r, DAY), "BadKeys");
    fails_with(env.create(0, Pubkey::default(), r, DAY), "BadKeys");
    // recovery must be a plain wallet
    fails_with(env.create(0, g, vault, DAY), "BadKeys");
    fails_with(env.create(0, g, sol, DAY), "BadKeys");
    fails_with(env.create(0, g, Pubkey::default(), DAY), "BadKeys");
    fails_with(env.create(0, g, lockout::ID, DAY), "BadDestination"); // executable
    fails_with(env.create(0, g, TOKEN, DAY), "BadDestination");
    fails_with(env.create(0, g, CLOCK_SYSVAR, DAY), "BadDestination");
    let mint = env.make_mint();
    let token_acc = env.make_token_account(&mint, &r);
    fails_with(env.create(0, g, token_acc, DAY), "BadDestination");
    fails_with(env.create(0, g, mint, DAY), "BadDestination");
    // a brand-new address with no account is fine
    env.create(0, g, Keypair::new().pubkey(), 600).unwrap();
    // the same id cannot be created twice
    assert!(env.create(0, g, r, DAY).is_err());
    env.create(1, g, r, DAY).unwrap();
}

#[test]
fn create_works_when_the_addresses_were_prefunded() {
    let mut env = Env::bare();
    let stranger = env.stranger.insecure_clone();
    // Only the SOL address. A prefunded *state* address goes through Anchor 1.2's CreateAccountAllowPrefund,
    // which litesvm does not support; the website picks a random vault_id and retries with another one.
    let t = solana_system_interface::instruction::transfer(&stranger.pubkey(), &env.sol, ONE);
    env.send(&stranger, &[t]).unwrap();
    let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
    env.create(0, g, r, DAY).unwrap();
    assert_eq!(env.state().owner, env.owner.pubkey());
    assert_eq!(env.lamports(&env.sol), ONE);
}

// ---------------- withdrawals ----------------

#[test]
fn withdrawal_waits_for_the_delay_then_pays_by_system_transfer() {
    let mut env = Env::new();
    let (owner, guardian) = (env.owner.insecure_clone(), env.guardian.insecure_clone());
    let dest = Keypair::new().pubkey();
    env.request(&owner, 10 * ONE, dest).unwrap();
    let s = env.state();
    assert!(s.w_active);
    assert_eq!((s.w_amount, s.w_destination, s.w_unlock_at, s.w_requested_at), (10 * ONE, dest, START + DAY, START));

    fails_with(env.execute(&owner, dest), "StillLocked");
    env.set_time(START + DAY - 1);
    fails_with(env.execute(&owner, dest), "StillLocked");
    env.set_time(START + DAY);
    fails_with(env.execute(&owner, owner.pubkey()), "BadDestination");
    fails_with(env.execute(&guardian, dest), "ConstraintSeeds");
    env.execute(&owner, dest).unwrap();
    assert_eq!(env.lamports(&dest), 10 * ONE);
    assert_eq!(env.lamports(&env.sol), 90 * ONE);
    assert!(!env.state().w_active);
    // the request is cleared, so the recorded destination no longer matches
    fails_with(env.execute(&owner, dest), "BadDestination");
}

#[test]
fn matured_withdrawal_expires_after_the_window() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let dest = Keypair::new().pubkey();
    env.request(&owner, ONE, dest).unwrap();
    env.set_time(START + DAY + EXECUTE_WINDOW + 1);
    fails_with(env.execute(&owner, dest), "Expired");
    fails_with(env.request(&owner, ONE, dest), "WithdrawalPending");
    env.cancel(&owner).unwrap();
    env.request(&owner, ONE, dest).unwrap();
    env.set_time(START + 2 * DAY + EXECUTE_WINDOW + 1);
    env.execute(&owner, dest).unwrap();
}

#[test]
fn withdrawal_to_the_owner_itself_works() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let before = env.lamports(&owner.pubkey());
    env.request(&owner, 5 * ONE, owner.pubkey()).unwrap();
    env.set_time(START + DAY);
    env.execute(&owner, owner.pubkey()).unwrap();
    let after = env.lamports(&owner.pubkey());
    assert!(after > before + 5 * ONE - 20_000 && after < before + 5 * ONE);
}

#[test]
fn full_and_partial_withdrawals_respect_rent_rules() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let dest = Keypair::new().pubkey();
    let rent0 = env.rent0();
    fails_with(env.request(&owner, 100 * ONE + 1, dest), "InsufficientFunds");
    fails_with(env.request(&owner, u64::MAX, dest), "InsufficientFunds");
    fails_with(env.request(&owner, 100 * ONE - 1, dest), "WouldLeaveDust");
    fails_with(env.request(&owner, rent0 - 1, Keypair::new().pubkey()), "BelowRentForNewAccount");
    // a small amount is fine when the destination already exists
    env.request(&owner, 1, owner.pubkey()).unwrap();
    env.cancel(&owner).unwrap();
    // leaving exactly the rent minimum is fine; leaving zero is fine
    env.request(&owner, 100 * ONE - rent0, dest).unwrap();
    env.set_time(START + DAY);
    env.execute(&owner, dest).unwrap();
    assert_eq!(env.lamports(&env.sol), rent0);
    env.request(&owner, rent0, dest).unwrap();
    env.set_time(START + 2 * DAY);
    env.execute(&owner, dest).unwrap();
    assert_eq!(env.lamports(&env.sol), 0);
    assert_eq!(env.lamports(&dest), 100 * ONE);
}

#[test]
fn request_rules_and_destination_checks() {
    let mut env = Env::new();
    let (owner, guardian, recovery, stranger) = (
        env.owner.insecure_clone(), env.guardian.insecure_clone(),
        env.recovery.insecure_clone(), env.stranger.insecure_clone(),
    );
    let dest = Keypair::new().pubkey();
    let (vault, sol) = (env.vault, env.sol);
    fails_with(env.request(&guardian, ONE, dest), "ConstraintSeeds");
    fails_with(env.request(&recovery, ONE, dest), "ConstraintSeeds");
    fails_with(env.request(&stranger, ONE, dest), "ConstraintSeeds");
    fails_with(env.request(&owner, 0, dest), "ZeroAmount");
    fails_with(env.request(&owner, ONE, vault), "BadDestination");
    fails_with(env.request(&owner, ONE, sol), "BadDestination");
    fails_with(env.request(&owner, ONE, Pubkey::default()), "BadDestination");
    fails_with(env.request(&owner, ONE, lockout::ID), "BadDestination");
    fails_with(env.request(&owner, ONE, CLOCK_SYSVAR), "BadDestination");
    let mint = env.make_mint();
    let token_acc = env.make_token_account(&mint, &owner.pubkey());
    fails_with(env.request(&owner, ONE, token_acc), "BadDestination");
    // another vault's state account is program-owned: rejected
    env.create(7, guardian.pubkey(), recovery.pubkey(), DAY).unwrap();
    fails_with(env.request(&owner, ONE, vault_pda(&owner.pubkey(), 7)), "BadDestination");

    env.request(&owner, ONE, dest).unwrap();
    fails_with(env.request(&owner, 2 * ONE, Keypair::new().pubkey()), "WithdrawalPending");
    assert_eq!(env.state().w_destination, dest);
}

#[test]
fn cancels_are_owner_or_guardian_and_idempotent() {
    let mut env = Env::new();
    let (owner, guardian, recovery, stranger) = (
        env.owner.insecure_clone(), env.guardian.insecure_clone(),
        env.recovery.insecure_clone(), env.stranger.insecure_clone(),
    );
    let dest = Keypair::new().pubkey();
    env.cancel(&owner).unwrap(); // nothing pending: no-op
    env.cancel_config(&guardian).unwrap();
    env.request(&owner, ONE, dest).unwrap();
    fails_with(env.cancel(&stranger), "Unauthorized");
    fails_with(env.cancel(&recovery), "Unauthorized");
    env.cancel(&guardian).unwrap();
    env.cancel(&guardian).unwrap();
    assert!(!env.state().w_active);
    env.request(&owner, ONE, dest).unwrap();
    env.cancel(&owner).unwrap();
    env.set_time(START + DAY);
    // nothing pending: the recorded destination is cleared, so the address check fails first
    fails_with(env.execute(&owner, dest), "BadDestination");
}

#[test]
fn a_new_request_gets_a_fresh_timer() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let dest = Keypair::new().pubkey();
    env.request(&owner, ONE, dest).unwrap();
    env.set_time(START + DAY - 10);
    env.cancel(&owner).unwrap();
    env.request(&owner, ONE, dest).unwrap();
    env.set_time(START + DAY + 1);
    fails_with(env.execute(&owner, dest), "StillLocked");
    env.set_time(START + 2 * DAY - 10);
    env.execute(&owner, dest).unwrap();
}

// ---------------- stolen keys ----------------

#[test]
fn stolen_owner_key_is_stopped_by_a_guardian_rescue() {
    let mut env = Env::new();
    let thief = env.owner.insecure_clone();
    let guardian = env.guardian.insecure_clone();
    let thief_wallet = Keypair::new();
    let recovery = env.recovery.pubkey();
    let before = env.lamports(&recovery);

    env.request(&thief, 100 * ONE, thief_wallet.pubkey()).unwrap();
    env.propose(&thief, guardian.pubkey(), thief_wallet.pubkey(), 600).unwrap();
    // the instant path only reaches recovery
    fails_with(env.rescue(&thief, thief_wallet.pubkey()), "BadDestination");

    env.set_time(START + DAY / 2);
    env.rescue(&guardian, recovery).unwrap();
    assert_eq!(env.lamports(&recovery), before + 100 * ONE);
    let s = env.state();
    assert!(s.terminated && !s.w_active && !s.c_active);

    // the vault is dead for the thief
    env.set_time(START + 10 * DAY);
    fails_with(env.execute(&thief, thief_wallet.pubkey()), "BadDestination"); // request was cleared
    fails_with(env.apply(&thief), "Terminated");
    fails_with(env.request(&thief, ONE, thief_wallet.pubkey()), "Terminated");
    fails_with(env.propose(&thief, guardian.pubkey(), thief_wallet.pubkey(), DAY), "Terminated");
    // and cannot be re-created at the same address
    let (g, r) = (Keypair::new().pubkey(), thief_wallet.pubkey());
    assert!(env.create(0, g, r, DAY).is_err());
    // money sent later still only reaches recovery (anyone may sweep)
    env.deposit(3 * ONE);
    let stranger = env.stranger.insecure_clone();
    fails_with(env.sweep(&stranger, thief_wallet.pubkey()), "BadDestination");
    env.sweep(&stranger, recovery).unwrap();
    assert_eq!(env.lamports(&recovery), before + 103 * ONE);
    assert_eq!(env.lamports(&thief_wallet.pubkey()), 0);
}

#[test]
fn stolen_owner_key_cannot_close_and_recreate_in_one_transaction() {
    let mut env = Env::new();
    let thief = env.owner.insecure_clone();
    let recovery = env.recovery.pubkey();
    let rescue = Instruction {
        program_id: lockout::ID,
        accounts: acc::Rescue { signer: thief.pubkey(), vault: env.vault, sol: env.sol, recovery, system_program: SYSTEM }
            .to_account_metas(None),
        data: ix::Rescue {}.data(),
    };
    let recreate = create_ix(&thief.pubkey(), 0, Keypair::new().pubkey(), Keypair::new().pubkey(), DAY, env.vault);
    assert!(env.send(&thief, &[rescue, recreate]).is_err());
    assert!(!env.state().terminated, "whole transaction reverted");
}

#[test]
fn stolen_guardian_key_can_only_send_funds_to_recovery() {
    let mut env = Env::new();
    let thief = env.guardian.insecure_clone();
    let owner = env.owner.insecure_clone();
    let thief_wallet = Keypair::new().pubkey();
    let recovery = env.recovery.pubkey();
    let before = env.lamports(&recovery);
    fails_with(env.request(&thief, ONE, thief_wallet), "ConstraintSeeds");
    fails_with(env.execute(&thief, thief_wallet), "ConstraintSeeds");
    fails_with(env.propose(&thief, thief_wallet, thief_wallet, DAY), "ConstraintSeeds");
    fails_with(env.apply(&thief), "ConstraintSeeds");
    fails_with(env.rescue(&thief, thief_wallet), "BadDestination");
    // griefing: guardian cancels; the owner exits via rescue
    env.request(&owner, ONE, owner.pubkey()).unwrap();
    env.cancel(&thief).unwrap();
    env.rescue(&owner, recovery).unwrap();
    assert_eq!(env.lamports(&recovery), before + 100 * ONE);
}

#[test]
fn recovery_key_alone_has_no_power() {
    let mut env = Env::new();
    let thief = env.recovery.insecure_clone();
    let dest = thief.pubkey();
    fails_with(env.request(&thief, ONE, dest), "ConstraintSeeds");
    fails_with(env.cancel(&thief), "Unauthorized");
    fails_with(env.rescue(&thief, dest), "Unauthorized");
    fails_with(env.propose(&thief, Keypair::new().pubkey(), Keypair::new().pubkey(), DAY), "ConstraintSeeds");
    fails_with(env.sweep(&thief, dest), "NotTerminated");
}

// ---------------- config ----------------

#[test]
fn config_change_waits_the_current_delay_even_when_shortening_it() {
    let mut env = Env::new();
    let (owner, guardian) = (env.owner.insecure_clone(), env.guardian.insecure_clone());
    let new_guardian = Keypair::new();
    env.svm.airdrop(&new_guardian.pubkey(), ONE).unwrap(); // a guardian needs SOL for fees
    let new_recovery = Keypair::new().pubkey();
    env.propose(&owner, new_guardian.pubkey(), new_recovery, 600).unwrap();
    fails_with(env.propose(&owner, new_guardian.pubkey(), new_recovery, 600), "ConfigPending");
    assert_eq!(env.state().c_unlock_at, START + DAY);
    env.set_time(START + 600);
    fails_with(env.apply(&owner), "StillLocked");
    env.set_time(START + DAY);
    fails_with(env.apply(&guardian), "ConstraintSeeds");
    env.apply(&owner).unwrap();
    let s = env.state();
    assert_eq!((s.guardian, s.recovery, s.delay), (new_guardian.pubkey(), new_recovery, 600));
    assert!(!s.guardian_accepted && !s.recovery_accepted, "new keys must accept again");
    assert!(!s.c_active);
    // the old guardian has lost its rights immediately
    let dest = Keypair::new().pubkey();
    env.request(&owner, ONE, dest).unwrap();
    assert_eq!(env.state().w_unlock_at, START + DAY + 600, "new requests use the new delay");
    fails_with(env.cancel(&guardian), "Unauthorized");
    fails_with(env.rescue(&guardian, new_recovery), "Unauthorized");
    env.cancel(&new_guardian.insecure_clone()).unwrap();
}

#[test]
fn config_change_keeping_keys_keeps_acceptances() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
    env.propose(&owner, g, r, 2 * DAY).unwrap();
    env.set_time(START + DAY);
    env.apply(&owner).unwrap();
    let s = env.state();
    assert!(s.guardian_accepted && s.recovery_accepted);
    assert_eq!(s.delay, 2 * DAY);
}

#[test]
fn matured_config_expires_after_the_window() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    env.propose(&owner, env.guardian.pubkey(), Keypair::new().pubkey(), DAY).unwrap();
    env.set_time(START + DAY + EXECUTE_WINDOW + 1);
    fails_with(env.apply(&owner), "Expired");
}

#[test]
fn config_proposal_rules() {
    let mut env = Env::new();
    let (owner, guardian, stranger) =
        (env.owner.insecure_clone(), env.guardian.insecure_clone(), env.stranger.insecure_clone());
    let (o, g, r) = (owner.pubkey(), guardian.pubkey(), env.recovery.pubkey());
    let (vault, sol) = (env.vault, env.sol);
    fails_with(env.propose(&stranger, g, r, DAY), "ConstraintSeeds");
    fails_with(env.propose(&owner, o, r, DAY), "BadKeys");
    fails_with(env.propose(&owner, g, o, DAY), "BadKeys");
    fails_with(env.propose(&owner, g, g, DAY), "BadKeys");
    fails_with(env.propose(&owner, vault, r, DAY), "BadKeys");
    fails_with(env.propose(&owner, g, vault, DAY), "BadDestination");
    fails_with(env.propose(&owner, g, sol, DAY), "BadDestination");
    fails_with(env.propose(&owner, g, CLOCK_SYSVAR, DAY), "BadDestination");
    fails_with(env.propose(&owner, g, r, 10), "BadDelay");
    let mint = env.make_mint();
    let token_acc = env.make_token_account(&mint, &o);
    fails_with(env.propose(&owner, g, token_acc, DAY), "BadDestination");

    env.propose(&owner, g, Keypair::new().pubkey(), DAY).unwrap();
    fails_with(env.cancel_config(&stranger), "Unauthorized");
    env.cancel_config(&guardian).unwrap();
    env.set_time(START + 2 * DAY);
    fails_with(env.apply(&owner), "NothingPending");
    assert_eq!(env.state().recovery, r);
}

#[test]
fn pending_withdrawal_keeps_its_unlock_time_across_a_delay_change() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let dest = Keypair::new().pubkey();
    let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
    env.propose(&owner, g, r, 600).unwrap();
    env.set_time(START + DAY);
    env.request(&owner, ONE, dest).unwrap(); // unlocks at START + 2*DAY (old delay)
    env.apply(&owner).unwrap();
    env.set_time(START + DAY + 600);
    fails_with(env.execute(&owner, dest), "StillLocked");
    env.set_time(START + 2 * DAY);
    env.execute(&owner, dest).unwrap();
}

// ---------------- rescue / sweep ----------------

#[test]
fn rescue_rules() {
    let mut env = Env::new();
    let (owner, stranger) = (env.owner.insecure_clone(), env.stranger.insecure_clone());
    let recovery = env.recovery.pubkey();
    let before = env.lamports(&recovery);
    fails_with(env.rescue(&stranger, recovery), "Unauthorized");
    fails_with(env.sweep(&stranger, recovery), "NotTerminated");
    env.rescue(&owner, recovery).unwrap();
    assert_eq!(env.lamports(&recovery), before + 100 * ONE);
    assert_eq!(env.lamports(&env.sol), 0);
    // rescuing again is a harmless sweep
    env.rescue(&owner, recovery).unwrap();
    // empty sweep is a no-op
    env.sweep(&stranger, recovery).unwrap();
    assert_eq!(env.lamports(&recovery), before + 100 * ONE);
}

#[test]
fn rescue_terminates_even_when_the_transfer_is_impossible() {
    let mut env = Env::bare();
    let empty_recovery = Keypair::new().pubkey(); // no account at all
    let g = env.guardian.pubkey();
    env.create(0, g, empty_recovery, DAY).unwrap();
    let owner = env.owner.insecure_clone();
    let small = env.rent0() - 1;
    // Today's runtime refuses to create an account below the rent minimum, so this deposit fails...
    let t = solana_system_interface::instruction::transfer(&owner.pubkey(), &env.sol, small);
    let err = env.send(&owner, &[t]).unwrap_err();
    assert!(err.contains("InsufficientFundsForRent"), "unexpected error: {err}");
    // ...but the program must not depend on that rule: put the SOL address in that state directly.
    let sol = env.sol;
    env.svm
        .set_account(sol, solana_account::Account { lamports: small, data: vec![], owner: SYSTEM, executable: false, rent_epoch: 0 })
        .unwrap();
    env.request(&owner, small, owner.pubkey()).unwrap();
    env.rescue(&env.guardian.insecure_clone(), empty_recovery).unwrap();
    let s = env.state();
    assert!(s.terminated && !s.w_active);
    assert_eq!(env.lamports(&env.sol), small, "transfer skipped, funds wait");
    // once recovery exists, anyone can sweep
    let stranger = env.stranger.insecure_clone();
    let t = solana_system_interface::instruction::transfer(&stranger.pubkey(), &empty_recovery, env.rent0());
    env.send(&stranger, &[t]).unwrap();
    env.sweep(&stranger, empty_recovery).unwrap();
    assert_eq!(env.lamports(&empty_recovery), env.rent0() + small);
}

#[test]
fn vault_of_another_owner_cannot_be_used() {
    let mut env = Env::new();
    let stranger = env.stranger.insecure_clone();
    let theirs = vault_pda(&stranger.pubkey(), 0);
    let i = create_ix(&stranger.pubkey(), 0, Keypair::new().pubkey(), Keypair::new().pubkey(), DAY, theirs);
    env.send(&stranger, &[i]).unwrap();
    // stranger signs as "owner" but points at our vault
    fails_with(env.request(&stranger, ONE, stranger.pubkey()), "ConstraintSeeds");
    fails_with(env.rescue(&stranger, env.recovery.pubkey()), "Unauthorized");
}

// ---------------- tokens ----------------

#[test]
fn tokens_sent_to_the_vault_can_only_be_swept_to_recovery() {
    let mut env = Env::new();
    let (owner, guardian, recovery, stranger) = (
        env.owner.insecure_clone(), env.guardian.insecure_clone(),
        env.recovery.insecure_clone(), env.stranger.insecure_clone(),
    );
    let mint = env.make_mint();
    let in_sol = env.make_token_account(&mint, &env.sol.clone());
    let in_state = env.make_token_account(&mint, &env.vault.clone());
    env.mint_to(&mint, &in_sol, 1_000);
    env.mint_to(&mint, &in_state, 7);
    let thief_acc = env.make_token_account(&mint, &stranger.pubkey());
    let owner_acc = env.make_token_account(&mint, &owner.pubkey());
    let recovery_acc = env.make_token_account(&mint, &recovery.pubkey());

    // before termination: only owner or guardian; a stolen recovery key alone moves nothing
    fails_with(env.sweep_token(&stranger, mint, in_sol, recovery_acc), "Unauthorized");
    fails_with(env.sweep_token(&recovery, mint, in_sol, recovery_acc), "Unauthorized");
    // only to a token account owned by recovery
    fails_with(env.sweep_token(&owner, mint, in_sol, thief_acc), "ConstraintTokenOwner");
    fails_with(env.sweep_token(&owner, mint, in_sol, owner_acc), "ConstraintTokenOwner");
    // a token account that is not the vault's cannot be drained through it
    fails_with(env.sweep_token(&owner, mint, owner_acc, recovery_acc), "BadSource");

    env.sweep_token(&guardian, mint, in_sol, recovery_acc).unwrap();
    env.sweep_token(&owner, mint, in_state, recovery_acc).unwrap(); // owned by the state account
    assert_eq!(env.token_balance(&recovery_acc), 1_007);
    assert_eq!(env.token_balance(&in_sol), 0);
    env.sweep_token(&owner, mint, in_sol, recovery_acc).unwrap(); // empty: no-op

    // after termination anyone may sweep (destination is fixed)
    env.rescue(&owner, recovery.pubkey()).unwrap();
    env.mint_to(&mint, &in_sol, 5);
    env.sweep_token(&stranger, mint, in_sol, recovery_acc).unwrap();
    assert_eq!(env.token_balance(&recovery_acc), 1_012);
}

#[test]
fn sol_sent_to_the_state_account_can_be_swept_to_recovery() {
    let mut env = Env::new();
    let (owner, recovery, stranger) =
        (env.owner.insecure_clone(), env.recovery.insecure_clone(), env.stranger.insecure_clone());
    let rec = recovery.pubkey();
    let state_rent = env.svm.minimum_balance_for_rent_exemption(env.svm.get_account(&env.vault).unwrap().data.len());
    let t = solana_system_interface::instruction::transfer(&stranger.pubkey(), &env.vault, 2 * ONE);
    env.send(&stranger, &[t]).unwrap();
    fails_with(env.sweep_excess(&stranger, rec), "Unauthorized");
    fails_with(env.sweep_excess(&recovery, rec), "Unauthorized"); // costs recovery a fee
    fails_with(env.sweep_excess(&owner, stranger.pubkey()), "BadDestination");
    let before = env.lamports(&rec);
    env.sweep_excess(&owner, rec).unwrap();
    assert_eq!(env.lamports(&rec), before + 2 * ONE);
    assert_eq!(env.lamports(&env.vault), state_rent);
    env.sweep_excess(&owner, rec).unwrap(); // nothing left: no-op
    assert_eq!(env.lamports(&env.vault), state_rent);
    // state is intact
    assert_eq!(env.state().owner, owner.pubkey());
    // after termination anyone may
    env.rescue(&owner, rec).unwrap();
    let t = solana_system_interface::instruction::transfer(&stranger.pubkey(), &env.vault, ONE);
    env.send(&stranger, &[t]).unwrap();
    env.sweep_excess(&stranger, rec).unwrap();
    assert_eq!(env.lamports(&env.vault), state_rent);
}

#[test]
fn execute_rechecks_rent_for_an_emptied_destination() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let dest = Keypair::new();
    env.svm.airdrop(&dest.pubkey(), ONE).unwrap();
    let small = env.rent0() - 1;
    env.request(&owner, small, dest.pubkey()).unwrap(); // fine: destination exists now
    // destination empties itself before execution
    let drain = solana_system_interface::instruction::transfer(&dest.pubkey(), &owner.pubkey(), ONE - 5000);
    env.send(&dest, &[drain]).unwrap();
    assert_eq!(env.lamports(&dest.pubkey()), 0);
    env.set_time(START + DAY);
    fails_with(env.execute(&owner, dest.pubkey()), "BelowRentForNewAccount");
    env.cancel(&owner).unwrap();
}

#[test]
fn pending_items_keep_their_own_nonce() {
    let mut env = Env::new();
    let owner = env.owner.insecure_clone();
    let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
    env.request(&owner, ONE, Keypair::new().pubkey()).unwrap();
    env.propose(&owner, g, Keypair::new().pubkey(), DAY).unwrap();
    let s = env.state();
    assert_eq!((s.nonce, s.w_nonce, s.c_nonce), (2, 1, 2));
    env.cancel(&owner).unwrap();
    let s = env.state();
    assert_eq!((s.w_nonce, s.c_nonce), (0, 2));
    let _ = r;
}

#[test]
fn boundaries_of_delay_and_execute_window() {
    let mut env = Env::bare();
    let (g, r) = (env.guardian.pubkey(), env.recovery.pubkey());
    env.create(u64::MAX, g, r, lockout::MAX_DELAY).unwrap();
    env.vault = vault_pda(&env.owner.pubkey(), u64::MAX);
    env.sol = sol_pda(&env.vault);
    env.deposit(10 * ONE);
    let owner = env.owner.insecure_clone();
    let dest = Keypair::new().pubkey();
    env.request(&owner, ONE, dest).unwrap();
    let unlock = START + lockout::MAX_DELAY;
    assert_eq!(env.state().w_unlock_at, unlock);
    env.set_time(unlock + EXECUTE_WINDOW); // last allowed second
    env.execute(&owner, dest).unwrap();
}
