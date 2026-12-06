# Lockout: a Solana timelock vault (Version 2)

> Version 2 was rewritten after two independent reviews (security and user safety).
> The summary of changes is at the end.

## Goal
Keep a user's SOL in a vault that cannot be emptied at once, even if one of their keys is stolen.
No company, server or operator has to be trusted: the rules live in the on-chain program, the website
only prepares transactions, and the user's own wallet signs them. The site holds no keys.

## Roles (three separate keys, three separate seeds, ideally three separate devices)
| Role | What it should be | What it can do |
|---|---|---|
| **Owner** | Everyday "hot" wallet | Opens withdrawal requests; completes them after the delay; proposes/applies setting changes; emergency rescue |
| **Guardian** | Wallet with its own seed, ideally a hardware wallet | Cancels pending requests; emergency rescue |
| **Recovery** | Cold wallet, NOT an exchange address | Signs `accept_recovery` once at setup; no other power |

**Core rule:** money that leaves without waiting can only go to the recovery address. Every other destination waits out the delay.

## Threat model
| Stolen | Attacker | User |
|---|---|---|
| Owner | Opens a request and waits out the delay | Within the delay: **emergency rescue** (not cancel). Money goes to recovery, the vault closes |
| Guardian | Cancels requests; can rescue, but the money goes to the user's recovery address | The owner rescues and opens a new vault |
| Recovery | Cannot touch the vault | **Do NOT rescue.** Change the recovery address with a setting change (delayed) |
| **Any two** | **Everything** (owner+recovery or guardian+recovery at once; owner+guardian after the delay) | Cannot be protected. Hence three keys on three separate seeds |
| Program upgrade authority | Everything | `--final` on mainnet; the site refuses a program that still has an authority |
| Fake website | Writes its own guardian and recovery into `create_vault` | Before depositing, verify the vault independently in Explorer or with `watch.mjs` |
| Hacked website | Asks the user to sign harmful transactions; hides the rescue button | Wallet shows what is signed; the delay and the watcher; `rescue.mjs` works without the site |

Protection only works if someone is watching, so the watcher is part of the setup.
Race at the deadline: a cancel or rescue must be sent before `unlock_at`. At the boundary there is no guaranteed winner.

## Accounts
- **Vault (state)**: PDA `["vault", owner, vault_id (u64 LE)]`, owned by the program, never closed (cannot be recreated).
- **Sol (deposit address)**: PDA `["sol", vault]`, **owned by the system program, no data**. SOL sits here.
  Deposit = an ordinary SOL transfer to this address. Payments use `invoke_signed(system transfer)`,
  so exchanges and explorers see a normal transfer.

Vault fields: `version, owner, guardian, recovery, vault_id, delay, bump, sol_bump,
guardian_accepted, recovery_accepted, terminated, nonce,
w_active, w_amount, w_destination, w_requested_at, w_unlock_at,
c_active, c_guardian, c_recovery, c_delay, c_unlock_at, w_nonce, c_nonce, reserved[48]` (336 bytes in total).
`w_nonce` and `c_nonce` are separate counters for the pending withdrawal and the pending setting change; the
watcher keys its alarms on them, so a request that is cancelled and reopened raises a new alarm.

## Constants (switched by the `devnet` build feature)
| | devnet | mainnet |
|---|---|---|
| MIN_DELAY | 600 s | 24 hours |
| CONFIG_MIN_WAIT (minimum wait for a setting change) | 600 s | 48 hours |
| MAX_DELAY | 30 days | 30 days |
| EXECUTE_WINDOW (time to apply after unlock) | 7 days | 7 days |

The same program ID is used on both networks, so a vault has the same address on both; money sent to the
wrong network can be recovered by creating the same vault there.

## Address rules (recovery address and withdrawal destination)
The account is passed to the instruction and must: be owned by the system program (or not exist yet),
not be executable, and have empty data. It must also not be the vault account, the sol account or `Pubkey::default()`.
This rejects token accounts, programs, sysvars and other program accounts.
owner, guardian and recovery must all differ. guardian must not be the vault or sol address.

## Instructions (each has a single signer)
1. `create_vault(vault_id, guardian, recovery, delay)`: owner. The recovery account passes the address rules.
2. `accept_guardian()`: guardian. 3. `accept_recovery()`: recovery.
   Until both have accepted, the interface does not show the deposit address. The vault still works and money is never locked.
