// End-to-end check of src/vault.js against a real validator running the devnet build:
//   solana-test-validator --upgradeable-program 5juQ... program/target/deploy/lockout-devnet.so none
//   node test/e2e.mjs [rpc]            (default http://127.0.0.1:8899)
//   E2E_WAIT=1 node test/e2e.mjs       also waits 10 minutes to run a real execute_withdrawal
//   E2E_FUNDER=<keypair.json> node test/e2e.mjs https://api.devnet.solana.com
//     devnet: funds throwaway wallets from that keypair (no faucet), uses 1/10 amounts,
//     expects the program to still be upgradeable, and returns leftover SOL to the funder.
// Uses throwaway keypairs and airdrops only. Never point this at mainnet.
import assert from "node:assert/strict";
import {
  Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import { readFileSync } from "node:fs";
import * as V from "../src/vault.js";

const rpc = process.argv[2] || "http://127.0.0.1:8899";
if (/mainnet/i.test(rpc)) throw new Error("refusing to run against mainnet");
const FUNDER = process.env.E2E_FUNDER
  ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.E2E_FUNDER, "utf8"))))
  : null;
// Public devnet RPC rate-limits hard: space requests out and confirm over HTTP (no websocket).
let nextSlot = 0;
const throttle = (info, init, fetch) => {
  const now = Date.now(), at = Math.max(now, nextSlot);
  nextSlot = at + 300;
  setTimeout(() => fetch(info, init), at - now);
};
const c = new Connection(rpc, FUNDER ? { commitment: "confirmed", fetchMiddleware: throttle } : "confirmed");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UNIT = FUNDER ? LAMPORTS_PER_SOL / 10 : LAMPORTS_PER_SOL;
async function airdrop(pk, sol) {
  if (FUNDER) {
    await send(FUNDER, SystemProgram.transfer({ fromPubkey: FUNDER.publicKey, toPubkey: pk, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
    return;
  }
  const sig = await c.requestAirdrop(pk, sol * LAMPORTS_PER_SOL);
  await c.confirmTransaction(sig, "confirmed");
}
async function send(payer, ...ixs) {
  if (!FUNDER) return sendAndConfirmTransaction(c, new Transaction().add(...ixs), [payer], { commitment: "confirmed" });
  // preflight simulation still runs, so program errors arrive with their logs as before
  const sig = await c.sendTransaction(new Transaction().add(...ixs), [payer], { preflightCommitment: "confirmed" });
  for (let i = 0; i < 90; i++) {
    await sleep(1500);
    const st = (await c.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`transaction ${sig} failed: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return sig;
  }
  throw new Error(`transaction ${sig} not confirmed in time`);
}
async function fails(promise, code) {
  try {
    await promise;
  } catch (e) {
    const logs = (e.logs || e.transactionLogs || []).join("\n") + String(e.message);
    assert.ok(logs.includes(code), `expected ${code}, got: ${logs.slice(0, 500)}`);
    return;
  }
  assert.fail(`expected failure ${code}`);
}
const bal = (pk) => c.getBalance(pk, "confirmed");
const step = (s) => console.log("✔", s);

const owner = Keypair.generate(), guardian = Keypair.generate(), recovery = Keypair.generate();
const thief = Keypair.generate();
let vault = null;
try {
if (FUNDER) {
  for (const [k, a] of [[owner, 1], [guardian, 0.05], [recovery, 0.02], [thief, 0.05]]) await airdrop(k.publicKey, a);
} else {
  await Promise.all([airdrop(owner.publicKey, 20), airdrop(guardian.publicKey, 1), airdrop(recovery.publicKey, 1), airdrop(thief.publicKey, 1)]);
}

const status = await V.programStatus(c);
assert.equal(status.deployed, true);
if (FUNDER) {
  // devnet keeps its upgrade authority; the site must say so (mainnet would refuse it)
  assert.equal(status.upgradeable, true, "devnet program still has an upgrade authority");
  step("program deployed and correctly reported as upgradeable (devnet)");
} else {
  // the validator was started with upgrade authority "none"
  assert.equal(status.upgradeable, false, "an immutable program must not be reported as upgradeable");
  step("program deployed and reported as immutable");
}

const vaultId = V.randomVaultId();
vault = V.vaultAddress(owner.publicKey, vaultId);
const sol = V.solAddress(vault);
await send(owner, V.createVaultIx({ owner: owner.publicKey, vaultId, guardian: guardian.publicKey, recovery: recovery.publicKey, delay: 600 }));
let s = await V.fetchVault(c, vault);
assert.ok(s.owner.equals(owner.publicKey) && s.guardian.equals(guardian.publicKey) && s.recovery.equals(recovery.publicKey));
assert.equal(s.vaultId, vaultId);
assert.equal(s.delay, 600);
step("create_vault with a random id, decoded state matches");

await fails(send(owner, V.createVaultIx({ owner: owner.publicKey, vaultId: 1n, guardian: guardian.publicKey, recovery: recovery.publicKey, delay: 599 })), "BadDelay");
step("delay below the devnet minimum is rejected");

await send(guardian, V.acceptGuardianIx({ vault, guardian: guardian.publicKey }));
await send(recovery, V.acceptRecoveryIx({ vault, recovery: recovery.publicKey }));
s = await V.fetchVault(c, vault);
assert.ok(s.guardianAccepted && s.recoveryAccepted);
step("guardian and recovery accepted");

await send(owner, SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: sol, lamports: 5 * UNIT }));
assert.equal(await bal(sol), 5 * UNIT);
step("deposit = plain transfer to the SOL address");

const found = await V.findVaults(c, guardian.publicKey);
assert.ok(found.some((f) => f.address.equals(vault) && f.roles.includes("guardian")));
const foundR = await V.findVaults(c, recovery.publicKey);
assert.ok(foundR.some((f) => f.address.equals(vault) && f.roles.includes("recovery")));
step("findVaults finds it by guardian and by recovery");

const dest = Keypair.generate().publicKey;
await send(owner, V.requestWithdrawalIx({ vault, owner: owner.publicKey, destination: dest, amount: 2n * BigInt(UNIT) }));
s = await V.fetchVault(c, vault);
assert.equal(s.withdrawal.amount, 2n * BigInt(UNIT));
assert.ok(s.withdrawal.destination.equals(dest));
assert.equal(s.withdrawal.unlockAt - s.withdrawal.requestedAt, 600);
const now = await V.chainTime(c);
assert.ok(Math.abs(now - s.withdrawal.requestedAt) < 120, "chain time is close to the request time");
step("request_withdrawal recorded amount, destination and unlock time");

await fails(send(owner, V.executeWithdrawalIx({ vault, owner: owner.publicKey, destination: dest })), "StillLocked");
await fails(send(thief, V.cancelWithdrawalIx({ vault, signer: thief.publicKey })), "Unauthorized");
await send(guardian, V.cancelWithdrawalIx({ vault, signer: guardian.publicKey }));
assert.equal((await V.fetchVault(c, vault)).withdrawal, null);
step("execute before unlock fails; stranger cannot cancel; guardian cancels");

const newG = Keypair.generate().publicKey, newR = Keypair.generate().publicKey;
await send(owner, V.proposeConfigIx({ vault, owner: owner.publicKey, guardian: newG, recovery: newR, delay: 3600 }));
s = await V.fetchVault(c, vault);
assert.ok(s.config.guardian.equals(newG) && s.config.recovery.equals(newR));
assert.equal(s.config.delay, 3600);
await fails(send(owner, V.applyConfigIx({ vault, owner: owner.publicKey, newRecovery: newR })), "StillLocked");
await send(owner, V.cancelConfigIx({ vault, signer: owner.publicKey }));
assert.equal((await V.fetchVault(c, vault)).config, null);
step("propose_config recorded; apply before unlock fails; cancel_config clears it");

// token accidentally sent to the vault address -> swept to recovery
const { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } = await import("./spl-mini.mjs");
const mint = await createMint(c, owner);
const vaultAta = await getOrCreateAssociatedTokenAccount(c, owner, mint, sol);
await mintTo(c, owner, mint, vaultAta, 1234n);
const recAta = V.ataAddress(recovery.publicKey, mint);
await send(thief, V.createAtaIdempotentIx({ payer: thief.publicKey, owner: recovery.publicKey, mint, tokenProgram: V.TOKEN_PROGRAM_ID }));
await fails(send(thief, V.sweepTokenIx({ vault, signer: thief.publicKey, mint, from: vaultAta, to: recAta, tokenProgram: V.TOKEN_PROGRAM_ID })), "Unauthorized");
await send(guardian,
  V.sweepTokenIx({ vault, signer: guardian.publicKey, mint, from: vaultAta, to: recAta, tokenProgram: V.TOKEN_PROGRAM_ID }),
);
assert.equal(await getAccount(c, recAta), 1234n);
step("sweep_token: stranger refused before termination; guardian sweeps tokens to recovery");

// SOL sent by mistake to the state account itself -> recovery (owner/guardian before termination)
const recB = await bal(recovery.publicKey);
await send(owner, SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: vault, lamports: 50_000_000 }));
await fails(send(thief, V.sweepVaultExcessIx({ vault, signer: thief.publicKey, recovery: recovery.publicKey })), "Unauthorized");
await send(owner, V.sweepVaultExcessIx({ vault, signer: owner.publicKey, recovery: recovery.publicKey }));
assert.equal(await bal(recovery.publicKey), recB + 50_000_000);
step("sweep_vault_excess: stray SOL on the state account goes to recovery");

const localSo = readFileSync(new URL("../../program/target/deploy/lockout-devnet.so", import.meta.url));
assert.equal(await V.programHash(c), await V.programBytesHash(localSo));
step("on-chain program hash equals the local devnet build");

if (process.env.E2E_WAIT) {
  await send(owner, V.requestWithdrawalIx({ vault, owner: owner.publicKey, destination: dest, amount: BigInt(UNIT) }));
  const unlock = (await V.fetchVault(c, vault)).withdrawal.unlockAt;
  console.log("  waiting for unlock (~10 min)…");
  while ((await V.chainTime(c)) < unlock + 2) await new Promise((r) => setTimeout(r, 15_000));
  await send(owner, V.executeWithdrawalIx({ vault, owner: owner.publicKey, destination: dest }));
  assert.equal(await bal(dest), UNIT);
  step("execute_withdrawal after the real delay paid the destination");
}

const recBefore = await bal(recovery.publicKey);
const inVault = await bal(sol);
await fails(send(thief, V.rescueIx({ vault, signer: thief.publicKey, recovery: recovery.publicKey })), "Unauthorized");
await send(guardian, V.rescueIx({ vault, signer: guardian.publicKey, recovery: recovery.publicKey }));
s = await V.fetchVault(c, vault);
assert.ok(s.terminated);
assert.equal(await bal(recovery.publicKey), recBefore + inVault);
assert.equal(await bal(sol), 0);
step("guardian rescue: everything to recovery, vault terminated");

await send(owner, SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: sol, lamports: UNIT }));
await send(thief, V.sweepIx({ vault, recovery: recovery.publicKey }));
assert.equal(await bal(recovery.publicKey), recBefore + inVault + UNIT);
await fails(send(owner, V.requestWithdrawalIx({ vault, owner: owner.publicKey, destination: dest, amount: 1n })), "Terminated");
step("late deposit swept to recovery by a stranger; terminated vault refuses requests");

console.log("\nE2E OK");
} finally {
  // runs even when a step fails, so throwaway wallets never keep the funder's devnet SOL
  if (FUNDER) {
    for (const k of [owner, guardian, recovery, thief]) {
      try {
        const left = await bal(k.publicKey);
        if (left > 5000) await send(k, SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: FUNDER.publicKey, lamports: left - 5000 }));
      } catch (e) {
        console.log(`  could not return SOL from ${k.publicKey.toBase58()}: ${e.message}`);
      }
    }
    console.log(`  leftover SOL returned to funder${vault ? `; vault ${vault.toBase58()} stays on chain` : ""}`);
  }
}
