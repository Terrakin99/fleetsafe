#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::Address as _,
    token::{Client as TokenClient, StellarAssetClient},
    Env,
};

const VAULT_V1_WASM: &[u8] = include_bytes!("../testdata/vault_v1.wasm");
const VAULT_V2_GOOD_WASM: &[u8] = include_bytes!("../testdata/vault_v2_good.wasm");
const VAULT_V2_BAD_WASM: &[u8] = include_bytes!("../testdata/vault_v2_bad.wasm");

struct TestRig<'a> {
    env: Env,
    admin: Address,
    guardian: Address,
    xlm_id: Address,
    manager_id: Address,
    v1_hash: BytesN<32>,
    v2_good_hash: BytesN<32>,
    v2_bad_hash: BytesN<32>,
    _phantom: core::marker::PhantomData<&'a ()>,
}

fn setup_rig<'a>() -> TestRig<'a> {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let guardian = Address::generate(&env);
    let sac_admin = Address::generate(&env);

    let xlm_contract = env.register_stellar_asset_contract_v2(sac_admin);
    let xlm_id = xlm_contract.address();
    let xlm_sac = StellarAssetClient::new(&env, &xlm_id);
    xlm_sac.mint(&admin, &1_000_000_000_i128); // 100 XLM

    let v1_hash = env.deployer().upload_contract_wasm(VAULT_V1_WASM);
    let v2_good_hash = env.deployer().upload_contract_wasm(VAULT_V2_GOOD_WASM);
    let v2_bad_hash = env.deployer().upload_contract_wasm(VAULT_V2_BAD_WASM);

    let manager_id = env.register(
        FleetSafeManager,
        (
            admin.clone(),
            guardian.clone(),
            xlm_id.clone(),
            v1_hash.clone(),
            500_u32,
        ),
    );

    TestRig {
        env,
        admin,
        guardian,
        xlm_id,
        manager_id,
        v1_hash,
        v2_good_hash,
        v2_bad_hash,
        _phantom: core::marker::PhantomData,
    }
}

#[test]
fn end_to_end_canary_block_atomic_promote_and_guardian_rollback() {
    let rig = setup_rig();
    let client = FleetSafeManagerClient::new(&rig.env, &rig.manager_id);
    let xlm = TokenClient::new(&rig.env, &rig.xlm_id);

    // 1. Bootstrap 1 Canary Vault + 2 Prod Vaults, each seeded with 10 XLM + 5 XLM probe reserve
    let deployed = client.bootstrap_fleet(&2_u32, &100_000_000_i128, &50_000_000_i128);
    assert_eq!(deployed.len(), 3);

    let status_v1 = client.fleet_status();
    assert!(status_v1.bootstrapped);
    assert_eq!(status_v1.prod_version, 1);
    assert_eq!(status_v1.vaults.len(), 3);
    for v in status_v1.vaults.iter() {
        assert_eq!(v.version, 1);
        assert_eq!(v.fee_bps, 50);
        assert_eq!(v.total_deposited, 100_000_000);
        assert_eq!(v.sac_balance, 100_000_000);
    }

    // 2. Stage buggy v2 WASM on `canary` ONLY and verify `prod` stays at v1
    client.stage_canary(&rig.v2_bad_hash);
    let status_staged_bad = client.fleet_status();
    assert_eq!(status_staged_bad.canary_wasm, rig.v2_bad_hash);
    assert_eq!(status_staged_bad.prod_wasm, rig.v1_hash);
    assert_eq!(status_staged_bad.vaults.get(0).unwrap().version, 2); // canary running v2_bad
    assert_eq!(status_staged_bad.vaults.get(1).unwrap().version, 1); // prod #1 untouched
    assert_eq!(status_staged_bad.vaults.get(2).unwrap().version, 1); // prod #2 untouched

    // 3. Probe buggy v2: caught on-chain by XLM conservation check (-100,000 stroops leaked)
    let bad_report = client.probe_canary();
    assert!(!bad_report.passed);
    assert_eq!(bad_report.failure_code, FAIL_XLM_CONSERVATION);
    assert_eq!(bad_report.xlm_delta, -100_000);
    assert_eq!(bad_report.observed_fee_bps, 1500);

    // Canary was automatically quarantined back to v1!
    let status_after_reject = client.fleet_status();
    assert_eq!(status_after_reject.canary_wasm, rig.v1_hash);
    assert!(!status_after_reject.has_verified_receipt);

    // Attempting to force-promote rejected v2-bad MUST revert on-chain with CanaryNotVerified
    let force_res = client.try_promote_prod(&rig.v2_bad_hash);
    assert_eq!(force_res, Err(Ok(ManagerError::CanaryNotVerified)));

    // 4. Stage valid v2-good on `canary` and probe: all 4 invariants pass to the exact stroop!
    client.stage_canary(&rig.v2_good_hash);
    let manager_xlm_before = xlm.balance(&rig.manager_id);
    let good_report = client.probe_canary();
    let manager_xlm_after = xlm.balance(&rig.manager_id);

    assert!(good_report.passed);
    assert_eq!(good_report.failure_code, FAIL_NONE);
    assert_eq!(good_report.observed_version, 2);
    assert_eq!(good_report.observed_fee_bps, 25);
    assert_eq!(good_report.xlm_delta, 0);
    assert_eq!(manager_xlm_before, manager_xlm_after);

    let status_ready = client.fleet_status();
    assert!(status_ready.has_verified_receipt);
    assert_eq!(status_ready.verified_wasm, rig.v2_good_hash);

    // 5. Promote v2-good to `prod` in ONE atomic CAP-85 transaction -> BOTH prod vaults flip to v2!
    let new_ver = client.promote_prod(&rig.v2_good_hash);
    assert_eq!(new_ver, 2);

    let status_v2 = client.fleet_status();
    assert_eq!(status_v2.prod_wasm, rig.v2_good_hash);
    assert_eq!(status_v2.prev_prod_wasm, rig.v1_hash);
    assert_eq!(status_v2.prod_version, 2);
    assert!(!status_v2.has_verified_receipt);
    for v in status_v2.vaults.iter() {
        assert_eq!(v.version, 2);
        assert_eq!(v.fee_bps, 25);
        assert_eq!(v.total_deposited, 100_000_000);
        assert_eq!(v.release_tag, symbol_short!("v2_safe"));
    }

    // 6. Guardian triggers instant 1-tx emergency rollback -> ALL vaults snap back to v1!
    let rolled_wasm = client.rollback_prod(&rig.guardian);
    assert_eq!(rolled_wasm, rig.v1_hash);

    let status_rolled = client.fleet_status();
    assert_eq!(status_rolled.admin, rig.admin);
    assert_eq!(status_rolled.prod_wasm, rig.v1_hash);
    assert_eq!(status_rolled.canary_wasm, rig.v1_hash);
    assert_eq!(status_rolled.prod_version, 1);
    for v in status_rolled.vaults.iter() {
        assert_eq!(v.version, 1);
        assert_eq!(v.fee_bps, 50);
        assert_eq!(v.total_deposited, 100_000_000);
        assert_eq!(v.release_tag, symbol_short!("v1_base"));
    }
}

