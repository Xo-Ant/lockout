// The full documentation, rendered inside the site at #/docs. Plain HTML strings, no network calls.
// Numbers (limits, error codes, program id) come from vault.js so the docs cannot drift from the code.
import * as V from "./vault.js";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hrs = (s) => (s % 86400 === 0 ? `${s / 86400} ${s === 86400 ? "day" : "days"}` : s % 3600 === 0 ? `${s / 3600} hours` : `${s / 60} minutes`);

// Recorded at the devnet upgrade to the Lockout build (6 Dec 2026). Mainnet is not deployed.
const DEVNET_HASH = "3a3cb6be9c219343ba4d7205935b3edad14291fb5537b7ed91a03a6bf8963d15";

export const SECTIONS = [
  ["overview", "Overview"],
  ["how", "How it works"],
  ["keys", "The three keys"],
  ["threats", "If a key is stolen"],
  ["different", "What makes it different"],
  ["site", "Safety checks in this site"],
  ["hacked", "If this site is hacked"],
  ["watcher", "Monitoring"],
  ["after", "After an emergency rescue"],
  ["mistakes", "Tokens and mistakes"],
  ["limits", "Limits and trade-offs"],
  ["quantum", "Quantum readiness"],
  ["program", "Program reference"],
  ["faq", "Questions"],
];

