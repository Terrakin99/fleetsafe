import { createHash, randomBytes } from 'node:crypto';
import {
  Address,
  Asset,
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

export const TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
export const EXPLORER_CONTRACT_BASE = 'https://stellar.expert/explorer/testnet/contract/';
export const XLM_SAC_TESTNET = Asset.native().contractId(Networks.TESTNET);

export function createServer() {
  return new rpc.Server(TESTNET_RPC_URL);
}

export function hexToBytes(hex) {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

export function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function shortHash(hex, n = 10) {
  if (!hex || hex.length <= n * 2 + 2) return hex;
  return `${hex.slice(0, n)}...${hex.slice(-6)}`;
}

export async function fundWithFriendbot(publicKey, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
      if (res.ok) return;
      const body = await res.text();
      if (body.includes('createAccountAlreadyExist')) return;
      lastErr = new Error(`Friendbot HTTP ${res.status}: ${body.slice(0, 180)}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw lastErr;
}

export async function submitOperation(server, signerKeypair, operation, opts = {}) {
  const account = await server.getAccount(signerKeypair.publicKey());
  const built = new TransactionBuilder(account, {
    fee: '1000000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(built);
  if (rpc.Api.isSimulationError(sim)) {
    const err = new Error(`Simulation failed: ${sim.error}`);
    err.simulationError = sim.error;
    throw err;
  }

  const prepared = rpc.assembleTransaction(built, sim).build();
  prepared.sign(signerKeypair);

  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sent.errorResult ?? sent)}`);
  }

  const txHash = sent.hash;
  for (let attempt = 0; attempt < 45; attempt++) {
    await new Promise((r) => setTimeout(r, 1200));
    const status = await server.getTransaction(txHash);
    if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      let decoded = null;
      if (status.returnValue) {
        decoded = scValToNative(status.returnValue);
      }
      return {
        txHash,
        ledger: status.ledger,
        returnValue: decoded,
        rawReturnValue: status.returnValue,
      };
    }
    if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${txHash} FAILED on ledger ${status.ledger}`);
    }
  }
  throw new Error(`Timed out waiting for transaction ${txHash}`);
}

export async function uploadWasm(server, signerKeypair, wasmBytes) {
  const expectedHash = sha256Hex(wasmBytes);
  const op = Operation.uploadContractWasm({ wasm: wasmBytes });
  const res = await submitOperation(server, signerKeypair, op);
  const returnedHash = res.returnValue ? bytesToHex(res.returnValue) : expectedHash;
  return { wasmHash: returnedHash, txHash: res.txHash, ledger: res.ledger };
}

export async function deployManager(
  server,
  adminKeypair,
  { managerWasmHash, guardianPubKey, v1WasmHash, maxFeeBps = 500 },
) {
  const salt = randomBytes(32);
  const constructorArgs = [
    new Address(adminKeypair.publicKey()).toScVal(),
    new Address(guardianPubKey).toScVal(),
    new Address(XLM_SAC_TESTNET).toScVal(),
    xdr.ScVal.scvBytes(hexToBytes(v1WasmHash)),
    nativeToScVal(maxFeeBps, { type: 'u32' }),
  ];

  const op = Operation.createCustomContract({
    address: new Address(adminKeypair.publicKey()),
    wasmHash: hexToBytes(managerWasmHash),
    salt,
    constructorArgs,
  });

  const res = await submitOperation(server, adminKeypair, op);
  const managerId = typeof res.returnValue === 'string'
    ? res.returnValue
    : Address.fromScVal(res.rawReturnValue).toString();
  return { managerId, txHash: res.txHash, ledger: res.ledger };
}

export async function readContract(server, contractId, method, args = []) {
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
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Read simulation ${method} failed: ${sim.error}`);
  }
  if (!sim.result?.retval) return null;
  return scValToNative(sim.result.retval);
}

export function normalizeFleetStatus(raw) {
  return {
    admin: String(raw.admin),
    guardian: String(raw.guardian),
    asset: String(raw.asset),
    maxFeeBps: Number(raw.max_fee_bps),
    bootstrapped: Boolean(raw.bootstrapped),
    canaryWasm: bytesToHex(raw.canary_wasm),
    prodWasm: bytesToHex(raw.prod_wasm),
    prevProdWasm: bytesToHex(raw.prev_prod_wasm),
    prodVersion: Number(raw.prod_version),
    hasVerifiedReceipt: Boolean(raw.has_verified_receipt),
    verifiedWasm: bytesToHex(raw.verified_wasm),
    vaults: (raw.vaults || []).map((v) => ({
      address: String(v.address),
      role: String(v.role),
      version: Number(v.version),
      feeBps: Number(v.fee_bps),
      totalDeposited: BigInt(v.total_deposited),
      sacBalance: BigInt(v.sac_balance),
      releaseTag: String(v.release_tag),
    })),
    history: (raw.history || []).map((h) => ({
      action: String(h.action),
      wasmHash: bytesToHex(h.wasm_hash),
      version: Number(h.version),
      ledger: Number(h.ledger),
    })),
  };
}

export function normalizeProbeReport(raw) {
  if (!raw) return null;
  return {
    wasmHash: bytesToHex(raw.wasm_hash),
    passed: Boolean(raw.passed),
    failureCode: Number(raw.failure_code),
    observedVersion: Number(raw.observed_version),
    observedSchema: Number(raw.observed_schema),
    observedFeeBps: Number(raw.observed_fee_bps),
    baselineTotal: BigInt(raw.baseline_total),
    postTotal: BigInt(raw.post_total),
    xlmDelta: BigInt(raw.xlm_delta),
    ledger: Number(raw.ledger),
  };
}
