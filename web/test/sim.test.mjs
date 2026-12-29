// The demo page must not teach rules the program does not have.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as V from "../src/vault.js";
import * as S from "../src/demo/sim.js";

const { ix, HOUR, DAY, SOL } = S;
const rejects = (fn, name) => assert.throws(fn, (e) => e instanceof S.Rejected && e.message === name && e.code === S.ERR[name]);
const all = (s) => ({ to: "thief", amount: s.sol });

test("constants, error codes and instruction names match vault.js", () => {
  assert.equal(S.MIN_DELAY, V.LIMITS.mainnet.minDelay);
  assert.equal(S.CONFIG_MIN_WAIT, V.LIMITS.mainnet.configMinWait);
  assert.equal(S.MAX_DELAY, V.MAX_DELAY);
  assert.equal(S.EXECUTE_WINDOW, V.EXECUTE_WINDOW);
  assert.equal(S.RENT_MIN, V.RENT_EXEMPT_ZERO);
  for (const [name, code] of Object.entries(S.ERR)) assert.equal(V.ERRORS[code][0], name);
  for (const name of Object.keys(ix)) assert.ok(V.IX[name], name);
});

test("a stolen owner key waits out the full delay", () => {
  const s = S.createVault();
  rejects(() => ix.execute_withdrawal(s, "owner"), "NothingPending");
  ix.request_withdrawal(s, "owner", all(s));
  rejects(() => ix.request_withdrawal(s, "owner", all(s)), "WithdrawalPending");
  s.now = 48 * HOUR - 1;
  rejects(() => ix.execute_withdrawal(s, "owner"), "StillLocked");
  s.now += 1;
  assert.deepEqual(ix.execute_withdrawal(s, "owner").moved, { to: "thief", amount: 100 * SOL });
  assert.equal(s.sol, 0);
});

test("a request expires 7 days after it unlocks", () => {
  const s = S.createVault();
  ix.request_withdrawal(s, "owner", all(s));
  s.now = 48 * HOUR + 7 * DAY + 1;
  rejects(() => ix.execute_withdrawal(s, "owner"), "Expired");
  assert.equal(s.sol, 100 * SOL);
});

test("rescue by owner or guardian pays only recovery and closes the vault", () => {
  for (const signer of ["owner", "guardian"]) {
    const s = S.createVault();
    ix.request_withdrawal(s, "owner", all(s));
    assert.equal(ix.rescue(s, signer).moved.to, "recovery");
    assert.equal(s.vault.w, null);
    rejects(() => ix.execute_withdrawal(s, "owner"), "Terminated");
    rejects(() => ix.request_withdrawal(s, "owner", { to: "thief", amount: 1 }), "Terminated");
  }
});

test("guardian cannot withdraw or change settings; recovery can do nothing", () => {
  const s = S.createVault();
  for (const name of ["request_withdrawal", "execute_withdrawal", "propose_config", "apply_config"])
    rejects(() => ix[name](s, "guardian", all(s)), "Unauthorized");
  for (const name of Object.keys(ix)) rejects(() => ix[name](s, "recovery", all(s)), "Unauthorized");
});

test("swapping the recovery address waits at least 48 hours, even with a 24 hour delay", () => {
  const s = S.createVault({ delay: 24 * HOUR });
  ix.propose_config(s, "owner", { recovery: "thief" });
  s.now = 48 * HOUR - 1;
  rejects(() => ix.apply_config(s, "owner"), "StillLocked");
  assert.equal(s.vault.recovery, "recovery");
  s.now += 1;
  ix.apply_config(s, "owner");
  assert.equal(ix.rescue(s, "owner").moved.to, "thief");
});

test("a rejected instruction changes nothing", () => {
  const s = S.createVault();
  const before = structuredClone(s);
  rejects(() => ix.request_withdrawal(s, "owner", { to: "thief", amount: s.sol - 1 }), "WouldLeaveDust");
  rejects(() => ix.propose_config(s, "owner", { recovery: "guardian" }), "BadKeys");
  assert.deepEqual(s, before);
});

// ---- signatures (src/demo/signed.js) ----
import * as G from "../src/demo/signed.js";

test("a signed move runs once; forged, edited, replayed and foreign ones do not", () => {
  const keys = G.makeKeys(), s = S.createVault();
  const tx = G.signMove(keys, "owner", "request_withdrawal", { to: "exchange", amount: 10 * SOL }, 0);
  const deny = (t, name) => assert.throws(() => G.submit(s, keys, t), (e) => e.message === name);
  deny({ ...tx, message: { ...tx.message, amount: 100 * SOL } }, "BadSignature");
  deny({ ...tx, message: { ...tx.message, to: "thief" } }, "BadSignature");
  const bent = tx.sig.slice(); bent[3] ^= 1;
  deny({ ...tx, sig: bent }, "BadSignature");
  deny({ ...tx, publicKey: keys.guardian.publicKey }, "BadSignature");
  deny(G.signMove(G.makeKeys(), "owner", "rescue", {}, 0), "Unauthorized");
  assert.equal(s.vault.w, null);
  assert.equal(G.submit(s, keys, tx).role, "owner");
  deny(tx, "Replayed");
  assert.equal(G.submit(s, keys, G.signMove(keys, "guardian", "rescue", {}, 1)).moved.to, "recovery");
});

test("both schemes accept their own signature and reject one flipped bit", () => {
  for (const [name, size] of [["ed25519", 64], ["falcon512", 666]]) {
    const k = G.SCHEMES[name].keygen(), msg = { to: "a", amount: 1 };
    const sig = G.SCHEMES[name].sign(G.toBytes(msg), k.secretKey);
    assert.equal(sig.length, size);
    assert.ok(G.verify(name, sig, msg, k.publicKey));
    assert.ok(!G.verify(name, sig, { to: "b", amount: 1 }, k.publicKey));
    for (const at of [0, 20, size >> 1]) {
      const bent = sig.slice(); bent[at] ^= 1;
      assert.ok(!G.verify(name, bent, msg, k.publicKey), `${name} byte ${at}`);
    }
  }
});
