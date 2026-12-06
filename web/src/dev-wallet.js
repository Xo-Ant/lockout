// DEV ONLY. A throwaway Wallet Standard wallet for testing the site on a LOCAL validator without a
// browser extension. main.js loads it only when import.meta.env.DEV is true and the URL has ?devwallet,
// so the production build never contains it (vite.config.js checks this).
// The key lives in localStorage; it signs anything without asking. Never use it with real money.
import { Keypair, VersionedTransaction } from "@solana/web3.js";

const KEY = "lockout-dev-wallet";
const CHAINS = ["solana:localnet"];
const ICON = "data:image/svg+xml;base64," + btoa(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#f2b33d"/><text x="16" y="21" font-size="13" text-anchor="middle" font-family="monospace" fill="#000">DEV</text></svg>`,
);

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  } catch { /* fall through to a fresh key */ }
  return save(Keypair.generate());
}
function save(kp) {
  localStorage.setItem(KEY, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

let kp = load();
const listeners = new Set();
const account = () => ({
  address: kp.publicKey.toBase58(),
  publicKey: kp.publicKey.toBytes(),
  chains: CHAINS,
  features: ["solana:signTransaction"],
});
const emit = () => listeners.forEach((cb) => cb({ accounts: wallet.accounts }));
let connected = false;

const wallet = {
  version: "1.0.0",
  name: "Dev Wallet (localnet)",
  icon: ICON,
  chains: CHAINS,
  get accounts() { return connected ? [account()] : []; },
  features: {
    "standard:connect": { version: "1.0.0", connect: async () => { connected = true; return { accounts: wallet.accounts }; } },
    "standard:disconnect": { version: "1.0.0", disconnect: async () => { connected = false; emit(); } },
    "standard:events": { version: "1.0.0", on: (_e, cb) => { listeners.add(cb); return () => listeners.delete(cb); } },
    "solana:signTransaction": {
      version: "1.0.0",
      supportedTransactionVersions: ["legacy", 0],
      signTransaction: async (...inputs) => inputs.map(({ transaction, chain }) => {
        if (chain && !CHAINS.includes(chain)) throw new Error(`Dev wallet only signs on ${CHAINS.join(", ")}`);
        const tx = VersionedTransaction.deserialize(transaction);
        tx.sign([kp]);
        return { signedTransaction: tx.serialize() };
      }),
    },
  },
};

// Console helpers for tests: switch to a fresh key, or to a known throwaway test key.
window.devWallet = {
  address: () => kp.publicKey.toBase58(),
  fresh() { kp = save(Keypair.generate()); emit(); return kp.publicKey.toBase58(); },
  use(secret) { kp = save(Keypair.fromSecretKey(Uint8Array.from(secret))); emit(); return kp.publicKey.toBase58(); },
};

const register = ({ register }) => register(wallet);
try { window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register })); } catch { /* ignore */ }
try { window.addEventListener("wallet-standard:app-ready", ({ detail }) => register(detail)); } catch { /* ignore */ }
