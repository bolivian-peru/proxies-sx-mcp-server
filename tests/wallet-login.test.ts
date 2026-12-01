/**
 * Wallet sign-in (no email): the signatures the API verifies, the API-key
 * issue for the CLI, and the MCP server switching its account tools on with
 * wallet_login while the JWT never leaves the process.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { verifyMessage } from 'viem';
import { base58 } from '@scure/base';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { walletLogin, issueApiKey } from '../src/api/auth.js';
import { createAgentWallet, createSolanaSigner, jwtExpiry, X402Client } from '../src/x402/index.js';
import { createMcpServer } from '../src/server.js';
import { DEFAULT_TOOL_NAMES, PUBLIC_TOOL_NAMES } from '../src/tools/index.js';
import { runWalletLogin, KEY_NAME } from '../src/wallet-login-cli.js';
import type { AgentWallet } from '../src/x402/wallet.js';

const BASE = 'https://api.proxies.sx';
const WALLET_KEY = `0x${'11'.repeat(32)}`;
const MESSAGE = 'api.proxies.sx wants you to sign in with your Base account:\n0xabc\n\nNonce: 0123456789abcdef0123456789abcdef';
const JWT = `h.${Buffer.from(JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url')}.sig`;
const LOGIN = { access_token: JWT, user: { id: 'u1', email: 'w@wallet', role: 'customer' } };

interface Seen { method: string; path: string; body?: Record<string, unknown>; headers: Record<string, string> }

/** Answers by "METHOD /path"; records every request */
function stubApi(routes: Record<string, unknown | ((seen: Seen) => Response)>): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const request = { method: init.method ?? 'GET', path: u.pathname + u.search, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: (init.headers ?? {}) as Record<string, string> };
    seen.push(request);
    const answer = routes[`${request.method} ${u.pathname}`];
    if (answer === undefined) return new Response(JSON.stringify({ message: 'not stubbed' }), { status: 404, headers: { 'content-type': 'application/json' } });
    if (typeof answer === 'function') return (answer as (seen: Seen) => Response)(request);
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return seen;
}

const loginRoutes = {
  'POST /v1/login/wallet/challenge': { message: MESSAGE, nonce: '0123456789abcdef0123456789abcdef', expiresAt: 'later' },
  'POST /v1/login/wallet/verify': LOGIN,
};

function solanaKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { secret: Buffer.concat([seed, pub]), address: base58.encode(pub) };
}

afterEach(() => vi.unstubAllGlobals());

describe('wallet sign-in signatures', () => {
  it('Base: signs the exact challenge with EIP-191 personal_sign from the agent wallet', async () => {
    const wallet = createAgentWallet(WALLET_KEY);
    const seen = stubApi(loginRoutes);
    const login = await walletLogin(BASE, wallet);

    expect(login.user.id).toBe('u1');
    expect(seen.map(r => `${r.method} ${r.path}`)).toEqual(['POST /v1/login/wallet/challenge', 'POST /v1/login/wallet/verify']);
    expect(seen[0].body).toEqual({ chain: 'base', address: wallet.address });
    const verifyBody = seen[1].body as { chain: string; address: string; message: string; signature: `0x${string}` };
    expect(verifyBody).toMatchObject({ chain: 'base', address: wallet.address, message: MESSAGE });
    expect(await verifyMessage({ address: wallet.address as `0x${string}`, message: MESSAGE, signature: verifyBody.signature })).toBe(true);
  });

  it('Solana: signs the exact UTF-8 bytes with ed25519 and sends a base58 signature and address', async () => {
    const pair = solanaKeypair();
    const signer = createSolanaSigner(base58.encode(pair.secret));
    expect(signer.address).toBe(pair.address);
    expect(createSolanaSigner(JSON.stringify([...pair.secret])).address).toBe(pair.address);

    const seen = stubApi(loginRoutes);
    await walletLogin(BASE, signer);
    const body = seen[1].body as { chain: string; address: string; message: string; signature: string };
    expect(body).toMatchObject({ chain: 'solana', address: pair.address, message: MESSAGE });
    const signature = base58.decode(body.signature);
    expect(signature).toHaveLength(64);
    // Verified the way the API does: the public key is the base58 address itself
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), base58.decode(body.address)]);
    expect(verify(null, Buffer.from(MESSAGE, 'utf8'), createPublicKey({ key: spki, format: 'der', type: 'spki' }), signature)).toBe(true);
  });

  it('Solana: refuses a key of the wrong length or with a public half that does not match', () => {
    const pair = solanaKeypair();
    expect(() => createSolanaSigner(base58.encode(pair.secret.subarray(0, 32)))).toThrow(/64-byte secret key/);
    expect(() => createSolanaSigner('not base58 0OIl')).toThrow(/64-byte secret key/);
    const other = solanaKeypair();
    expect(() => createSolanaSigner(base58.encode(Buffer.concat([pair.secret.subarray(0, 32), other.secret.subarray(32)])))).toThrow(/does not match/);
  });

  it('reads the JWT expiry, and falls back to one hour', () => {
    expect(jwtExpiry('h.' + Buffer.from('{"exp":1800000000}').toString('base64url') + '.s')).toBe(1800000000000);
    expect(jwtExpiry('garbage', 1000)).toBe(1000 + 3600000);
  });
});