const table = (head, rows) => `<div class="doc-table"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
// Colour = good or bad for the user, not yes or no.
const good = (t) => `<span class="yes">${t}</span>`, bad = (t) => `<span class="no">${t}</span>`, part = (t) => `<span class="part">${t}</span>`;

function overview() {
  return `<p class="doc-lead">Lockout is a Solana program and a static website. It holds your SOL so that a stolen key cannot empty it right away.
    Every withdrawal is announced on-chain and waits out a delay you choose. While it waits, your guardian can stop it, or send
    everything to a cold recovery wallet in one step.</p>
    <div class="doc-facts">
      <div><span class="label">Custody</span><b>None.</b> The rules live in the program. The site holds no keys and runs no server.</div>
      <div><span class="label">Who can take the money</span><b>Only your keys,</b> and only through the delay, except the one fast exit to your own recovery wallet.</div>
      <div><span class="label">The name</span><b>From Solana's Tower BFT,</b> where each vote is locked out for a period that doubles. Here, a thief is locked out for as long as you choose.</div>
      <div><span class="label">Status</span><b>Devnet only.</b> Not yet audited. Mainnet stays locked in this site until the program is final and independently reviewed.</div>
    </div>`;
}

function how() {
  return `<ol class="doc-steps">
    <li><b>Set up.</b> The owner wallet creates the vault and names a guardian and a recovery address. Both must sign once to prove they
      are real and controlled by you. Until both have confirmed, the site does not show a deposit address.</li>
    <li><b>Deposit.</b> Send SOL to the vault's deposit address like any normal transfer. Exchanges and explorers see a plain wallet.</li>
    <li><b>Withdraw.</b> The owner opens a request: amount and destination. It is public on-chain at once and unlocks after the delay
      (at least ${hrs(V.LIMITS.mainnet.minDelay)} on mainnet, up to ${hrs(V.MAX_DELAY)}). After it unlocks, the owner has
      ${hrs(V.EXECUTE_WINDOW)} to complete it, or it expires.</li>
    <li><b>Watch.</b> A small script (it holds no keys) checks the vault and pushes an alert to your phone when a request appears.</li>
    <li><b>React.</b> If you did not open the request, the guardian presses <b>Emergency rescue</b>: all SOL goes to the recovery
      address immediately and the vault closes for good, so the stolen key is worthless.</li>
  </ol>
  <p>The core rule: <b>money can leave without waiting only toward the recovery address.</b> Every other destination waits out the delay.</p>`;
}

function keys() {
  return table(["Key", "What it should be", "What it can do", "What it cannot do"], [
    ["<b>Owner</b>", "Your everyday wallet", "Open, complete and cancel withdrawals. Propose setting changes. Emergency rescue.", "Move money anywhere without the delay, except to recovery."],
    ["<b>Guardian</b>", "A second wallet with its own seed phrase, ideally a hardware wallet", "Cancel pending requests. Emergency rescue.", "Withdraw, or send money anywhere but recovery."],
    ["<b>Recovery</b>", "A cold wallet you control. Never an exchange address.", "Receive the rescue. Confirm itself once at setup.", "Touch the vault in any other way."],
  ]) + `<p class="hint">Use three separate seed phrases, not three accounts of one wallet. Accounts derived from the same 12 or 24 words fall together.</p>`;
}

function threats() {
  return table(["Stolen", "What the thief can do", "What you do"], [
    ["Owner key", "Open a withdrawal and wait for the delay.", "During the delay: <b>Emergency rescue</b>, not cancel. The money goes to recovery and the vault closes."],
    ["Guardian key", "Cancel your requests, or trigger a rescue. A rescue still sends the money to <i>your</i> recovery wallet.", "Rescue, then set up a new vault with new keys."],
    ["Recovery key", "Nothing in the vault. It cannot move money out.", "Do <b>not</b> rescue. Change the recovery address through a setting change (it waits out its own delay)."],
    ["Any two keys", "Everything. Owner + recovery or guardian + recovery at once; owner + guardian after the delay.", "Nothing can protect this. That is why the three keys must not share a seed or a device."],
    ["A fake copy of this site", "Create a vault with its own guardian and recovery addresses.", "Before depositing, check the vault in Explorer or with the watcher script, and compare every address with your wallets."],
  ]) + `<p>The protection works only if someone notices. Run the watcher. Act before the unlock time: at the exact deadline, a race with the thief has no guaranteed winner.</p>`;
}

function different() {
  return `<p>Most "lock" products answer the question <i>how do I stop myself from selling?</i> Lockout answers a different one:
    <i>what happens on the day my key is stolen?</i></p>
  ${table(["", "Lockout", "Plain time lock", "Multisig", "Single wallet"], [
    ["A stolen everyday key empties it at once", good("No"), part("No, but your money is stuck too"), part("Not with one key"), bad("Yes")],
    ["You can get the money out fast in an emergency", good("Yes"), bad("No"), part("If enough signers respond"), good("Yes")],
    ["Normal withdrawals need only one key", good("Yes"), good("Yes"), bad("No"), good("Yes")],
    ["Every withdrawal is public before it happens", good("Yes"), part("Usually not"), part("Pending proposals, depends on the tool"), bad("No")],
    ["Phone alert when something starts", good("Yes"), bad("No"), part("Depends on the tool"), bad("No")],
    ["Fast exit can only reach your own cold wallet", good("Yes"), "n/a", bad("No"), "n/a"],
    ["Needs a company, server or operator", good("No"), part("Depends"), part("Usually an app"), good("No")],
  ])}
  <h3>Design choices that matter</h3>
  <ul class="doc-list">
    <li><b>A rescue closes the vault for good.</b> A stolen key cannot reuse it, and the account can never be recreated at the same address.</li>
    <li><b>Guardian and recovery must sign before any deposit.</b> A mistyped address cannot silently trap your money.</li>
    <li><b>Setting changes wait too,</b> at least ${hrs(V.LIMITS.mainnet.configMinWait)} on mainnet, so a thief cannot quietly swap in their own recovery address.</li>
    <li><b>The fast exit goes only to one address set in advance.</b> Even a stolen guardian key can only push money to <i>your</i> recovery wallet.</li>
    <li><b>Late money is never lost.</b> SOL or tokens that arrive after a rescue, or land on the wrong account, can only be swept to recovery, and the site can pass them on to your new vault in the same transaction.</li>
    <li><b>The site checks the program itself.</b> On mainnet it refuses to work unless the program is immutable and its code hash matches the one built into the site.</li>
    <li><b>Nothing to trust but the chain.</b> No backend, no database, no account. The site is static files that can be hosted anywhere, even on IPFS.</li>
  </ul>`;
}

function site() {
  return `<ul class="doc-list">
    <li><b>Simulate, sign, verify, send.</b> Every transaction is simulated first. Your wallet only signs. The site then checks that the signed
      transaction still carries exactly its instructions and fee payer, and sends it itself. If a wallet or extension changed it, nothing is sent.</li>
    <li><b>Plain summary before every signature,</b> with full addresses, because many wallets show "no balance changes" for program calls.</li>
    <li><b>Address fingerprints.</b> Each address has a coloured pattern so you can compare it with your wallet at a glance.</li>
    <li><b>Type the last four characters</b> of the recovery address by hand. This defeats clipboard-swapping malware and look-alike addresses.</li>
    <li><b>Program gate.</b> On mainnet the site requires an immutable program (upgrade authority removed) whose SHA-256 matches the value pinned in the site. Today that value is empty, so mainnet is closed.</li>
    <li><b>No frames.</b> The site refuses to run inside another page, so nobody can overlay the rescue button. The production build allows only https and wss connections.</li>
    <li><b>Setup gates.</b> The deposit address appears only after both confirmations. The guardian needs at least 0.01 SOL for fees; the site warns if it is lower, since a guardian that cannot pay the fee cannot rescue.</li>
    <li><b>Vault Card.</b> A printable page with everything needed to find and check your vault, even if this site disappears.</li>
  </ul>`;
}

function hacked() {
  return `<p>The site holds no keys and the rules live on-chain, so a hacked site cannot take money out of a vault by itself. What it can do is try to trick you into signing something. Here is what is at risk and what protects you.</p>
  ${table(["A hacked site could", "What stops it"], [
    ["Ask you to sign a transfer out of your <i>connected wallet</i> (not the vault).", "Read what your wallet shows before you sign. Wallets display balance changes and warnings. Never sign a transaction that moves SOL out of your wallet unless you meant to."],
    ["Open a withdrawal from your vault to its own address.", "The delay. The request is public, the watcher alerts you, and the guardian cancels or rescues."],
    ["Set up a <i>new</i> vault with its own guardian and recovery while showing yours.", "Check the vault outside the site before the first deposit: in Explorer or with the watcher, which asks you to confirm the addresses. The site also asks you to do this before it shows the deposit address."],
    ["Hide the rescue button or show false data during an emergency.", "The rescue tool below works without the site."],
  ])}
  <h3>Emergency without the site</h3>
  <p><span class="mono">rescue.mjs</span> is a small command-line tool that talks to Solana directly. It needs Node.js and the keypair file of the owner or guardian; the key stays on your computer.</p>
  <pre class="doc-code">node rescue.mjs &lt;vault&gt; status --net mainnet
