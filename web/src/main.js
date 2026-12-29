import "./polyfill.js";
import "./style.css";
import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import * as V from "./vault.js";
import * as W from "./wallet.js";
import { viewDocs } from "./docs.js";

// ---------------------------------------------------------------------------------------------
// networks
// ---------------------------------------------------------------------------------------------
const NETS = {
  devnet: {
    id: "devnet", label: "Devnet", sub: "Test network, fake money", rpc: "https://api.devnet.solana.com",
    chain: "solana:devnet", explorer: "?cluster=devnet", limits: V.LIMITS.devnet, test: true,
  },
  mainnet: {
    id: "mainnet", label: "Mainnet", sub: "Real money", rpc: "https://api.mainnet-beta.solana.com",
    chain: "solana:mainnet", explorer: "", limits: V.LIMITS.mainnet, test: false,
  },
};
if (import.meta.env.DEV) {
  NETS.localnet = {
    id: "localnet", label: "Local", sub: "Development validator", rpc: "http://127.0.0.1:8899",
    chain: "solana:localnet", explorer: "?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899",
    limits: V.LIMITS.devnet, test: true,
  };
  // Throwaway in-page wallet for localnet testing (see dev-wallet.js). Never in the production build.
  if (new URLSearchParams(location.search).has("devwallet")) import("./dev-wallet.js");
}
const DELAYS = {
  devnet: [[600, "10 minutes (test only)"], [3600, "1 hour"], [86400, "24 hours"], [172800, "48 hours"]],
  mainnet: [[86400, "24 hours"], [172800, "48 hours (recommended)"], [259200, "72 hours"], [604800, "7 days"]],
};
const MIN_GUARDIAN_SOL = 10_000_000n; // 0.01 SOL for fees
const MIN_RECOVERY_SOL = 2_000_000n; // 0.002 SOL: can sign accept_recovery and receive any rescue

// SHA-256 of the verified mainnet build (program/target/deploy/lockout.so, trailing zeros trimmed).
// Mainnet stays closed until this is set to the hash of the binary that was actually deployed and finalized,
// so a devnet build (10-minute delays) or any other code at the program address is refused.
const EXPECTED_PROGRAM_SHA256 = { mainnet: null };

// Refuse to run inside a frame (clickjacking: a hostile page overlaying the rescue button).
if (window.top !== window.self) {
  document.body.textContent = "Lockout cannot be opened inside a frame. Open the address directly in your browser.";
  throw new Error("framed");
}

// ---------------------------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------------------------
const S = {
  net: null,
  conn: null,
  program: null,
  session: null,
  view: "home", // home | create | vault | blocked
  found: null,
  vaultAddr: null,
  vault: null,
  bal: {},
  tokens: [],
  chainOffset: 0,
  tab: "withdraw",
  createCheck: null,
  sig: "",
  signing: false,
  walletList: [],
  stateRent: null,
  docs: null, // section id while the documentation is open (shown over any view)
};
let netGen = 0; // bumps on every network switch; stale async results are dropped
let vaultSeq = 0; // bumps on every vault refresh request
const app = document.getElementById("app");
const modalRoot = document.getElementById("modal-root");

// ---------------------------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (id) => document.getElementById(id);
const b58 = (k) => (k ? new PublicKey(k).toBase58() : "");
const me = () => S.session?.publicKey ?? null;
const eq = (a, b) => !!a && !!b && new PublicKey(a).equals(new PublicKey(b));

function parsePk(text) {
  try {
    const t = String(text || "").trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return null;
    return new PublicKey(t);
  } catch {
    return null;
  }
}
// Absolute times are shown in the visitor's own local time zone (the zone name is printed with it).
// (dateStyle/timeStyle cannot be combined with timeZoneName, so the fields are listed one by one.)
const localTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
});
const fmtTime = (ts) => localTime.format(new Date(ts * 1000));
function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const hms = [h, m, s].map((x) => String(x).padStart(2, "0")).join(":");
  return d ? `${d} d ${hms}` : hms;
}
function fmtDelay(sec) {
  if (sec % 3600 === 0 && sec <= 72 * 3600) return `${sec / 3600} h`;
  if (sec % 86400 === 0) return `${sec / 86400} d`;
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  return `${Math.round(sec / 60)} min`;
}
const nowChain = () => Math.floor(Date.now() / 1000) + S.chainOffset;
const explorer = (addr, kind = "address") => `https://explorer.solana.com/${kind}/${addr}${S.net?.explorer ?? ""}`;

/** Eight colour cells from the address bytes: a quick visual check that two addresses are the same. */
function fingerprint(key) {
  const bytes = new PublicKey(key).toBytes();
  let cells = "";
  for (let i = 0; i < 8; i++) {
    const hue = Math.round((bytes[i] / 255) * 360);
    const light = 45 + (bytes[i + 8] % 25);
    cells += `<i style="background:hsl(${hue} 70% ${light}%)"></i>`;
  }
  return `<span class="fp" aria-hidden="true">${cells}</span>`;
}
function addrBox(key, { copy = true } = {}) {
  const a = b58(key);
  return `<div class="addr">${fingerprint(a)}<span class="mono">${esc(a)}</span>${
    copy ? `<button class="copy" data-act="copy" data-v="${esc(a)}">Copy</button>` : ""
  }</div>`;
}

function toast(msg, kind = "") {
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.innerHTML = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), kind === "bad" ? 12000 : 7000);
}

// ---------------------------------------------------------------------------------------------
// routing: #/<net>  or  #/<net>/<vault address>
// ---------------------------------------------------------------------------------------------
function setHash() {
  if (S.docs) {
    const d = S.docs === "top" ? "#/docs" : `#/docs/${S.docs}`;
    if (location.hash !== d) history.replaceState(null, "", d);
    return;
  }
  const h = !S.net ? "" : S.view === "vault" && S.vaultAddr ? `#/${S.net.id}/${b58(S.vaultAddr)}` : `#/${S.net.id}`;
  if (location.hash !== h) history.replaceState(null, "", h || location.pathname);
}
function openDocs(section) {
  const first = !S.docs;
  S.docs = section || "top";
  if (first) render();
  else setHash();
  const el = section && document.getElementById(`doc-${section}`);
  if (el) el.scrollIntoView({ block: "start" });
  else if (first) window.scrollTo(0, 0);
}
async function fromHash(hash = location.hash) {
  const [, net, addr] = hash.split("/");
  if (net === "docs") return openDocs(addr);
  if (net && NETS[net]) {
    await chooseNet(net);
    const pk = parsePk(addr);
    if (pk && S.view !== "blocked") await openVault(pk);
  }
}

// ---------------------------------------------------------------------------------------------
// network + program gate
// ---------------------------------------------------------------------------------------------
function rpcFor(net) {
  return localStorage.getItem(`zk.rpc.${net.id}`) || net.rpc;
}
async function chooseNet(id) {
  const gen = ++netGen;
  S.net = NETS[id];
  S.conn = new Connection(rpcFor(S.net), "confirmed");
  S.found = null;
  S.vault = null;
  S.vaultAddr = null;
  S.view = "home";
  closeModal(true);
  render();
  let program;
  try {
    program = await V.programStatus(S.conn);
    if (!S.net.test && program.deployed) {
      const want = EXPECTED_PROGRAM_SHA256[S.net.id];
      program.hash = await V.programHash(S.conn);
      program.hashOk = !!want && program.hash === want;
    }
  } catch (e) {
    program = { error: String(e.message || e) };
  }
  if (gen !== netGen) return; // the user switched networks meanwhile
  S.program = program;
  const blocked = program.error || !program.deployed || (!S.net.test && (program.upgradeable || !program.hashOk));
  if (blocked) S.view = "blocked";
  try {
    const t = await V.chainTime(S.conn);
    if (gen === netGen) S.chainOffset = t - Math.floor(Date.now() / 1000);
  } catch {}
  if (gen !== netGen) return;
  render();
  if (S.session) loadFound();
}

// ---------------------------------------------------------------------------------------------
// wallet
// ---------------------------------------------------------------------------------------------
let unsubAccount = null;
function walletModal() {
  const ws = W.listWallets();
  S.walletList = ws;
  const list = ws.length
    ? ws.map((w, i) => `<button class="wide" data-act="pick-wallet" data-i="${i}" style="margin-bottom:8px;display:flex;gap:12px;align-items:center">
        <img src="${esc(w.icon)}" alt="" width="24" height="24"> ${esc(w.name)}</button>`).join("")
    : `<p>No Solana wallet found in this browser. Install the Phantom, Solflare or Backpack extension and reload the page.</p>`;
  openModal(`<h2>Connect wallet</h2>
    <p class="muted small">The site never sees your keys. It only asks your wallet to sign the transaction it prepared.</p>
    <div style="margin-top:16px">${list}</div>
    <div class="row" style="margin-top:12px"><span class="grow"></span><button data-act="close-modal">Close</button></div>`);
}
async function pickWallet(i) {
  const w = S.walletList[i];
  if (!w) return;
  closeModal();
  try {
    S.session = await W.connect(w);
    unsubAccount?.();
    unsubAccount = W.onAccountChange(S.session, (s) => {
      // A prepared transaction or create form was built for the previous account: drop it.
      closeModal(true);
      S.session = s;
      S.found = null;
      S.createCheck = null;
      render();
      if (s) loadFound();
    });
    render();
    loadFound();
  } catch (e) {
    toast(esc(V.explainError(e)), "bad");
  }
}
async function disconnectWallet() {
  unsubAccount?.();
  await W.disconnect(S.session).catch(() => {});
  S.session = null;
  S.found = null;
  render();
}
async function loadFound() {
  if (!S.session || !S.conn || S.view === "blocked") return;
  const gen = netGen, who = b58(me());
  let found;
  try {
    found = await V.findVaults(S.conn, me());
  } catch (e) {
    found = { error: V.explainError(e) };
  }
  if (gen !== netGen || who !== b58(me())) return; // network or account changed meanwhile
  S.found = found;
  if (S.view === "home") render();
}

