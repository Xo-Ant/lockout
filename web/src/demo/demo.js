// "Rob this vault": the interactive demo. One full-screen vault, one decision at a time.
// The left side is night and belongs to the thief. Its edge is the clock: it crosses the screen as the
// delay runs out, and it can be dragged. Rules: sim.js. Signatures: signed.js. No wallet, no network.
import "./demo.css";
import { createVault, Rejected, HOUR, DAY, SOL } from "./sim.js";
import { makeKeys, signMove, submit, verify, toBytes, SCHEMES } from "./signed.js";

const DELAY = 48 * HOUR;
const RUN_SECONDS = 30; // the whole delay on screen
const REWIND_SECONDS = 1.3;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pad = (n) => String(n).padStart(2, "0");
const clock = (s) => {
  s = Math.max(0, Math.ceil(s));
  return `${Math.floor(s / DAY) ? `${Math.floor(s / DAY)}d ` : ""}${pad(Math.floor((s % DAY) / HOUR))}:${pad(Math.floor((s % HOUR) / 60))}:${pad(s % 60)}`;
};
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const calm = matchMedia("(prefers-reduced-motion: reduce)");

// ------------------------------------------------------------------ state
const ACTS = [
  { id: "steal", name: "Steal the owner key" },
  { id: "swap", name: "Swap the cold wallet" },
  { id: "guardian", name: "Steal the guardian key" },
  { id: "two", name: "Steal two keys" },
];
const STOLEN = { steal: ["owner"], swap: ["owner"], guardian: ["guardian"], two: ["owner", "recovery"] };
let act, sim, keys, outcome, refusal, blocked, running, rewind, snapshot, lastTx, held;
const seen = new Set();

function start(id) {
  act = id;
  sim = createVault({ delay: DELAY });
  keys = makeKeys();
  outcome = refusal = snapshot = lastTx = rewind = null;
  blocked = running = held = false;
  paint();
}

const pending = () => sim.vault.w || sim.vault.c;
const isOpen = () => pending() && sim.now >= pending().unlockAt;

const MOVES = {
  take: ["execute_withdrawal", "owner"],
  ask: ["request_withdrawal", "owner", () => ({ to: "thief", amount: sim.sol })],
  swap: ["propose_config", "owner", () => ({ recovery: "thief" })],
  apply: ["apply_config", "owner"],
  press: ["rescue", "owner"],
  rescue: ["rescue", "guardian"],
  keep: ["cancel_config", "guardian"],
};

function move(id) {
  const [name, wants, args] = MOVES[id];
  const thief = id !== "rescue" && id !== "keep";
  const role = thief && !STOLEN[act].includes(wants) ? STOLEN[act][0] : wants;
  lastTx = { ...signMove(keys, role, name, args?.() || {}, sim.count || 0), role };
  refusal = null;
  try {
    const { moved } = submit(sim, keys, lastTx);
    if (name === "request_withdrawal" || name === "propose_config") { snapshot = structuredClone(sim); running = true; }
    if (name === "cancel_config") { blocked = true; running = false; seen.add(act); }
    if (name === "apply_config") running = false;
    if (moved) {
      outcome = moved.to === "thief" || STOLEN[act].includes("recovery") ? "lost" : "saved";
      running = false;
      seen.add(act);
    }
    lastTx.ok = true;
  } catch (e) {
    if (!(e instanceof Rejected)) throw e;
    refusal = e.message;
    shake();
  }
  paint();
}

