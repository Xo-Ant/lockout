# Lockout

A timelock vault for SOL on Solana. Even if your key is stolen, the money does not leave at once:
every withdrawal waits out a delay first. During that time you or your guardian wallet can send everything,
in one step, to your cold wallet (the recovery address). No company, no server, no operator.

Design and threat model: [SPEC.md](SPEC.md)

## Folders
| Folder | Contents |
|---|---|
| `program/` | On-chain program (Rust, Anchor 1.2.1) and its tests |
| `web/` | Static website (Vite), the watcher `watch.mjs`, the rescue tool `rescue.mjs`, tests |

The name comes from Solana's Tower BFT, where every vote is locked out for a period that doubles with each
new vote. The logo's nested shackles stand for those growing lockouts. Logo file: `web/public/logo.svg`.

## Program

On Linux or WSL, with Anchor 1.2.1 and the Solana CLI installed:

```powershell
cd program && ./build.sh test
```

| Command | What it does |
|---|---|
| `./build.sh test` | litesvm tests (devnet constants) + the mainnet constants test |
| `./build.sh devnet` | `target/deploy/lockout-devnet.so` (delay at least 10 min) |
| `./build.sh build` | `target/deploy/lockout.so` (mainnet: delay at least 24 h) + IDL |

Builds produce **SBPF v3** (platform-tools v1.57). Since SIMD-0500, devnet and mainnet no longer accept
v0-v2 program deployments. The tests load the same v3 binary with litesvm 0.18 (the test binary and the
deployed binary are byte for byte identical) and need Rust 1.97.1: `rustup toolchain install 1.97.1 --profile minimal`.

Program ID: `5juQxJn5rLfNFqpVgD9eBXfiwGd5ub1z2RLCDDzjJKHB`, the same on both networks.
Deployed on devnet (6 Dec 2026; upgraded the same day to the Lockout build, hash `3a3cb6be…`). The devnet upgrade authority is the project's devnet wallet; on mainnet it will be removed.
The program keypair is not in the repository. To deploy, point `PROGRAM_KEYPAIR` at it when building;
without it the build still works, for example to check that the source matches the deployed hash.

## Website

```powershell
cd web; npm install; npm run dev
```

- `npm test`: checks the encoder and decoder against the IDL.
- `npm run e2e`: end-to-end run on a local validator. The validator must be running (see below).
- Testing without a wallet extension: open `http://localhost:5220/?devwallet#/localnet` and a
  "Dev Wallet (localnet)" appears (`src/dev-wallet.js`). It keeps its key in localStorage, signs without asking,
  and signs only on localnet. In the console, `devWallet.fresh()` switches to a new key and `devWallet.use([...])`
  to a known test key. It loads only under `npm run dev`; `npm run build` fails if it ever reaches the bundle.
- End-to-end run on devnet: funds come from your own devnet wallet instead of the faucet, amounts are 1/10,
  and leftover SOL returns to the wallet at the end. With `E2E_WAIT=1` it also completes a withdrawal after the real 10-minute wait.

```powershell
cd web; $env:E2E_FUNDER = "<path to a funded devnet keypair file>"; node test/e2e.mjs https://api.devnet.solana.com
```
- `npm run build`: writes `dist/`, which runs on any static host or IPFS. The production build removes
  the localhost entries from the CSP.

**Hosting headers:** `frame-ancestors` does not work in a meta tag. Your server must send:

```
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
```

**Program hash:** `node program-hash.mjs [file.so]` prints the hash of a local build, `node program-hash.mjs --rpc <URL>`
the hash of the deployed program. Mainnet stays closed in the site until `EXPECTED_PROGRAM_SHA256.mainnet`
in `src/main.js` is set.

Whenever the program changes, copy `program/target/idl/lockout.json` to `web/test/idl.json`
and run `npm test`.

Local validator (for `npm run e2e` and the dev wallet):

```
solana-test-validator --reset --upgradeable-program 5juQxJn5rLfNFqpVgD9eBXfiwGd5ub1z2RLCDDzjJKHB program/target/deploy/lockout-devnet.so none
```

## Watcher (watch.mjs)

Alerts you when a request is opened. Holds no keys.

```powershell
cd web; node watch.mjs <VAULT> --net mainnet --ntfy <unguessable-topic>
```

For phone alerts, install the ntfy app and subscribe to the same topic.
Monitoring stops when the computer is off; run it on a machine that stays on.
On its first run for a vault it reads the addresses from the chain, shows them and asks you to confirm with "yes".
If you answer "no", it stops and tells you not to deposit. Other options: `--rpc URL`, `--interval SECONDS` (default 30).

## Emergency without the site (rescue.mjs)

If the site is down or hacked, rescue, cancel and sweep work from the command line. It uses a Solana CLI
keypair file; the key never leaves the computer and is never printed. Money can only go to the recovery
address recorded on-chain.

```powershell
cd web; node rescue.mjs <VAULT> status --net mainnet
```

```powershell
cd web; node rescue.mjs <VAULT> rescue --net mainnet --keypair path/to/guardian.json
```

Other actions: `cancel`, `cancel-config`, `sweep`. You are asked to type `RESCUE` to confirm (`--yes` skips it).
Hardware wallets are not supported. Test on a local validator: `node test/rescue-cli.mjs`.

## Verifying the site

The build is reproducible. `npm run build` writes the SHA-256 of every file and one "site hash" to
`dist/SHA256SUMS`. The files of a hosted copy can be compared with that list:
`node site-hash.mjs <downloaded-folder>`. Independent mirrors and an IPFS copy are not published yet.

## Release

1. **Devnet:** `./build.sh devnet`, then
   `solana program deploy target/deploy/lockout-devnet.so --program-id <keypair> -u devnet`.
   Try every flow on the site with fake money.
2. **Mainnet:** `./build.sh build` and deploy with the same program ID.
   Write the IDL on-chain (`anchor idl init`), then remove the IDL authority.
   Then make the program immutable:
   `solana program set-upgrade-authority 5juQ… --final -u mainnet-beta`.
   The site refuses to work on mainnet with a program that still has an upgrade authority.
3. Compare `node web/program-hash.mjs --rpc https://api.mainnet-beta.solana.com` with the local
   `node web/program-hash.mjs program/target/deploy/lockout.so`; if they match, set
   `EXPECTED_PROGRAM_SHA256.mainnet` and rebuild the site.
4. Try a small amount first.

> An independent security audit is recommended before mainnet. After `--final`, bugs cannot be fixed.
