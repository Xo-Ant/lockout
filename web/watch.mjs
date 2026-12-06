#!/usr/bin/env node
// Lockout watcher. Holds no keys and signs nothing: it only reads the vault and raises alarms.
//
//   node watch.mjs <VAULT> [--net devnet|mainnet|localnet] [--rpc URL] [--ntfy TOPIC] [--interval SECONDS]
//
// --ntfy TOPIC   Alerts on your phone: install the ntfy app and subscribe to the same topic.
//                Pick a topic nobody can guess (e.g. vault-8f3k2q9x); ntfy.sh topics are public.
// The vault settings are saved next to this script in watch-<address>.json; any later change raises an alarm.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, PublicKey } from "@solana/web3.js";
import * as V from "./src/vault.js";

// ---------- arguments (fail loudly: a silently misconfigured watcher is worse than none) ----------
const RPCS = { devnet: "https://api.devnet.solana.com", mainnet: "https://api.mainnet-beta.solana.com", localnet: "http://127.0.0.1:8899" };
const USAGE = "Usage: node watch.mjs <VAULT> [--net devnet|mainnet|localnet] [--rpc URL] [--ntfy TOPIC] [--interval 30]";
function die(msg) {
  console.error(`ERROR: ${msg}\n${USAGE}`);
  process.exit(1);
}
const opts = { net: "mainnet", rpc: null, ntfy: null, interval: "30" };
let vaultArg = null;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const k = a.slice(2);
    if (!(k in opts)) die(`unknown option ${a}`);
    const val = argv[++i];
    if (val === undefined || val.startsWith("--")) die(`${a} needs a value`);
    opts[k] = val;
  } else if (!vaultArg) vaultArg = a;
  else die(`unexpected argument: ${a}`);
}
if (!vaultArg) die("the vault address is required");
let vault;
try {
  vault = new PublicKey(vaultArg);
} catch {
  die(`not a valid address: ${vaultArg}`);
}
const NET = opts.net.toLowerCase();
if (!RPCS[NET]) die(`--net must be devnet, mainnet or localnet (got ${opts.net})`);
const RPC = opts.rpc || RPCS[NET];
if (!/^https?:\/\//.test(RPC)) die(`invalid RPC: ${RPC}`);
const INTERVAL_S = Number(opts.interval);
if (!Number.isFinite(INTERVAL_S) || INTERVAL_S < 10) die("--interval must be at least 10 seconds");
const INTERVAL = INTERVAL_S * 1000;
const NTFY = opts.ntfy;
const conn = new Connection(RPC, "confirmed");
const here = dirname(fileURLToPath(import.meta.url));
const snapFile = join(here, `watch-${vault.toBase58().slice(0, 8)}.json`);

// ---------- output ----------
const red = (s) => `\x1b[1;37;41m ${s} \x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const timeFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
});
const time = (ts) => timeFmt.format(new Date(ts * 1000));
const dur = (s) => {
  s = Math.max(0, s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h} h ${m} min`;
};
const stamp = () => new Date().toLocaleTimeString("en-GB");

