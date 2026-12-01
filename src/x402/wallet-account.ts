/**
 * The account of the agent wallet, signed in by message signature (no email).
 * The JWT stays in this object: tools return the account id and tool names,
 * never the token. It is renewed by signing again before it expires.
 */

import { createApiClient, walletLogin, type MessageSigner } from '../api/index.js';

/** Sign in again when the JWT has less than this left */
const RENEW_BEFORE_MS = 10 * 60_000;

/** Expiry (ms) from the JWT's exp claim; one hour when it cannot be read */
export function jwtExpiry(token: string, now = Date.now()): number {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { exp?: number };
    if (typeof exp === 'number') return exp * 1000;
  } catch {
    // not a readable JWT
  }
  return now + 60 * 60_000;
}

export interface WalletSignIn {
  userId: string;
  address: string;
  /** Account tools this sign-in turned on; empty when PROXIES_API_KEY already supplies them */
  tools: string[];
}

export class WalletAccount {
  private session?: { token: string; userId: string; expiresAt: number };

  /**
   * @param onSignIn turns the account tools on with the new JWT and returns their names (none when they were already on with a key)
   */
  constructor(
    private readonly baseUrl: string,
    private readonly signer: MessageSigner,
    private readonly onSignIn: (jwt: string) => string[],
  ) {}

  get signedIn(): boolean {
    return !!this.session;
  }

  /** The wallet account's id, once signed in */
  get userId(): string | undefined {
    return this.session?.userId;
  }

  async signIn(): Promise<WalletSignIn> {
    const result = await walletLogin(this.baseUrl, this.signer);
    this.session = { token: result.access_token, userId: result.user.id, expiresAt: jwtExpiry(result.access_token) };
    return { userId: result.user.id, address: this.signer.address, tools: this.onSignIn(result.access_token) };
  }

  /** A JWT valid for at least RENEW_BEFORE_MS, signing in when needed */
  async token(): Promise<string> {
    if (!this.session || this.session.expiresAt - Date.now() < RENEW_BEFORE_MS) await this.signIn();
    return this.session!.token;
  }

  /** x402 purchases paid from the account's wallets, and its USDC top-ups */
  async sessions(): Promise<unknown> {
    return createApiClient({ baseUrl: this.baseUrl, token: await this.token(), authType: 'jwt' }).get('/v1/x402/account/sessions');
  }
}
