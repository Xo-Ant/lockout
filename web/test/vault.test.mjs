// Checks the hand-written encoder/decoder in src/vault.js against the IDL the program build produced.
// Refresh test/idl.json from program/target/idl after every program change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import * as V from "../src/vault.js";

const idl = JSON.parse(readFileSync(new URL("./idl.json", import.meta.url)));
const k = () => Keypair.generate().publicKey;

test("program id and discriminators match the IDL", () => {
  assert.equal(idl.address, V.PROGRAM_ID.toBase58());
  for (const i of idl.instructions) assert.deepEqual(V.IX[i.name], i.discriminator, i.name);
  assert.equal(Object.keys(V.IX).length, idl.instructions.length);
  assert.deepEqual(V.VAULT_DISCRIMINATOR, idl.accounts.find((a) => a.name === "Vault").discriminator);
  for (const e of idl.errors) assert.equal(V.ERRORS[e.code][0], e.name, `error ${e.code}`);
});

test("every builder matches the IDL account order and flags", () => {
  const vault = k();
  const builders = {
    create_vault: () => V.createVaultIx({ owner: k(), vaultId: 5n, guardian: k(), recovery: k(), delay: 86400 }),
    accept_guardian: () => V.acceptGuardianIx({ vault, guardian: k() }),
    accept_recovery: () => V.acceptRecoveryIx({ vault, recovery: k() }),
    request_withdrawal: () => V.requestWithdrawalIx({ vault, owner: k(), destination: k(), amount: 1n }),
    cancel_withdrawal: () => V.cancelWithdrawalIx({ vault, signer: k() }),
    execute_withdrawal: () => V.executeWithdrawalIx({ vault, owner: k(), destination: k() }),
    propose_config: () => V.proposeConfigIx({ vault, owner: k(), guardian: k(), recovery: k(), delay: 86400 }),
    cancel_config: () => V.cancelConfigIx({ vault, signer: k() }),
    apply_config: () => V.applyConfigIx({ vault, owner: k(), newRecovery: k() }),
    rescue: () => V.rescueIx({ vault, signer: k(), recovery: k() }),
    sweep: () => V.sweepIx({ vault, recovery: k() }),
    sweep_token: () => V.sweepTokenIx({ vault, signer: k(), mint: k(), from: k(), to: k(), tokenProgram: V.TOKEN_PROGRAM_ID }),
    sweep_vault_excess: () => V.sweepVaultExcessIx({ vault, signer: k(), recovery: k() }),
  };
  for (const i of idl.instructions) {
    const built = builders[i.name]();
    assert.equal(built.keys.length, i.accounts.length, i.name);
    i.accounts.forEach((a, n) => {
      const key = built.keys[n];
      assert.equal(key.isWritable, !!a.writable, `${i.name}.${a.name} writable`);
      assert.equal(key.isSigner, !!a.signer, `${i.name}.${a.name} signer`);
      if (a.address) assert.equal(key.pubkey.toBase58(), a.address, `${i.name}.${a.name} address`);
      if (a.name === "sol") {
        const vaultIdx = i.accounts.findIndex((x) => x.name === "vault");
        assert.ok(key.pubkey.equals(V.solAddress(built.keys[vaultIdx].pubkey)), `${i.name}.sol derives from vault`);
      }
    });
    // args: 8-byte discriminator + borsh args
    const size = { u64: 8, i64: 8, pubkey: 32 };
    const argBytes = i.args.reduce((s, a) => s + size[a.type], 0);
    assert.equal(built.data.length, 8 + argBytes, `${i.name} data length`);
  }
});

test("create_vault encodes its arguments in borsh order", () => {
  const owner = k(), guardian = k(), recovery = k();
  const d = V.createVaultIx({ owner, vaultId: 0x0102030405060708n, guardian, recovery, delay: 172800 }).data;
  assert.equal(d.readBigUInt64LE(8), 0x0102030405060708n);
  assert.ok(new PublicKey(d.subarray(16, 48)).equals(guardian));
  assert.ok(new PublicKey(d.subarray(48, 80)).equals(recovery));
  assert.equal(d.readBigInt64LE(80), 172800n);
});

