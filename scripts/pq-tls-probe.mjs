#!/usr/bin/env node
// Post-quantum TLS probe: does every host that carries a reader's data
// negotiate the hybrid key exchange X25519MLKEM768?
//
// Why: the December 2, 2026 NSA advisory treats 256-bit elliptic curves
// (X25519, P-256) as likely weakened. TLS traffic recorded today under
// plain X25519 could be decrypted later. Entries are end-to-end encrypted
// before sync, so our own domain carries ciphertext; the voice providers
// receive spoken words protected by TLS alone. See SECURITY-STATE.md,
// "Post-quantum transport".
//
// How: for each host, open several TLS 1.3 handshakes (10 by default) that
// offer ONLY X25519MLKEM768, with normal certificate verification. A server
// without the hybrid refuses the handshake; a host passes only if every
// handshake succeeds. The host list is read from the live
// site's CSP connect-src (the browser-enforced list of everywhere the app
// sends data), plus the servers our own backend calls.
//
// Usage:
//   pnpm check:pq-tls                    # probes https://snippets.ink
//   pnpm check:pq-tls -- https://my.host # another deployment
//   DATABASE_URL=... pnpm check:pq-tls   # also probes the database host
//   pnpm check:pq-tls -- --only=api.deepgram.com  # re-probe chosen hosts
//   pnpm check:pq-tls -- --samples=20    # more handshakes per host
//
// Needs Node built with OpenSSL 3.5 or later; the script checks and says so.
// Honors HTTPS_PROXY through a CONNECT tunnel. Exits 1 if any host fails.

import http from "node:http";
import tls from "node:tls";

const GROUP = "X25519MLKEM768";
const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith("--only="))?.slice("--only=".length).split(",");
const site = new URL(args.find((a) => !a.startsWith("--")) ?? "https://snippets.ink");

const SAMPLES = Number(args.find((a) => a.startsWith("--samples="))?.slice("--samples=".length) ?? 10);

// Hosts the server (not the browser) talks to: Google token exchange and
// Drive refresh, Resend for sign-in codes, and the default upload
// transcriber behind /api/transcribe. The CSP can't list these.
const SERVER_SIDE = ["oauth2.googleapis.com", "accounts.google.com", "api.resend.com", "api.aquavoice.com"];

function opensslAtLeast(major, minor) {
  const [ma, mi] = process.versions.openssl.split(".").map(Number);
  return ma > major || (ma === major && mi >= minor);
}

async function connectSrcHosts() {
  const res = await fetch(site, { method: "HEAD", redirect: "follow" });
  const csp = res.headers.get("content-security-policy") ?? "";
  const directive = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src"));
  if (!directive) throw new Error(`no connect-src in the CSP at ${site}`);
  return directive
    .split(/\s+/)
    .slice(1)
    .filter((src) => /^(https|wss):\/\//.test(src))
    .map((src) => new URL(src.replace(/^wss:/, "https:")).hostname);
}

function tunnel(host) {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  if (!proxy) return Promise.resolve(undefined);
  const p = new URL(proxy);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: p.hostname, port: p.port, method: "CONNECT", path: `${host}:443` });
    req.on("connect", (res, socket) =>
      res.statusCode === 200 ? resolve(socket) : reject(new Error(`proxy refused (${res.statusCode})`)),
    );
    req.on("error", reject);
    req.end();
  });
}

async function probe(host) {
  const socket = await tunnel(host);
  return new Promise((resolve) => {
    const s = tls.connect(
      { host, port: 443, socket, servername: host, ecdhCurve: GROUP, minVersion: "TLSv1.3" },
      () => {
        const cert = s.getPeerCertificate();
        const key = cert.asn1Curve ? `ECDSA ${cert.asn1Curve}` : `RSA-${cert.bits}`;
        resolve({ host, pq: true, detail: `certificate ${key}` });
        s.end();
      },
    );
    s.setTimeout(10_000, () => {
      resolve({ host, pq: false, detail: "timed out" });
      s.destroy();
    });
    s.on("error", (e) => resolve({ host, pq: false, detail: e.code ?? e.message }));
  });
}

if (!opensslAtLeast(3, 5)) {
  console.error(`OpenSSL ${process.versions.openssl} has no ${GROUP}. Upgrade Node.`);
  process.exit(2);
}

const hosts = new Set([site.hostname, ...(await connectSrcHosts()), ...SERVER_SIDE]);
if (process.env.DATABASE_URL) hosts.add(new URL(process.env.DATABASE_URL).hostname);
console.log(`Hosts from ${site} (CSP connect-src + server-side): ${[...hosts].join(", ")}\n`);
if (only) for (const h of hosts) if (!only.includes(h)) hosts.delete(h);

// One handshake is not enough: a host name can front a mixed fleet. On
// 2026-12-03, api.deepgram.com accepted the hybrid on 14 of 20 handshakes
// and refused it on 6, so a single probe passed it once and failed it once.
let failed = 0;
for (const host of hosts) {
  const results = [];
  for (let i = 0; i < SAMPLES; i++) {
    results.push(await probe(host).catch((e) => ({ host, pq: false, detail: e.message })));
  }
  const accepted = results.filter((r) => r.pq).length;
  const pass = accepted === SAMPLES;
  if (!pass) failed++;
  const detail = pass ? results[0].detail : [...new Set(results.filter((r) => !r.pq).map((r) => r.detail))].join(", ");
  console.log(`${pass ? "PASS" : "FAIL"}  ${host.padEnd(28)} ${accepted}/${SAMPLES} accepted  ${detail}`);
}
console.log(failed ? `\n${failed} host(s) refused ${GROUP}.` : `\nEvery host negotiated ${GROUP}.`);
process.exit(failed ? 1 : 0);
