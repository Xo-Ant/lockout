#!/usr/bin/env node
// Lockout emergency tool. Works without the website: if the site is down or hacked, you can still
// rescue, cancel or sweep from your own computer. It talks to Solana directly through the RPC you choose.
//
//   node rescue.mjs <VAULT> status                     read only, no key needed
//   node rescue.mjs <VAULT> rescue  --keypair <file>   owner or guardian: everything to recovery, vault closes
//   node rescue.mjs <VAULT> cancel  --keypair <file>   owner or guardian: cancel the pending withdrawal
//   node rescue.mjs <VAULT> cancel-config --keypair <file>   owner or guardian: cancel a pending setting change
//   node rescue.mjs <VAULT> sweep   --keypair <file>   closed vault: send SOL that arrived later to recovery
//
// Options: --net devnet|mainnet|localnet (default mainnet), --rpc URL, --yes (skip the typed confirmation).
// --keypair is a Solana CLI keypair file (JSON array). The key never leaves this computer and is never printed.
// Money can only go to the recovery address recorded on-chain: this tool cannot send it anywhere else.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import * as V from "./src/vault.js";

const RPCS = { devnet: "https://api.devnet.solana.com", mainnet: "https://api.mainnet-beta.solana.com", localnet: "http://127.0.0.1:8899" };
const EXPLORER = { devnet: "?cluster=devnet", mainnet: "", localnet: "?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899" };
const ACTIONS = ["status", "rescue", "cancel", "cancel-config", "sweep"];
const USAGE = `Usage: node rescue.mjs <VAULT> <${ACTIONS.join("|")}> [--keypair FILE] [--net devnet|mainnet|localnet] [--rpc URL] [--yes]`;

