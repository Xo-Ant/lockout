// Creates demo vaults on a LOCAL validator for UI checks (throwaway keys). Prints their addresses.
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as V from "../src/vault.js";
const c = new Connection("http://127.0.0.1:8899", "confirmed");
const air = async (k, n) => c.confirmTransaction(await c.requestAirdrop(k, n * LAMPORTS_PER_SOL), "confirmed");
const send = (p, ...i) => sendAndConfirmTransaction(c, new Transaction().add(...i), [p], { commitment: "confirmed" });
async function make({ pending = false, config = false, accepted = true, terminate = false }) {
  const o = Keypair.generate(), g = Keypair.generate(), r = Keypair.generate();
  await Promise.all([air(o.publicKey, 50), air(g.publicKey, 1), air(r.publicKey, 1)]);
  const id = V.randomVaultId(), vault = V.vaultAddress(o.publicKey, id);
  await send(o, V.createVaultIx({ owner: o.publicKey, vaultId: id, guardian: g.publicKey, recovery: r.publicKey, delay: 86400 }));
  if (accepted) {
    await send(g, V.acceptGuardianIx({ vault, guardian: g.publicKey }));
    await send(r, V.acceptRecoveryIx({ vault, recovery: r.publicKey }));
  }
  await send(o, SystemProgram.transfer({ fromPubkey: o.publicKey, toPubkey: V.solAddress(vault), lamports: 12.5 * LAMPORTS_PER_SOL }));
  if (pending) await send(o, V.requestWithdrawalIx({ vault, owner: o.publicKey, destination: Keypair.generate().publicKey, amount: 12_000_000_000n }));
  if (config) await send(o, V.proposeConfigIx({ vault, owner: o.publicKey, guardian: g.publicKey, recovery: Keypair.generate().publicKey, delay: 600 }));
  if (terminate) await send(g, V.rescueIx({ vault, signer: g.publicKey, recovery: r.publicKey }));
  return vault.toBase58();
}
console.log("attack ", await make({ pending: true, config: true }));
console.log("setup  ", await make({ accepted: false }));
console.log("calm   ", await make({}));
console.log("dead   ", await make({ terminate: true }));
