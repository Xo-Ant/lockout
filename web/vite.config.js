import { defineConfig } from "vite";

// The local validator (localnet) is a development-only network: the production build drops it
// from the Content-Security-Policy so the shipped page can only talk to https/wss endpoints.
const LOCAL_CSP = / (?:http:\/\/(?:127\.0\.0\.1|localhost):8899|ws:\/\/(?:127\.0\.0\.1|localhost):8900)/g;
const stripLocalCsp = {
  name: "strip-local-csp",
  apply: "build",
  transformIndexHtml(html) {
    const out = html.replace(LOCAL_CSP, "");
    if (/127\.0\.0\.1|localhost/.test(out)) throw new Error("localhost left in production CSP");
    return out;
  },
};

// Static site: `npm run build` writes dist/, which can be served from anywhere (or IPFS).
// frame-ancestors only works as an HTTP header; see README (hosting) for the headers to set.
// The dev wallet signs anything without asking; fail the build if it ever reaches a production bundle.
const noDevWallet = {
  name: "no-dev-wallet",
  apply: "build",
  generateBundle(_opts, bundle) {
    for (const f of Object.values(bundle)) {
      const text = f.type === "chunk" ? f.code : "";
      if (/lockout-dev-wallet|Dev Wallet \(localnet\)/.test(text)) throw new Error(`dev wallet found in ${f.fileName}`);
    }
  },
};

export default defineConfig({
  base: "./",
  plugins: [stripLocalCsp, noDevWallet],
  build: { chunkSizeWarningLimit: 1200, sourcemap: true, rollupOptions: { input: ["index.html", "demo.html"] } },
  server: { port: 5220, strictPort: true },
});
