<p align="center">
  <img src="web/public/logo.svg" width="96" alt="Lockout logo">
</p>

<h1 align="center">Lockout</h1>

<p align="center">
  <b>Your key can be stolen. Your SOL still waits.</b><br>
  A non-custodial timelock vault for SOL on Solana, with a guardian key and a cold recovery address.
</p>

<p align="center">
  <img alt="Network" src="https://img.shields.io/badge/network-devnet%20only-orange">
  <img alt="Audit" src="https://img.shields.io/badge/audit-not%20audited-red">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="Anchor" src="https://img.shields.io/badge/Anchor-1.2.1-6b46c1">
</p>

> **Status: devnet only, not audited.** Do not send real money. Mainnet is closed in the site until the
> program is deployed, made immutable and its hash is pinned (see [Release](#release)).

---

## Contents

- [What it is](#what-it-is)
- [How it works](#how-it-works)
- [The three keys](#the-three-keys)
- [Threat model](#threat-model)
- [What makes it different](#what-makes-it-different)
- [Try the demo](#try-the-demo)
- [Try it on devnet](#try-it-on-devnet)
- [Repository layout](#repository-layout)
- [On-chain program](#on-chain-program)
- [Website](#website)
- [Watcher: watch.mjs](#watcher-watchmjs)
- [Emergency without the site: rescue.mjs](#emergency-without-the-site-rescuemjs)
- [Verifying what you run](#verifying-what-you-run)
- [Tests](#tests)
- [Release](#release)
- [Deliberately left out](#deliberately-left-out)
- [Reporting a security issue](#reporting-a-security-issue)
- [License](#license)

Full design and every rule: [SPEC.md](SPEC.md). The same documentation is also inside the site at `#/docs`.

---

## What it is

Most wallets have one key. Whoever holds it can take everything at once. Lockout puts SOL in a vault
where **nothing leaves early**:

- Every withdrawal is **announced on-chain first** and then waits out a delay you choose
  (at least 24 hours on mainnet, up to 30 days).
- During that delay, you or your guardian can press **Emergency rescue**: the whole balance goes, in one
  transaction, to your **recovery address**, a cold wallet you fixed when you created the vault.
- The rescue can send money **only** to that recovery address. A thief who steals a key cannot redirect it.

There is no company, server, operator, token or fee in the loop. The rules live in the on-chain program,
the website only prepares transactions, and your own wallet signs them. The site holds no keys and stores
no vaults; if it disappears, the vault and the command-line tools still work.

The name comes from Solana's Tower BFT, where every vote is *locked out* for a period that doubles with
each new vote. The logo's nested shackles stand for those growing lockouts.

## How it works

```
  deposit            request_withdrawal            delay (e.g. 48 h)              execute_withdrawal
 ───────►  VAULT  ─────────────────────►  PENDING  ───────────────────►  UNLOCKED  ───────────────────►  destination
                                             │
                                             │  rescue (owner or guardian), any time before unlock
                                             ▼
                                     RECOVERY ADDRESS   (vault closes for good)
```

1. **Set up.** The owner creates the vault and names a guardian, a recovery address and a delay.
   The guardian and the recovery wallet each sign once to confirm they exist and are controlled.
   Only then does the site show the deposit address.
2. **Deposit.** A normal SOL transfer to the vault's deposit address. Exchanges see an ordinary transfer.
3. **Withdraw.** The owner opens a request (amount and destination). It unlocks after the delay and must
   be completed within 7 days of unlocking, or it expires.
4. **Watch.** A small script holding no keys checks the vault and alerts your phone when a request appears.
5. **React.** If you did not open the request, press **Emergency rescue**. All SOL goes to recovery and the
   vault closes. If you opened it by mistake, **Cancel** instead.

Setting changes (new guardian, new recovery, new delay) also wait, at least 48 hours on mainnet and never
less than the current delay, so a thief cannot quietly swap in their own recovery address.

## The three keys

Use **three separate seed phrases**, ideally on three separate devices. Three accounts derived from the same
12 or 24 words fall together.

| Role | What it should be | Can | Cannot |
|---|---|---|---|
| **Owner** | Everyday hot wallet | Open and complete withdrawals, propose setting changes, rescue | Skip the delay |
| **Guardian** | Its own seed, ideally a hardware wallet | Cancel pending requests, rescue | Withdraw, or send money anywhere but recovery |
| **Recovery** | Cold wallet, **not** an exchange address | Receive the rescue | Anything else: it signs once at setup and has no other power |

**Core rule:** money that leaves without waiting can only go to the recovery address. Every other
destination waits out the delay.

## Threat model

| What is stolen | What the attacker can do | What you do |
|---|---|---|
| Owner key | Open a request and wait | **Emergency rescue** within the delay. Money goes to recovery |
| Guardian key | Cancel requests; rescue, but only to *your* recovery | Owner rescues, then opens a new vault |
| Recovery key | Nothing on the vault | **Do not rescue.** Change the recovery address (delayed setting change) |
| Any two keys | Everything | Cannot be protected, hence three separate seeds |
| Program upgrade authority | Everything | On mainnet it is removed (`--final`); the site refuses a program that still has one |
| Fake website | Writes its own guardian and recovery at creation | Check the vault outside the site (Explorer or `watch.mjs`) before the first deposit; the site enforces this step |
| Hacked website | Asks you to sign harmful transactions, hides the rescue button | Your wallet shows what you sign; the delay and the watcher still protect you; `rescue.mjs` works without the site |

Protection only works if someone is watching, so the watcher is part of the setup.
At the exact unlock moment there is no guaranteed winner between a withdrawal and a rescue: rescue early.

## What makes it different

- **Funds never sit with a company.** No custodian, no multisig operator, no backend.
- **Even a stolen guardian key can only push money to your own recovery wallet.**
- **Setting changes are delayed too,** so the recovery address cannot be swapped silently.
- **Late money is never lost.** SOL or tokens that arrive after a rescue, or land on the wrong account, can
  only be swept to recovery, and the site can pass them on to your new vault in the same transaction.
- **The site checks the program itself.** On mainnet it works only if the program is immutable and its code
  hash matches the one built into the site.
- **Everything works without the site:** a watcher and a rescue CLI ship in this repository.

A comparison with multisigs, hardware wallets and exchanges is in the site's docs (`#/docs/different`).

## Try the demo

Live: **https://lockout-psi.vercel.app/demo**

`demo.html` lets you play the thief: one full-screen vault, four attacks, and a clock you can drag. It needs no wallet.
It is a simulation that follows the program's checks (`src/demo/sim.js`); it does not run the on-chain program.
Every move is signed and verified with a real Ed25519 key made in the tab (`src/demo/signed.js`), and a small lab lets
you try to fake a signature. The lab also shows Falcon-512, a post-quantum scheme, for comparison only: the real
program does not use it. Locally: `npm run dev`, then `http://localhost:5220/demo.html`.

## Try it on devnet

1. Install a Solana wallet extension (any Wallet Standard wallet) and switch it to devnet.
2. Run the site locally (below) and choose **Devnet**. A striped "TEST NETWORK · FAKE MONEY" strip is shown.
3. Get devnet SOL from a faucet, create a vault with three different wallets and a short delay
   (devnet allows 10 minutes), then try a withdrawal, a cancel and a rescue.

Program ID (same on devnet and the future mainnet deployment):

```
5juQxJn5rLfNFqpVgD9eBXfiwGd5ub1z2RLCDDzjJKHB
```

## Repository layout

```
program/                     On-chain program (Rust, Anchor 1.2.1)
  programs/lockout/src/      lib.rs: all instructions, accounts and checks
  programs/lockout/tests/    litesvm tests (devnet and mainnet constants)
  build.sh                   test / devnet / build (mainnet) targets
web/                         Static website (Vite, no framework)
  src/main.js                UI, network gate, transaction flow
  src/vault.js               Instruction encoders, account decoder, PDAs, limits, errors
  src/docs.js                In-site documentation (#/docs)
  demo.html, src/demo/       "Rob this vault": the simulated demo, no wallet or network
  src/wallet.js              Wallet Standard connection
  src/dev-wallet.js          Localnet-only test wallet (never in production builds)
  watch.mjs                  Watcher: alerts on requests, holds no keys
  rescue.mjs                 Emergency CLI: status, rescue, cancel, cancel-config, sweep
  program-hash.mjs           Hash of a local .so or of the deployed program
  site-hash.mjs              Writes/checks dist/SHA256SUMS
  test/                      Unit, end-to-end and CLI tests
SPEC.md                      Full specification and threat model
```

## On-chain program

### Accounts

- **Vault (state):** PDA `["vault", owner, vault_id (u64 LE)]`, 336 bytes, owned by the program and never
  closed, so it can never be recreated at the same address.
- **Deposit address:** PDA `["sol", vault]`, owned by the system program with no data. SOL sits here and
  payments use `invoke_signed` system transfers.

The vault has **no private key**. Both addresses are program-derived; only the program's rules can move the money.

### Instructions

Every instruction has a single signer.

| Instruction | Signer | What it does |
|---|---|---|
| `create_vault(vault_id, guardian, recovery, delay)` | Owner | Creates the vault |
| `accept_guardian` | Guardian | Confirms the guardian |
| `accept_recovery` | Recovery | Confirms the recovery address |
| `request_withdrawal(amount)` | Owner | Opens a request to a destination; unlocks after the delay |
| `cancel_withdrawal` | Owner or guardian | Deletes the pending request (no error if none) |
| `execute_withdrawal` | Owner | Pays out after unlock, within 7 days |
| `propose_config(guardian, recovery, delay)` | Owner | Proposes a setting change; waits `max(delay, CONFIG_MIN_WAIT)` |
| `cancel_config` | Owner or guardian | Deletes the pending change (no error if none) |
| `apply_config` | Owner | Applies it after the wait; a new guardian or recovery must confirm again |
| `rescue` | Owner or guardian | Sends everything to recovery and closes the vault for good; never reverts |
| `sweep` | Anyone | On a closed vault: sends late SOL to recovery |
| `sweep_token` | Owner/guardian (anyone after close) | Sends SPL tokens (Token and Token-2022) to recovery's token account |
| `sweep_vault_excess` | Owner/guardian (anyone after close) | Sends SOL sent by mistake to the state account to recovery |

### Constants

| | devnet build | mainnet build |
|---|---|---|
| Shortest withdrawal delay | 10 minutes | 24 hours |
| Shortest wait for a setting change | 10 minutes | 48 hours |
| Longest delay | 30 days | 30 days |
| Time to complete after unlock | 7 days | 7 days |

### Address rules

The recovery address and any withdrawal destination must be owned by the system program (or not exist yet),
not executable, and have empty data. They must not be the vault, the deposit address or the default key.
This rejects token accounts, programs, sysvars and other program accounts. Owner, guardian and recovery must all differ.

### Building

On Linux or WSL, with Anchor 1.2.1 and the Solana CLI installed:

```bash
cd program && ./build.sh test
```

| Command | Output |
|---|---|
| `./build.sh test` | litesvm tests with devnet constants, plus a separate mainnet-constants test |
| `./build.sh devnet` | `target/deploy/lockout-devnet.so` |
| `./build.sh build` | `target/deploy/lockout.so` (mainnet constants) and the IDL |

- Builds produce **SBPF v3** (platform-tools v1.57). Since SIMD-0500, devnet and mainnet no longer accept
  v0-v2 deployments.
- The tests load the same v3 binary with litesvm 0.18 and need Rust 1.97.1:
  `rustup toolchain install 1.97.1 --profile minimal`.
- The build is **reproducible**: the same source gives the same hash.
- The program keypair is not in this repository. To build a deployable binary, set `PROGRAM_KEYPAIR` to its
  path; without it the build still works, which is all you need to check that the source matches the deployed hash.

Whenever the program changes, copy `program/target/idl/lockout.json` to `web/test/idl.json` and run `npm test` in `web/`.

### Deployments

| Network | Status |
|---|---|
| Devnet | Deployed 6 Dec 2026, upgraded the same day to the Lockout build. Trimmed program hash `3a3cb6be9c219343ba4d7205935b3edad14291fb5537b7ed91a03a6bf8963d15`. Upgradeable (devnet only) |
| Mainnet | **Not deployed** |

## Website

```bash
cd web
npm install
npm run dev        # http://localhost:5220
npm run build      # dist/ + dist/SHA256SUMS
```

The output in `dist/` is static and runs on any host or IPFS.

**Transaction flow:** every transaction is simulated first, then the wallet is asked only to *sign*
(`solana:signTransaction`). The site checks that the signed transaction has exactly the requested instructions
and fee payer, and sends it itself. A plain-language summary with full addresses is shown before every signature.

**Network gate:** there is no default network. On mainnet the site works only if the program is immutable
**and** its SHA-256 equals `EXPECTED_PROGRAM_SHA256.mainnet` in `src/main.js`. While that value is `null`, mainnet is closed.

**Setup wizard:** three-seeds checklist; recovery address checks (on curve, system account or empty, last 4
characters typed by hand); delay picker; guardian and recovery confirmations; an outside-the-site check
before the first deposit; a downloadable Vault Card. The deposit address ("SOL ONLY") appears only after all of that.

**Dashboard:** status lights, a full-screen red alarm with a countdown when a request is pending,
**EMERGENCY RESCUE** as the main button and **Cancel** as the secondary one. For closed vaults: next steps,
sweep, and **Move to your new vault** for the recovery wallet.

**Hosting headers:** `frame-ancestors` does not work in a meta tag, so the server must send:

```
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
```

**Testing without a wallet extension:** open `http://localhost:5220/?devwallet#/localnet` with a local
validator running. A "Dev Wallet (localnet)" appears that signs without asking and only on localnet.
In the console, `devWallet.fresh()` switches to a new key and `devWallet.use([...])` to a known test key.
It loads only under `npm run dev`; `npm run build` fails if it ever reaches the bundle.

Local validator:

```bash
solana-test-validator --reset --upgradeable-program 5juQxJn5rLfNFqpVgD9eBXfiwGd5ub1z2RLCDDzjJKHB program/target/deploy/lockout-devnet.so none
```

## Watcher: watch.mjs

Alerts you when something happens to a vault. Holds no keys and can use a different RPC from the site.

```bash
cd web
node watch.mjs <VAULT> --net mainnet --ntfy <unguessable-topic>
```

- **First run:** reads the addresses from the chain, shows them and asks you to confirm with `yes`.
  If you answer `no`, it stops and tells you **not to deposit**.
- **Alerts on:** a pending withdrawal, a setting change, closing, a balance drop, SOL arriving at a closed
  vault, or a configuration that differs from the saved copy.
- **Reminders for a pending request:** first sight, half time, 2 hours left, 30 minutes left, unlocked.
- **Phone alerts:** install the ntfy app and subscribe to the same topic. Failed notifications are retried.
- Options: `--rpc URL`, `--interval SECONDS` (default 30). Run it on a machine that stays on.

## Emergency without the site: rescue.mjs

If the site is down or hacked, rescue, cancel and sweep work from the command line. It reads a Solana CLI
keypair file; the key never leaves the computer and is never printed. Money can only go to the recovery address
recorded on-chain.

```bash
cd web
node rescue.mjs <VAULT> status --net mainnet
node rescue.mjs <VAULT> rescue --net mainnet --keypair path/to/guardian.json
```

| Action | Who signs | Effect |
|---|---|---|
| `status` | nobody | Prints the vault as the chain sees it |
| `rescue` | owner or guardian | Everything to recovery, vault closes |
| `cancel` | owner or guardian | Deletes the pending withdrawal |
| `cancel-config` | owner or guardian | Deletes the pending setting change |
| `sweep` | anyone | Late SOL on a closed vault to recovery |

You must type `RESCUE` (or `YES`) to confirm; `--yes` skips it for scripts. The transaction is simulated
first and sent with a priority fee. Options: `--net devnet|mainnet|localnet`, `--rpc URL`. Hardware wallets are not supported.

## Verifying what you run

- **Program:** `node web/program-hash.mjs program/target/deploy/lockout.so` hashes a local build;
  `node web/program-hash.mjs --rpc <URL>` hashes the deployed program. They must match.
- **Site:** every `npm run build` writes the SHA-256 of each file and one site hash to `dist/SHA256SUMS`.
  Compare a hosted copy with `node web/site-hash.mjs <downloaded-folder>`.
  Independent mirrors and an IPFS copy are not published yet.
- **Vault:** before the first deposit, check the owner, guardian and recovery addresses in an explorer or with `watch.mjs`.

## Tests

| Suite | Command | Covers |
|---|---|---|
| Program | `cd program && ./build.sh test` | All instructions, address rules, delays, expiry, rescue, sweeps (litesvm) |
| Mainnet constants | included above | The mainnet build's limits |
| Unit | `cd web && npm test` | Encoders and decoder against the IDL; the demo's rules and signatures |
| End-to-end, localnet | `cd web && npm run e2e` | Full flows against a local validator |
| End-to-end, devnet | see below | Same flows on devnet with 1/10 amounts |
| Rescue CLI | `cd web && node test/rescue-cli.mjs` | `rescue.mjs` actions on localnet |

Devnet end-to-end run (funds come from your own devnet wallet, leftovers are returned; `E2E_WAIT=1`
also completes a withdrawal after the real 10-minute wait):

```powershell
cd web; $env:E2E_FUNDER = "<path to a funded devnet keypair file>"; node test/e2e.mjs https://api.devnet.solana.com
```

## Release

1. **Devnet:** `./build.sh devnet`, deploy, try every flow with fake money. *(Done.)*
2. **Audit:** an independent security review before mainnet. After `--final`, bugs cannot be fixed.
3. **Mainnet:** `./build.sh build`, deploy with the same program ID, write the IDL on-chain
   (`anchor idl init`) and remove the IDL authority, then make the program immutable:
   `solana program set-upgrade-authority 5juQ… --final -u mainnet-beta`.
4. **Pin the hash:** compare the deployed hash with the local build, write it to
   `EXPECTED_PROGRAM_SHA256.mainnet`, rebuild the site.
5. **Start small.**

## Deliberately left out

- **No recovery-only claim.** If both the owner and the guardian are lost, the money stays locked; a claim
  path for the recovery key would open a new attack surface.
- **No owner key rotation.** Rescue and open a new vault instead.
- **No in-program post-quantum signatures.** The program checks signers with `is_signer` only, so a
  network-level key registry should apply to it unchanged; this must be re-checked before mainnet.
- **No close instruction.** The vault account is never closed, so it cannot be set up again at the same address.

## Reporting a security issue

Please **do not** open a public issue for a vulnerability. Report it privately through GitHub's
**Security → Report a vulnerability** on this repository. A devnet bug bounty is planned; its scope and
rewards will be published here and on the site.

## License

[MIT](LICENSE)