// ---------------------------------------------------------------------------------------------
// vault loading
// ---------------------------------------------------------------------------------------------
async function openVault(addr) {
  S.vaultAddr = new PublicKey(addr);
  S.view = "vault";
  S.vault = null;
  S.tab = "withdraw";
  render();
  await refreshVault(true);
}
async function refreshVault(force = false) {
  if (S.view !== "vault" || !S.vaultAddr) return;
  const seq = ++vaultSeq, addr = S.vaultAddr, gen = netGen;
  let next;
  try {
    const v = await V.fetchVault(S.conn, addr);
    if (!v) throw new Error("There is no vault at this address (is the network right?)");
    const sol = V.solAddress(addr);
    const infos = await S.conn.getMultipleAccountsInfo([sol, v.guardian, v.recovery, addr], "confirmed");
    if (S.stateRent == null) S.stateRent = BigInt(await S.conn.getMinimumBalanceForRentExemption(V.VAULT_SIZE));
    const stateLamports = BigInt(infos[3]?.lamports ?? 0);
    next = {
      vault: v,
      bal: {
        sol: BigInt(infos[0]?.lamports ?? 0),
        guardian: BigInt(infos[1]?.lamports ?? 0),
        recovery: BigInt(infos[2]?.lamports ?? 0),
        stateExcess: stateLamports > S.stateRent ? stateLamports - S.stateRent : 0n,
      },
      tokens: await loadTokens([sol, addr]),
      chainOffset: (await V.chainTime(S.conn)) - Math.floor(Date.now() / 1000),
      error: null,
    };
  } catch (e) {
    next = { error: V.explainError(e) };
  }
  // Drop the answer if another vault/network was opened or a newer refresh started meanwhile.
  if (seq !== vaultSeq || gen !== netGen || !eq(addr, S.vaultAddr) || S.view !== "vault") return;
  if (next.error) {
    S.vaultError = next.error;
  } else {
    S.vault = next.vault;
    S.bal = next.bal;
    S.tokens = next.tokens;
    S.chainOffset = next.chainOffset;
    S.vaultError = null;
  }
  const phase = (unlockAt) => (unlockAt == null ? "-" : nowChain() < unlockAt ? "locked" : nowChain() > unlockAt + V.EXECUTE_WINDOW ? "expired" : "open");
  const sig = JSON.stringify(
    [S.vault, S.bal, S.tokens, S.vaultError, b58(me()), phase(S.vault?.withdrawal?.unlockAt), phase(S.vault?.config?.unlockAt)],
    (k, x) => (typeof x === "bigint" ? x.toString() : x),
  );
  if (force || sig !== S.sig) {
    S.sig = sig;
    render(); // render() keeps typed input values and focus
  }
}
async function loadTokens(owners) {
  const out = [];
  for (const owner of owners)
  for (const programId of [V.TOKEN_PROGRAM_ID, V.TOKEN_2022_PROGRAM_ID]) {
    try {
      const r = await S.conn.getParsedTokenAccountsByOwner(owner, { programId }, "confirmed");
      for (const a of r.value) {
        const info = a.account.data.parsed.info;
        if (BigInt(info.tokenAmount.amount) > 0n)
          out.push({ address: a.pubkey, mint: new PublicKey(info.mint), ui: info.tokenAmount.uiAmountString, program: programId });
      }
    } catch {}
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// transactions
// ---------------------------------------------------------------------------------------------
/**
 * Shows a plain-language summary, simulates, asks the wallet to sign, sends and confirms.
 * `rows` are [label, value, isAddress?]. Nothing reaches the wallet if the simulation fails.
 */
function runTx({ title, intro, rows = [], ixs, urgent = false, danger = false, ack = null, okMsg, onDone }) {
  if (!S.session) return walletModal();
  const signer = me();
  const kv = rows.map(([k, v, isAddr]) => `<dt>${esc(k)}</dt><dd>${isAddr ? addrBox(v, { copy: false }) : esc(v)}</dd>`).join("");
  openModal(`<h2>${esc(title)}</h2>
    ${intro ? `<p>${intro}</p>` : ""}
    <dl class="kv">${kv}<dt>Signer</dt><dd>${addrBox(signer, { copy: false })}</dd><dt>Network</dt><dd>${esc(S.net.label)} (${esc(S.net.sub)})</dd></dl>
    <p class="small muted">Your wallet may show "no balance changes" for this transaction. Compare the addresses here and in the wallet window.</p>
    ${ack ? `<label class="check"><input type="checkbox" data-role="ack"> <span>${ack}</span></label>` : ""}
    <div class="row" style="margin-top:18px"><span class="grow"></span>
      <button data-act="close-modal" data-role="cancel">Cancel</button>
      <button class="${danger ? "kill" : "go"}" data-role="sign">Sign in wallet</button></div>
    <div data-role="status" class="hint"></div>`, danger);
  // Element references of THIS modal; they stay valid (and harmless) even if the modal is replaced.
  const box = modalRoot.querySelector(".modal");
  const signBtn = box.querySelector('[data-role="sign"]');
  const cancelBtn = box.querySelector('[data-role="cancel"]');
  const statusEl = box.querySelector('[data-role="status"]');
  const status = (m, cls = "hint") => { statusEl.className = cls; statusEl.textContent = m; };
  signBtn.onclick = async () => {
    if (ack && !box.querySelector('[data-role="ack"]').checked) return status("Tick the box first.");
    if (!eq(me(), signer)) return status("The account in your wallet changed. Close this window and try again.", "hint bad");
    signBtn.disabled = true;
    cancelBtn.disabled = true;
    S.signing = true; // Escape / backdrop cannot close the window while the wallet is signing
    try {
      await sendTx(ixs, urgent, signer, status);
      S.signing = false;
      if (modalRoot.contains(box)) closeModal();
      toast(`${esc(okMsg || "Transaction confirmed.")}`, "good");
      if (onDone) return onDone();
      if (S.view === "vault") await refreshVault(true);
      else if (S.view === "home") loadFound();
    } catch (e) {
      S.signing = false;
      signBtn.disabled = false;
      cancelBtn.disabled = false;
      const msg = V.explainError(e);
      status(msg, "hint bad");
      if (!modalRoot.contains(box)) toast(esc(msg), "bad");
    }
  };
}
async function sendTx(ixs, urgent, signer, status) {
  status("Preparing transaction…");
  const conn = S.conn, chain = S.net.chain, session = S.session;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signer, blockhash, lastValidBlockHeight });
  if (urgent) {
    // Emergencies race the attacker: pay a small priority fee (≈ 0.00002 SOL).
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }));
    tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 200_000 }));
  }
  tx.add(...ixs);
  status("Simulating first…");
  const sim = await conn.simulateTransaction(tx);
  if (sim.value.err) {
    const logs = (sim.value.logs || []).join("\n");
    throw new Error(`${JSON.stringify(sim.value.err)}\n${logs}`);
  }
  status("Waiting for approval in your wallet…");
  const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const signed = await W.signTransaction(session, bytes, chain);
  // From here on, never let a UI problem stop the broadcast of a signed transaction.
  const back = Transaction.from(signed);
  if (!V.sameInstructions(ixs, back) || !back.feePayer?.equals(signer))
    throw new Error("The wallet changed the transaction; it was not sent, for safety.");
  status("Sending to the network…");
  const sig = await conn.sendRawTransaction(signed, { skipPreflight: false, maxRetries: 5 });
  status("Waiting for confirmation…");
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(JSON.stringify(res.value.err));
  toast(`<a href="${esc(explorer(sig, "tx"))}" target="_blank" rel="noopener noreferrer">View transaction in Explorer</a>`);
  return sig;
}

// ---------------------------------------------------------------------------------------------
// modal
// ---------------------------------------------------------------------------------------------
function openModal(html, danger = false) {
  modalRoot.innerHTML = `<div class="backdrop" data-act="backdrop"><div class="modal ${danger ? "danger" : ""}" role="dialog" aria-modal="true">${html}</div></div>`;
}
function closeModal(force = false) {
  if (S.signing && !force) return;
  modalRoot.innerHTML = "";
}

// ---------------------------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------------------------
// Lockout mark: nested shackles, each wider than the last (Solana's Tower BFT lockouts double with every vote).
const LOGO = `<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#171a1f"/><path d="M7.5 17V12.5a8.5 8.5 0 0 1 17 0V17" fill="none" stroke="#44e2ad" stroke-width="1.8" opacity=".45"/><path d="M10.5 17V12.5a5.5 5.5 0 0 1 11 0V17" fill="none" stroke="#44e2ad" stroke-width="1.9" opacity=".75"/><path d="M13.3 17V13a2.7 2.7 0 0 1 5.4 0V17" fill="none" stroke="#44e2ad" stroke-width="2"/><rect x="5.5" y="16.5" width="21" height="11" rx="3" fill="#44e2ad"/><rect x="15" y="20" width="2" height="4.5" rx="1" fill="#171a1f"/></svg>`;
// Fixed, obviously illustrative key for the landing-page example. Never used in a transaction.
const DEMO_KEY = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 255));
const DEMO_DELAY = 47 * 3600 + 12 * 60 + 9;