#[test]
fn promote_without_canary_pass_reverts() {
    let rig = setup_rig();
    let client = FleetSafeManagerClient::new(&rig.env, &rig.manager_id);
    client.bootstrap_fleet(&2_u32, &50_000_000_i128, &20_000_000_i128);

    // Try promoting v2-good directly without staging/probing
    assert_eq!(
        client.try_promote_prod(&rig.v2_good_hash),
        Err(Ok(ManagerError::CanaryNotVerified))
    );

    // Stage without probing -> still blocked
    client.stage_canary(&rig.v2_good_hash);
    assert_eq!(
        client.try_promote_prod(&rig.v2_good_hash),
        Err(Ok(ManagerError::CanaryNotVerified))
    );
}

#[test]
#[should_panic(expected = "unauthorized rollback caller")]
fn stranger_cannot_trigger_guardian_rollback() {
    let rig = setup_rig();
    let client = FleetSafeManagerClient::new(&rig.env, &rig.manager_id);
    client.bootstrap_fleet(&1_u32, &50_000_000_i128, &20_000_000_i128);
    client.stage_canary(&rig.v2_good_hash);
    assert!(client.probe_canary().passed);
    client.promote_prod(&rig.v2_good_hash);

    let stranger = Address::generate(&rig.env);
    client.rollback_prod(&stranger);
}

#[test]
fn rollback_before_any_upgrade_returns_error() {
    let rig = setup_rig();
    let client = FleetSafeManagerClient::new(&rig.env, &rig.manager_id);
    client.bootstrap_fleet(&1_u32, &50_000_000_i128, &20_000_000_i128);

    assert_eq!(
        client.try_rollback_prod(&rig.guardian),
        Err(Ok(ManagerError::NoPreviousVersion))
    );
}

#[test]
fn staging_current_prod_wasm_returns_same_as_prod_error() {
    let rig = setup_rig();
    let client = FleetSafeManagerClient::new(&rig.env, &rig.manager_id);
    client.bootstrap_fleet(&1_u32, &50_000_000_i128, &20_000_000_i128);

    assert_eq!(
        client.try_stage_canary(&rig.v1_hash),
        Err(Ok(ManagerError::SameAsProd))
    );
}

#[test]
fn double_bootstrap_reverts() {
    let rig = setup_rig();
    let client = FleetSafeManagerClient::new(&rig.env, &rig.manager_id);
    client.bootstrap_fleet(&1_u32, &50_000_000_i128, &20_000_000_i128);

    assert_eq!(
        client.try_bootstrap_fleet(&1_u32, &50_000_000_i128, &20_000_000_i128),
        Err(Ok(ManagerError::AlreadyBootstrapped))
    );
}