node rescue.mjs &lt;vault&gt; rescue --net mainnet --keypair guardian.json
node rescue.mjs &lt;vault&gt; cancel --net mainnet --keypair guardian.json
node rescue.mjs &lt;vault&gt; sweep  --net mainnet --keypair any-wallet.json</pre>
  <p>It shows the vault as the chain sees it, asks you to type <b>RESCUE</b>, simulates, then sends with a small priority fee. Money can only go to the recovery address recorded on-chain. It takes Solana CLI keypair files; a guardian on a hardware wallet needs the website or another tool that can sign with it.</p>
  <h3>Check the site you are using</h3>
  <p>The build is reproducible. Building the same source gives the same files, listed with their SHA-256 in <span class="mono">SHA256SUMS</span>, and one <b>site hash</b> over that list. Compare the files you are served with the published list, or build it yourself. Independent mirrors and an IPFS copy, addressed by its content hash, are planned so that one hacked host cannot take the site away.</p>`;
}

function watcher() {
  return `<p>The watcher is a small Node.js script. It holds no keys and signs nothing. It reads the vault and raises an alarm on:</p>
  <ul class="doc-list">
    <li>a new withdrawal request, with reminders at half time, 2 hours left, 30 minutes left and unlock;</li>
    <li>a proposed setting change, and when it becomes applicable;</li>
    <li>SOL leaving the vault, the vault being closed, or settings that differ from the last saved copy;</li>
    <li>SOL arriving at a vault that is already closed.</li>
  </ul>
  <pre class="doc-code">node watch.mjs &lt;vault address&gt; --net mainnet --ntfy &lt;secret-topic&gt;</pre>
  <p>On its first run for a vault it prints the owner, guardian and recovery read straight from the chain and asks you to confirm they match your wallets. If you answer no, it stops and tells you not to deposit.</p>
  <p>With <span class="mono">--ntfy</span>, alerts reach your phone through the free ntfy app. Pick a topic name nobody can guess: ntfy topics are public.
    Options: <span class="mono">--net devnet|mainnet|localnet</span>, <span class="mono">--rpc URL</span> to use your own node, <span class="mono">--interval</span> for the check interval in seconds (default 30, minimum 10).</p>`;
}

function after() {
  return `<p>A rescue is final. The vault cannot be reopened by anyone, including you. That is the point: whatever key leaked is now useless.</p>
  <ol class="doc-steps">
    <li><b>Check the money arrived</b> at the recovery address.</li>
    <li><b>Treat the owner and guardian keys as burned,</b> unless you know exactly which one leaked. Make new wallets from new seed phrases.</li>
    <li><b>Set up a new vault</b> with the new owner. Keep the same recovery address only if you are sure its key is safe.</li>
    <li><b>Move the money in</b> from the recovery wallet once the new guardian and recovery have confirmed.</li>
    <li><b>Replace the Vault Card and the watcher.</b> Keep a watcher on the old address too.</li>
  </ol>
  <p>If SOL still arrives at the closed vault later, open it with the recovery wallet and press <b>Move to your new vault</b>. In one
    transaction the SOL is swept to the recovery address and passed on to the new vault's deposit address. Only the recovery wallet
    signs. The site refuses a target vault that is closed, not fully confirmed, or uses one of the old owner or guardian keys.</p>`;
}

function mistakes() {
  return table(["What happened", "What happens to the money"], [
    ["SOL sent to a closed vault", "Anyone can sweep it, and it can only go to the recovery address. With the recovery wallet you can send it straight to your new vault."],
    ["SOL sent to the vault's record account instead of the deposit address", "Everything above the account's rent reserve can be moved to recovery. Before a rescue the owner or guardian signs; after it, anyone."],
    ["Tokens sent to the vault", "They can be moved to a token account of the recovery address (SPL Token and Token-2022). Same signing rule as above."],
    ["SOL sent on the wrong network", "The program has the same address on devnet and mainnet, so the vault address is the same too. Create the same vault on the other network to reach it."],
  ]) + `<p class="hint">Tokens with transfer hooks are not supported. If a token's mint has a permanent delegate, that delegate can take the tokens at any time; no vault can prevent that.</p>`;
}

