#!/usr/bin/env node
// Writes dist/SHA256SUMS: one line per built file, plus one hash over that list ("site hash").
// The build is reproducible: anyone who builds the same source with the same lockfile gets the same
// site hash, and can compare it with the one published for the hosted site (or a mirror, or IPFS).
//
//   npm run build            builds and prints the site hash
//   node site-hash.mjs DIR   hashes another copy (e.g. files downloaded from a mirror)
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = process.argv[2] || "dist";
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name !== "SHA256SUMS") files.push(p);
  }
})(root);
const lines = files
  .map((p) => `${createHash("sha256").update(readFileSync(p)).digest("hex")}  ${relative(root, p).split(sep).join("/")}`)
  .sort((a, b) => a.slice(66).localeCompare(b.slice(66)));
const list = lines.join("\n") + "\n";
const site = createHash("sha256").update(list).digest("hex");
if (!process.argv[2]) writeFileSync(join(root, "SHA256SUMS"), `${list}\nsite ${site}\n`);
console.log(`${files.length} files. Site hash: ${site}`);
