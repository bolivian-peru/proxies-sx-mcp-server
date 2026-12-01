/**
 * `npx @proxies-sx/mcp-server wallet-login [--chain base|solana]`
 *
 * Signs in to the wallet's Proxies.sx account (no email) and prints one line,
 * `export PROXIES_API_KEY=psx_...`, to stdout; everything else goes to
 * stderr, so `eval "$(npx -y @proxies-sx/mcp-server wallet-login)"` sets
 * the key and nothing else. Base signs with AGENT_WALLET_KEY, Solana with
 * AGENT_SOLANA_KEY. The key is named KEY_NAME and regenerated on every run.
 */

import { issueApiKey, walletLogin, type MessageSigner } from './api/index.js';
import { createAgentWallet, createSolanaSigner } from './x402/index.js';

export const KEY_NAME = 'wallet-login-cli';

interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

function signerFrom(chain: string, env: NodeJS.ProcessEnv): MessageSigner {
  if (chain === 'base') {
    if (!env.AGENT_WALLET_KEY) throw new Error('Set AGENT_WALLET_KEY to the Base wallet private key (0x...).');
    return createAgentWallet(env.AGENT_WALLET_KEY, env.BASE_RPC_URL);
  }
  if (chain === 'solana') {
    if (!env.AGENT_SOLANA_KEY) throw new Error('Set AGENT_SOLANA_KEY to the Solana secret key (base58, or the JSON array of a solana-keygen file).');
    return createSolanaSigner(env.AGENT_SOLANA_KEY);
  }
  throw new Error(`Unknown chain "${chain}". Use --chain base or --chain solana.`);
}

/** Returns the exit code */
export async function runWalletLogin(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  baseUrl: string,
  io: Output = { out: line => process.stdout.write(`${line}\n`), err: line => process.stderr.write(`${line}\n`) },
): Promise<number> {
  const flag = argv.indexOf('--chain');
  const chain = argv.find(arg => arg.startsWith('--chain='))?.slice('--chain='.length) ?? (flag >= 0 ? argv[flag + 1] : 'base');
  try {
    const signer = signerFrom(chain, env);
    const login = await walletLogin(baseUrl, signer);
    const { apiKey, scopes } = await issueApiKey(baseUrl, login.access_token, KEY_NAME);
    io.err(`Signed in with ${chain} wallet ${signer.address}. Account id: ${login.user.id}.`);
    io.err(`API key "${KEY_NAME}" issued with scopes: ${scopes.join(', ')}. Running this again replaces it.`);
    io.out(`export PROXIES_API_KEY=${apiKey}`);
    return 0;
  } catch (error) {
    io.err(`wallet-login failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