function topbar() {
  const wallet = S.session
    ? `<span class="mono small muted">${esc(b58(me()).slice(0, 4))}…${esc(b58(me()).slice(-4))}</span><button data-act="disconnect">Disconnect</button>`
    : `<button class="go" data-act="connect">Connect wallet</button>`;
  return `${S.net?.test ? `<div class="testnet">TEST NETWORK · FAKE MONEY · ${esc(S.net.label.toUpperCase())}</div>` : ""}
  <header class="top">
    <div class="brand" data-act="home">${LOGO} Lockout</div>
    ${S.net ? `<span class="net ${S.net.test ? "" : "main"}">${esc(S.net.label)}</span><button class="link" data-act="change-net">change network</button>` : ""}
    <span class="spacer"></span>
    <a class="toplink" href="./demo.html">Demo</a>
    <a class="toplink" href="#/docs">Docs</a>
    ${S.net && !S.docs ? wallet : ""}
  </header>`;
}

function viewGate() {
  const tag = { devnet: "Start here", mainnet: "Real SOL", localnet: "Developers" };
  const cards = Object.values(NETS).map((n) => `<button class="panel netcard ${n.test ? "" : "main"}" data-act="net" data-net="${n.id}">
      <span class="label">${esc(tag[n.id] || "")}</span>
      <span><h2>${esc(n.label)}</h2><span class="muted">${esc(n.sub)}</span></span></button>`).join("");
  // The example on the right is the real alarm component, fed with illustrative values.
  const specimen = `<div class="specimen rise" aria-hidden="true">
      <div class="alarm"><div class="bar">PENDING WITHDRAWAL REQUEST</div><div class="body">
        <p><b>412.5 SOL</b> is about to go to this address:</p>${addrBox(DEMO_KEY, { copy: false })}
        <div class="label" style="margin-top:16px">Time until it unlocks</div>
        <div class="countdown" data-demo-until="${Math.floor(Date.now() / 1000) + DEMO_DELAY}">${fmtDur(DEMO_DELAY)}</div>
        <div class="row" style="margin-top:14px"><button class="kill" tabindex="-1">EMERGENCY RESCUE</button><button tabindex="-1">Cancel</button></div>
      </div></div>
      <p class="caption">Example: what your guardian sees when a stolen key asks for a withdrawal.</p>
    </div>`;
  return `<main class="wrap">
    <section class="hero">
      <div class="rise">
        <h1>Your key can be stolen.<br><span class="dim">Your SOL still waits.</span></h1>
        <p class="lead">Every withdrawal sits out a delay you choose. Until it ends, one button sends everything to your cold wallet.</p>
        <div class="hero-cta"><button class="go" data-act="net" data-net="devnet">Try it on devnet</button><a href="./demo.html">Rob the demo vault</a><a href="#/docs/how">How it works</a><a href="#/docs/different">What makes it different</a></div>
      </div>
      ${specimen}
    </section>
    <section class="rules" id="how">
      <div class="rise"><div class="k">Nothing leaves <em>early</em>.</div><p>A withdrawal is announced on-chain first and waits out the delay: at least 24 hours on mainnet, up to 30 days.</p></div>
      <div class="rise"><div class="k">One fast exit.</div><p>The only move that skips the wait sends everything to your recovery address, a cold wallet you set at the start.</p></div>
      <div class="rise"><div class="k">Three keys.</div><p>Owner, guardian and recovery live on separate devices. A thief with one of them still cannot take the money.</p></div>
    </section>
    <h2>Choose a network</h2>
    <div class="netpick" style="margin-top:16px">${cards}</div>
    <footer class="foot"><span>Static site. No server, no keys, no account. <a href="#/docs">Read the full documentation</a>.</span>
      <span>Program <span class="mono">${esc(V.PROGRAM_ID.toBase58())}</span></span></footer>
  </main>`;
}

function viewBlocked() {
  const p = S.program || {};
  let msg;
  if (p.error) msg = `Could not reach the RPC: ${esc(p.error)}`;
  else if (!p.deployed) msg = `The Lockout program is not deployed on ${esc(S.net.label)} yet.`;
  else if (!p.upgradeable && !p.hashOk)
    msg = EXPECTED_PROGRAM_SHA256[S.net.id]
      ? `The program code on this network <b>does not match</b> the published verified build (hash <span class="mono">${esc(p.hash || "?")}</span>). For safety, the site will not work.`
      : `The mainnet version has not been released yet: no verified build hash is set in this site. Try it on devnet first.`;
  else msg = `The program is still <b>upgradeable</b> (authority: <span class="mono">${esc(b58(p.authority))}</span>). Whoever holds this authority can change the program and empty the vaults. The site will not work on mainnet until the program is made immutable (<span class="mono">--final</span>).`;
  return `<main class="wrap"><div class="panel warn-box" style="max-width:720px"><h2>Not available on this network</h2><p>${msg}</p>
    <div class="row"><button data-act="change-net">Choose another network</button><button data-act="rpc">RPC setting</button></div></div></main>`;
}

function viewHome() {
  let list;
  if (!S.session) list = `<p class="muted">Connect your owner, guardian or recovery wallet to see your vaults.</p><button class="go" data-act="connect">Connect wallet</button>`;
  else if (!S.found) list = `<p class="muted">Searching for vaults…</p>`;
  else if (S.found.error) list = `<p class="hint bad">${esc(S.found.error)}</p><p class="small muted">The public RPC may restrict this search. You can open a vault by its address, or enter your own RPC in the RPC setting.</p>`;
  else if (!S.found.length) list = `<p class="muted">No vaults are linked to this wallet.</p>`;
  else
    list = S.found.map((f) => {
      const st = f.state;
      const flag = st.terminated ? `<span class="hint">terminated</span>` : st.withdrawal || st.config ? `<span class="hint bad">PENDING REQUEST</span>` : "";
      return `<div class="vault-item" data-act="open" data-v="${esc(f.address.toBase58())}">
        <div>${f.roles.map((r) => `<span class="role">${{ owner: "owner", guardian: "guardian", recovery: "recovery" }[r]}</span>`).join("")}
          <div class="mono">${esc(f.address.toBase58())}</div></div>
        <div>${flag}</div></div>`;
    }).join("");
  return `<main class="wrap"><div class="split">
    <section class="stack">
      <div><div class="label">My vaults</div><h1 style="font-size:40px">Vault list</h1></div>
      <div class="panel">${list}</div>
      <div class="panel tight"><div class="label" style="margin-bottom:8px">Open by vault address (emergency)</div>
        <div class="row"><input type="text" id="open-addr" class="grow" placeholder="Vault account address (written on the Vault Card)"><button data-act="open-typed">Open</button></div>
        <p class="hint">Opens without connecting a wallet too. When you connect the guardian or owner wallet, the emergency rescue button appears.</p></div>
    </section>
    <aside class="stack">
      <div class="panel"><h3>New vault</h3><p class="muted small">Setup takes about 10 minutes. You need three separate wallets.</p>
        <button class="go wide" data-act="create" ${S.session ? "" : "disabled"}>Set up a vault</button>
        ${S.session ? "" : `<p class="hint">Connect your owner wallet first.</p>`}</div>
      <div class="panel flat small muted"><p><b>RPC:</b> <span class="mono">${esc(rpcFor(S.net))}</span></p><button class="link" data-act="rpc">Change (advanced)</button></div>
    </aside></div></main>`;
}