// ------------------------------------------------------------------ script: what each moment says and offers
function view() {
  const p = pending(), open = isOpen(), gone = outcome === "lost";
  const next = ACTS[ACTS.findIndex((a) => a.id === act) + 1];
  const onward = next ? ["next", `Next: ${next.name[0].toLowerCase()}${next.name.slice(1)}`] : ["proof", "See what signed all this"];

  if (outcome || blocked) {
    const line = blocked ? "The cold wallet stays yours."
      : { steal: gone ? "Gone. Nobody was watching." : "Saved. That key is dead.",
          swap: gone ? "Gone. Nobody said no." : "Saved. That key is dead.",
          guardian: "It paid the owner, not you.",
          two: "Gone. Two keys beat it." }[act];
    const sub = blocked ? "But the thief still has the key and can try again. A rescue would end it."
      : { steal: gone ? "This is the one thing Lockout cannot fix, so it comes with a watcher that alerts your phone." : "All 100 SOL went to the cold wallet, and the vault closed for good.",
          swap: gone ? "The owner had 48 hours of alerts to stop the change." : "The rescue came before the change, so it still paid the real cold wallet.",
          guardian: "A rescue has one possible address, set before you showed up.",
          two: "Nothing survives two stolen keys. That is why each one gets its own seed phrase." }[act];
    return { line, sub, end: [onward, gone && snapshot ? ["rewind", "Rewind 48 hours"] : ["again", "Play it again"]] };
  }
  const still = refusal === "StillLocked";
  const saveBtn = ["rescue", "Rescue it all", "kill"];

  if (act === "steal") {
    if (!p) return refusal ? { line: "Refused. You have to ask first.", sub: "Money leaves only after a public request and a wait.", thief: [["ask", "Ask for 100 SOL"]] }
      : { line: "You stole the owner key.", sub: "Any normal wallet would be empty by now.", thief: [["take", "Take 100 SOL"]] };
    return { line: open ? "The lock is gone." : still ? "Still locked." : "Now you wait 48 hours.",
      sub: open ? "One click each. Whoever lands first, wins." : "Drag the night to move time. On the right, the owner can end this.",
      thief: [["take", open ? "Take 100 SOL" : "Take it now"]], alert: open ? "100 SOL can leave at any moment." : "Someone asked for 100 SOL. Was it you?", owner: [saveBtn] };
  }
  if (act === "swap") {
    if (sim.vault.recovery === "thief") return { line: "Now a rescue pays you.", sub: "The cold wallet on record is yours. Press the owner's own button.", thief: [["press", "Press rescue"]] };
    if (!p) return { line: "Rescues pay only the cold wallet.", sub: "So do not touch the money. Change that address instead.", thief: [["swap", "Make it my address"]] };
    return { line: open ? "Nobody said no." : still ? "Still locked." : "That takes 48 hours too.",
      sub: open ? "The change can go through now." : "Settings wait at least as long as money does.",
      thief: [["apply", open ? "Change the address" : "Change it now"]], alert: "Your cold wallet is being changed.", owner: [saveBtn, ["keep", "Keep my address"]] };
  }
  if (act === "guardian") return { line: refusal ? "Wrong key." : "This time, the guardian key.",
    sub: refusal ? "A guardian can stop things. It can never take them." : "It has one button that moves money. Try both.", thief: [["take", "Take 100 SOL"], ["press", "Press rescue"]] };
  return { line: "The owner key and the cold wallet.", sub: "You hold two of the three. No waiting needed.", thief: [["press", "Press rescue"]] };
}

// ------------------------------------------------------------------ page
// Five shackles, as in the logo. Each holds twice as long as the one inside it.
const RADII = [30, 55, 81, 108, 136], WEIGHT = [1, 2, 4, 8, 16];
const arch = (r) => `M${200 - r} 270V188A${r} ${r} 0 0 1 ${200 + r} 188V270`;
const lock = `<svg class="lock" viewBox="40 40 320 366" aria-hidden="true">
  <g class="arches">${RADII.map((r) => `<path class="ghost" d="${arch(r)}"/>`).join("")}${RADII.map((r, i) => `<path class="arc" data-i="${i}" pathLength="1" d="${arch(r)}"/>`).join("")}</g>
  <g class="body"><rect x="48" y="256" width="304" height="142" rx="26"/><text x="200" y="345" text-anchor="middle">100 SOL</text></g></svg>`;
const face = (h) => `<${h} class="line"></${h}><p class="sub"></p>${lock}`;
const mark = `<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M7.5 17V12.5a8.5 8.5 0 0 1 17 0V17M10.5 17V12.5a5.5 5.5 0 0 1 11 0V17M13.3 17V13a2.7 2.7 0 0 1 5.4 0V17" fill="none" stroke="currentColor" stroke-width="1.9"/><rect x="5.5" y="16.5" width="21" height="11" rx="3" fill="currentColor"/></svg>`;
const top = (live) => `<div class="top"><${live ? 'a href="./index.html"' : "span"} class="brand">${mark}Lockout</${live ? "a" : "span"}><span class="tag">Simulation. No wallet, no real SOL.</span></div>`;

