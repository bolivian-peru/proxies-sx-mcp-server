/**
 * A Solana keypair that signs text messages (ed25519), for wallet sign-in.
 * It never sends a transaction: x402 payments from this server use Base.
 */

import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { base58 } from '@scure/base';
import type { MessageSigner } from '../api/auth.js';

/** PKCS#8 DER header of an ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_HEADER = Buffer.from('302e020100300506032b657004220420', 'hex');

/**
 * Accepts the 64-byte secret key (seed + public key) as base58, as wallets
 * export it, or as the JSON byte array of a solana-keygen file.
 */
export function createSolanaSigner(secretKey: string): MessageSigner {
  const text = secretKey.trim();
  let bytes: Uint8Array;
  try {
    bytes = text.startsWith('[') ? Uint8Array.from(JSON.parse(text) as number[]) : base58.decode(text);
  } catch {
    bytes = new Uint8Array();
  }
  if (bytes.length !== 64) {
    throw new Error('The Solana key must be the 64-byte secret key: base58 (as wallets export it) or the JSON array of a solana-keygen file.');
  }

  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_HEADER, bytes.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (!publicKey.equals(Buffer.from(bytes.subarray(32)))) {
    throw new Error('The Solana secret key does not match its own public key half: check that the whole key was copied.');
  }
  const address = base58.encode(publicKey);

  return {
    address,
    getNetwork: () => 'solana',
    signMessage: async (message: string) => base58.encode(sign(null, Buffer.from(message, 'utf8'), privateKey)),
  };
}