// ---------- create wizard ----------
function viewCreate() {
  const lim = S.net.limits;
  const opts = DELAYS[S.net.id === "mainnet" ? "mainnet" : "devnet"]
    .filter(([s]) => s >= lim.minDelay)
    .map(([s, l]) => `<option value="${s}" ${s === 172800 ? "selected" : ""}>${l}</option>`).join("");
  const c = S.createCheck;
  return `<main class="wrap"><div class="split rev">
    <aside class="stack">
      <div class="panel tight small"><div class="label">Who does what</div>
        <p><b>Owner</b> (the wallet connected now): your everyday wallet. Opens withdrawal requests.</p>
        <p><b>Guardian</b>: a second wallet with its own seed, ideally a hardware wallet. Cancels requests and performs emergency rescue.</p>
        <p><b>Recovery</b>: a cold wallet. In an emergency, the money goes here. <b>It must not be an exchange address.</b></p></div>
      <div class="panel tight small warn-box">If <b>any two keys</b> are stolen at the same time, the vault does not protect you. Do not derive the three wallets from the same 12/24 words.</div>
    </aside>
    <section class="stack">
      <div><div class="label">Setup · step 1/3</div><h1 style="font-size:40px">Define the vault</h1></div>
      <div class="panel">
        <div class="label">Owner (connected wallet)</div>${addrBox(me(), { copy: false })}
        <hr>
        <label class="field"><span class="label">Guardian address</span><input type="text" id="c-guardian" placeholder="Address of your second wallet" value="${esc($("c-guardian")?.value ?? "")}"></label>
        <label class="field"><span class="label">Recovery address</span><input type="text" id="c-recovery" placeholder="Address of your cold wallet" value="${esc($("c-recovery")?.value ?? "")}"></label>
        <label class="field"><span class="label">Type the last 4 characters of the recovery address by hand</span><input type="text" id="c-recovery4" maxlength="4" style="max-width:140px" value="${esc($("c-recovery4")?.value ?? "")}">
          <div class="hint">Protects against clipboard-swapping malware and look-alike fake addresses.</div></label>
        <label class="field"><span class="label">Delay</span><select id="c-delay">${opts}</select>
          <div class="hint">A withdrawal to your own wallet waits this long. Emergency rescue (to the recovery address) does not wait.</div></label>
        <hr>
        ${[
          ["c1", "The three wallets come from <b>three separate seed</b> phrases (not Account 1, 2, 3 in the same Phantom)."],
          ["c2", "The recovery address is <b>not an exchange address</b>; I have its 12/24 words, kept in a safe place."],
          ["c3", "The guardian wallet is on a separate device or a hardware wallet."],
          ["c4", "I will set up the watcher script so that I get notified when a request is opened."],
        ].map(([id, t]) => `<label class="check"><input type="checkbox" id="${id}" ${$(id)?.checked ? "checked" : ""}><span>${t}</span></label>`).join("")}
        <div class="row" style="margin-top:16px"><button data-act="home">Back</button><span class="grow"></span><button class="go" data-act="check-create">Check</button></div>
      </div>
      ${c ? createSummary(c) : ""}
    </section></div></main>`;
}

async function checkCreate() {
  const g = parsePk($("c-guardian").value), r = parsePk($("c-recovery").value);
  const r4 = $("c-recovery4").value.trim();
  const delay = Number($("c-delay").value);
  const issues = [], warns = [];
  if (!g) issues.push("The guardian address is not a valid Solana address.");
  if (!r) issues.push("The recovery address is not a valid Solana address.");
  if (g && r) {
    if (eq(g, me()) || eq(r, me()) || eq(g, r)) issues.push("The owner, guardian and recovery addresses must all be different.");
    if (!PublicKey.isOnCurve(g.toBytes())) issues.push("The guardian address is not a normal wallet address (it is a program address). It cannot sign.");
    if (!PublicKey.isOnCurve(r.toBytes())) issues.push("The recovery address is not a normal wallet address (it is a program address).");
    if (r4 !== b58(r).slice(-4)) issues.push("The last 4 characters you typed do not match the recovery address.");
  }
  for (const id of ["c1", "c2", "c3", "c4"]) if (!$(id).checked) issues.push("Confirm every item in the checklist.");
  let gBal = 0n, rBal = 0n;
  if (g && r && !issues.some((x) => x.includes("not a valid"))) {
    const [gi, ri] = await S.conn.getMultipleAccountsInfo([g, r], "confirmed");
    gBal = BigInt(gi?.lamports ?? 0);
    rBal = BigInt(ri?.lamports ?? 0);
    if (!V.isPlainWallet(ri)) issues.push("The recovery address is not a normal wallet (it is a token account or program account). Enter a wallet address.");
    if (!V.isPlainWallet(gi)) issues.push("The guardian address is not a normal wallet.");
    if (gBal < MIN_GUARDIAN_SOL) warns.push(`The guardian wallet holds ${V.formatSol(gBal)} SOL. Send at least 0.01 SOL for transaction fees; if it cannot pay the fee in an emergency, the protection does not work.`);
    if (rBal < MIN_RECOVERY_SOL) warns.push(`The recovery wallet holds ${V.formatSol(rBal)} SOL. Send at least 0.002 SOL for the confirmation signature.`);
  }
  S.createCheck = { g, r, delay, issues: [...new Set(issues)], warns };
  render();
}

function createSummary(c) {
  if (c.issues.length)
    return `<div class="panel warn-box"><h3>Needs fixing</h3><ul>${c.issues.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>`;
  return `<div class="panel"><div class="label">Summary · step 2/3</div><h2>You are about to create this vault</h2>
    <dl class="kv"><dt>Owner</dt><dd>${addrBox(me(), { copy: false })}</dd>
      <dt>Guardian</dt><dd>${addrBox(c.g, { copy: false })}</dd>
      <dt>Recovery</dt><dd>${addrBox(c.r, { copy: false })}</dd>
      <dt>Delay</dt><dd>${esc(fmtDelay(c.delay))}</dd></dl>
    ${c.warns.map((w) => `<p class="hint warn">${esc(w)}</p>`).join("")}
    <p class="small muted">The coloured squares are the address's fingerprint. Compare them with the addresses in your wallets.</p>
    <button class="go" data-act="do-create">Create vault</button></div>`;
}

function doCreate() {
  const c = S.createCheck;
  // Random id: nobody can guess (and pre-block) the address. If it is somehow taken, "Check" again picks a new one.
  const vaultId = V.randomVaultId();
  const vault = V.vaultAddress(me(), vaultId);
  runTx({
    title: "Create vault",
    intro: "The vault account is created (about 0.0033 SOL rent, paid by the owner). Do not deposit money yet: the guardian and recovery must confirm first.",
    rows: [["Vault", vault, true], ["Guardian", c.g, true], ["Recovery", c.r, true], ["Delay", fmtDelay(c.delay)]],
    ixs: [V.createVaultIx({ owner: me(), vaultId, guardian: c.g, recovery: c.r, delay: c.delay })],
    okMsg: "Vault created. Next: guardian and recovery confirmations.",
    onDone: () => {
      S.createCheck = null;
      openVault(vault);
    },
  });
}

// ---------- vault view ----------
function viewVault() {
  if (S.vaultError) return `<main class="wrap"><div class="panel warn-box"><h2>Could not read the vault</h2><p>${esc(S.vaultError)}</p><button data-act="home">Back</button></div></main>`;
  const v = S.vault;
  if (!v) return `<main class="wrap"><p class="muted">Reading the vault…</p></main>`;
  const sol = V.solAddress(S.vaultAddr);
  const isOwner = eq(me(), v.owner), isGuardian = eq(me(), v.guardian), isRecovery = eq(me(), v.recovery);
  const role = isOwner ? "owner" : isGuardian ? "guardian" : isRecovery ? "recovery" : S.session ? "no role" : "not connected";
  const ready = v.guardianAccepted && v.recoveryAccepted;

  const main = [];
  main.push(`<div><div class="label">Vault · your role: ${esc(role)}</div>
    <div class="big-sol">${esc(V.formatSol(S.bal.sol))}<small>SOL</small></div></div>`);

  if (v.terminated) main.push(terminatedBox(isOwner || isGuardian || !!S.session, isRecovery), nextStepsBox(v, isOwner, isGuardian));
  if (v.withdrawal) main.push(withdrawalAlarm(v, isOwner, isGuardian));
  if (v.config) main.push(configAlarm(v, isOwner, isGuardian));
  if (!v.terminated && !ready) main.push(setupBox(v, isGuardian, isRecovery));
  if (!v.terminated) main.push(isOwner ? depositBox(sol, ready) : notMineBox(isGuardian, isRecovery));
  if (!v.terminated && isOwner) main.push(ownerPanel(v));
  if (!v.terminated && isGuardian && !isOwner) main.push(guardianPanel(v));
  const canSweep = v.terminated || isOwner || isGuardian;
  if (S.tokens.length) main.push(tokenBox(v, canSweep));
  if (S.bal.stateExcess > 0n) main.push(excessBox(v, canSweep));
  main.push(`<div class="panel"><div class="label">Settings recorded on-chain</div>
    <dl class="kv"><dt>Vault account</dt><dd>${addrBox(S.vaultAddr)}</dd><dt>Owner</dt><dd>${addrBox(v.owner)}</dd>
    <dt>Guardian</dt><dd>${addrBox(v.guardian)}</dd><dt>Recovery</dt><dd>${addrBox(v.recovery)}</dd><dt>Delay</dt><dd>${esc(fmtDelay(v.delay))}</dd></dl>
    <a href="${esc(explorer(S.vaultAddr.toBase58()))}" target="_blank" rel="noopener noreferrer">Verify independently in Explorer ↗</a></div>`);

  return `<main class="wrap"><div class="split"><section class="stack">${main.join("")}</section><aside class="stack">${rail(v)}</aside></div></main>`;
}

