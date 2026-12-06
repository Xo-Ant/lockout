// Wallet Standard (Phantom, Solflare, Backpack, ...). The site never sees keys: it asks the wallet to sign
// a transaction it built, then sends the signed bytes itself through the chosen RPC.
import { getWallets } from "@wallet-standard/app";
import { PublicKey } from "@solana/web3.js";

const { get, on } = getWallets();

/** Solana wallets that can connect and sign transactions. */
export function listWallets() {
  return get().filter(
    (w) => w.features["standard:connect"] && w.features["solana:signTransaction"] && w.chains.some((c) => c.startsWith("solana:")),
  );
}
export function onWalletsChanged(cb) {
  const a = on("register", cb);
  const b = on("unregister", cb);
  return () => { a(); b(); };
}

export async function connect(wallet) {
  const { accounts } = await wallet.features["standard:connect"].connect();
  const account = accounts[0] ?? wallet.accounts[0];
  if (!account) throw new Error("The wallet returned no account");
  return { wallet, account, publicKey: new PublicKey(account.address) };
}

export async function disconnect(session) {
  await session?.wallet.features["standard:disconnect"]?.disconnect();
}

/** Calls back when the user switches accounts inside the wallet. */
export function onAccountChange(session, cb) {
  const ev = session.wallet.features["standard:events"];
  if (!ev) return () => {};
  return ev.on("change", ({ accounts }) => {
    if (accounts) cb(accounts[0] ? { ...session, account: accounts[0], publicKey: new PublicKey(accounts[0].address) } : null);
  });
}

/** Signs a serialized (unsigned) transaction and returns the signed bytes. */
export async function signTransaction(session, txBytes, chain) {
  const [out] = await session.wallet.features["solana:signTransaction"].signTransaction({
    account: session.account,
    transaction: txBytes,
    chain,
  });
  return out.signedTransaction;
}