4. `request_withdrawal(amount)`: owner, the destination account is passed. Rules:
   - Not terminated, one request at a time, `amount > 0`.
   - The remaining balance must be 0 or at least the rent minimum (0 bytes).
   - If the destination balance is 0, `amount ≥ rent minimum`.
   - `unlock_at = now + delay`.
5. `cancel_withdrawal()`: owner or guardian. No error when nothing is pending (safe to retry automatically).
6. `execute_withdrawal()`: owner. Not terminated; `unlock_at ≤ now ≤ unlock_at + EXECUTE_WINDOW`;
   the destination must be the recorded address and must pass the address rules again; the remaining-balance rule applies.
   Payment is a system transfer.
7. `propose_config(guardian, recovery, delay)`: owner, the new recovery account is passed.
   The wait is `max(current delay, CONFIG_MIN_WAIT)`. One proposal at a time.
8. `cancel_config()`: owner or guardian, no error when nothing is pending.
9. `apply_config()`: owner; `c_unlock_at ≤ now ≤ c_unlock_at + EXECUTE_WINDOW`. The recovery account is checked again.
   A changed guardian sets `guardian_accepted=false`, a changed recovery sets `recovery_accepted=false`.
   The `unlock_at` of a pending withdrawal does not change.
10. `rescue()`: owner or guardian. The vault is **closed for good** (`terminated=true`), everything pending is deleted.
    The whole balance goes to the recovery address. If the transfer is impossible (the recovery address holds 0 and
    the amount is below the rent minimum), the transfer is skipped but the vault still closes; the instruction never reverts.
11. `sweep()`: **anyone** can call it, only on a terminated vault. The balance goes to the recovery address
    (for money that arrives later). With the recovery wallet connected, the site's "Move to your new vault" adds a
    system transfer to the same transaction: the swept amount goes from the recovery address to the new vault's deposit
    address. Only recovery signs; the program does not change. The site checks that the target is an open vault of this
    program with guardian and recovery confirmed, and that its owner and guardian are not keys of the old vault.
    The watcher sends an alert when SOL arrives at a closed vault.
12. `sweep_token()`: before termination **only the owner or guardian**, after termination anyone.
    Sends all tokens in a token account owned by the sol PDA or the vault account to a token account owned by the
    recovery address (`transfer_checked`, Token and Token-2022). A source with another owner is rejected with `BadSource`.
    Limit: someone who steals the recovery key cannot pull tokens without the owner or guardian.
    Tokens with transfer hooks are not supported. If the mint has a permanent delegate, that delegate can take the
    tokens at any time; the vault cannot prevent that.
13. `sweep_vault_excess()`: same signing rule as `sweep_token`. SOL sent by mistake to the vault (state) account itself,
    the part above the rent minimum, goes to the recovery address.

`execute_withdrawal` checks the destination's rent rule again at payment time (the destination may have changed
between the request and the payment).

There is no close instruction: the vault account is never closed, so it can never be set up again at the same address.
The normal ways out of a vault are a delayed withdrawal or an emergency rescue.

Events: VaultCreated, GuardianAccepted, RecoveryAccepted, WithdrawalRequested, WithdrawalCancelled,
WithdrawalExecuted, ConfigProposed, ConfigCancelled, ConfigApplied, Rescued, Swept, TokenSwept (and the excess SOL sweep).
Monitoring reads the account state, not the events (logs).

## Deliberately left out
- If both the owner and guardian are lost, the money stays locked. `recovery_claim` was not added
  because it opens a new attack surface.
- Changing the owner key: rescue and open a new vault.
- In-program Falcon (or other post-quantum) signature verification: deliberately not added (December 2026 decision).
  The program checks signers only with `is_signer`; Solana's planned built-in backup key registry (PQ Key Registry,
  first quarter of 2027) works at the network level, so the program should benefit from it unchanged.
  This is an inference: once the registry specification is published, it must be checked before `--final` on mainnet.

## Website requirements
- **Network gate:** no default network. A striped "TEST NETWORK · FAKE MONEY" strip on devnet.
  The program ID is built in. On mainnet the site works only if both hold:
  1. The program is immutable (loader allowlist: the upgradeable loader with its authority removed, or BPFLoader2).
  2. The SHA-256 of the deployed program (trailing zeros removed) equals `EXPECTED_PROGRAM_SHA256.mainnet` in the code.
     While that value is `null`, mainnet is closed.