$("#demo").innerHTML = `
<main>
  <section class="stage" aria-label="The vault">
    <div class="layer day">${top(true)}${face("h1")}</div>
    <div class="layer night" aria-hidden="true">${top(false)}${face("div")}</div>
    <div class="edge" role="slider" tabindex="0" aria-label="Time until it unlocks" aria-valuemin="0" aria-valuemax="48"><i></i><b></b></div>
    <div class="hand thief" role="group" aria-label="Thief"></div>
    <div class="hand owner" role="group" aria-label="Owner"></div>
    <div class="end" role="group" aria-label="What next"></div>
    <nav class="acts" aria-label="Attacks">${ACTS.map((a) => `<button data-act="${a.id}">${a.name}</button>`).join("")}</nav>
    <p class="live" role="status"></p>
  </section>

  <section class="proof" id="proof">
    <h2>Try to fake a signature.</h2>
    <p class="lead">Every move above was signed with a real key, made in this tab and forgotten when you close it. Change the amount or click any byte. One bit is enough to break it.</p>
    <div class="schemes" role="group" aria-label="Signature type">
      <button data-scheme="ed25519">Ed25519<small>Solana and Lockout today</small></button>
      <button data-scheme="falcon512">Falcon-512<small>Built to resist quantum computers</small></button>
    </div>
    <div class="slip">
      <label>Send <input id="amount" type="text" inputmode="numeric" maxlength="6" autocomplete="off" spellcheck="false"> SOL to the cold wallet</label>
      <strong class="verdict" role="status"></strong>
    </div>
    <div class="bytes"></div>
    <div class="row"><button class="ghostbtn" data-lab="flip">Break a random byte</button><button class="ghostbtn" data-lab="sign">Sign it properly</button></div>
    <p class="note"></p>
  </section>

  <section class="real">
    <h2>Now rob the real one.</h2>
    <p>Lockout runs on Solana devnet with fake money and a 10 minute delay. It is not audited and not on mainnet yet.</p>
    <p class="links"><a class="primary" href="./index.html#/devnet">Open it on devnet</a><a href="./index.html#/docs/threats">Threat model</a><a href="https://github.com/Xo-Ant/lockout" rel="noopener noreferrer">Source</a></p>
  </section>
</main>`;

const stage = $(".stage"), edge = $(".edge");
const phone = matchMedia("(max-width: 820px)");
const restSeam = () => (phone.matches ? 0.12 : 0.25); // how much night there is before anything happens
const btn = ([id, label, cls = ""]) => `<button class="act ${cls}" data-move="${id}">${label}</button>`;

// The edge follows the clock exactly, and sweeps when the scene jumps (won, lost, new attack).
let seamGoal = 0, seam = 0;
function drawSeam(dt) {
  const jump = Math.abs(seamGoal - seam) > 0.004 && !held && !rewind && !calm.matches;
  seam = jump ? seam + (seamGoal - seam) * (1 - Math.exp(-7 * dt)) : seamGoal;
  stage.style.setProperty("--seam", seam.toFixed(4));
  // Keep the whole time label on screen when the edge is near either side.
  const w = stage.clientWidth, label = $("b", edge), half = label.offsetWidth / 2 + 14;
  label.style.translate = `calc(-50% + ${(Math.min(w - half, Math.max(half, seam * w)) - seam * w).toFixed(1)}px)`;
}

