// Just enough SPL Token for the e2e test, without another dependency.
import { Buffer } from "buffer";
import { Keypair, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, ataAddress, createAtaIdempotentIx } from "../src/vault.js";

const MINT_LEN = 82;

export async function createMint(c, payer, decimals = 6) {
  const mint = Keypair.generate();
  const rent = await c.getMinimumBalanceForRentExemption(MINT_LEN);
  const init = new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }],
    // InitializeMint2: tag 20, decimals, mint authority, no freeze authority
    data: Buffer.concat([Buffer.from([20, decimals]), payer.publicKey.toBuffer(), Buffer.from([0]), Buffer.alloc(32)]),
  });
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_LEN, programId: TOKEN_PROGRAM_ID }),
    init,
  );
  await sendAndConfirmTransaction(c, tx, [payer, mint], { commitment: "confirmed" });
  return mint.publicKey;
}

export async function getOrCreateAssociatedTokenAccount(c, payer, mint, owner) {
  const tx = new Transaction().add(createAtaIdempotentIx({ payer: payer.publicKey, owner, mint, tokenProgram: TOKEN_PROGRAM_ID }));
  await sendAndConfirmTransaction(c, tx, [payer], { commitment: "confirmed" });
  return ataAddress(owner, mint);
}

export async function mintTo(c, authority, mint, dest, amount) {
  const data = Buffer.alloc(9);
  data[0] = 7; // MintTo
  data.writeBigUInt64LE(BigInt(amount), 1);
  const ix = new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority.publicKey, isSigner: true, isWritable: false },
    ],
    data,
  });
  await sendAndConfirmTransaction(c, new Transaction().add(ix), [authority], { commitment: "confirmed" });
}

/** Token amount of a token account. */
export async function getAccount(c, address) {
  const info = await c.getAccountInfo(address, "confirmed");
  return Buffer.from(info.data).readBigUInt64LE(64);
}
