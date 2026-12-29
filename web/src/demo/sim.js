// Lockout rules as a pure in-memory model, for the demo page only. No keys, no network, no real SOL.
// It follows program/programs/lockout/src/lib.rs check by check, in the same order and with the same
// errors. test/sim.test.mjs compares the constants and errors with src/vault.js.
// Accounts are plain names ("owner", "thief"); amounts are lamports; time is seconds.

export const HOUR = 3600;
export const DAY = 24 * HOUR;
export const SOL = 1_000_000_000;
export const MIN_DELAY = 24 * HOUR; // mainnet build
export const CONFIG_MIN_WAIT = 48 * HOUR; // mainnet build
export const MAX_DELAY = 30 * DAY;
export const EXECUTE_WINDOW = 7 * DAY;
export const RENT_MIN = 890_880;

export const ERR = {
  Unauthorized: 6000, BadDelay: 6001, BadKeys: 6002, WithdrawalPending: 6003, ConfigPending: 6004,
  NothingPending: 6005, StillLocked: 6006, Expired: 6007, ZeroAmount: 6008, InsufficientFunds: 6009,
  WouldLeaveDust: 6010, BelowRentForNewAccount: 6011, Terminated: 6013,
};

export class Rejected extends Error {
  constructor(name) {
    super(name);
    this.code = ERR[name];
  }
}
const need = (ok, name) => { if (!ok) throw new Rejected(name); };

export function createVault({ delay = 48 * HOUR, balance = 100 * SOL } = {}) {
  need(delay >= MIN_DELAY && delay <= MAX_DELAY, "BadDelay");
  return {
    now: 0,
    vault: { owner: "owner", guardian: "guardian", recovery: "recovery", delay, terminated: false, w: null, c: null },
    sol: balance,
    wallets: { recovery: 2_000_000 }, // the setup asks for 0.002 SOL on the recovery address
  };
}

const lamports = (s, who) => s.wallets[who] || 0;
function pay(s, to, amount) {
  s.sol -= amount;
  s.wallets[to] = lamports(s, to) + amount;
  return { to, amount };
}
function checkPayout(s, to, amount) {
  need(amount <= s.sol, "InsufficientFunds");
  const left = s.sol - amount;
  need(left === 0 || left >= RENT_MIN, "WouldLeaveDust");
  if (lamports(s, to) === 0) need(amount >= RENT_MIN, "BelowRentForNewAccount");
}
const isOwner = (s, signer) => need(signer === s.vault.owner, "Unauthorized");
const isEither = (s, signer) => need(signer === s.vault.owner || signer === s.vault.guardian, "Unauthorized");

// Each instruction: (state, signer, args) => { moved? }. Throws Rejected and changes nothing on failure.
export const ix = {
  request_withdrawal(s, signer, { to, amount }) {
    isOwner(s, signer);
    need(!s.vault.terminated, "Terminated");
    need(!s.vault.w, "WithdrawalPending");
    need(amount > 0, "ZeroAmount");
    checkPayout(s, to, amount);
    s.vault.w = { to, amount, requestedAt: s.now, unlockAt: s.now + s.vault.delay };
    return {};
  },
  cancel_withdrawal(s, signer) {
    isEither(s, signer);
    s.vault.w = null;
    return {};
  },
  execute_withdrawal(s, signer) {
    isOwner(s, signer);
    const { w } = s.vault;
    need(!s.vault.terminated, "Terminated");
    need(w, "NothingPending");
    need(s.now >= w.unlockAt, "StillLocked");
    need(s.now <= w.unlockAt + EXECUTE_WINDOW, "Expired");
    checkPayout(s, w.to, w.amount);
    s.vault.w = null;
    return { moved: pay(s, w.to, w.amount) };
  },
  propose_config(s, signer, { guardian = s.vault.guardian, recovery = s.vault.recovery, delay = s.vault.delay }) {
    isOwner(s, signer);
    need(delay >= MIN_DELAY && delay <= MAX_DELAY, "BadDelay");
    need(new Set([s.vault.owner, guardian, recovery]).size === 3, "BadKeys");
    need(!s.vault.terminated, "Terminated");
    need(!s.vault.c, "ConfigPending");
    const wait = Math.max(s.vault.delay, CONFIG_MIN_WAIT);
    s.vault.c = { guardian, recovery, delay, requestedAt: s.now, unlockAt: s.now + wait };
    return {};
  },
  cancel_config(s, signer) {
    isEither(s, signer);
    s.vault.c = null;
    return {};
  },
  apply_config(s, signer) {
    isOwner(s, signer);
    const { c } = s.vault;
    need(!s.vault.terminated, "Terminated");
    need(c, "NothingPending");
    need(s.now >= c.unlockAt, "StillLocked");
    need(s.now <= c.unlockAt + EXECUTE_WINDOW, "Expired");
    Object.assign(s.vault, { guardian: c.guardian, recovery: c.recovery, delay: c.delay, c: null });
    return {};
  },
  rescue(s, signer) {
    isEither(s, signer);
    Object.assign(s.vault, { terminated: true, w: null, c: null });
    if (s.sol === 0 || lamports(s, s.vault.recovery) + s.sol < RENT_MIN) return {};
    return { moved: pay(s, s.vault.recovery, s.sol) };
  },
};