function rail(v) {
  const p = S.program || {};
  const lights = [
    [p.upgradeable ? (S.net.test ? "warn" : "bad") : "ok", p.upgradeable ? "Program is upgradeable (test network)" : "Program is immutable"],
    [v.guardianAccepted ? "ok" : "bad", v.guardianAccepted ? "Guardian confirmed" : "No guardian confirmation"],
    [v.recoveryAccepted ? "ok" : "bad", v.recoveryAccepted ? "Recovery confirmed" : "No recovery confirmation"],
    [S.bal.guardian >= MIN_GUARDIAN_SOL ? "ok" : "bad", `Guardian balance ${V.formatSol(S.bal.guardian)} SOL`],
    [S.bal.recovery >= MIN_RECOVERY_SOL ? "ok" : "warn", `Recovery balance ${V.formatSol(S.bal.recovery)} SOL`],
    [v.withdrawal || v.config ? "bad" : "ok", v.withdrawal || v.config ? "Pending request" : "No pending request"],
  ];
  return `<div class="panel tight"><div class="label">Status</div><ul class="lights">${lights.map(([k, t]) => `<li><span class="dot ${k}"></span>${esc(t)}</li>`).join("")}</ul></div>
    <div class="panel tight small"><div class="label">Vault Card</div><p class="muted">Everything you need to find your vault even if this site goes down. Print it and keep it.</p>
      <button class="wide" data-act="card">Download Vault Card</button></div>
    ${`<div class="panel tight small"><div class="label">Monitoring</div><p class="muted">${v.terminated ? "A script that alerts you when SOL arrives at this closed vault (it holds no keys):" : "A script that alerts you when a request is opened (it holds no keys):"}</p>
      <div class="mono" style="background:var(--bg-2);padding:10px;border-radius:var(--r-field)">node watch.mjs ${esc(S.vaultAddr.toBase58())} --net ${esc(S.net.id)} --ntfy &lt;secret-topic&gt;</div>
      <p class="muted" style="margin-top:8px">With --ntfy you get a notification on your phone (ntfy app, same topic name). Choose a topic name nobody can guess.</p></div>`}
    <button class="link" data-act="refresh">Refresh</button>`;
}

function terminatedBox(canSweep, isRecovery) {
  const waiting = !S.session
    ? `<p class="hint">Connect your recovery wallet to send it straight to your new vault, or any wallet to sweep it to the recovery address.</p>`
    : isRecovery
      ? `<div class="row"><button class="go" data-act="move-new">Move to your new vault</button><button data-act="sweep">Sweep to recovery address</button></div>`
      : `<div class="row"><button class="go" data-act="sweep">Sweep to recovery address</button></div>
         <p class="hint">To send it straight to your new vault, connect the recovery wallet instead.</p>`;
  return `<div class="dead-box"><h2>This vault is closed for good</h2>
    <p>An emergency rescue was performed and the money went to the recovery address. A closed vault cannot be reopened by anyone, so a stolen key cannot reuse it. Any SOL that arrives here later can only be swept to the recovery address. Never deposit to this address again.</p>
    ${S.bal.sol > 0n && canSweep ? `<p><b>${esc(V.formatSol(S.bal.sol))} SOL</b> arrived after the vault closed and is waiting here.</p>${waiting}` : ""}</div>`;
}

// After a rescue: the vault stays closed, so the way forward is a fresh vault with fresh keys.
function nextStepsBox(v, isOwner, isGuardian) {
  const oldKey = isOwner ? "owner" : isGuardian ? "guardian" : null;
  const cta = !S.session
    ? `<button class="go" data-act="connect">Connect your new wallet</button>`
    : `<button class="go" data-act="create">Set up a new vault</button>`;
  return `<div class="panel"><h2>What to do now</h2>
    <ol class="next-steps">
      <li><b>Check that the money arrived.</b> Your recovery address now holds <b>${esc(V.formatSol(S.bal.recovery))} SOL</b>.${addrBox(v.recovery)}
        <a href="${esc(explorer(v.recovery.toBase58()))}" target="_blank" rel="noopener noreferrer">Open it in Explorer ↗</a></li>
      <li><b>Treat the owner and guardian keys as burned.</b> Unless you know exactly which key leaked, do not use either wallet again. Make new wallets from new seed phrases, on separate devices.</li>
      <li><b>Set up a new vault with the new owner wallet.</b> Keep the same recovery address only if you are sure its key is safe.</li>
      <li><b>Move the money in.</b> Send it from your recovery wallet to the new vault's deposit address, once the new guardian and recovery have both confirmed. If SOL still arrives here later, open this page with the recovery wallet and use <b>Move to your new vault</b>.</li>
      <li><b>Replace the paperwork.</b> Download the new Vault Card, destroy this one, and point the watcher at the new vault. Keep a watcher on this address too: it tells you when SOL arrives here.</li>
    </ol>
    ${oldKey ? `<div class="warn-box small" style="margin-bottom:14px">You are connected with this vault's old <b>${oldKey}</b> wallet. Switch to a new wallet in your wallet app before you set up the new vault.</div>` : ""}
    <div class="row">${cta}<span class="small muted">No rush: the money is safe at the recovery address while you prepare.</span></div>
  </div>`;
}

function timer(until) {
  return `<div class="countdown" data-until="${until}">${fmtDur(until - nowChain())}</div>`;
}

function withdrawalAlarm(v, isOwner, isGuardian) {
  const w = v.withdrawal;
  const now = nowChain();
  const expired = now > w.unlockAt + V.EXECUTE_WINDOW;
  const unlocked = now >= w.unlockAt && !expired;
  const actions = [];
  if (isOwner || isGuardian) {
    actions.push(`<button class="kill" data-act="rescue">EMERGENCY RESCUE</button>`);
    actions.push(`<button data-act="cancel-w">Cancel (if I opened this request by mistake)</button>`);
  }
  if (isOwner && unlocked) actions.push(`<button class="go" data-act="execute">Complete withdrawal</button>`);
  return `<div class="alarm"><div class="bar">PENDING WITHDRAWAL REQUEST</div><div class="body">
    <p><b>${esc(V.formatSol(w.amount))} SOL</b> is about to go to this address:</p>${addrBox(w.destination)}
    <div class="label" style="margin-top:16px">${expired ? "Expired" : unlocked ? "Delay is over" : "Time until it unlocks"}</div>
    ${expired ? `<p>This request is void because it was not used within the 7-day window. Cancel it and open a new one.</p>` : unlocked ? `<p>The owner can complete this withdrawal now.</p>` : timer(w.unlockAt)}
    <p class="small muted">Earliest: ${esc(fmtTime(w.unlockAt))}</p>
    <div class="warn-box small" style="margin:14px 0"><b>If you did not open this request</b>, your owner key has been stolen. Press <b>EMERGENCY RESCUE</b>: all the money goes to your recovery address and the vault closes permanently. Just cancelling is not enough; the attacker will immediately open a new request. Act before the delay runs out.</div>
    ${actions.length ? `<div class="row">${actions.join("")}</div>` : `<p class="hint">Connect the owner or guardian wallet.</p>`}
  </div></div>`;
}

function configAlarm(v, isOwner, isGuardian) {
  const c = v.config;
  const now = nowChain();
  const expired = now > c.unlockAt + V.EXECUTE_WINDOW;
  const unlocked = now >= c.unlockAt && !expired;
  const diff = (label, a, b, fmt = (x) => b58(x)) => {
    const changed = typeof a === "number" ? a !== b : !eq(a, b);
    return `<dt>${label}</dt><dd>${changed ? `<span class="hint bad">CHANGING</span><div class="small muted">old</div>${typeof a === "number" ? esc(fmt(a)) : addrBox(a, { copy: false })}<div class="small muted">new</div>${typeof b === "number" ? esc(fmt(b)) : addrBox(b, { copy: false })}` : `<span class="muted">unchanged</span>`}</dd>`;
  };
  const actions = [];
  if (isOwner || isGuardian) {
    actions.push(`<button class="kill" data-act="rescue">EMERGENCY RESCUE</button>`);
    actions.push(`<button data-act="cancel-c">Cancel the change</button>`);
  }
  if (isOwner && unlocked) actions.push(`<button class="go" data-act="apply">Apply the change</button>`);
  return `<div class="alarm"><div class="bar">PENDING CONFIG CHANGE</div><div class="body">
    <dl class="kv">${diff("Guardian", v.guardian, c.guardian)}${diff("Recovery", v.recovery, c.recovery)}${diff("Delay", v.delay, c.delay, fmtDelay)}</dl>
    <div class="label">${expired ? "Expired" : unlocked ? "Delay is over" : "Time until it can be applied"}</div>
    ${expired || unlocked ? "" : timer(c.unlockAt)}
    <div class="warn-box small" style="margin:14px 0">If you did not propose this change, your owner key has been stolen: go straight to <b>EMERGENCY RESCUE</b> (it also deletes the pending proposal; you do not need to cancel it separately).</div>
    ${actions.length ? `<div class="row">${actions.join("")}</div>` : `<p class="hint">Connect the owner or guardian wallet.</p>`}
  </div></div>`;
}

function setupBox(v, isGuardian, isRecovery) {
  const step = (done, text, btn) => `<li><span class="dot ${done ? "ok" : "bad"}"></span><span class="grow">${text}</span>${btn || ""}</li>`;
  return `<div class="panel warn-box"><div class="label">Setup · step 3/3</div><h2>Guardian and recovery confirmation</h2>
    <p class="small">Each of the two wallets signs once to prove it is really yours. Switch to the matching account in your wallet extension (or open this page on that device) and confirm. Each one pays its own transaction fee.</p>
    <ul class="lights">
      ${step(v.guardianAccepted, "Guardian confirmation", isGuardian && !v.guardianAccepted ? `<button class="go" data-act="accept-g">Confirm as guardian</button>` : "")}
      ${step(v.recoveryAccepted, "Recovery confirmation", isRecovery && !v.recoveryAccepted ? `<button class="go" data-act="accept-r">Confirm as recovery</button>` : "")}
    </ul>
    <p class="hint">To send this page's link to the other device, copy the address from the address bar.</p></div>`;
}

