// Lockout core: addresses, instruction encoding and account decoding.
// Shared by the website, the watcher (watch.mjs) and the tests. No keys, no network calls except the
// read helpers at the bottom, which take a Connection.
import { Buffer } from "buffer";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey("5juQxJn5rLfNFqpVgD9eBXfiwGd5ub1z2RLCDDzjJKHB");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const BPF_LOADER_2 = new PublicKey("BPFLoader2111111111111111111111111111111111"); // non-upgradeable loader
export const COMPUTE_BUDGET_PROGRAM = new PublicKey("ComputeBudget111111111111111111111111111111");

// Same values as the program (devnet build / mainnet build).
export const LIMITS = {
  devnet: { minDelay: 600, configMinWait: 600 },
  mainnet: { minDelay: 24 * 3600, configMinWait: 48 * 3600 },
};
export const MAX_DELAY = 30 * 24 * 3600;
export const EXECUTE_WINDOW = 7 * 24 * 3600;
export const RENT_EXEMPT_ZERO = 890_880; // rent-exempt minimum of a 0-byte account (lamports)
export const LAMPORTS_PER_SOL = 1_000_000_000n;

// Anchor discriminators, copied from the IDL (test/vault.test.mjs checks them against it).
export const IX = {
  accept_guardian: [130, 141, 66, 69, 80, 183, 54, 186],
  accept_recovery: [192, 212, 48, 178, 168, 141, 138, 162],
  apply_config: [121, 42, 53, 8, 51, 150, 105, 249],
  cancel_config: [91, 124, 207, 75, 179, 108, 227, 13],
  cancel_withdrawal: [183, 104, 181, 250, 28, 128, 210, 70],
  create_vault: [29, 237, 247, 208, 193, 82, 54, 135],
  execute_withdrawal: [113, 121, 203, 232, 137, 139, 248, 249],
  propose_config: [163, 247, 238, 160, 236, 129, 153, 160],
  request_withdrawal: [251, 85, 121, 205, 56, 201, 12, 177],
  rescue: [42, 111, 16, 88, 147, 101, 209, 62],
  sweep: [40, 23, 234, 175, 14, 61, 154, 177],
  sweep_token: [197, 177, 210, 55, 42, 183, 103, 83],
  sweep_vault_excess: [68, 191, 12, 9, 188, 16, 49, 42],
};
export const VAULT_DISCRIMINATOR = [211, 8, 232, 43, 2, 152, 117, 119];
export const VAULT_SIZE = 336; // 8 + Vault::INIT_SPACE

export const ERRORS = {
  6000: ["Unauthorized", "This wallet is not allowed to do this."],
  6001: ["BadDelay", "The delay is outside the allowed range."],
  6002: ["BadKeys", "Owner, guardian and recovery must be valid and all different."],
  6003: ["WithdrawalPending", "A withdrawal is already pending."],
  6004: ["ConfigPending", "A config change is already pending."],
  6005: ["NothingPending", "Nothing is pending."],
  6006: ["StillLocked", "The delay has not passed yet."],
  6007: ["Expired", "This request has expired. Cancel it and make a new one."],
  6008: ["ZeroAmount", "The amount must be greater than zero."],
  6009: ["InsufficientFunds", "The vault does not hold enough SOL."],
  6010: ["WouldLeaveDust", "The vault must be left with either 0 SOL or at least 0.00089 SOL. Withdraw everything, or a little less."],
  6011: ["BelowRentForNewAccount", "The destination has never been used. The first transfer to it must be at least 0.00089 SOL."],
  6012: ["BadDestination", "The destination must be a normal wallet address (not a token account, program or vault address)."],
  6013: ["Terminated", "This vault was terminated by an emergency rescue. Only sweeps to the recovery address are possible."],
  6014: ["NotTerminated", "Sweeping only works on a terminated vault."],
  6015: ["Overflow", "Number overflow."],
  6016: ["BadSource", "This token account does not belong to this vault."],
};

// ---------------- addresses ----------------

export function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}
export function i64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return b;
}

export function vaultAddress(owner, vaultId) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), new PublicKey(owner).toBuffer(), u64le(vaultId)],
    PROGRAM_ID,
  )[0];
}
export function solAddress(vault) {
  return PublicKey.findProgramAddressSync([Buffer.from("sol"), new PublicKey(vault).toBuffer()], PROGRAM_ID)[0];
}
export function ataAddress(owner, mint, tokenProgram = TOKEN_PROGRAM_ID) {
  return PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()],
    ATA_PROGRAM_ID,
  )[0];
}