describe('API key for the CLI', () => {
  it('creates the named key with only the account scopes the role can hold', async () => {
    const seen = stubApi({
      'GET /v1/api-keys': [{ id: 'k0', name: 'other', isActive: true }],
      'GET /v1/api-keys/scopes': [
        { scope: 'account:read', available: true }, { scope: 'billing:write', available: false },
        { scope: 'modems:purchase', available: true }, { scope: 'compute:read', available: true },
      ],
      'POST /v1/api-keys': { apiKey: 'psx_new', keyInfo: { scopes: ['account:read', 'modems:purchase'] } },
    });
    expect(await issueApiKey(BASE, JWT, 'wallet-login-cli')).toEqual({ apiKey: 'psx_new', scopes: ['account:read', 'modems:purchase'] });
    expect(seen.at(-1)).toMatchObject({ method: 'POST', path: '/v1/api-keys', body: { name: 'wallet-login-cli', scopes: ['account:read', 'modems:purchase'] } });
    expect(seen[0].headers.Authorization).toBe(`Bearer ${JWT}`);
  });

  it('regenerates the key of that name instead of using another of the five slots', async () => {
    const seen = stubApi({
      'GET /v1/api-keys': [{ id: 'k1', name: 'wallet-login-cli', isActive: true }],
      'POST /v1/api-keys/k1/regenerate': { apiKey: 'psx_again', keyInfo: { scopes: ['account:read'] } },
    });
    expect((await issueApiKey(BASE, JWT, 'wallet-login-cli')).apiKey).toBe('psx_again');
    expect(seen.map(r => `${r.method} ${r.path}`)).toEqual(['GET /v1/api-keys', 'POST /v1/api-keys/k1/regenerate']);
  });

  it('CLI: prints only the export line on stdout, and the key nowhere else', async () => {
    stubApi({
      ...loginRoutes,
      'GET /v1/api-keys': [],
      'GET /v1/api-keys/scopes': [{ scope: 'account:read', available: true }],
      'POST /v1/api-keys': { apiKey: 'psx_secret123', keyInfo: { scopes: ['account:read'] } },
    });
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };

    expect(await runWalletLogin([], { AGENT_WALLET_KEY: WALLET_KEY }, BASE, io)).toBe(0);
    expect(out).toEqual(['export PROXIES_API_KEY=psx_secret123']);
    expect(err.join('\n')).toContain('Account id: u1');
    expect(err.join('\n')).toContain(KEY_NAME);
    expect(err.join('\n')).not.toContain('psx_secret123');
    expect(err.join('\n')).not.toContain(JWT);

    const pair = solanaKeypair();
    out.length = 0;
    expect(await runWalletLogin(['--chain', 'solana'], { AGENT_SOLANA_KEY: base58.encode(pair.secret) }, BASE, io)).toBe(0);
    expect(out).toEqual(['export PROXIES_API_KEY=psx_secret123']);

    out.length = 0;
    expect(await runWalletLogin(['--chain=solana'], {}, BASE, io)).toBe(1);
    expect(await runWalletLogin(['--chain', 'eth'], {}, BASE, io)).toBe(1);
    expect(out).toEqual([]);
    expect(err.at(-1)).toMatch(/Unknown chain "eth"/);
  });
});