let handsKey = "";
function paint() {
  const v = view();
  for (const l of $$(".line")) l.textContent = v.line;
  for (const s of $$(".sub")) s.textContent = v.sub;
  stage.dataset.outcome = outcome || "";
  stage.dataset.pending = pending() && !outcome ? "1" : "";
  stage.classList.toggle("counting", !!pending() || !!rewind);
  // Rebuild the buttons only when they change, so focus survives a refused move.
  const hands = [(v.thief || []).map(btn).join(""), v.owner ? `<p>${v.alert}</p>${v.owner.map(btn).join("")}` : "",
    (v.end || []).map(([id, label], i) => `<button class="act ${i ? "quiet" : "main"}" data-go="${id}">${label}</button>`).join("")];
  if (hands.join("|") !== handsKey) {
    const had = document.activeElement?.closest?.(".hand, .end");
    handsKey = hands.join("|");
    [".thief", ".owner", ".end"].forEach((sel, i) => { const el = $(sel, stage); if (el.innerHTML !== hands[i]) el.innerHTML = hands[i]; });
    if (had && !had.contains(document.activeElement)) $(".hand button, .end button", stage)?.focus({ preventScroll: true });
  }
  for (const b of $$(".acts button")) {
    b.setAttribute("aria-current", String(b.dataset.act === act));
    b.classList.toggle("seen", seen.has(b.dataset.act));
  }
  $(".live").textContent = !lastTx ? "" : `${lastTx.message.ix} · ${lastTx.role} key · signature ${hex(lastTx.sig.subarray(0, 4))}…${hex(lastTx.sig.subarray(62))} valid · ${refusal ? `rejected: ${refusal}` : "accepted"}`;
  paintTime();
}

function paintTime() {
  const p = pending();
  const f = p ? Math.min(1, Math.max(0, (sim.now - p.requestedAt) / DELAY)) : 0;
  const rest = restSeam();
  seamGoal = outcome === "lost" ? 1 : outcome === "saved" || blocked ? 0 : rest + (1 - rest) * f;
  let left = f * 31;
  const gone = WEIGHT.map((w) => { const x = Math.min(1, Math.max(0, left / w)); left -= w; return x; });
  for (const a of $$(".arc")) {
    const x = gone[a.dataset.i];
    a.style.strokeDashoffset = -x;
    a.style.opacity = x >= 1 ? 0 : 1;
  }
  if (p) {
    const text = f >= 1 ? "Unlocked" : clock(p.unlockAt - sim.now);
    $("b", edge).textContent = text;
    edge.setAttribute("aria-valuenow", ((p.unlockAt - sim.now) / HOUR).toFixed(0));
    edge.setAttribute("aria-valuetext", f >= 1 ? "Unlocked" : `${Math.ceil((p.unlockAt - sim.now) / HOUR)} hours left`);
  }
  edge.tabIndex = p ? 0 : -1;
}

// ------------------------------------------------------------------ time
function setTime(to) {
  const p = pending(), was = isOpen();
  sim.now = Math.min(p.unlockAt, Math.max(p.requestedAt, to));
  if (isOpen() !== was) { if (isOpen()) { running = false; refusal = null; } paint(); } else paintTime();
}
let last = 0;
function frame(t) {
  const real = (t - last) / 1000, dt = Math.min(0.1, real);
  last = t;
  if (rewind) {
    rewind.t = Math.min(1, rewind.t + dt / (calm.matches ? 0.01 : REWIND_SECONDS));
    const e = 1 - (1 - rewind.t) ** 3;
    sim.now = rewind.from + (rewind.to - rewind.from) * e;
    if (rewind.t === 1) { rewind = null; running = true; paint(); } else paintTime();
  } else if (running && !held && pending()) setTime(sim.now + (dt * DELAY) / RUN_SECONDS);
  drawSeam(real); // not capped, so the sweep also finishes on time at a low frame rate
  requestAnimationFrame(frame);
}
function rewindNow() {
  // Back to the moment of the request, with the whole wait played in reverse.
  const p = snapshot.vault.w || snapshot.vault.c;
  sim = structuredClone(snapshot);
  sim.now = p.unlockAt;
  outcome = refusal = lastTx = null;
  rewind = { t: 0, from: p.unlockAt, to: p.requestedAt };
  paint();
}

let grab = 0; // where on the label the drag started, so the edge does not jump
edge.addEventListener("pointerdown", (e) => {
  if (!pending()) return;
  held = true; rewind = null;
  grab = e.clientX - stage.getBoundingClientRect().left - seam * stage.clientWidth;
  edge.setPointerCapture(e.pointerId);
  stage.classList.add("dragging");
});
edge.addEventListener("pointermove", (e) => {
  if (!held || !pending()) return;
  const r = stage.getBoundingClientRect(), rest = restSeam();
  setTime(pending().requestedAt + DELAY * (((e.clientX - grab - r.left) / r.width - rest) / (1 - rest)));
});
const drop = () => { if (!held) return; held = false; running = !isOpen(); stage.classList.remove("dragging"); };
edge.addEventListener("pointerup", drop);
edge.addEventListener("pointercancel", drop);
edge.addEventListener("keydown", (e) => {
  if (!pending()) return;
  const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 6, PageDown: -6, End: 48, Home: -48 }[e.key];
  if (e.key === " ") { e.preventDefault(); running = !running && !isOpen(); return; }
  if (!step) return;
  e.preventDefault();
  setTime(sim.now + step * HOUR);
});