/** A random vault id, so nobody can guess (and pre-block) the address of a vault before it exists. */
export function randomVaultId() {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return Buffer.from(b).readBigUInt64LE();
}

// ---------------- decoding ----------------

function pk(d, o) {
  return new PublicKey(d.subarray(o, o + 32));
}

/** Decodes a Vault account (Buffer/Uint8Array). Throws if it is not one. */
export function decodeVault(data) {
  const d = Buffer.from(data);
  if (d.length < VAULT_SIZE) throw new Error("Not a vault account (size)");
  if (!VAULT_DISCRIMINATOR.every((x, i) => d[i] === x)) throw new Error("Not a vault account");
  if (d[8] !== 1) throw new Error(`Unknown vault version ${d[8]}; update the site`);
  const bool = (o) => d[o] === 1;
  return {
    version: d[8],
    owner: pk(d, 9),
    guardian: pk(d, 41),
    recovery: pk(d, 73),
    vaultId: d.readBigUInt64LE(105),
    delay: Number(d.readBigInt64LE(113)),
    bump: d[121],
    solBump: d[122],
    guardianAccepted: bool(123),
    recoveryAccepted: bool(124),
    terminated: bool(125),
    nonce: d.readBigUInt64LE(126),
    withdrawal: bool(134)
      ? {
          amount: d.readBigUInt64LE(135),
          destination: pk(d, 143),
          requestedAt: Number(d.readBigInt64LE(175)),
          unlockAt: Number(d.readBigInt64LE(183)),
          nonce: d.readBigUInt64LE(272),
        }
      : null,
    config: bool(191)
      ? {
          guardian: pk(d, 192),
          recovery: pk(d, 224),
          delay: Number(d.readBigInt64LE(256)),
          unlockAt: Number(d.readBigInt64LE(264)),
          nonce: d.readBigUInt64LE(280),
        }
      : null,
  };
}

// Offsets for getProgramAccounts filters.
export const OFFSET = { owner: 9, guardian: 41, recovery: 73 };

// ---------------- instructions ----------------

function ix(name, keys, ...args) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: keys.map(([pubkey, isWritable, isSigner]) => ({
      pubkey: new PublicKey(pubkey),
      isWritable: !!isWritable,
      isSigner: !!isSigner,
    })),
    data: Buffer.concat([Buffer.from(IX[name]), ...args]),
  });
}
const W = true, S = true, _ = false;
const SYS = SystemProgram.programId;