describe('wallet_login in the MCP server', () => {
  it('lists the account tools after sign-in, notifies the client, and calls them with the JWT it never returns', async () => {
    const seen = stubApi({ ...loginRoutes, 'GET /v1/account/summary': { balance: 0, currency: 'USD', alerts: [] } });
    const created = await createMcpServer({ walletPrivateKey: WALLET_KEY });
    const walletNames = created.toolDefinitions.map(t => t.name).filter(name => !PUBLIC_TOOL_NAMES.includes(name));
    expect(walletNames).toContain('wallet_login');
    expect(created.toolDefinitions.some(t => t.name === 'get_account_summary')).toBe(false);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    const listChanged = new Promise<void>(resolve => client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
    await created.server.connect(serverTransport);
    await client.connect(clientTransport);
    expect(client.getInstructions()).toMatch(/wallet_login/);

    const result = await client.callTool({ name: 'wallet_login', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(result.isError).toBeFalsy();
    expect(text).toContain('Account id: u1');
    expect(text).not.toContain(JWT);
    await listChanged;

    const listed = (await client.listTools()).tools.map(t => t.name);
    for (const name of DEFAULT_TOOL_NAMES) expect(listed, name).toContain(name);
    expect(listed).toContain('wallet_login');

    const summary = await client.callTool({ name: 'get_account_summary', arguments: {} });
    expect(summary.isError).toBeFalsy();
    expect(seen.at(-1)).toMatchObject({ method: 'GET', path: '/v1/account/summary' });
    expect(seen.at(-1)!.headers.Authorization).toBe(`Bearer ${JWT}`);
    await client.close();
  });

  it('keeps the account tools of PROXIES_API_KEY when both are set', async () => {
    stubApi(loginRoutes);
    const created = await createMcpServer({ apiKey: 'psx_env', walletPrivateKey: WALLET_KEY });
    const text = await created.toolHandlers.wallet_login({});
    expect(text).toMatch(/keep using PROXIES_API_KEY/);
    expect(text).not.toMatch(/listed from now on/);
    expect((created.api.client as unknown as { token: string }).token).toBe('psx_env');
  });
});

describe('wallet_account_topup', () => {
  const requirement = { x402Version: 1, accepts: [{ network: 'base', payTo: '0xpay', maxAmountRequired: '25000000' }] };
  function wallet(address = '0xWallet') {
    return {
      address,
      getNetwork: () => 'base',
      hasSufficientBalance: vi.fn(async () => true),
      getBalance: vi.fn(async () => ({ usdc: '0', formatted: '0.00 USDC', network: 'base' })),
      sendUSDC: vi.fn(async () => ({ transactionHash: '0xhash', network: 'base', amount: '25000000', recipient: '0xpay' })),
    } as unknown as AgentWallet;
  }

  it('quotes, pays from the linked wallet and claims with the JWT and the transaction hash', async () => {
    const seen = stubApi({
      'GET /v1/x402/account/topup': (r: Seen) => r.headers['Payment-Signature']
        ? new Response(JSON.stringify({ credited: { amountUSD: 25, paymentId: 'p', txHash: '0xhash', network: 'base', from: '0xwallet' }, balanceUSD: 25 }), { status: 200 })
        : new Response(JSON.stringify({ ...requirement, topup: { payFrom: [{ chain: 'solana', address: 'SoL1' }, { chain: 'base', address: '0xwallet' }] } }), { status: 402 }),
    });
    const w = wallet();
    const result = await new X402Client(w, BASE).topUpAccount(JWT, 25);
    expect(result.balanceUSD).toBe(25);
    expect(w.sendUSDC).toHaveBeenCalledWith('0xpay', '25000000');
    expect(seen.map(r => r.path)).toEqual(['/v1/x402/account/topup?amount=25&network=base', '/v1/x402/account/topup?amount=25&network=base']);
    expect(seen[1].headers).toMatchObject({ Authorization: `Bearer ${JWT}`, 'Payment-Signature': '0xhash' });
  });

  it.each([
    ['another wallet', { payFrom: [{ chain: 'base', address: '0xother' }] }],
    ['the same address on another chain', { payFrom: [{ chain: 'solana', address: '0xwallet' }] }],
    ['no payer list', undefined],
  ])('pays nothing when the quote names %s', async (_case, topup) => {
    stubApi({ 'GET /v1/x402/account/topup': () => new Response(JSON.stringify({ ...requirement, topup }), { status: 402 }) });
    const w = wallet();
    await expect(new X402Client(w, BASE).topUpAccount(JWT, 25)).rejects.toThrow(/not named as a payer for this account, so nothing was paid/);
    expect(w.sendUSDC).not.toHaveBeenCalled();
  });

  it('refuses without confirm: true', async () => {
    const created = await createMcpServer({ walletPrivateKey: WALLET_KEY });
    await expect(created.toolHandlers.wallet_account_topup({ amount_usd: 25 })).rejects.toThrow(/confirm is not true/);
  });
});
