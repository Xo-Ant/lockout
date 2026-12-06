//! Runs against the MAINNET binary (built without the `devnet` feature): the deployable constants.
//! Run with `build.sh test`.
#![cfg(not(feature = "devnet"))]

use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::Instruction, AccountDeserialize, InstructionData, ToAccountMetas},
    litesvm::LiteSVM,
    solana_clock::Clock,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    lockout::{accounts as acc, instruction as ix, Vault, SOL_SEED, VAULT_SEED},
};

const START: i64 = 1_800_000_000;
const HOUR: i64 = 3600;
const SYSTEM: Pubkey = anchor_lang::solana_program::system_program::ID;

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &lockout::ID).0
}

fn send(svm: &mut LiteSVM, signer: &Keypair, i: Instruction) -> Result<(), String> {
    svm.expire_blockhash();
    let msg = Message::new_with_blockhash(&[i], Some(&signer.pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[signer]).unwrap();
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?}\n{}", e.err, e.meta.logs.join("\n")))
}

#[test]
fn mainnet_binary_enforces_24h_minimum_and_48h_config_wait() {
    let mut svm = LiteSVM::new();
    let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/test-sbf-mainnet/lockout.so");
    svm.add_program_from_file(lockout::ID, so).unwrap();
    let mut c: Clock = svm.get_sysvar();
    c.unix_timestamp = START;
    svm.set_sysvar(&c);
    let (owner, guardian, recovery) = (Keypair::new(), Keypair::new(), Keypair::new());
    svm.airdrop(&owner.pubkey(), 10_000_000_000).unwrap();

    let create = |id: u64, delay: i64| {
        let vault = pda(&[VAULT_SEED, owner.pubkey().as_ref(), &id.to_le_bytes()]);
        Instruction {
            program_id: lockout::ID,
            accounts: acc::CreateVault {
                owner: owner.pubkey(),
                vault,
                sol: pda(&[SOL_SEED, vault.as_ref()]),
                recovery_account: recovery.pubkey(),
                system_program: SYSTEM,
            }
            .to_account_metas(None),
            data: ix::CreateVault { vault_id: id, guardian: guardian.pubkey(), recovery: recovery.pubkey(), delay }.data(),
        }
    };
    let e = send(&mut svm, &owner, create(0, 600)).unwrap_err();
    assert!(e.contains("BadDelay"), "a devnet-length delay must be rejected on mainnet: {e}");
    let e = send(&mut svm, &owner, create(0, 24 * HOUR - 1)).unwrap_err();
    assert!(e.contains("BadDelay"));
    send(&mut svm, &owner, create(0, 24 * HOUR)).unwrap();

    let vault = pda(&[VAULT_SEED, owner.pubkey().as_ref(), &0u64.to_le_bytes()]);
    let propose = Instruction {
        program_id: lockout::ID,
        accounts: acc::ProposeConfig {
            owner: owner.pubkey(),
            vault,
            sol: pda(&[SOL_SEED, vault.as_ref()]),
            recovery_account: recovery.pubkey(),
        }
        .to_account_metas(None),
        data: ix::ProposeConfig { guardian: guardian.pubkey(), recovery: recovery.pubkey(), delay: 24 * HOUR }.data(),
    };
    send(&mut svm, &owner, propose).unwrap();
    let a = svm.get_account(&vault).unwrap();
    let v = Vault::try_deserialize(&mut a.data.as_slice()).unwrap();
    assert_eq!(v.c_unlock_at, START + 48 * HOUR, "config changes wait at least 48 h on mainnet");
}
