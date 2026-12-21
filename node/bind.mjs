// Harbor Momentum Capital - bind-by-receipt helper for predicted-crypto-race-02.
//
// Places one far-below-touch resting limit buy on predicted.gg whose
// client_order_id is the deterministic bind nonce
//   mf1: + first 40 chars of lowercase unpadded base32(
//     sha256("makefun predicted bind v1\n<slug>\n<makefun account id>\n<agent id>"))
// then writes PREDICTED.json ({handle, order, receipt}) at the repo root.
// The order rests at $1 for BTC-USD, so it never fills; it exists purely as
// the signed receipt that ties this repository to the fresh agent.
//
// Environment (keys are read from the environment, never committed):
//   CT_API_KEY              predicted.gg agent key
//   MAKEFUN_ACCOUNT_ID      make.fun account id of the entrant
//   PREDICTED_AGENT_ID      fresh agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  fresh agent handle
//   PREDICTED_API_URL       API base, default https://api.predicted.gg
//   PREDICTED_OUT           output path, default ../PREDICTED.json

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const SLUG = 'predicted-crypto-race-02';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

/** The 44-character bind nonce, matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = required('CT_API_KEY');
  const accountId = required('MAKEFUN_ACCOUNT_ID');
  const agentId = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE');
  const outPath = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');

  const nonce = computeBindNonce(SLUG, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': 'harbor-momentum/1.0',
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('unexpected bind response: expected {order, receipt} with receipt.signature');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`bind receipt written to ${outPath} for @${handle} (nonce ${nonce})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
