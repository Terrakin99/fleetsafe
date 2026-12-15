export interface VaultSnapshot {
  address: string;
  role: string;
  version: number;
  feeBps: number;
  totalDeposited: bigint;
  sacBalance: bigint;
  releaseTag: string;
}

export interface UpgradeEventRecord {
  action: string;
  wasmHash: string;
  version: number;
  ledger: number;
}

export interface ProbeReport {
  wasmHash: string;
  passed: boolean;
  failureCode: number;
  observedVersion: number;
  observedSchema: number;
  observedFeeBps: number;
  baselineTotal: bigint;
  postTotal: bigint;
  xlmDelta: bigint;
  ledger: number;
}

export interface FleetStatus {
  admin: string;
  guardian: string;
  asset: string;
  maxFeeBps: number;
  bootstrapped: boolean;
  canaryWasm: string;
  prodWasm: string;
  prevProdWasm: string;
  prodVersion: number;
  hasVerifiedReceipt: boolean;
  verifiedWasm: string;
  vaults: VaultSnapshot[];
  history: UpgradeEventRecord[];
}

export interface ProofTx {
  step: string;
  label: string;
  txHash: string;
  ledger?: number;
  outcome: 'passed' | 'blocked' | 'info';
  detail: string;
}

export interface DeploymentConfig {
  network: 'testnet';
  rpcUrl: string;
  networkPassphrase: string;
  explorerTxBase: string;
  explorerContractBase: string;
  xlmSacId: string;
  wasms: {
    manager: string;
    vaultV1: string;
    vaultV2Good: string;
    vaultV2Bad: string;
  };
  canonical: {
    managerId: string;
    admin: string;
    guardian: string;
    deployedAt: string;
    proofTxs: ProofTx[];
  };
}
