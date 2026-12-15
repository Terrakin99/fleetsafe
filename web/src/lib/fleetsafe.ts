import {
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { isConnected, requestAccess, signTransaction } from '@stellar/freighter-api';
import type { DeploymentConfig, FleetStatus, ProbeReport } from '../types';

export const FAILURE_LABELS: Record<number, string> = {
  0: 'All 4 invariants passed',
  101: 'Version call trapped',
  102: 'Version not higher than production',
  103: 'Storage schema version mismatch',
  104: 'Pre-upgrade state continuity failed',
  105: 'Canary vault reported paused',
  106: 'Fee exceeds 500 bps safety ceiling',
  107: 'Canary deposit call trapped',
  108: 'Deposit accounting delta mismatch',
  109: 'Canary withdraw call trapped',
  110: 'XLM SAC stroop conservation violated',
  111: 'Post-probe total_deposited drifted',
};

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array | ArrayLike<number>): string {
  const arr = Uint8Array.from(bytes);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function shortId(value: string, head = 6, tail = 5): string {
  if (!value || value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

export function formatXlm(stroops: bigint): string {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  const prefix = neg ? '-' : '';
  return frac ? `${prefix}${whole}.${frac} XLM` : `${prefix}${whole} XLM`;
}

export function formatBps(bps: number): string {
  return `${bps} bps (${(bps / 100).toFixed(2)}%)`;
}

export function wasmLabel(hash: string, config: DeploymentConfig): string {
  if (hash === config.wasms.vaultV1) return 'vault_v1 (v1_base)';
  if (hash === config.wasms.vaultV2Good) return 'vault_v2_good (v2_safe)';
  if (hash === config.wasms.vaultV2Bad) return 'vault_v2_bad (defective)';
  return shortId(hash, 8, 6);
}

export interface SignerAdapter {
  kind: 'ephemeral' | 'freighter';
  publicKey: string;
  signXdr: (xdrString: string) => Promise<string>;
}

export function createEphemeralSigner(secret?: string): { signer: SignerAdapter; secret: string } {
  const kp = secret ? Keypair.fromSecret(secret) : Keypair.random();
  return {
    secret: kp.secret(),
    signer: {
      kind: 'ephemeral',
      publicKey: kp.publicKey(),
      signXdr: async (xdrString: string) => {
        const tx = TransactionBuilder.fromXDR(xdrString, Networks.TESTNET);
        tx.sign(kp);
        return tx.toXDR();
      },
    },
  };
}

export async function connectFreighterWallet(): Promise<SignerAdapter> {
  const conn = await isConnected();
  if (!conn.isConnected) {
    throw new Error('Freighter browser extension was not detected.');
  }
  const access = await requestAccess();
  if (access.error || !access.address) {
    throw new Error(access.error || 'Freighter access was declined.');
  }
  const pubKey = access.address;
  return {
    kind: 'freighter',
    publicKey: pubKey,
    signXdr: async (xdrString: string) => {
      const signed = await signTransaction(xdrString, {
        networkPassphrase: Networks.TESTNET,
        address: pubKey,
      });
      if (signed.error || !signed.signedTxXdr) {
        throw new Error(signed.error || 'Freighter declined signing.');
      }
      return signed.signedTxXdr;
    },
  };
}

export async function fundTestnetAccount(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const text = await res.text();
    if (!text.includes('createAccountAlreadyExist')) {
      throw new Error(`Friendbot funding failed (${res.status}): ${text.slice(0, 140)}`);
    }
  }
}

export function createRpcServer(rpcUrl: string): rpc.Server {
  return new rpc.Server(rpcUrl);
}

function normalizeFleetStatus(raw: Record<string, unknown>): FleetStatus {
  const vaults = ((raw.vaults as Record<string, unknown>[]) || []).map((v) => ({
    address: String(v.address),
    role: String(v.role),
    version: Number(v.version),
    feeBps: Number(v.fee_bps),
    totalDeposited: BigInt(v.total_deposited as string | number | bigint),
    sacBalance: BigInt(v.sac_balance as string | number | bigint),
    releaseTag: String(v.release_tag),
  }));

  const history = ((raw.history as Record<string, unknown>[]) || []).map((h) => ({
    action: String(h.action),
    wasmHash: bytesToHex(h.wasm_hash as Uint8Array),
    version: Number(h.version),
    ledger: Number(h.ledger),
  }));

  return {
    admin: String(raw.admin),
    guardian: String(raw.guardian),
    asset: String(raw.asset),
    maxFeeBps: Number(raw.max_fee_bps),
    bootstrapped: Boolean(raw.bootstrapped),
    canaryWasm: bytesToHex(raw.canary_wasm as Uint8Array),
    prodWasm: bytesToHex(raw.prod_wasm as Uint8Array),
    prevProdWasm: bytesToHex(raw.prev_prod_wasm as Uint8Array),
    prodVersion: Number(raw.prod_version),
    hasVerifiedReceipt: Boolean(raw.has_verified_receipt),
    verifiedWasm: bytesToHex(raw.verified_wasm as Uint8Array),
    vaults,
    history,
  };
}

function normalizeProbeReport(raw: Record<string, unknown> | null): ProbeReport | null {
  if (!raw) return null;
  return {
    wasmHash: bytesToHex(raw.wasm_hash as Uint8Array),
    passed: Boolean(raw.passed),
    failureCode: Number(raw.failure_code),
    observedVersion: Number(raw.observed_version),
    observedSchema: Number(raw.observed_schema),
    observedFeeBps: Number(raw.observed_fee_bps),
    baselineTotal: BigInt(raw.baseline_total as string | number | bigint),
    postTotal: BigInt(raw.post_total as string | number | bigint),
    xlmDelta: BigInt(raw.xlm_delta as string | number | bigint),
    ledger: Number(raw.ledger),
  };
}

async function simulateRead(server: rpc.Server, contractId: string, method: string): Promise<unknown> {
  const dummy = Keypair.random();
  const fakeAccount = {
    accountId: () => dummy.publicKey(),
    sequenceNumber: () => '0',
    incrementSequenceNumber: () => {},
  };
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(fakeAccount, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`RPC simulation failed for ${method}: ${sim.error}`);
  }
  if (!sim.result?.retval) return null;
  return scValToNative(sim.result.retval);
}

export async function fetchFleetSnapshot(
  rpcUrl: string,
  managerId: string,
): Promise<{ status: FleetStatus; lastProbe: ProbeReport | null }> {
  const server = createRpcServer(rpcUrl);
  const [rawStatus, rawProbe] = await Promise.all([
    simulateRead(server, managerId, 'fleet_status'),
    simulateRead(server, managerId, 'last_probe'),
  ]);
  return {
    status: normalizeFleetStatus(rawStatus as Record<string, unknown>),
    lastProbe: normalizeProbeReport((rawProbe as Record<string, unknown>) || null),
  };
}

async function submitSignedOperation(
  rpcUrl: string,
  signer: SignerAdapter,
  operation: xdr.Operation,
): Promise<{ txHash: string; ledger: number; returnValue: unknown; rawReturnValue?: xdr.ScVal }> {
  const server = createRpcServer(rpcUrl);
  const account = await server.getAccount(signer.publicKey);
  const built = new TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(built);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(sim.error);
  }

  const assembled = rpc.assembleTransaction(built, sim).build();
  const signedXdr = await signer.signXdr(assembled.toXDR());
  const signedTx = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);

  const sent = await server.sendTransaction(signedTx);
  if (sent.status === 'ERROR') {
    throw new Error(`Transaction rejected by RPC: ${JSON.stringify(sent.errorResult ?? sent)}`);
  }

  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    const txStatus = await server.getTransaction(sent.hash);
    if (txStatus.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        txHash: sent.hash,
        ledger: txStatus.ledger,
        returnValue: txStatus.returnValue ? scValToNative(txStatus.returnValue) : null,
        rawReturnValue: txStatus.returnValue,
      };
    }
    if (txStatus.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${sent.hash} failed on ledger ${txStatus.ledger}`);
    }
  }
  throw new Error(`Timed out waiting for tx ${sent.hash}`);
}

export async function deploySandboxFleet(
  config: DeploymentConfig,
  signer: SignerAdapter,
): Promise<{ managerId: string; deployTxHash: string; bootstrapTxHash: string; ledger: number }> {
  const salt = new Uint8Array(32);
  crypto.getRandomValues(salt);

  const constructorArgs = [
    new Address(signer.publicKey).toScVal(),
    new Address(signer.publicKey).toScVal(),
    new Address(config.xlmSacId).toScVal(),
    xdr.ScVal.scvBytes(hexToBytes(config.wasms.vaultV1)),
    nativeToScVal(500, { type: 'u32' }),
  ];

  const deployOp = Operation.createCustomContract({
    address: new Address(signer.publicKey),
    wasmHash: hexToBytes(config.wasms.manager),
    salt,
    constructorArgs,
  });

  const deployRes = await submitSignedOperation(config.rpcUrl, signer, deployOp);
  const managerId =
    typeof deployRes.returnValue === 'string'
      ? deployRes.returnValue
      : Address.fromScVal(deployRes.rawReturnValue!).toString();

  const manager = new Contract(managerId);
  const bootOp = manager.call(
    'bootstrap_fleet',
    nativeToScVal(2, { type: 'u32' }),
    nativeToScVal(100_000_000n, { type: 'i128' }),
    nativeToScVal(50_000_000n, { type: 'i128' }),
  );
  const bootRes = await submitSignedOperation(config.rpcUrl, signer, bootOp);

  return {
    managerId,
    deployTxHash: deployRes.txHash,
    bootstrapTxHash: bootRes.txHash,
    ledger: bootRes.ledger,
  };
}

export async function stageCanaryTx(
  rpcUrl: string,
  signer: SignerAdapter,
  managerId: string,
  wasmHash: string,
) {
  const manager = new Contract(managerId);
  return submitSignedOperation(
    rpcUrl,
    signer,
    manager.call('stage_canary', xdr.ScVal.scvBytes(hexToBytes(wasmHash))),
  );
}

export async function probeCanaryTx(
  rpcUrl: string,
  signer: SignerAdapter,
  managerId: string,
): Promise<{ txHash: string; ledger: number; report: ProbeReport }> {
  const manager = new Contract(managerId);
  const res = await submitSignedOperation(rpcUrl, signer, manager.call('probe_canary'));
  return {
    txHash: res.txHash,
    ledger: res.ledger,
    report: normalizeProbeReport(res.returnValue as Record<string, unknown>)!,
  };
}

export async function promoteProdTx(
  rpcUrl: string,
  signer: SignerAdapter,
  managerId: string,
  wasmHash: string,
) {
  const manager = new Contract(managerId);
  return submitSignedOperation(
    rpcUrl,
    signer,
    manager.call('promote_prod', xdr.ScVal.scvBytes(hexToBytes(wasmHash))),
  );
}

export async function rollbackProdTx(
  rpcUrl: string,
  signer: SignerAdapter,
  managerId: string,
) {
  const manager = new Contract(managerId);
  return submitSignedOperation(
    rpcUrl,
    signer,
    manager.call('rollback_prod', new Address(signer.publicKey).toScVal()),
  );
}
