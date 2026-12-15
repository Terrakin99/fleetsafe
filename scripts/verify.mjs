#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Address, Contract, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  EXPLORER_CONTRACT_BASE,
  EXPLORER_TX_BASE,
  createServer,
  deployManager,
  fundWithFriendbot,
  hexToBytes,
  normalizeFleetStatus,
  normalizeProbeReport,
  readContract,
  shortHash,
  submitOperation,
} from './lib/testnet.mjs';

const root = resolve(import.meta.dirname, '..');
const canonicalOnly = process.argv.includes('--canonical-only');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function main() {
  const deployment = JSON.parse(readFileSync(join(root, 'deployments', 'testnet.json'), 'utf8'));
  const server = createServer();

  console.log('=== FleetSafe Cross-Platform Stellar Testnet Verifier ===\n');

  // PART A: Verify pre-deployed canonical Testnet fleet matches deployments/testnet.json
  console.log('[Part A] Verifying canonical Testnet showcase fleet...');
  const rawCanonical = await readContract(server, deployment.canonical.managerId, 'fleet_status');
  const canonical = normalizeFleetStatus(rawCanonical);

  assert(canonical.bootstrapped === true, 'Canonical fleet must be bootstrapped');
  assert(canonical.vaults.length === 3, `Expected 3 vaults, got ${canonical.vaults.length}`);
  assert(canonical.prodWasm === deployment.wasms.vaultV2Good, 'Canonical prod WASM should be vault_v2_good');
  assert(canonical.prevProdWasm === deployment.wasms.vaultV1, 'Canonical rollback target should be vault_v1');
  assert(canonical.prodVersion === 2, `Expected canonical prodVersion=2, got ${canonical.prodVersion}`);
  for (const v of canonical.vaults) {
    assert(v.version === 2, `Vault ${v.address} expected v2, got v${v.version}`);
    assert(v.feeBps === 25, `Vault ${v.address} expected 25 bps, got ${v.feeBps}`);
    assert(v.sacBalance >= v.totalDeposited, `Vault ${v.address} SAC balance < totalDeposited`);
  }

  const vaultBalances = canonical.vaults
    .map((v) => `${v.role}=${(Number(v.sacBalance) / 1e7).toFixed(2).replace(/\.00$/, '')} XLM`)
    .join(', ');
  console.log(`  PASS  Canonical Manager: ${deployment.canonical.managerId}`);
  console.log(`        Explorer: ${EXPLORER_CONTRACT_BASE}${deployment.canonical.managerId}`);
  console.log(`        Vaults:   ${canonical.vaults.length} live vaults (v${canonical.prodVersion}, 25 bps; SAC: ${vaultBalances})`);
  console.log(`        History:  ${canonical.history.length} on-chain lifecycle events recorded\n`);

  if (canonicalOnly) {
    console.log('VERIFY OK (canonical check only).');
    return;
  }

  // PART B: Live ephemeral end-to-end Testnet proof (deploy -> block buggy v2 -> verify good v2 -> 1-tx flip -> 1-tx rollback)
  console.log('[Part B] Running fresh live end-to-end CAP-85 proof on Stellar Testnet...');
  const admin = Keypair.random();
  const guardian = Keypair.random();
  await fundWithFriendbot(admin.publicKey());
  await fundWithFriendbot(guardian.publicKey());

  const deployed = await deployManager(server, admin, {
    managerWasmHash: deployment.wasms.manager,
    guardianPubKey: guardian.publicKey(),
    v1WasmHash: deployment.wasms.vaultV1,
    maxFeeBps: 500,
  });
  const manager = new Contract(deployed.managerId);
  console.log(`  1/6  Deployed fresh Manager: ${deployed.managerId}`);
  console.log(`       Tx: ${EXPLORER_TX_BASE}${deployed.txHash}`);

  const boot = await submitOperation(
    server,
    admin,
    manager.call(
      'bootstrap_fleet',
      nativeToScVal(2, { type: 'u32' }),
      nativeToScVal(100_000_000n, { type: 'i128' }),
      nativeToScVal(50_000_000n, { type: 'i128' }),
    ),
  );
  const stV1 = normalizeFleetStatus(await readContract(server, deployed.managerId, 'fleet_status'));
  assert(stV1.vaults.length === 3 && stV1.vaults.every((v) => v.version === 1), 'All 3 vaults must start on v1');
  console.log(`  2/6  Bootstrapped 1 Canary + 2 Prod XLM SAC vaults (all v1, 50 bps)`);
  console.log(`       Tx: ${EXPLORER_TX_BASE}${boot.txHash}`);

  // Stage & probe buggy v2
  await submitOperation(
    server,
    admin,
    manager.call('stage_canary', xdr.ScVal.scvBytes(hexToBytes(deployment.wasms.vaultV2Bad))),
  );
  const probeBad = await submitOperation(server, admin, manager.call('probe_canary'));
  const badReport = normalizeProbeReport(probeBad.returnValue);
  assert(badReport.passed === false, 'Buggy v2 MUST fail canary probe');
  assert(badReport.failureCode === 110, `Expected FAIL_XLM_CONSERVATION (110), got ${badReport.failureCode}`);
  assert(badReport.xlmDelta === -100_000n, `Expected -100000 stroop leak, got ${badReport.xlmDelta}`);

  // Confirm force-promote of buggy v2 reverts on-chain
  let promoteBlocked = false;
  try {
    await submitOperation(
      server,
      admin,
      manager.call('promote_prod', xdr.ScVal.scvBytes(hexToBytes(deployment.wasms.vaultV2Bad))),
    );
  } catch {
    promoteBlocked = true;
  }
  assert(promoteBlocked, 'promote_prod(v2-bad) MUST revert on-chain');
  console.log(`  3/6  Buggy v2 CAUGHT & BLOCKED on-chain (code=110, delta=-100000 stroops; force-promote reverted)`);
  console.log(`       Tx: ${EXPLORER_TX_BASE}${probeBad.txHash}`);

  // Stage & probe valid v2-good
  await submitOperation(
    server,
    admin,
    manager.call('stage_canary', xdr.ScVal.scvBytes(hexToBytes(deployment.wasms.vaultV2Good))),
  );
  const probeGood = await submitOperation(server, admin, manager.call('probe_canary'));
  const goodReport = normalizeProbeReport(probeGood.returnValue);
  assert(goodReport.passed === true, 'Valid v2-good MUST pass canary probe');
  assert(goodReport.xlmDelta === 0n, 'Valid v2-good MUST conserve exact stroops');
  assert(goodReport.observedFeeBps === 25, 'Valid v2-good fee should be 25 bps');
  console.log(`  4/6  Valid v2-good PASSED all 4 on-chain invariants (0 stroop drift, 25 bps)`);
  console.log(`       Tx: ${EXPLORER_TX_BASE}${probeGood.txHash}`);

  // 1-tx atomic promotion across BOTH prod vaults
  const promote = await submitOperation(
    server,
    admin,
    manager.call('promote_prod', xdr.ScVal.scvBytes(hexToBytes(deployment.wasms.vaultV2Good))),
  );
  const stV2 = normalizeFleetStatus(await readContract(server, deployed.managerId, 'fleet_status'));
  assert(stV2.prodWasm === deployment.wasms.vaultV2Good, 'prod CAP-85 ref must point to v2-good');
  assert(
    stV2.vaults.every((v) => v.version === 2 && v.feeBps === 25 && v.releaseTag === 'v2_safe'),
    'Every vault in fleet must immediately run v2_safe after 1-tx CAP-85 flip',
  );
  console.log(`  5/6  1-tx CAP-85 atomic promotion upgraded ALL Prod Vaults v1 -> v2_safe (${shortHash(stV2.prodWasm)})`);
  console.log(`       Tx: ${EXPLORER_TX_BASE}${promote.txHash}`);

  // 1-tx guardian rollback across entire fleet
  const rollback = await submitOperation(
    server,
    guardian,
    manager.call('rollback_prod', new Address(guardian.publicKey()).toScVal()),
  );
  const stRolled = normalizeFleetStatus(await readContract(server, deployed.managerId, 'fleet_status'));
  assert(stRolled.prodWasm === deployment.wasms.vaultV1, 'prod CAP-85 ref must snap back to v1');
  assert(
    stRolled.vaults.every((v) => v.version === 1 && v.feeBps === 50 && v.releaseTag === 'v1_base'),
    'Every vault in fleet must immediately restore v1_base after 1-tx guardian rollback',
  );
  console.log(`  6/6  1-tx Guardian rollback snapped ALL vaults v2 -> v1_base (${shortHash(stRolled.prodWasm)})`);
  console.log(`       Tx: ${EXPLORER_TX_BASE}${rollback.txHash}`);

  console.log('\nVERIFY OK: All canonical and live CAP-85 Testnet assertions passed.');
}

main().catch((err) => {
  console.error('\nVERIFY FAILED:', err);
  process.exit(1);
});