function limits() {
  return `<ul class="doc-list">
    <li><b>Two keys lost together.</b> If both the owner and guardian keys are lost (not stolen), the money stays locked. A "recovery claims everything" path was left out on purpose because it would open a new attack.</li>
    <li><b>Owner key rotation.</b> There is no instruction to change the owner. Rescue and open a new vault instead.</li>
    <li><b>The deadline race.</b> A cancel or rescue sent at the very last second may lose to the thief's withdrawal. Act early; that is what the reminders are for.</li>
    <li><b>Two stolen keys defeat it.</b> No design with three keys survives two of them in one attacker's hands.</li>
    <li><b>Not audited yet.</b> The program has been reviewed internally and is covered by tests, but no independent firm has audited it. Do not use it for amounts you cannot lose until it has been.</li>
  </ul>`;
}

function quantum() {
  return `<p>The program checks signers only with Solana's standard signer flag. It does not verify any signature scheme itself, so it adds no in-program Falcon or other post-quantum verification. That was a deliberate decision: extra cryptography in a vault is extra attack surface.</p>
  <p>Solana has announced network-level post-quantum work, including a registry for backup keys. Because the program only relies on the network deciding who signed, we expect it to benefit from that work without changes. This is our reading of the published plans, not a confirmed fact: it will be checked against the final specification before the mainnet program is made immutable.</p>`;
}

