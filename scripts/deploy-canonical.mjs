#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Address, Contract, Keypair, Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  EXPLORER_CONTRACT_BASE,
  EXPLORER_TX_BASE,
  TESTNET_RPC_URL,
  XLM_SAC_TESTNET,
  createServer,
  deployManager,
  fundWithFriendbot,
  hexToBytes,
  normalizeFleetStatus,
  normalizeProbeReport,
  readContract,
  shortHash,
  submitOperation,
  uploadWasm,
} from './lib/testnet.mjs';

const root = resolve(import.meta.dirname, '..');
const wasmDir = join(root, 'target', 'wasm32v1-none', 'release');

async function main() {
  const server = createServer();
  const admin = Keypair.random();
  const guardian = Keypair.random();

  console.log('1. Funding disposable canonical Testnet admin & guardian via Friendbot...');
  await fundWithFriendbot(admin.publicKey());
  await fundWithFriendbot(guardian.publicKey());
  console.log(`   Admin:    ${admin.publicKey()}`);
  console.log(`   Guardian: ${guardian.publicKey()}`);

  console.log('\n2. Uploading 4 optimized Soroban v30 WASMs to Stellar Testnet...');
  const managerUpload = await uploadWasm(server, admin, readFileSync(join(wasmDir, 'fleetsafe_manager.wasm')));
  const v1Upload = await uploadWasm(server, admin, readFileSync(join(wasmDir, 'vault_v1.wasm')));
  const v2GoodUpload = await uploadWasm(server, admin, readFileSync(join(wasmDir, 'vault_v2_good.wasm')));
  const v2BadUpload = await uploadWasm(server, admin, readFileSync(join(wasmDir, 'vault_v2_bad.wasm')));

  console.log(`   fleetsafe_manager: ${managerUpload.wasmHash}`);
  console.log(`   vault_v1:          ${v1Upload.wasmHash}`);
  console.log(`   vault_v2_good:     ${v2GoodUpload.wasmHash}`);
  console.log(`   vault_v2_bad:      ${v2BadUpload.wasmHash}`);

  console.log('\n3. Deploying canonical FleetSafeManager...');
  const deployed = await deployManager(server, admin, {
    managerWasmHash: managerUpload.wasmHash,
    guardianPubKey: guardian.publicKey(),
    v1WasmHash: v1Upload.wasmHash,
    maxFeeBps: 500,
  });
  const manager = new Contract(deployed.managerId);
  console.log(`   Manager Contract: ${deployed.managerId}`);
  console.log(`   Deploy Tx:        ${EXPLORER_TX_BASE}${deployed.txHash}`);

  const proofTxs = [
    {
      step: 'deploy',
      label: 'Deploy FleetSafeManager (CAP-85 canary + prod refs -> v1)',
      txHash: deployed.txHash,
      ledger: deployed.ledger,
      outcome: 'info',
      detail: `Manager ${deployed.managerId} initialized with max_fee_bps=500`,
    },
  ];

  console.log('\n4. Bootstrapping 3-vault XLM SAC fleet (1 Canary + 2 Prod vaults)...');
  const boot = await submitOperation(
    server,
    admin,
    manager.call(
      'bootstrap_fleet',
      nativeToScVal(2, { type: 'u32' }),
      nativeToScVal(100_000_000n, { type: 'i128' }), // 10 XLM per vault
      nativeToScVal(50_000_000n, { type: 'i128' }),  // 5 XLM probe reserve
    ),
  );
  proofTxs.push({
    step: 'bootstrap',
    label: 'Bootstrap 3-vault XLM SAC fleet (1 Canary + 2 Prod)',
    txHash: boot.txHash,
    ledger: boot.ledger,
    outcome: 'passed',
    detail: 'Deployed 3 CAP-85 ExternalRef vaults seeded with 10 XLM each + 5 XLM probe reserve',
  });
  console.log(`   Bootstrap Tx: ${EXPLORER_TX_BASE}${boot.txHash}`);

  console.log('\n5. Staging buggy v2 WASM on CAP-85 canary ref only...');
  const stageBad = await submitOperation(
    server,
    admin,
    manager.call('stage_canary', xdr.ScVal.scvBytes(hexToBytes(v2BadUpload.wasmHash))),
  );
  proofTxs.push({
    step: 'stage_bad',
    label: 'Stage buggy v2 WASM on canary ref (prod stays v1)',
    txHash: stageBad.txHash,
    ledger: stageBad.ledger,
    outcome: 'info',
    detail: `Canary ref switched to ${shortHash(v2BadUpload.wasmHash)}; prod fleet untouched`,
  });

  console.log('6. Running on-chain canary invariant probe against buggy v2...');
  const probeBad = await submitOperation(server, admin, manager.call('probe_canary'));
  const badReport = normalizeProbeReport(probeBad.returnValue);
  if (badReport.passed) {
    throw new Error('Expected buggy v2 probe to FAIL on-chain, but it passed!');
  }
  proofTxs.push({
    step: 'probe_bad',
    label: 'On-chain canary probe REJECTS buggy v2 & quarantines canary',
    txHash: probeBad.txHash,
    ledger: probeBad.ledger,
    outcome: 'blocked',
    detail: `Caught code=${badReport.failureCode}, xlm_delta=${badReport.xlmDelta} stroops, fee=${badReport.observedFeeBps} bps; canary auto-reset to v1`,
  });
  console.log(`   Buggy v2 Blocked Tx: ${EXPLORER_TX_BASE}${probeBad.txHash}`);

  console.log('7. Confirming force-promote of rejected v2-bad reverts on-chain...');
  let blockedPromote = false;
  try {
    await submitOperation(
      server,
      admin,
      manager.call('promote_prod', xdr.ScVal.scvBytes(hexToBytes(v2BadUpload.wasmHash))),
    );
  } catch (err) {
    blockedPromote = true;
    console.log(`   Confirmed on-chain block: ${String(err.message).slice(0, 120)}`);
  }
  if (!blockedPromote) {
    throw new Error('Expected promote_prod(v2-bad) to revert, but it succeeded!');
  }

  console.log('\n8. Staging valid v2-good WASM on canary ref...');
  const stageGood = await submitOperation(
    server,
    admin,
    manager.call('stage_canary', xdr.ScVal.scvBytes(hexToBytes(v2GoodUpload.wasmHash))),
  );
  proofTxs.push({
    step: 'stage_good',
    label: 'Stage valid v2-good WASM on canary ref',
    txHash: stageGood.txHash,
    ledger: stageGood.ledger,
    outcome: 'info',
    detail: `Canary ref switched to ${shortHash(v2GoodUpload.wasmHash)} (25 bps institutional fee)`,
  });

  console.log('9. Running on-chain canary probe against valid v2-good...');
  const probeGood = await submitOperation(server, admin, manager.call('probe_canary'));
  const goodReport = normalizeProbeReport(probeGood.returnValue);
  if (!goodReport.passed || goodReport.xlmDelta !== 0n) {
    throw new Error(`Expected valid v2 probe to pass with 0 XLM drift, got ${JSON.stringify(goodReport)}`);
  }
  proofTxs.push({
    step: 'probe_good',
    label: 'On-chain canary probe PASSES all 4 invariants (0 stroop drift)',
    txHash: probeGood.txHash,
    ledger: probeGood.ledger,
    outcome: 'passed',
    detail: `v${goodReport.observedVersion}, schema=${goodReport.observedSchema}, fee=${goodReport.observedFeeBps} bps, xlm_delta=0; VerifiedReceipt recorded`,
  });
  console.log(`   Valid v2 Passed Tx: ${EXPLORER_TX_BASE}${probeGood.txHash}`);

  console.log('\n10. Executing 1-tx CAP-85 atomic promotion across all Prod Vaults...');
  const promote = await submitOperation(
    server,
    admin,
    manager.call('promote_prod', xdr.ScVal.scvBytes(hexToBytes(v2GoodUpload.wasmHash))),
  );
  proofTxs.push({
    step: 'promote',
    label: '1-tx CAP-85 atomic promotion flips all Prod Vaults v1 -> v2',
    txHash: promote.txHash,
    ledger: promote.ledger,
    outcome: 'passed',
    detail: 'Single prod executable_ref write upgraded both Prod Vaults atomically to v2_safe (25 bps)',
  });
  console.log(`   Atomic Promote Tx: ${EXPLORER_TX_BASE}${promote.txHash}`);

  console.log('\n11. Executing 1-tx Guardian emergency rollback v2 -> v1...');
  const rollback = await submitOperation(
    server,
    guardian,
    manager.call('rollback_prod', new Address(guardian.publicKey()).toScVal()),
  );
  proofTxs.push({
    step: 'rollback',
    label: '1-tx Guardian emergency rollback snaps entire fleet v2 -> v1',
    txHash: rollback.txHash,
    ledger: rollback.ledger,
    outcome: 'passed',
    detail: 'Independent guardian key restored both prod and canary CAP-85 refs to v1_base in 1 tx',
  });
  console.log(`   Guardian Rollback Tx: ${EXPLORER_TX_BASE}${rollback.txHash}`);

  // Re-stage, probe, and promote v2-good once more so the canonical showcase rests cleanly at live v2_safe
  // with an instant-rollback target (`prev_prod_wasm = v1`) and full history!
  console.log('\n12. Restoring canonical showcase to verified v2_safe state...');
  await submitOperation(
    server,
    admin,
    manager.call('stage_canary', xdr.ScVal.scvBytes(hexToBytes(v2GoodUpload.wasmHash))),
  );
  await submitOperation(server, admin, manager.call('probe_canary'));
  const finalPromote = await submitOperation(
    server,
    admin,
    manager.call('promote_prod', xdr.ScVal.scvBytes(hexToBytes(v2GoodUpload.wasmHash))),
  );
  proofTxs.push({
    step: 'repromote',
    label: 'Re-promote verified v2-good after rollback drill',
    txHash: finalPromote.txHash,
    ledger: finalPromote.ledger,
    outcome: 'passed',
    detail: 'Canonical showcase fleet currently live at v2_safe (25 bps) with v1 rollback ready',
  });

  const liveStatus = normalizeFleetStatus(await readContract(server, deployed.managerId, 'fleet_status'));
  console.log(`\nLive Canonical Fleet Status: prod_version=v${liveStatus.prodVersion}, vaults=${liveStatus.vaults.length}`);

  const deployment = {
    network: 'testnet',
    rpcUrl: TESTNET_RPC_URL,
    networkPassphrase: Networks.TESTNET,
    explorerTxBase: EXPLORER_TX_BASE,
    explorerContractBase: EXPLORER_CONTRACT_BASE,
    xlmSacId: XLM_SAC_TESTNET,
    wasms: {
      manager: managerUpload.wasmHash,
      vaultV1: v1Upload.wasmHash,
      vaultV2Good: v2GoodUpload.wasmHash,
      vaultV2Bad: v2BadUpload.wasmHash,
    },
    canonical: {
      managerId: deployed.managerId,
      admin: admin.publicKey(),
      guardian: guardian.publicKey(),
      deployedAt: new Date().toISOString(),
      proofTxs,
    },
  };

  mkdirSync(join(root, 'deployments'), { recursive: true });
  mkdirSync(join(root, 'web', 'src', 'config'), { recursive: true });
  const json = JSON.stringify(deployment, null, 2) + '\n';
  writeFileSync(join(root, 'deployments', 'testnet.json'), json);
  writeFileSync(join(root, 'web', 'src', 'config', 'testnet.json'), json);

  console.log('\nSaved canonical deployment to deployments/testnet.json and web/src/config/testnet.json.');
  console.log(`Explorer: ${EXPLORER_CONTRACT_BASE}${deployed.managerId}`);
}

main().catch((err) => {
  console.error('\nDeploy failed:', err);
  process.exit(1);
});
