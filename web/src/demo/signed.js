// Real signatures around the simulated vault. Every move on the demo page is signed with a throwaway key
// made in this tab, and checked before the rules run, the way a Solana validator would do it.
// Ed25519 is what Solana, and so Lockout, uses today. Falcon-512 is here for comparison only: the real
// program does not use it.
import { ed25519 } from "@noble/curves/ed25519.js";
import { falcon512padded as falcon512 } from "@noble/post-quantum/falcon.js";
import { ix, Rejected } from "./sim.js";

export const SCHEMES = { ed25519, falcon512 };
const enc = new TextEncoder();
export const toBytes = (message) => enc.encode(JSON.stringify(message));

export function verify(scheme, sig, message, publicKey) {
  try {
    return SCHEMES[scheme].verify(sig, toBytes(message), publicKey);
  } catch {
    return false; // a malformed signature is just an invalid one
  }
}

export function makeKeys() {
  return Object.fromEntries(["owner", "guardian", "recovery"].map((role) => [role, ed25519.keygen()]));
}

/** Signs one instruction. `count` makes every message unique, so an old one cannot be sent again. */
export function signMove(keys, role, name, args, count) {
  const message = { ix: name, ...args, count };
  return { message, publicKey: keys[role].publicKey, sig: ed25519.sign(toBytes(message), keys[role].secretKey) };
}

/** Checks the signature, finds out whose key it was, and only then runs the rules. */
export function submit(state, keys, tx) {
  if (!verify("ed25519", tx.sig, tx.message, tx.publicKey)) throw new Rejected("BadSignature");
  if (tx.message.count !== (state.count || 0)) throw new Rejected("Replayed");
  const role = Object.keys(keys).find((r) => keys[r].publicKey.every((b, i) => b === tx.publicKey[i]));
  if (!role) throw new Rejected("Unauthorized");
  const { ix: name, count, ...args } = tx.message;
  const result = ix[name](state, role, args);
  state.count = count + 1;
  return { ...result, role };
}