function notMineBox(isGuardian, isRecovery) {
  if (isGuardian || isRecovery)
    return `<div class="panel"><div class="label">Deposit</div><p class="muted">The deposit address is only shown while the owner wallet is connected.</p></div>`;
  return `<div class="panel warn-box"><div class="label">This vault is not yours</div>
    <p>Your connected wallet is not this vault's owner, guardian or recovery address. <b>Do not deposit money into this vault.</b> If someone sent you this link saying "your vault is ready, deposit here", it may be a scam.</p></div>`;
}

function depositBox(sol, ready) {
  if (!ready)
    return `<div class="panel"><div class="label">Deposit</div><p class="muted">The deposit address appears after the guardian and recovery have confirmed. This keeps your money from being put at risk if one of the addresses is wrong.</p></div>`;
  // Before the first deposit: check the vault somewhere other than this site. A fake or hacked copy of a
  // site can show your addresses while the chain holds an attacker's. Remembered per vault in this browser.
  const key = `tv.checked.${S.net.id}.${b58(S.vaultAddr)}`;
  if (!localStorage.getItem(key)) {
    return `<div class="panel warn-box"><div class="label">Before your first deposit</div><h2>Check this vault outside this site</h2>
      <p class="small">If this page were fake or hacked, it could show your addresses while the vault on-chain holds someone else's. Read the vault from a source this site does not control, and compare the owner, guardian and recovery with the addresses in your own wallets:</p>
      <ol class="next-steps">
        <li><b>Solana Explorer:</b> <a href="${esc(explorer(b58(S.vaultAddr)))}" target="_blank" rel="noopener noreferrer">open this vault ↗</a> and look at the account data.</li>
        <li><b>Or the watcher script</b>, which reads the chain directly and asks you to confirm the addresses on first run:
          <div class="mono" style="background:var(--bg-2);padding:10px;border-radius:var(--r-field);margin-top:8px;word-break:break-all">node watch.mjs ${esc(b58(S.vaultAddr))} --net ${esc(S.net.id)}</div></li>
      </ol>
      <button class="go" data-act="checked" data-key="${esc(key)}">The addresses match my wallets</button></div>`;
  }
  return `<div class="panel deposit"><div class="label">Deposit address · SOL ONLY</div>
    ${addrBox(sol)}
    <p class="small" style="margin-top:12px">Send normal SOL to this address. <b>Try 0.01 SOL first</b> and check that it shows up here. Some exchanges refuse withdrawals to this kind of (program) address; in that case withdraw to your own wallet first.</p>
    <p class="small muted">If tokens are sent here by mistake, they can only be moved out to your recovery address. ${S.net.test ? "<b>This is a test network address; do not send real SOL.</b>" : ""}</p></div>`;
}

function ownerPanel(v) {
  const t = S.tab;
  const tabs = [["withdraw", "Withdraw"], ["config", "Settings"], ["rescue", "Emergency rescue"]]
    .map(([id, l]) => `<button class="${t === id ? "on" : ""}" data-act="tab" data-v="${id}">${l}</button>`).join("");
  let body = "";
  if (t === "withdraw") {
    body = v.withdrawal
      ? `<p class="muted">There is a pending withdrawal. Only one request can be open at a time.</p>`
      : `<label class="field"><span class="label">Amount (SOL)</span><div class="row"><input type="text" id="w-amount" class="grow" placeholder="e.g. 1.5"><button data-act="w-max">All</button></div></label>
         <label class="field"><span class="label">Destination address</span><input type="text" id="w-dest" placeholder="Wallet the money will go to" value="${esc(b58(me()))}"></label>
         <p class="hint">The request unlocks after ${esc(fmtDelay(v.delay))}; then you must complete it within 7 days. During this time the guardian can cancel it.</p>
         <button class="go" data-act="request">Open withdrawal request</button>`;
  } else if (t === "config") {
    const opts = DELAYS[S.net.id === "mainnet" ? "mainnet" : "devnet"]
      .filter(([s]) => s >= S.net.limits.minDelay)
      .map(([s, l]) => `<option value="${s}" ${s === v.delay ? "selected" : ""}>${l}</option>`).join("");
    const wait = Math.max(v.delay, S.net.limits.configMinWait);
    body = v.config
      ? `<p class="muted">There is a pending config change.</p>`
      : `<label class="field"><span class="label">Guardian</span><input type="text" id="p-guardian" value="${esc(b58(v.guardian))}"></label>
         <label class="field"><span class="label">Recovery</span><input type="text" id="p-recovery" value="${esc(b58(v.recovery))}"></label>
         <label class="field"><span class="label">Delay</span><select id="p-delay">${opts}</select></label>
         <p class="hint">The change waits ${esc(fmtDelay(wait))}, and during this time the guardian can cancel it. A new guardian or recovery must confirm again.</p>
         <button class="go" data-act="propose">Propose change</button>`;
  } else {
    body = rescueText() + `<button class="kill" data-act="rescue">EMERGENCY RESCUE</button>`;
  }
  return `<div class="panel"><div class="tabs">${tabs}</div>${body}</div>`;
}
function rescueText() {
  return `<p>All SOL in the vault goes <b>instantly</b> to your recovery address and the vault closes <b>permanently</b>. Afterwards you set up a new vault.</p>
    <p class="small muted">When: when you suspect your owner or guardian key has been stolen. When <b>not</b>: if your recovery key has been stolen.</p>`;
}
function guardianPanel() {
  return `<div class="panel"><div class="label">Guardian</div>${rescueText()}<button class="kill" data-act="rescue">EMERGENCY RESCUE</button></div>`;
}
function tokenBox(v, canSweep) {
  const rows = S.tokens.map((t, i) => `<div class="vault-item" style="cursor:default"><div><div class="mono">${esc(t.mint.toBase58())}</div><div class="small muted">${esc(t.ui)} units</div></div>
    <div>${S.session && canSweep ? `<button data-act="sweep-token" data-i="${i}">Move to recovery</button>` : ""}</div></div>`).join("");
  return `<div class="panel"><div class="label">Tokens sent to the vault</div><p class="small muted">This vault is not meant for tokens. These can only be moved out to your recovery address (${esc(b58(v.recovery).slice(0, 6))}…). ${v.terminated ? "Since the vault is terminated, anyone can do this." : "The owner or guardian can do this."}</p>${rows}</div>`;
}
function excessBox(v, canSweep) {
  return `<div class="panel"><div class="label">SOL sent to the vault account by mistake</div>
    <p class="small"><b>${esc(V.formatSol(S.bal.stateExcess))} SOL</b> was sent to the vault's record account instead of the deposit address. It can only be moved out to the recovery address.</p>
    ${S.session && canSweep ? `<button data-act="sweep-excess">Move to recovery address</button>` : `<p class="hint">Connect the owner or guardian wallet.</p>`}</div>`;
}

// ---------------------------------------------------------------------------------------------
// vault actions
// ---------------------------------------------------------------------------------------------
const A = {};
A.request = async () => {
  const v = S.vault;
  let amount;
  try {
    amount = V.parseSol($("w-amount").value);
  } catch {
    return toast("Write the amount like e.g. 1.5 (use a decimal point).", "bad");
  }
  const dest = parsePk($("w-dest").value);
  if (!dest) return toast("The destination address is not valid.", "bad");
  if (amount <= 0n) return toast("The amount must be greater than zero.", "bad");
  if (amount > S.bal.sol) return toast("The amount cannot be larger than the vault balance.", "bad");
  const left = S.bal.sol - amount;
  if (left !== 0n && left < BigInt(V.RENT_EXEMPT_ZERO)) return toast("The vault must be left with either no SOL at all or at least 0.00089 SOL. Use the 'All' button or reduce the amount.", "bad");
  const di = await S.conn.getAccountInfo(dest, "confirmed");
  if (!V.isPlainWallet(di)) return toast("The destination is not a normal wallet address (it is a token account or program).", "bad");
  const unlock = nowChain() + v.delay;
  runTx({
    title: "Open withdrawal request",
    intro: `The money does not leave right away. It unlocks after ${esc(fmtDelay(v.delay))}, around <b>${esc(fmtTime(unlock))}</b>. Then you collect it with "Complete withdrawal".`,
    rows: [
      ["Amount", `${V.formatSol(amount)} SOL`],
      ["Destination", dest, true],
      ...(eq(dest, me()) ? [] : [["Caution", "The destination is not your connected wallet. If it is an exchange address, try a small amount first."]]),
      ...(PublicKey.isOnCurve(dest.toBytes()) ? [] : [["WARNING", "The destination is not a normal wallet address (it is a program address). There may be no key that controls it; the money may be unrecoverable."]]),
    ],
    ixs: [V.requestWithdrawalIx({ vault: S.vaultAddr, owner: me(), destination: dest, amount })],
    okMsg: "Withdrawal request opened. The delay has started.",
  });
};
A["w-max"] = () => ($("w-amount").value = V.formatSol(S.bal.sol));
A.execute = () => {
  const w = S.vault.withdrawal;
  runTx({
    title: "Complete withdrawal",
    rows: [["Amount", `${V.formatSol(w.amount)} SOL`], ["Destination", w.destination, true]],
    ixs: [V.executeWithdrawalIx({ vault: S.vaultAddr, owner: me(), destination: w.destination })],
    okMsg: "Withdrawal completed.",
  });
};
A["cancel-w"] = () =>
  runTx({
    title: "Cancel withdrawal request",
    intro: "The request is deleted and the money stays in the vault. If you did not open this request, do an <b>EMERGENCY RESCUE</b> instead of cancelling.",
    ixs: [V.cancelWithdrawalIx({ vault: S.vaultAddr, signer: me() })],
    urgent: true,
    okMsg: "Request cancelled.",
  });