const red = (s) => `\x1b[1;37;41m ${s} \x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
// Stop by throwing, not process.exit(): exiting while RPC sockets close crashes Node on Windows.
class Stop extends Error {}
function die(msg, usage = true) {
  throw new Stop(`ERROR: ${msg}${usage ? `\n${USAGE}` : ""}`);
}

async function main() {

// ---------- arguments ----------
const opts = { net: "mainnet", rpc: null, keypair: null, yes: false };
const pos = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--yes") opts.yes = true;
  else if (a.startsWith("--")) {
    const k = a.slice(2);
    if (!(k in opts) || k === "yes") die(`unknown option ${a}`);
    const val = argv[++i];
    if (val === undefined || val.startsWith("--")) die(`${a} needs a value`);
    opts[k] = val;
  } else pos.push(a);
}
if (pos.length !== 2) die("give the vault address and an action");
const [vaultArg, action] = pos;
if (!ACTIONS.includes(action)) die(`unknown action ${action}`);
let vault;
try { vault = new PublicKey(vaultArg); } catch { die(`not a valid address: ${vaultArg}`); }
const NET = opts.net.toLowerCase();
if (!RPCS[NET]) die(`--net must be devnet, mainnet or localnet (got ${opts.net})`);
const RPC = opts.rpc || RPCS[NET];
if (!/^https?:\/\//.test(RPC)) die(`invalid RPC: ${RPC}`);
const conn = new Connection(RPC, "confirmed");

function loadKeypair(path) {
  const p = path.replace(/^~(?=$|[\\/])/, homedir());
  let raw;
  try { raw = JSON.parse(readFileSync(p, "utf8")); } catch (e) { die(`cannot read keypair file (${e.code || e.message})`, false); }
  if (!Array.isArray(raw) || raw.length !== 64) die("the keypair file must be a Solana CLI JSON array of 64 numbers", false);
  try { return Keypair.fromSecretKey(Uint8Array.from(raw)); } catch { die("the keypair file is not a valid key", false); }
}

// ---------- read the vault ----------
const short = (k) => k.toBase58();
let v;
try { v = await V.fetchVault(conn, vault); } catch (e) { die(`${vault.toBase58()} is not a Lockout vault account (${e.message})`, false); }
if (!v) die(`no account at ${vault.toBase58()} on ${NET}. Check the address and --net.`, false);
const sol = V.solAddress(vault);
const [solBal, recBal, prog, now] = await Promise.all([
  conn.getBalance(sol, "confirmed").then(BigInt),
  conn.getBalance(v.recovery, "confirmed").then(BigInt),
  V.programStatus(conn),
  V.chainTime(conn),
]);

console.log(`\nLockout on ${NET} (RPC ${RPC})`);
console.log(`Vault      : ${short(vault)}`);
console.log(`Deposit    : ${short(sol)}   balance ${V.formatSol(solBal)} SOL`);
console.log(`Owner      : ${short(v.owner)}`);
console.log(`Guardian   : ${short(v.guardian)}`);
console.log(`Recovery   : ${short(v.recovery)}   balance ${V.formatSol(recBal)} SOL`);
console.log(`Delay      : ${v.delay} s   Confirmed: guardian ${v.guardianAccepted ? "yes" : "NO"}, recovery ${v.recoveryAccepted ? "yes" : "NO"}`);
console.log(`Program    : ${prog.deployed ? (prog.upgradeable ? yellow("upgradeable") : "immutable") : red("NOT DEPLOYED")}`);
if (v.terminated) console.log(red("THIS VAULT IS CLOSED (an emergency rescue was done)"));
if (v.withdrawal) {
  const w = v.withdrawal, left = w.unlockAt - now;
  console.log(red(`PENDING WITHDRAWAL: ${V.formatSol(w.amount)} SOL -> ${short(w.destination)}`) +
    ` unlocks ${new Date(w.unlockAt * 1000).toISOString()} (${left > 0 ? `${Math.floor(left / 3600)} h ${Math.floor((left % 3600) / 60)} min left` : "UNLOCKED"})`);
}
if (v.config) {
  const c = v.config;
  console.log(red("PENDING SETTING CHANGE") + ` guardian ${short(c.guardian)}, recovery ${short(c.recovery)}, delay ${c.delay} s, applicable ${new Date(c.unlockAt * 1000).toISOString()}`);
}
if (action === "status") return;

// ---------- build the action ----------
if (!opts.keypair) die(`${action} needs --keypair (the owner or guardian keypair file; for sweep any funded keypair)`);
const signer = loadKeypair(opts.keypair);
const me = signer.publicKey;
const role = me.equals(v.owner) ? "owner" : me.equals(v.guardian) ? "guardian" : me.equals(v.recovery) ? "recovery" : "none";
console.log(`Signer     : ${short(me)} (role: ${role})`);

let ixs, title, warn = "";
if (action === "rescue") {
  if (v.terminated) die("the vault is already closed. Use 'sweep' for SOL that arrived later.", false);
  if (role !== "owner" && role !== "guardian") die("rescue must be signed by the owner or the guardian key.", false);
  if (!v.recoveryAccepted) warn = "The recovery address has NEVER confirmed this vault. Make sure it is yours and you have its 12/24 words.";
  if (recBal + solBal < BigInt(V.RENT_EXEMPT_ZERO) && solBal > 0n) warn += " The recovery address is empty and the amount is tiny: the transfer is skipped, but the vault still closes.";
  ixs = [V.rescueIx({ vault, signer: me, recovery: v.recovery })];
  title = `EMERGENCY RESCUE: all ${V.formatSol(solBal)} SOL goes to ${short(v.recovery)} and the vault closes FOR GOOD`;
} else if (action === "cancel") {
  if (role !== "owner" && role !== "guardian") die("cancel must be signed by the owner or the guardian key.", false);
  if (!v.withdrawal) console.log(yellow("No withdrawal is pending; cancelling is harmless."));
  warn = "If you did not open this request yourself, a key is stolen: use 'rescue' instead of 'cancel'.";
  ixs = [V.cancelWithdrawalIx({ vault, signer: me })];
  title = "Cancel the pending withdrawal (money stays in the vault)";
} else if (action === "cancel-config") {
  if (role !== "owner" && role !== "guardian") die("cancel-config must be signed by the owner or the guardian key.", false);
  ixs = [V.cancelConfigIx({ vault, signer: me })];
  title = "Cancel the pending setting change";
} else {
  if (!v.terminated) die("sweep only works on a closed vault. For an open vault use 'rescue'.", false);
  if (solBal === 0n) die("nothing to sweep.", false);
  ixs = [V.sweepIx({ vault, recovery: v.recovery })];
  title = `Sweep ${V.formatSol(solBal)} SOL to the recovery address ${short(v.recovery)}`;
}

// ---------- confirm, simulate, send ----------
console.log(`\n${red(title)}`);
if (warn) console.log(yellow(warn.trim()));
if (!opts.yes) {
  if (!process.stdin.isTTY) die("no terminal to confirm in. Re-run in a terminal, or add --yes.", false);
  const word = action === "rescue" ? "RESCUE" : "YES";
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Type ${word} to continue: `)).trim();
  rl.close();
  if (answer !== word) die("not confirmed; nothing was sent.", false);
}

const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
const tx = new Transaction({ feePayer: me, blockhash, lastValidBlockHeight });
if (action !== "sweep") {
  // Emergencies race the attacker: pay a small priority fee (about 0.00002 SOL).
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 200_000 }));
}
tx.add(...ixs);
tx.sign(signer);
const sim = await conn.simulateTransaction(tx);
if (sim.value.err) {
  const logs = (sim.value.logs || []).join("\n");
  die(`the network would reject this: ${V.explainError(new Error(`${JSON.stringify(sim.value.err)}\n${logs}`))}\nNothing was sent.`, false);
}
const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 10 });
console.log(`Sent: ${sig}\nWaiting for confirmation…`);
const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
if (res.value.err) die(`the transaction failed: ${JSON.stringify(res.value.err)}`, false);
console.log(green("Confirmed.") + ` https://explorer.solana.com/tx/${sig}${EXPLORER[NET]}`);
if (action === "rescue") console.log("Next: check the recovery wallet, treat the owner and guardian keys as burned, and set up a new vault.");
}

main().catch((e) => {
  console.error(e instanceof Stop ? e.message : `ERROR: ${e.message}`);
  process.exitCode = 1;
});