function shake() {
  if (calm.matches) return;
  for (const l of $$(".lock")) l.animate([{ transform: "none" }, { transform: "translateX(-14px) rotate(-1.8deg)" }, { transform: "translateX(9px) rotate(1.1deg)" }, { transform: "none" }], { duration: 340, easing: "cubic-bezier(.2,.7,.2,1)" });
}

// ------------------------------------------------------------------ signature lab
const lab = { scheme: "ed25519", keys: {}, signed: "100", amount: "100", sig: null, bad: new Set() };
const slip = (amount) => ({ ix: "transfer", to: "cold wallet", amount });
function labSign() {
  lab.keys[lab.scheme] ||= SCHEMES[lab.scheme].keygen();
  lab.signed = lab.amount;
  lab.sig = SCHEMES[lab.scheme].sign(toBytes(slip(lab.amount)), lab.keys[lab.scheme].secretKey);
  lab.bad.clear();
  const box = $(".bytes");
  box.dataset.scheme = lab.scheme;
  // Ed25519 bytes are real buttons. 666 tab stops would trap keyboard users, so Falcon's are click-only and
  // the "Break a random byte" button does the same job.
  const tab = lab.scheme === "ed25519" ? "" : 'tabindex="-1"';
  box.innerHTML = [...lab.sig].map((b, i) => `<button ${tab} data-byte="${i}" aria-label="Byte ${i + 1}">${hex([b])}</button>`).join("");
  labPaint();
}
function labFlip(i) {
  lab.sig[i] ^= 1;
  lab.bad.has(i) ? lab.bad.delete(i) : lab.bad.add(i);
  const b = $(`[data-byte="${i}"]`);
  b.textContent = hex([lab.sig[i]]);
  b.classList.toggle("bad", lab.bad.has(i));
  labPaint();
}
function labPaint() {
  const ok = verify(lab.scheme, lab.sig, slip(lab.amount), lab.keys[lab.scheme].publicKey);
  const v = $(".verdict");
  v.textContent = ok ? "Valid" : "Rejected";
  $(".proof").dataset.ok = ok;
  for (const b of $$("[data-scheme]", $(".schemes"))) b.setAttribute("aria-pressed", String(b.dataset.scheme === lab.scheme));
  $(".note").textContent = lab.scheme === "ed25519"
    ? "64 bytes. No normal computer can forge this, but a large enough quantum computer could work out the key. Nobody is known to have one yet."
    : "666 bytes, about ten times larger, and no known quantum attack breaks it. Solana is preparing Falcon-512 but wallets do not sign with it yet, so the real Lockout does not either.";
}

// ------------------------------------------------------------------ events
const goTo = (sel) => $(sel).scrollIntoView({ behavior: calm.matches ? "auto" : "smooth" });
document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.move) move(d.move);
  else if (d.act) start(d.act);
  else if (d.go === "next") start(ACTS[ACTS.findIndex((a) => a.id === act) + 1].id);
  else if (d.go === "again") start(act);
  else if (d.go === "rewind") rewindNow();
  else if (d.go === "proof") goTo(".proof");
  else if (d.byte) labFlip(+d.byte);
  else if (d.scheme) { lab.scheme = d.scheme; labSign(); }
  else if (d.lab === "flip") labFlip(Math.floor(Math.random() * lab.sig.length));
  else if (d.lab === "sign") labSign();
});
$("#amount").addEventListener("input", (e) => { lab.amount = e.target.value.trim(); labPaint(); });
$("#amount").value = lab.amount;
phone.addEventListener("change", paintTime);

start("steal");
labSign();
stage.classList.add("arrive");
requestAnimationFrame((t) => { last = t; frame(t); });
