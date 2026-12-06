// Checks rescue.mjs against a LOCAL validator (throwaway keys): node test/rescue-cli.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as V from "../src/vault.js";

const c = new Connection("http://127.0.0.1:8899", "confirmed");
const air = async (k, n) => c.confirmTransaction(await c.requestAirdrop(k, n * LAMPORTS_PER_SOL), "confirmed");
const send = (p, ...i) => sendAndConfirmTransaction(c, new Transaction().add(...i), [p], { commitment: "confirmed" });
const dir = mkdtempSync(join(tmpdir(), "tv-rescue-"));
const keyFile = (name, kp) => { const f = join(dir, `${name}.json`); writeFileSync(f, JSON.stringify(Array.from(kp.secretKey))); return f; };
function cli(...args) {
  try {
    return { ok: true, out: execFileSync(process.execPath, ["rescue.mjs", ...args, "--net", "localnet", "--yes"], { encoding: "utf8", stdio: "pipe" }) };
  } catch (e) {
    return { ok: false, out: `${e.stdout}${e.stderr}` };
  }
}
let pass = 0;
const ok = (name) => { pass++; console.log(`ok - ${name}`); };

try {
  const o = Keypair.generate(), g = Keypair.generate(), r = Keypair.generate(), x = Keypair.generate();
  await Promise.all([air(o.publicKey, 20), air(g.publicKey, 1), air(r.publicKey, 1), air(x.publicKey, 1)]);
  const id = V.randomVaultId(), vault = V.vaultAddress(o.publicKey, id), A = vault.toBase58();
  await send(o, V.createVaultIx({ owner: o.publicKey, vaultId: id, guardian: g.publicKey, recovery: r.publicKey, delay: 600 }));
  await send(g, V.acceptGuardianIx({ vault, guardian: g.publicKey }));
  await send(r, V.acceptRecoveryIx({ vault, recovery: r.publicKey }));
  await send(o, SystemProgram.transfer({ fromPubkey: o.publicKey, toPubkey: V.solAddress(vault), lamports: 5 * LAMPORTS_PER_SOL }));
  await send(o, V.requestWithdrawalIx({ vault, owner: o.publicKey, destination: x.publicKey, amount: 4_000_000_000n }));
  const G = keyFile("guardian", g), X = keyFile("stranger", x), R = keyFile("recovery", r);

  let res = cli(A, "status");
  assert.ok(res.ok && res.out.includes("PENDING WITHDRAWAL") && res.out.includes(r.publicKey.toBase58()));
  assert.ok(!res.out.includes(JSON.stringify(Array.from(g.secretKey)).slice(1, 20)));
  ok("status shows the vault and the pending withdrawal without a key");

  res = cli(A, "rescue", "--keypair", X);
  assert.ok(!res.ok && res.out.includes("owner or the guardian"));
  res = cli(A, "rescue", "--keypair", R);
  assert.ok(!res.ok && res.out.includes("owner or the guardian"));
  ok("rescue refuses a stranger and the recovery key");

  res = cli(A, "sweep", "--keypair", X);
  assert.ok(!res.ok && res.out.includes("only works on a closed vault"));
  ok("sweep refuses an open vault");

  res = cli(A, "cancel", "--keypair", G);
  assert.ok(res.ok, res.out);
  assert.equal((await V.fetchVault(c, vault)).withdrawal, null);
  ok("guardian cancels the pending withdrawal");

  const recBefore = BigInt(await c.getBalance(r.publicKey));
  res = cli(A, "rescue", "--keypair", G);
  assert.ok(res.ok, res.out);
  const after = await V.fetchVault(c, vault);
  assert.ok(after.terminated);
  assert.equal(BigInt(await c.getBalance(V.solAddress(vault))), 0n);
  assert.equal(BigInt(await c.getBalance(r.publicKey)) - recBefore, 5_000_000_000n);
  ok("guardian rescue sends everything to recovery and closes the vault");

  res = cli(A, "rescue", "--keypair", G);
  assert.ok(!res.ok && res.out.includes("already closed"));
  ok("a second rescue is refused");

  await send(o, SystemProgram.transfer({ fromPubkey: o.publicKey, toPubkey: V.solAddress(vault), lamports: LAMPORTS_PER_SOL }));
  res = cli(A, "sweep", "--keypair", X);
  assert.ok(res.ok, res.out);
  assert.equal(BigInt(await c.getBalance(V.solAddress(vault))), 0n);
  ok("anyone can sweep late SOL, and it goes to recovery");

  res = cli(A, "rescue", "--keypair", join(dir, "missing.json"));
  assert.ok(!res.ok && res.out.includes("cannot read keypair file"));
  ok("a missing keypair file gives a clear error");

  console.log(`\n${pass} passed`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
