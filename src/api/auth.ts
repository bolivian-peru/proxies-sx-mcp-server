/**
 * Authentication API Module
 * Login with email/password or with a wallet signature, to get a JWT token
 */

import { createApiClient } from './client.js';

export interface LoginResponse {
  access_token: string;
  user: {
    id: string;
    _id: string;
    email: string;
    role: string;
  };
}

export interface AuthConfig {
  baseUrl: string;
  email?: string;
  password?: string;
  apiKey?: string;
}

/**
 * Login with email and password to get JWT token
 */
export async function login(baseUrl: string, email: string, password: string): Promise<LoginResponse> {
  const url = `${baseUrl.replace(/\/$/, '')}/v1/login/signin`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, password }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Login failed' })) as { message?: string };
    throw new Error(error.message || `Login failed with status ${response.status}`);
  }

  return response.json() as Promise<LoginResponse>;
}

/**
 * Get authentication token from config
 * Supports both API key and email/password login
 */
export async function getAuthToken(config: AuthConfig): Promise<{ token: string; type: 'apiKey' | 'jwt' }> {
  // If API key is provided, use it directly
  if (config.apiKey) {
    return { token: config.apiKey, type: 'apiKey' };
  }

  // If email/password provided, login to get JWT
  if (config.email && config.password) {
    const result = await login(config.baseUrl, config.email, config.password);
    return { token: result.access_token, type: 'jwt' };
  }

  throw new Error(
    'Authentication required. Provide either:\n' +
    '  - PROXIES_API_KEY: Your API key from https://client.proxies.sx/account\n' +
    '  - PROXIES_EMAIL and PROXIES_PASSWORD: Your login credentials'
  );
}

/**
 * A wallet that can sign a text message: the x402 AgentWallet (Base) or a
 * Solana keypair. Nothing is sent on-chain.
 */
export interface MessageSigner {
  readonly address: string;
  getNetwork(): 'base' | 'solana';
  signMessage(message: string): Promise<string>;
}

/**
 * Wallet sign-in, no email: sign the API's one-time challenge with the
 * wallet. The first sign-in of a wallet opens its account. Returns the same
 * answer as /v1/login/signin; the JWT lasts one day.
 */
export async function walletLogin(baseUrl: string, signer: MessageSigner): Promise<LoginResponse> {
  const client = createApiClient({ baseUrl });
  const wallet = { chain: signer.getNetwork(), address: signer.address };
  const { message } = await client.post<{ message: string }>('/v1/login/wallet/challenge', wallet);
  const signature = await signer.signMessage(message);
  return client.post<LoginResponse>('/v1/login/wallet/verify', { ...wallet, message, signature });
}

/** The API-key scopes the account tools use; a scope the role cannot hold is left out. */
export const ACCOUNT_KEY_SCOPES = [
  'account:read', 'account:write', 'traffic:read',
  'billing:read', 'billing:write', 'billing:topup', 'modems:purchase',
  'ports:read', 'ports:write', 'ports:rotate',
  'tickets:read', 'tickets:write',
];

interface ApiKeyInfo { id: string; name: string; isActive: boolean }

/**
 * An API key for a signed-in account, under one fixed name: the key of that
 * name is regenerated when it exists (its previous value stops working),
 * else created with ACCOUNT_KEY_SCOPES. So repeated runs never use up the
 * account's five key slots.
 */
export async function issueApiKey(baseUrl: string, jwt: string, name: string): Promise<{ apiKey: string; scopes: string[] }> {
  const client = createApiClient({ baseUrl, token: jwt, authType: 'jwt' });
  const existing = (await client.get<ApiKeyInfo[]>('/v1/api-keys')).find(key => key.name === name && key.isActive);
  const issued = existing
    ? await client.post<{ apiKey: string; keyInfo: { scopes: string[] } }>(`/v1/api-keys/${existing.id}/regenerate`)
    : await client.post<{ apiKey: string; keyInfo: { scopes: string[] } }>('/v1/api-keys', {
      name,
      scopes: (await client.get<Array<{ scope: string; available: boolean }>>('/v1/api-keys/scopes'))
        .filter(scope => scope.available && ACCOUNT_KEY_SCOPES.includes(scope.scope))
        .map(scope => scope.scope),
    });
  return { apiKey: issued.apiKey, scopes: issued.keyInfo?.scopes ?? [] };
}