/** Beeps, and pushes to ntfy if configured. Returns true only when the push was accepted (or no ntfy). */
async function push(title, body, urgent) {
  process.stdout.write("\x07\x07\x07");
  if (!NTFY) return true;
  try {
    // JSON publishing: titles may contain characters HTTP headers cannot carry.
    const res = await fetch("https://ntfy.sh/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: NTFY, title, message: body, priority: urgent ? 5 : 3, tags: [urgent ? "rotating_light" : "lock"],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (e) {
    console.log(yellow(`Could not send to ntfy (${e.message}); will retry on the next check`));
    return false;
  }
}

// An alarm key is marked sent only after a successful push, so failures retry on the next tick.
const sent = new Set();
async function alarm(key, title, body, urgent = true) {
  if (sent.has(key)) return;
  if (await push(title, body, urgent)) sent.add(key);
}
/** Reminder stage for a pending item: first sight, half-way, 2 h left, 30 min left, unlocked. */
function stage(requestedAt, unlockAt, now) {
  const left = unlockAt - now;
  if (left <= 0) return "open";
  if (left <= 1800) return "30m";
  if (left <= 7200) return "2h";
  if (requestedAt && now - requestedAt >= (unlockAt - requestedAt) / 2) return "half";
  return "first";
}

function readSnap() {
  try {
    return existsSync(snapFile) ? JSON.parse(readFileSync(snapFile, "utf8")) : null;
  } catch (e) {
    console.log(yellow(`Could not read the saved settings (${e.message}); they will be saved again.`));
    return null;
  }
}
function writeSnap(d) {
  try {
    writeFileSync(snapFile, JSON.stringify(d, null, 2));
  } catch (e) {
    console.log(yellow(`Could not save the settings: ${e.message}`));
  }
}

let first = true, failures = 0, lastBalance = null, refused = false;
async function tick() {
  let v, solBal, now;
  try {
    v = await V.fetchVault(conn, vault);
    solBal = BigInt(await conn.getBalance(V.solAddress(vault), "confirmed"));
    now = await V.chainTime(conn);
    failures = 0;
  } catch (e) {
    failures++;
    console.log(yellow(`[${stamp()}] RPC error (${failures}): ${e.message}`));
    if (failures >= 10) await alarm(`rpc-${Math.floor(Date.now() / 3_600_000)}`, "Watcher: RPC unreachable", `Vault ${vault.toBase58()} could not be read ${failures} times. Monitoring may not be working.`);
    return;
  }
  if (!v) {
    console.log(red("VAULT ACCOUNT NOT FOUND"));
    await alarm("missing", "VAULT NOT FOUND", `There is no vault at ${vault.toBase58()}. The network (${NET}) or the address may be wrong.`);
    return;
  }

  const d = { owner: v.owner.toBase58(), guardian: v.guardian.toBase58(), recovery: v.recovery.toBase58(), delay: v.delay };
  const snap = readSnap();
  if (first) {
    first = false;
    console.log(`\nLockout watcher. Network: ${NET}, RPC: ${RPC}`);
    console.log(`Vault      : ${vault.toBase58()}`);
    console.log(`Deposit    : ${V.solAddress(vault).toBase58()}`);
    console.log(`Owner      : ${d.owner}\nGuardian   : ${d.guardian}\nRecovery   : ${d.recovery}`);
    console.log(`Delay      : ${dur(d.delay)}   Balance: ${V.formatSol(solBal)} SOL`);
    console.log(yellow("\n>>> Compare these addresses with the ones in your own wallets. If they differ, DO NOT DEPOSIT. <<<\n"));
    // First run for this vault: the user must confirm the addresses here, outside the website. A hacked or fake
    // site can show your addresses on screen while the chain holds the attacker's; this check reads the chain.
    if (!snap) {
      if (process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ans = (await rl.question("Do the owner, guardian and recovery addresses exactly match your wallets? (yes/no): ")).trim().toLowerCase();
        rl.close();
        if (ans !== "yes" && ans !== "y") {
          console.log(red("ADDRESSES NOT CONFIRMED. DO NOT DEPOSIT to this vault."));
          console.log("If you set this vault up yourself, the site you used may have been fake or hacked. If the vault already holds money and you have the owner or guardian key, you can rescue it with rescue.mjs, but the money goes to the recorded recovery address: make sure that address is yours first.");
          refused = true;
          return;
        }
        console.log(green("Addresses confirmed."));
      } else {
        console.log(yellow("First run without a terminal: could not ask you to confirm. Check the addresses above yourself."));
      }
    }
    console.log(`Settings are saved in ${snapFile}. Checking every ${INTERVAL_S} seconds.${NTFY ? " ntfy alerts on." : yellow(" ntfy off: alerts only beep in this window.")}\n`);
    if (NTFY) await push("Watcher started", `Watching vault ${vault.toBase58()} (${NET}).`, false);
  }
  if (snap) {
    const changed = ["owner", "guardian", "recovery", "delay"].filter((k) => snap[k] !== d[k]);
    if (changed.length) {
      console.log(red(`VAULT SETTINGS DIFFER FROM THE SAVED COPY: ${changed.join(", ")}`));
      await alarm(`cfg-${JSON.stringify(d)}-${Date.now()}`, "VAULT SETTINGS CHANGED", `Changed: ${changed.join(", ")}\nNew recovery: ${d.recovery}\nIf you did not do this, check now.`);
    }
  }
  writeSnap(d); // always the latest, so A→B→A→B alarms every time

  if (lastBalance !== null && solBal < lastBalance) {
    const gone = lastBalance - solBal;
    console.log(red(`${V.formatSol(gone)} SOL LEFT THE VAULT`));
    await alarm(`out-${solBal}-${Date.now()}`, "SOL LEFT THE VAULT", `${V.formatSol(gone)} SOL left the vault. Remaining: ${V.formatSol(solBal)} SOL.`);
  }
  lastBalance = solBal;

  if (v.terminated) {
    console.log(`[${stamp()}] ${red("VAULT CLOSED (an emergency rescue was done)")}`);
    await alarm("terminated", "Vault closed", `An emergency rescue was done. The money went to the recovery address: ${d.recovery}. If you did not do this, your guardian or owner key may be stolen.`);
    // A closed vault can still receive SOL (old Vault Card, scheduled transfers). It is safe (it can only go
    // to the recovery address) but it should be moved on: tell the user once per new balance.
    if (solBal > 0n) {
      console.log(yellow(`[${stamp()}] ${V.formatSol(solBal)} SOL is waiting in the closed vault`));
      await alarm(`dead-in-${solBal}`, "SOL arrived at a closed vault",
        `${V.formatSol(solBal)} SOL is waiting in the closed vault. It is safe: it can only go to the recovery address. Open the site with the recovery wallet and use "Move to your new vault".`, false);
    }
    return;
  }

  let quiet = true;
  if (v.withdrawal) {
    quiet = false;
    const w = v.withdrawal;
    const left = w.unlockAt - now;
    console.log(`[${stamp()}] ${red(`PENDING WITHDRAWAL: ${V.formatSol(w.amount)} SOL -> ${w.destination.toBase58()} | unlocks ${time(w.unlockAt)} (${left > 0 ? dur(left) + " left" : "UNLOCKED"})`)}`);
    const st = stage(w.requestedAt, w.unlockAt, now);
    const title = { first: "WITHDRAWAL REQUESTED FROM YOUR VAULT", half: "WITHDRAWAL REQUEST: half the delay has passed", "2h": "WITHDRAWAL REQUEST: under 2 hours left", "30m": "WITHDRAWAL REQUEST: under 30 minutes left", open: "WITHDRAWAL UNLOCKED: it can now be completed" }[st];
    await alarm(`w-${w.nonce}-${st}`, title, `${V.formatSol(w.amount)} SOL -> ${w.destination.toBase58()}\nUnlocks: ${time(w.unlockAt)}\nIf you did not open it, do an EMERGENCY RESCUE on the site now.`);
  }
  if (v.config) {
    quiet = false;
    const c = v.config;
    const left = c.unlockAt - now;
    const parts = [];
    if (!c.guardian.equals(v.guardian)) parts.push(`guardian -> ${c.guardian.toBase58()}`);
    if (!c.recovery.equals(v.recovery)) parts.push(`RECOVERY -> ${c.recovery.toBase58()}`);
    if (c.delay !== v.delay) parts.push(`delay ${dur(v.delay)} -> ${dur(c.delay)}`);
    console.log(`[${stamp()}] ${red(`PENDING SETTING CHANGE: ${parts.join(", ") || "(same values)"} | ${left > 0 ? dur(left) + " left" : "CAN BE APPLIED"}`)}`);
    const st = stage(null, c.unlockAt, now);
    await alarm(`c-${c.nonce}-${st}`, st === "open" ? "SETTING CHANGE CAN BE APPLIED" : "VAULT SETTING CHANGE PROPOSED",
      `${parts.join("\n")}\nApplicable: ${time(c.unlockAt)}\nIf you did not do this, do an EMERGENCY RESCUE on the site now.`);
  }
  if (quiet) console.log(`[${stamp()}] ${green("quiet")}: ${V.formatSol(solBal)} SOL, nothing pending`);
}

async function safeTick() {
  try {
    await tick();
  } catch (e) {
    console.log(yellow(`[${stamp()}] unexpected error: ${e.message}`));
  }
}
await safeTick();
if (refused) process.exitCode = 2;
else setInterval(safeTick, INTERVAL);
