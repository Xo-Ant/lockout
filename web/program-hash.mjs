// Prints the hash the website pins for mainnet (EXPECTED_PROGRAM_SHA256 in src/main.js).
//   node program-hash.mjs [path-to-.so]          local build
//   node program-hash.mjs --rpc <url>            what is deployed at the program address
import { readFileSync } from "node:fs";
import { Connection } from "@solana/web3.js";
import { programBytesHash, programHash } from "./src/vault.js";

const i = process.argv.indexOf("--rpc");
if (i > 0) console.log(await programHash(new Connection(process.argv[i + 1], "confirmed")));
else console.log(await programBytesHash(readFileSync(process.argv[2] || "../program/target/deploy/lockout.so")));