test("vault decoder offsets match the IDL layout", () => {
  const ty = idl.types.find((t) => t.name === "Vault").type.fields;
  const size = (t) => (t === "u8" || t === "bool" ? 1 : t === "pubkey" ? 32 : t === "u64" || t === "i64" ? 8 : t.array[1]);
  let off = 8;
  const at = {};
  for (const f of ty) { at[f.name] = off; off += size(f.type); }
  assert.equal(off, V.VAULT_SIZE);
  assert.equal(at.owner, V.OFFSET.owner);
  assert.equal(at.guardian, V.OFFSET.guardian);
  assert.equal(at.recovery, V.OFFSET.recovery);

  // build a synthetic account from the IDL offsets and decode it
  const buf = Buffer.alloc(V.VAULT_SIZE);
  Buffer.from(V.VAULT_DISCRIMINATOR).copy(buf, 0);
  const keys = { owner: k(), guardian: k(), recovery: k(), w_destination: k(), c_guardian: k(), c_recovery: k() };
  buf.writeBigUInt64LE(9n, at.w_nonce);
  buf.writeBigUInt64LE(11n, at.c_nonce);
  for (const [n, key] of Object.entries(keys)) key.toBuffer().copy(buf, at[n]);
  buf[at.version] = 1;
  buf.writeBigUInt64LE(77n, at.vault_id);
  buf.writeBigInt64LE(86400n, at.delay);
  buf[at.sol_bump] = 254;
  buf[at.guardian_accepted] = 1;
  buf[at.terminated] = 0;
  buf.writeBigUInt64LE(3n, at.nonce);
  buf[at.w_active] = 1;
  buf.writeBigUInt64LE(5_000_000_000n, at.w_amount);
  buf.writeBigInt64LE(100n, at.w_requested_at);
  buf.writeBigInt64LE(200n, at.w_unlock_at);
  buf[at.c_active] = 1;
  buf.writeBigInt64LE(600n, at.c_delay);
  buf.writeBigInt64LE(300n, at.c_unlock_at);

  const v = V.decodeVault(buf);
  assert.ok(v.owner.equals(keys.owner) && v.guardian.equals(keys.guardian) && v.recovery.equals(keys.recovery));
  assert.equal(v.vaultId, 77n);
  assert.equal(v.delay, 86400);
  assert.equal(v.solBump, 254);
  assert.equal(v.guardianAccepted, true);
  assert.equal(v.recoveryAccepted, false);
  assert.equal(v.nonce, 3n);
  assert.equal(v.withdrawal.amount, 5_000_000_000n);
  assert.ok(v.withdrawal.destination.equals(keys.w_destination));
  assert.equal(v.withdrawal.requestedAt, 100);
  assert.equal(v.withdrawal.unlockAt, 200);
  assert.ok(v.config.guardian.equals(keys.c_guardian) && v.config.recovery.equals(keys.c_recovery));
  assert.equal(v.config.delay, 600);
  assert.equal(v.config.unlockAt, 300);
  assert.equal(v.withdrawal.nonce, 9n);
  assert.equal(v.config.nonce, 11n);
  buf[at.version] = 2;
  assert.throws(() => V.decodeVault(buf), /version/);
  buf[at.version] = 1;

  buf[0] ^= 1;
  assert.throws(() => V.decodeVault(buf));
});

test("SOL parsing and formatting", () => {
  assert.equal(V.parseSol("1"), 1_000_000_000n);
  assert.equal(V.parseSol("1.000"), 1_000_000_000n);
  assert.equal(V.parseSol("0.000000001"), 1n);
  for (const bad of ["", "-1", "1.0000000001", "abc", "1e3", "1,2,3", "1,5", "1,000", "12.500.000"]) assert.throws(() => V.parseSol(bad), bad);
  assert.equal(V.parseSol("1.5"), 1_500_000_000n);
  assert.equal(V.formatSol(1_500_000_000n), "1.5");
  assert.equal(V.formatSol(0n), "0");
  assert.equal(V.formatSol(1n), "0.000000001");
});

test("signed transaction check ignores compute budget but catches changes", async () => {
  const { Transaction, ComputeBudgetProgram } = await import("@solana/web3.js");
  const ix = V.cancelWithdrawalIx({ vault: k(), signer: k() });
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5 }), ix);
  assert.ok(V.sameInstructions([ix], tx));
  const other = new Transaction().add(V.cancelWithdrawalIx({ vault: k(), signer: k() }));
  assert.ok(!V.sameInstructions([ix], other));
  const extra = new Transaction().add(ix, V.sweepIx({ vault: k(), recovery: k() }));
  assert.ok(!V.sameInstructions([ix], extra));
});

test("error explanations", () => {
  assert.match(V.explainError(new Error("custom program error: 0x1776")), /delay has not passed/);
  assert.match(V.explainError(new Error('{"InstructionError":[0,{"Custom":6013}]}')), /terminated/);
  assert.match(V.explainError(new Error('"AccountNotFound"')), /fee/);
  assert.match(V.explainError(new Error("Blockhash not found")), /expired/);
});