- **Signing:** the site simulates the transaction first, asks the wallet only to sign (`solana:signTransaction`), checks
  that the signed transaction's instructions and fee payer are the ones requested, then sends it itself.
- **Hosting:** the page refuses to run inside a frame (in JS); the server must also send
  `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`.
  The production build removes localhost addresses from the CSP. Every build writes `dist/SHA256SUMS`
  (file hashes and one site hash); the build is reproducible.
- **Setup wizard:**
  - Three-separate-seeds checklist.
  - Recovery address checks: on the curve, a system account or empty, last 4 characters typed by hand.
  - Delay picker (default 48 hours), summary screen, creation.
  - Guardian confirmation. The guardian must hold at least 0.01 SOL.
  - Recovery confirmation. The recovery address must hold at least 0.002 SOL.
  - Before the first deposit: check the vault outside the site (Explorer or the watcher), then confirm.
  - Vault Card download.
  - The deposit address ("SOL ONLY") is not shown until all of the above is done.
- **Dashboard:**
  - Status lights: guardian confirmed, recovery confirmed, guardian balance, program immutability.
  - Full-screen red alarm when a request is pending. Exact local time and a countdown by chain time.
  - Main button "EMERGENCY RESCUE", secondary "Cancel (if I opened it by mistake)".
- A plain-language summary with full addresses before every signature, and the note "your wallet may show 'no balance changes'".
- Vault finder: `getProgramAccounts` by owner, guardian or recovery address.
- Closed vault: next steps, sweep, and "Move to your new vault" for the recovery wallet.
- RPC setting under "Advanced", with a warning.
- Documentation inside the site at `#/docs`.

## Watcher (watch.mjs)
Node, no keys. Reads the vault account, decodes it and shows its configuration (independent verification).
On its first run for a vault it asks the user to confirm the addresses; if they do not, it stops and says not to deposit.
On a pending request, a setting change, termination, a balance drop, SOL arriving at a closed vault, or a configuration
that differs from the saved copy, it beeps and prints an alert, and optionally sends an ntfy.sh notification (as JSON).
For a pending request it reminds in stages: first sight, half time, 2 hours left, 30 minutes left, unlocked. If a
notification cannot be sent it retries on the next check. It can use a different RPC from the site.

## Rescue tool (rescue.mjs)
Node, works without the website. Actions: `status` (read only), `rescue`, `cancel`, `cancel-config`, `sweep`.
Reads a Solana CLI keypair file, shows the vault as the chain sees it, asks the user to type `RESCUE` (or `YES`),
simulates, then sends with a priority fee. Money can only go to the recovery address recorded on-chain.
Hardware wallets are not supported.

## Release
1. Devnet: build with `--features devnet` (SBPF v3; since SIMD-0500, v0-v2 cannot be deployed), deploy, try every flow. 6 December 2026: deployed to devnet, then upgraded to the renamed Lockout build (hash 3a3cb6be…).
2. Mainnet: build without features (the build is reproducible; the same source gives the same hash), deploy with the
   same program ID, write the IDL on-chain and remove the IDL authority, make it immutable with
   `solana program set-upgrade-authority <ID> --final`.
3. Get the deployed hash with `node web/program-hash.mjs --rpc <mainnet RPC>`, compare it with the local build's hash,
   write it to `EXPECTED_PROGRAM_SHA256.mainnet` and rebuild the site.
4. Try a small amount first.

## Changes from Version 1
- `close_vault` removed: a closed vault could be recreated by an attacker. `rescue` now closes the vault for good.
- SOL sits in a separate system-owned PDA and payments are ordinary transfers (so exchanges see them).
- Address rules added: executable accounts, token accounts and sysvars are rejected.
- An impossible recovery transfer is skipped, not reverted.
- On mainnet the minimum delay is 24 hours and a setting change waits at least 48 hours.
- Requests and setting changes expire if not applied within 7 days of unlocking.
- Cancels do not fail when nothing is pending.
- `accept_recovery`, `sweep` and `sweep_token` added; a version field and reserved space added.
- After the audit: `sweep_vault_excess` added; `sweep_token` needs the owner or guardian before termination;
  separate counters for withdrawals and settings (`w_nonce`, `c_nonce`); rent check at payment time; mainnet constants
  verified by a separate test; the site pins the program hash.