export function createVaultIx({ owner, vaultId, guardian, recovery, delay }) {
  const vault = vaultAddress(owner, vaultId);
  return ix(
    "create_vault",
    [[owner, W, S], [vault, W, _], [solAddress(vault), _, _], [recovery, _, _], [SYS, _, _]],
    u64le(vaultId), new PublicKey(guardian).toBuffer(), new PublicKey(recovery).toBuffer(), i64le(delay),
  );
}
export function acceptGuardianIx({ vault, guardian }) {
  return ix("accept_guardian", [[guardian, _, S], [vault, W, _]]);
}
export function acceptRecoveryIx({ vault, recovery }) {
  return ix("accept_recovery", [[recovery, _, S], [vault, W, _]]);
}
export function requestWithdrawalIx({ vault, owner, destination, amount }) {
  return ix(
    "request_withdrawal",
    [[owner, _, S], [vault, W, _], [solAddress(vault), _, _], [destination, _, _]],
    u64le(amount),
  );
}
export function cancelWithdrawalIx({ vault, signer }) {
  return ix("cancel_withdrawal", [[signer, _, S], [vault, W, _]]);
}
export function executeWithdrawalIx({ vault, owner, destination }) {
  return ix("execute_withdrawal", [[owner, _, S], [vault, W, _], [solAddress(vault), W, _], [destination, W, _], [SYS, _, _]]);
}
export function proposeConfigIx({ vault, owner, guardian, recovery, delay }) {
  return ix(
    "propose_config",
    [[owner, _, S], [vault, W, _], [solAddress(vault), _, _], [recovery, _, _]],
    new PublicKey(guardian).toBuffer(), new PublicKey(recovery).toBuffer(), i64le(delay),
  );
}
export function cancelConfigIx({ vault, signer }) {
  return ix("cancel_config", [[signer, _, S], [vault, W, _]]);
}
export function applyConfigIx({ vault, owner, newRecovery }) {
  return ix("apply_config", [[owner, _, S], [vault, W, _], [solAddress(vault), _, _], [newRecovery, _, _]]);
}
export function rescueIx({ vault, signer, recovery }) {
  return ix("rescue", [[signer, _, S], [vault, W, _], [solAddress(vault), W, _], [recovery, W, _], [SYS, _, _]]);
}
export function sweepIx({ vault, recovery }) {
  return ix("sweep", [[vault, _, _], [solAddress(vault), W, _], [recovery, W, _], [SYS, _, _]]);
}
/** Before termination `signer` must be the owner or guardian; after it, anyone. */
export function sweepTokenIx({ vault, signer, mint, from, to, tokenProgram }) {
  return ix("sweep_token", [[signer, _, S], [vault, _, _], [solAddress(vault), _, _], [mint, _, _], [from, W, _], [to, W, _], [tokenProgram, _, _]]);
}
/** SOL sent by mistake to the state account itself goes to recovery. Same signer rule as sweep_token. */
export function sweepVaultExcessIx({ vault, signer, recovery }) {
  return ix("sweep_vault_excess", [[signer, _, S], [vault, W, _], [recovery, W, _]]);
}
/** Associated token account "create idempotent" (works whether or not it exists). */
export function createAtaIdempotentIx({ payer, owner, mint, tokenProgram }) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: new PublicKey(payer), isSigner: true, isWritable: true },
      { pubkey: ataAddress(owner, mint, tokenProgram), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(owner), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(mint), isSigner: false, isWritable: false },
      { pubkey: SYS, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(tokenProgram), isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

// ---------------- helpers ----------------

/** Parses "1.5" SOL into lamports (BigInt). Throws on bad input. */
export function parseSol(text) {
  const t = String(text).trim();
  // A comma is a thousands separator to some readers and a decimal mark to others: refuse it outright.
  if (t.includes(",")) throw new Error("Use a decimal point (e.g. 1.5). Do not use commas or thousands separators.");
  if (!/^\d+(\.\d{1,9})?$/.test(t)) throw new Error("Invalid amount");
  const [whole, frac = ""] = t.split(".");
  return BigInt(whole) * LAMPORTS_PER_SOL + BigInt(frac.padEnd(9, "0"));
}
export function formatSol(lamports) {
  const l = BigInt(lamports);
  const whole = l / LAMPORTS_PER_SOL;
  const frac = (l % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Plain-wallet check, same rule as the program: no account yet, or system-owned, no data, not executable. */
export function isPlainWallet(accountInfo) {
  if (!accountInfo) return true;
  return accountInfo.owner.equals(SYS) && !accountInfo.executable && accountInfo.data.length === 0;
}

/** Maps a failed transaction's error to a plain English message when it is one of ours. */
export function explainError(err) {
  const s = String(err?.message ?? err);
  const m = s.match(/custom program error: 0x([0-9a-f]+)/i) || s.match(/"Custom":\s*(\d+)/);
  if (m) {
    const code = m[0].includes("0x") ? parseInt(m[1], 16) : Number(m[1]);
    if (ERRORS[code]) return ERRORS[code][1];
    if (code === 2006) return "This vault does not belong to this wallet (you are not connected as the owner).";
  }
  if (/User rejected|rejected the request/i.test(s)) return "The signature was rejected in the wallet.";
  if (/Blockhash not found|block height exceeded|BlockhashNotFound|expired/i.test(s))
    return "Signing took too long and the transaction expired. Try again (no money moved).";
  if (/AccountNotFound|InsufficientFundsForFee|Attempt to debit an account but found no record|insufficient lamports/i.test(s))
    return "The connected wallet does not have enough SOL for the fee. Send a little SOL to it.";
  if (/InsufficientFundsForRent|insufficient funds for rent/i.test(s))
    return "An account would fall below the rent minimum: either the receiving address is empty and the amount is under 0.00089 SOL, or the connected wallet's balance is too low.";
  return s;
}

// ---------------- reads ----------------

export async function fetchVault(connection, vault) {
  const info = await connection.getAccountInfo(new PublicKey(vault), "confirmed");
  if (!info) return null;
  if (!info.owner.equals(PROGRAM_ID)) throw new Error("This address is not a Lockout vault");
  return decodeVault(info.data);
}

/** All vaults where `key` is owner, guardian or recovery. */
export async function findVaults(connection, key) {
  const k = new PublicKey(key).toBase58();
  const out = new Map();
  for (const [role, offset] of Object.entries(OFFSET)) {
    const accs = await connection.getProgramAccounts(PROGRAM_ID, {
      commitment: "confirmed",
      filters: [{ dataSize: VAULT_SIZE }, { memcmp: { offset, bytes: k } }],
    });
    for (const a of accs) {
      const id = a.pubkey.toBase58();
      const prev = out.get(id);
      if (prev) prev.roles.push(role);
      else out.set(id, { address: a.pubkey, roles: [role], state: decodeVault(a.account.data) });
    }
  }
  return [...out.values()];
}

/** Chain time (seconds) from the latest confirmed block. Falls back to local time. */
export async function chainTime(connection) {
  try {
    const slot = await connection.getSlot("confirmed");
    const t = await connection.getBlockTime(slot);
    if (t) return t;
  } catch {}
  return Math.floor(Date.now() / 1000);
}

/**
 * Upgrade status of the program on this cluster: { deployed, upgradeable, authority, loader }.
 * Only two shapes count as immutable: the upgradeable loader with no authority (`--final`, or the
 * system program id, which cannot sign), and the old non-upgradeable BPF loader v2.
 * Anything else (loader v4, unknown loaders) is treated as upgradeable.
 */
export async function programStatus(connection) {
  const info = await connection.getAccountInfo(PROGRAM_ID);
  if (!info) return { deployed: false, upgradeable: false, authority: null };
  if (!info.executable) return { deployed: false, upgradeable: false, authority: null };
  if (info.owner.equals(BPF_LOADER_2)) return { deployed: true, upgradeable: false, authority: null, loader: "v2" };
  if (!info.owner.equals(BPF_UPGRADEABLE_LOADER) || info.data.length < 36 || info.data.readUInt32LE(0) !== 2)
    return { deployed: true, upgradeable: true, authority: null, loader: info.owner.toBase58() };
  // Program account: u32 tag (2) + programdata address.
  const programData = new PublicKey(info.data.subarray(4, 36));
  const pd = await connection.getAccountInfo(programData);
  if (!pd || pd.data.length < 45 || pd.data.readUInt32LE(0) !== 3) return { deployed: false, upgradeable: false, authority: null };
  // ProgramData: u32 tag (3) + u64 slot + Option<Pubkey> (1 byte tag + 32).
  const authority = pd.data[12] === 1 ? new PublicKey(pd.data.subarray(13, 45)) : null;
  const upgradeable = !!authority && !authority.equals(PublicKey.default);
  return { deployed: true, upgradeable, authority: upgradeable ? authority : null, loader: "upgradeable" };
}

/**
 * True when `signed` (wire bytes from the wallet) carries exactly our program instructions, in order.
 * Wallets may add compute-budget instructions; those are ignored. Anything else means the wallet changed it.
 */
export function sameInstructions(expectedIxs, signedTx) {
  const strip = (ixs) => ixs.filter((i) => !i.programId.equals(COMPUTE_BUDGET_PROGRAM));
  const a = strip(expectedIxs), b = strip(signedTx.instructions);
  if (a.length !== b.length) return false;
  return a.every((x, n) => {
    const y = b[n];
    return x.programId.equals(y.programId) && Buffer.from(x.data).equals(Buffer.from(y.data)) &&
      x.keys.length === y.keys.length && x.keys.every((k, j) => k.pubkey.equals(y.keys[j].pubkey));
  });
}

/** SHA-256 (hex) of program bytes with trailing zero padding removed: same value for the local .so and on-chain. */
export async function programBytesHash(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", Uint8Array.from(bytes.subarray(0, end)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hash of the program currently deployed at PROGRAM_ID (upgradeable loader), or null. */
export async function programHash(connection) {
  const info = await connection.getAccountInfo(PROGRAM_ID);
  if (!info || !info.owner.equals(BPF_UPGRADEABLE_LOADER) || info.data.length < 36) return null;
  const pd = await connection.getAccountInfo(new PublicKey(info.data.subarray(4, 36)));
  if (!pd || pd.data.length <= 45) return null;
  return programBytesHash(pd.data.subarray(45));
}