A["cancel-c"] = () =>
  runTx({
    title: "Cancel config change",
    ixs: [V.cancelConfigIx({ vault: S.vaultAddr, signer: me() })],
    urgent: true,
    okMsg: "Change cancelled.",
  });
A.rescue = () => {
  const v = S.vault;
  const skip = S.bal.recovery + S.bal.sol < BigInt(V.RENT_EXEMPT_ZERO) && S.bal.sol > 0n;
  runTx({
    title: "EMERGENCY RESCUE",
    intro: "All SOL in the vault goes instantly to your recovery address. The vault closes <b>permanently</b> and all pending requests are deleted.",
    rows: [
      ["Amount", `all (currently ≈ ${V.formatSol(S.bal.sol)} SOL)`],
      ["Goes to", v.recovery, true],
      ...(v.recoveryAccepted ? [] : [["WARNING", "This recovery address has never confirmed the vault. Make sure the address is yours and that you have access to its 12/24 words."]]),
      ...(skip ? [["Note", "The recovery address is empty and the amount is very small: the transfer is skipped, but the vault is still terminated. You can send 0.001 SOL to the recovery address and then collect the funds with 'sweep'."]] : []),
    ],
    ixs: [V.rescueIx({ vault: S.vaultAddr, signer: me(), recovery: v.recovery })],
    urgent: true,
    danger: true,
    ack: "I understand that the vault will close permanently and the money will go to the recovery address above. I have access to my recovery wallet's 12/24 words.",
    okMsg: "Money sent to the recovery address; the vault has been terminated.",
  });
};
A.sweep = () =>
  runTx({
    title: "Sweep to recovery address",
    rows: [["Amount", `${V.formatSol(S.bal.sol)} SOL`], ["Goes to", S.vault.recovery, true]],
    ixs: [V.sweepIx({ vault: S.vaultAddr, recovery: S.vault.recovery })],
    okMsg: "Swept.",
  });
// Closed vault: sweep what arrived to the recovery address and, in the same transaction, pass it on from
// there to a new vault. Only the recovery wallet signs; if any part fails, nothing moves.
A["move-new"] = async () => {
  if (!eq(me(), S.vault?.recovery)) return toast("Connect this vault's recovery wallet first.", "bad");
  openModal(`<h2>Move to your new vault</h2><p class="muted small">Looking for your vaults…</p>`);
  let found = [];
  try {
    found = (await V.findVaults(S.conn, me())).filter((f) => !f.state.terminated && !f.address.equals(S.vaultAddr));
  } catch { /* the address field still works */ }
  if (!modalRoot.innerHTML || !eq(me(), S.vault?.recovery)) return;
  S.moveFound = found;
  const list = found.map((f, i) => `<button class="wide" data-act="move-pick" data-i="${i}" style="margin-bottom:8px;display:flex;gap:10px;align-items:center;justify-content:space-between">
      ${addrBox(f.address, { copy: false })}<span class="small muted">you are its ${esc(f.roles.join(", "))}</span></button>`).join("");
  openModal(`<h2>Move to your new vault</h2>
    <p class="muted small">The SOL waiting here goes to your recovery address and, in the same transaction, from there to the new vault's deposit address. Only your recovery wallet signs. If any part fails, nothing moves.</p>
    ${found.length ? `<div class="label" style="margin-top:14px">Vaults that use this recovery wallet</div>${list}` : ""}
    <label class="field" style="margin-top:12px"><span class="label">New vault account address</span>
      <input type="text" id="move-addr" placeholder="The vault account address, not its deposit address"></label>
    <div id="move-err" class="hint bad"></div>
    <div class="row" style="margin-top:14px"><span class="grow"></span><button data-act="close-modal">Cancel</button><button class="go" data-act="move-check">Check</button></div>`);
};
A["move-pick"] = (el) => {
  const f = S.moveFound?.[Number(el.dataset.i)];
  if (!f) return;
  $("move-addr").value = f.address.toBase58();
  return A["move-check"]();
};
A["move-check"] = async () => {
  const errEl = $("move-err");
  const fail = (m) => { if (errEl) errEl.textContent = m; };
  const old = S.vault, closed = S.vaultAddr;
  if (!eq(me(), old?.recovery)) return fail("Connect this vault's recovery wallet first.");
  let target;
  try { target = new PublicKey(($("move-addr")?.value ?? "").trim()); } catch { return fail("That is not a valid address."); }
  if (target.equals(closed)) return fail("That is this closed vault. Enter the new vault.");
  let nv = null;
  try { nv = await V.fetchVault(S.conn, target); } catch { /* not a vault of this program */ }
  if (!nv) return fail("No Lockout vault account at this address. If you pasted the new vault's deposit address, use its vault account address instead (shown under 'Settings recorded on-chain').");
  if (nv.terminated) return fail("That vault is closed as well.");
  if (!nv.guardianAccepted || !nv.recoveryAccepted) return fail("The new vault's guardian and recovery have not both confirmed yet. Finish its setup first.");
  const burned = [old.owner, old.guardian];
  if (burned.some((k) => eq(k, nv.owner))) return fail("The new vault's owner is one of this vault's old keys. Those keys may be stolen: set up the new vault with a new owner wallet.");
  if (burned.some((k) => eq(k, nv.guardian))) return fail("The new vault's guardian is one of this vault's old keys. Those keys may be stolen: use a new guardian wallet.");
  // Fresh numbers right before signing.
  const [amountN, recN] = await Promise.all([
    S.conn.getBalance(V.solAddress(closed), "confirmed"),
    S.conn.getBalance(old.recovery, "confirmed"),
  ]);
  const amount = BigInt(amountN);
  if (amount === 0n) return fail("Nothing is waiting in the closed vault any more.");
  if (BigInt(recN) < MIN_RECOVERY_SOL) return fail(`The recovery wallet holds ${V.formatSol(BigInt(recN))} SOL. It pays the fee and must keep at least 0.002 SOL: send a little SOL to it first.`);
  const deposit = V.solAddress(target);
  const sameRecovery = eq(nv.recovery, old.recovery);
  runTx({
    title: "Move to your new vault",
    intro: `The SOL waiting in the closed vault is swept to your recovery address and passed on to the new vault in the same transaction.${sameRecovery ? "" : " <b>The new vault has a different recovery address.</b> Check it below."}`,
    rows: [
      ["Amount", `${V.formatSol(amount)} SOL`],
      ["From closed vault", closed, true],
      ["Via your recovery", old.recovery, true],
      ["New vault", target, true],
      ["Its deposit address", deposit, true],
      ["New owner", nv.owner, true],
      ["New guardian", nv.guardian, true],
      ["New recovery", nv.recovery, true],
      ["New delay", fmtDelay(nv.delay)],
    ],
    ixs: [
      V.sweepIx({ vault: closed, recovery: old.recovery }),
      SystemProgram.transfer({ fromPubkey: old.recovery, toPubkey: deposit, lamports: amount }),
    ],
    okMsg: "Moved to your new vault.",
  });
};
A["sweep-token"] = (el) => {
  const t = S.tokens[Number(el.dataset.i)];
  const to = V.ataAddress(S.vault.recovery, t.mint, t.program);
  runTx({
    title: "Move token to recovery address",
    intro: "If the recovery address has no token account, one is opened (you pay its rent, about 0.002 SOL).",
    rows: [["Token", t.mint, true], ["Amount", t.ui], ["Recovery", S.vault.recovery, true]],
    ixs: [
      V.createAtaIdempotentIx({ payer: me(), owner: S.vault.recovery, mint: t.mint, tokenProgram: t.program }),
      V.sweepTokenIx({ vault: S.vaultAddr, signer: me(), mint: t.mint, from: t.address, to, tokenProgram: t.program }),
    ],
    okMsg: "Tokens sent to the recovery address.",
  });
};
A["sweep-excess"] = () =>
  runTx({
    title: "Move SOL in the vault account to the recovery address",
    rows: [["Amount", `${V.formatSol(S.bal.stateExcess)} SOL`], ["Goes to", S.vault.recovery, true]],
    ixs: [V.sweepVaultExcessIx({ vault: S.vaultAddr, signer: me(), recovery: S.vault.recovery })],
    okMsg: "Sent to the recovery address.",
  });
A["accept-g"] = () =>
  runTx({
    title: "Confirm as guardian",
    intro: "Proves on-chain that this wallet is this vault's guardian. No money moves.",
    rows: [["Vault", S.vaultAddr, true]],
    ixs: [V.acceptGuardianIx({ vault: S.vaultAddr, guardian: me() })],
    okMsg: "Guardian confirmed.",
  });
A["accept-r"] = () =>
  runTx({
    title: "Confirm as recovery",
    intro: "Proves that this wallet is this vault's recovery address. After this, the wallet never needs to sign anything for the vault; keep it in cold storage.",
    rows: [["Vault", S.vaultAddr, true]],
    ixs: [V.acceptRecoveryIx({ vault: S.vaultAddr, recovery: me() })],
    okMsg: "Recovery confirmed.",
  });