function program() {
  const ix = [
    ["create_vault", "Owner", "Creates the vault with guardian, recovery and delay. Owner pays about 0.0033 SOL rent."],
    ["accept_guardian", "Guardian", "Proves the guardian address is real and controlled."],
    ["accept_recovery", "Recovery", "Proves the recovery address is real and controlled."],
    ["request_withdrawal", "Owner", "Opens one withdrawal (amount, destination). Unlocks after the delay."],
    ["cancel_withdrawal", "Owner or guardian", "Deletes the pending withdrawal. Safe to repeat."],
    ["execute_withdrawal", "Owner", `Pays out after unlock, within ${hrs(V.EXECUTE_WINDOW)}. Destination checked again.`],
    ["propose_config", "Owner", `Proposes a new guardian, recovery or delay. Waits max(current delay, ${hrs(V.LIMITS.mainnet.configMinWait)} on mainnet).`],
    ["cancel_config", "Owner or guardian", "Deletes the pending setting change."],
    ["apply_config", "Owner", "Applies it after the wait. A new guardian or recovery must confirm again."],
    ["rescue", "Owner or guardian", "Sends all SOL to recovery and closes the vault for good."],
    ["sweep", "Anyone", "Closed vault only: sends its SOL to recovery."],
    ["sweep_token", "Owner or guardian; anyone after rescue", "Moves tokens held by the vault to recovery's token account."],
    ["sweep_vault_excess", "Owner or guardian; anyone after rescue", "Moves SOL sent to the record account by mistake to recovery."],
  ].map(([n, w, d]) => [`<span class="mono">${n}</span>`, w, d]);
  const errs = Object.entries(V.ERRORS).map(([code, [name, text]]) => [`<span class="mono">${code}</span>`, `<span class="mono">${esc(name)}</span>`, esc(text)]);
  return `<dl class="kv doc-kv">
      <dt>Program ID</dt><dd class="mono">${esc(V.PROGRAM_ID.toBase58())}</dd>
      <dt>Devnet code hash</dt><dd class="mono">${DEVNET_HASH}</dd>
      <dt>Mainnet</dt><dd>Not deployed. It will be made immutable, and its hash pinned in this site.</dd>
      <dt>Build</dt><dd>Anchor 1.2.1, SBPF v3. The build is reproducible: the same source gives the same hash.</dd>
    </dl>
    <h3>Accounts</h3>
    <ul class="doc-list">
      <li><b>Vault record</b>: address derived from <span class="mono">["vault", owner, vault_id]</span>, owned by the program, ${V.VAULT_SIZE} bytes. It is never closed, so the same address can never be set up again.</li>
      <li><b>Deposit address</b>: derived from <span class="mono">["sol", vault]</span>, owned by the system program, no data. SOL sits here; payments are ordinary system transfers.</li>
    </ul>
    <h3>Limits</h3>
    ${table(["", "Devnet", "Mainnet"], [
      ["Shortest withdrawal delay", hrs(V.LIMITS.devnet.minDelay), hrs(V.LIMITS.mainnet.minDelay)],
      ["Shortest wait for a setting change", hrs(V.LIMITS.devnet.configMinWait), hrs(V.LIMITS.mainnet.configMinWait)],
      ["Longest delay", hrs(V.MAX_DELAY), hrs(V.MAX_DELAY)],
      ["Time to complete after unlock", hrs(V.EXECUTE_WINDOW), hrs(V.EXECUTE_WINDOW)],
    ])}
    <h3>Address rules</h3>
    <p>The recovery address and every withdrawal destination must be a plain wallet: owned by the system program (or not yet used), not executable, no data, and not the vault itself. Token accounts, programs and system variables are refused. Owner, guardian and recovery must all differ.</p>
    <h3>Instructions</h3>${table(["Instruction", "Signed by", "What it does"], ix)}
    <h3>Error codes</h3>${table(["Code", "Name", "Meaning"], errs)}`;
}

function faq() {
  const qa = [
    ["Can this website take my money?", "No. It never sees a key. It prepares transactions and your wallet signs them. The program only pays out to your recovery address or, after the delay, to the destination your owner key requested."],
    ["What if the website goes down?", "The vault lives on Solana, not here. The Vault Card has everything needed, the site is static files anyone can host, and the rescue tool (rescue.mjs) can rescue, cancel and sweep from the command line."],
    ["Can a closed vault be reopened?", "No, not by anyone. Set up a new vault; money that arrives later can be moved to it."],
    ["Can I make the delay shorter later?", `Yes, through a setting change, which itself waits at least as long as the current delay (and never less than ${hrs(V.LIMITS.mainnet.configMinWait)} on mainnet).`],
    ["What does it cost?", "About 0.0033 SOL of rent for the vault record, paid once by the owner, plus normal network fees. Emergency actions add a small priority fee to land faster."],
    ["Why can't the recovery wallet rescue?", "So that a stolen recovery key can do nothing. Recovery only receives."],
    ["Is there a token or a fee to the project?", "No."],
  ];
  return `<div class="doc-faq">${qa.map(([q, a]) => `<div><h3>${esc(q)}</h3><p>${esc(a)}</p></div>`).join("")}</div>`;
}

const BODY = { overview, how, keys, threats, different, site, hacked, watcher, after, mistakes, limits, quantum, program, faq };

export function viewDocs() {
  const nav = SECTIONS.map(([id, t]) => `<a href="#/docs/${id}" data-doc="${id}">${esc(t)}</a>`).join("");
  const body = SECTIONS.map(([id, t], i) => `<section class="doc-sec" id="doc-${id}">
      <div class="doc-num mono">${String(i + 1).padStart(2, "0")}</div><h2>${esc(t)}</h2>${BODY[id]()}</section>`).join("");
  return `<main class="wrap docs">
    <aside class="doc-nav"><div class="label">Documentation</div>${nav}
      <button class="link" data-act="docs-close">Back to the app</button></aside>
    <article class="doc-body"><h1>How Lockout <span class="dim">keeps your SOL.</span></h1>${body}
      <footer class="foot"><span>Questions or a problem? Read the vault in Explorer first: the chain is the source of truth.</span></footer></article>
  </main>`;
}