A.propose = async () => {
  const v = S.vault;
  const g = parsePk($("p-guardian").value), r = parsePk($("p-recovery").value);
  const delay = Number($("p-delay").value);
  if (!g || !r) return toast("The addresses are not valid.", "bad");
  if (eq(g, v.owner) || eq(r, v.owner) || eq(g, r)) return toast("The owner, guardian and recovery must be different.", "bad");
  if (!PublicKey.isOnCurve(g.toBytes()) || !PublicKey.isOnCurve(r.toBytes())) return toast("The addresses must be normal wallet addresses.", "bad");
  const ri = await S.conn.getAccountInfo(r, "confirmed");
  if (!V.isPlainWallet(ri)) return toast("The recovery address is not a normal wallet.", "bad");
  if (eq(g, v.guardian) && eq(r, v.recovery) && delay === v.delay) return toast("Nothing changes.", "bad");
  const wait = Math.max(v.delay, S.net.limits.configMinWait);
  const rows = [];
  if (!eq(g, v.guardian)) rows.push(["New guardian", g, true]);
  if (!eq(r, v.recovery)) rows.push(["NEW RECOVERY", r, true]);
  if (delay !== v.delay) rows.push(["Delay", `${fmtDelay(v.delay)} → ${fmtDelay(delay)}`]);
  rows.push(["Can be applied", fmtTime(nowChain() + wait)]);
  runTx({
    title: "Propose config change",
    intro: !eq(r, v.recovery) ? "<b>The recovery address is changing.</b> This is where the money goes in an emergency. Check the new address three times." : "",
    rows,
    ixs: [V.proposeConfigIx({ vault: S.vaultAddr, owner: me(), guardian: g, recovery: r, delay })],
    okMsg: "Change proposed. The delay has started.",
  });
};
A.apply = () => {
  const c = S.vault.config;
  runTx({
    title: "Apply config change",
    rows: [["Guardian", c.guardian, true], ["Recovery", c.recovery, true], ["Delay", fmtDelay(c.delay)]],
    ixs: [V.applyConfigIx({ vault: S.vaultAddr, owner: me(), newRecovery: c.recovery })],
    okMsg: "Settings updated. Keys that changed must confirm again.",
  });
};
A.card = () => {
  const v = S.vault;
  const sol = V.solAddress(S.vaultAddr);
  const text = `LOCKOUT: VAULT CARD
=======================
Network        : ${S.net.label} (${S.net.sub})
Program        : ${V.PROGRAM_ID.toBase58()}
Vault account  : ${S.vaultAddr.toBase58()}
Deposit address: ${sol.toBase58()}   (SOL ONLY)
Vault no.      : ${v.vaultId}
Owner          : ${b58(v.owner)}
Guardian       : ${b58(v.guardian)}
Recovery       : ${b58(v.recovery)}
Delay          : ${fmtDelay(v.delay)}

Explorer: ${explorer(S.vaultAddr.toBase58())}
Site link: ${location.origin}${location.pathname}#/${S.net.id}/${S.vaultAddr.toBase58()}

IN AN EMERGENCY
- If you see a withdrawal request or config change you do not recognise:
  open the site with the owner or guardian wallet → EMERGENCY RESCUE.
  All SOL goes to the recovery address and the vault closes.
- If your recovery key was stolen, do NOT do an EMERGENCY RESCUE; change
  the recovery address in the settings (the delay applies).
- If the site does not open: with the program's source code and IDL, any
  Solana tool can send the "rescue" instruction using only this information.

The information on this card is not secret (it contains no keys), but it lets someone find your vault.
`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  a.download = `lockout-vault-card-${S.vaultAddr.toBase58().slice(0, 8)}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// generic actions
A.connect = walletModal;
A.disconnect = disconnectWallet;
A["pick-wallet"] = (el) => pickWallet(Number(el.dataset.i));
A["close-modal"] = closeModal;
A.backdrop = (el, ev) => { if (ev.target === el) closeModal(); };
A.net = (el) => chooseNet(el.dataset.net);
A.checked = (el) => { localStorage.setItem(el.dataset.key, "1"); render(); };
A["docs-close"] = () => { S.docs = null; render(); window.scrollTo(0, 0); };
A["change-net"] = () => { S.net = null; S.view = "home"; S.vault = null; render(); };
A.home = () => { if (S.docs) { S.docs = null; render(); window.scrollTo(0, 0); return; } if (S.net) { S.view = S.view === "blocked" ? "blocked" : "home"; S.vault = null; S.createCheck = null; render(); loadFound(); } };
A.create = () => { S.view = "create"; S.createCheck = null; render(); };
A["check-create"] = checkCreate;
A["do-create"] = () => doCreate();
A.open = (el) => openVault(el.dataset.v);
A["open-typed"] = () => { const pk = parsePk($("open-addr").value); pk ? openVault(pk) : toast("Enter a valid address.", "bad"); };
A.tab = (el) => { S.tab = el.dataset.v; render(); };
A.refresh = () => refreshVault(true);
A.copy = async (el) => { await navigator.clipboard.writeText(el.dataset.v); toast("Copied. After pasting, check the first and last characters."); };
A.rpc = () => {
  openModal(`<h2>RPC setting (advanced)</h2>
    <p class="small">The site reads the chain through this address. <b>A malicious RPC can hide pending requests.</b> Only enter a provider you trust (or your own node). Do not trust addresses shared on Telegram as a "faster RPC".</p>
    <label class="field"><span class="label">${esc(S.net.label)} RPC</span><input type="text" id="rpc-url" value="${esc(rpcFor(S.net))}"></label>
    <div class="row"><button data-act="rpc-reset">Reset to default</button><span class="grow"></span><button data-act="close-modal">Cancel</button><button class="go" data-act="rpc-save">Save</button></div>`);
};
A["rpc-save"] = () => {
  const u = $("rpc-url").value.trim();
  if (!/^https:\/\//.test(u) && !(import.meta.env.DEV && /^http:\/\/127\.0\.0\.1/.test(u))) return toast("The RPC address must start with https://.", "bad");
  localStorage.setItem(`zk.rpc.${S.net.id}`, u);
  closeModal();
  chooseNet(S.net.id);
};
A["rpc-reset"] = () => { localStorage.removeItem(`zk.rpc.${S.net.id}`); closeModal(); chooseNet(S.net.id); };

document.addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const fn = A[el.dataset.act];
  if (fn) {
    if (el.dataset.act !== "backdrop") ev.preventDefault();
    Promise.resolve(fn(el, ev)).catch((e) => toast(esc(V.explainError(e)), "bad"));
  }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

// ---------------------------------------------------------------------------------------------
// render loop
// ---------------------------------------------------------------------------------------------
function render() {
  // Keep what the user typed (and the cursor) across re-renders, so live updates never interrupt them.
  const keep = {};
  for (const el of app.querySelectorAll("input[id], select[id]")) keep[el.id] = el.type === "checkbox" ? el.checked : el.value;
  const focused = document.activeElement?.id && app.contains(document.activeElement) ? document.activeElement : null;
  const focusId = focused?.id, selStart = focused?.selectionStart, selEnd = focused?.selectionEnd;
  let body;
  if (S.docs) body = viewDocs();
  else if (!S.net) body = viewGate();
  else if (S.view === "blocked") body = viewBlocked();
  else if (S.view === "create") body = viewCreate();
  else if (S.view === "vault") body = viewVault();
  else body = viewHome();
  app.innerHTML = topbar() + body;
  for (const [id, val] of Object.entries(keep)) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = val;
    else el.value = val;
  }
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el) {
      el.focus();
      try { if (selStart != null) el.setSelectionRange(selStart, selEnd); } catch {}
    }
  }
  const alarm = S.view === "vault" && S.vault && !S.vault.terminated && (S.vault.withdrawal || S.vault.config);
  document.title = alarm ? "⚠ PENDING REQUEST · Lockout" : S.docs ? "Docs · Lockout" : "Lockout";
  setHash();
}
setInterval(() => {
  for (const el of document.querySelectorAll("[data-until]")) {
    const left = Number(el.dataset.until) - nowChain();
    el.textContent = fmtDur(left);
    if (left <= 0 && !el.dataset.fired) { el.dataset.fired = "1"; refreshVault(true); }
  }
  // landing-page example: wall-clock countdown that restarts, never touches the chain
  for (const el of document.querySelectorAll("[data-demo-until]")) {
    let until = Number(el.dataset.demoUntil);
    if (until <= Date.now() / 1000) { until = Math.floor(Date.now() / 1000) + DEMO_DELAY; el.dataset.demoUntil = until; }
    el.textContent = fmtDur(until - Date.now() / 1000);
  }
}, 1000);
setInterval(() => refreshVault(false), 20_000);
W.onWalletsChanged(() => { if (modalRoot.innerHTML.includes("Connect wallet")) walletModal(); });
window.addEventListener("hashchange", () => {
  const [, net, addr] = location.hash.split("/");
  if (net === "docs") return openDocs(addr);
  if (S.docs) { S.docs = null; render(); }
  if (!net || !NETS[net]) return;
  if (S.net?.id !== net) return fromHash();
  const pk = parsePk(addr);
  if (pk && S.view !== "blocked" && !eq(pk, S.vaultAddr)) openVault(pk);
});

// Read the link before the first render: render() rewrites the hash from state, which is empty here.
const startHash = location.hash;
render();
fromHash(startHash);
