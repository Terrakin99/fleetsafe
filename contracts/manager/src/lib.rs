#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractimpl, contracttype, symbol_short, token, vec, Address, BytesN,
    ContractExecutable, ContractExecutableRef, Env, IntoVal, String, Symbol, Vec,
};

const CANARY_TAG: &str = "canary";
const PROD_TAG: &str = "prod";
const EXPECTED_SCHEMA_VERSION: u32 = 1;
const PROBE_AMOUNT_STROOPS: i128 = 1_000_000; // 0.1 XLM
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 500_000;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Guardian,
    Asset,
    MaxFeeBps,
    ProdWasm,
    PrevProdWasm,
    ProdVersion,
    StagedCanaryWasm,
    CanaryBaselineTotal,
    CanaryVault,
    ProdVaults,
    VerifiedReceipt,
    LastProbe,
    History,
    Bootstrapped,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifiedReceipt {
    pub wasm_hash: BytesN<32>,
    pub version: u32,
    pub fee_bps: u32,
    pub verified_ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProbeReport {
    pub wasm_hash: BytesN<32>,
    pub passed: bool,
    pub failure_code: u32,
    pub observed_version: u32,
    pub observed_schema: u32,
    pub observed_fee_bps: u32,
    pub baseline_total: i128,
    pub post_total: i128,
    pub xlm_delta: i128,
    pub ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeEventRecord {
    pub action: Symbol,
    pub wasm_hash: BytesN<32>,
    pub version: u32,
    pub ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSnapshot {
    pub address: Address,
    pub role: Symbol,
    pub version: u32,
    pub fee_bps: u32,
    pub total_deposited: i128,
    pub sac_balance: i128,
    pub release_tag: Symbol,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetStatus {
    pub admin: Address,
    pub guardian: Address,
    pub asset: Address,
    pub max_fee_bps: u32,
    pub bootstrapped: bool,
    pub canary_wasm: BytesN<32>,
    pub prod_wasm: BytesN<32>,
    pub prev_prod_wasm: BytesN<32>,
    pub prod_version: u32,
    pub has_verified_receipt: bool,
    pub verified_wasm: BytesN<32>,
    pub vaults: Vec<VaultSnapshot>,
    pub history: Vec<UpgradeEventRecord>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ManagerError {
    AlreadyBootstrapped = 1,
    NotBootstrapped = 2,
    InvalidProdCount = 3,
    InvalidSeedAmount = 4,
    NoCanaryStaged = 5,
    CanaryNotVerified = 6,
    NoPreviousVersion = 7,
    SameAsProd = 8,
}

// Failure codes stored inside ProbeReport when canary invariant fails (non-panicking rejection)
pub const FAIL_NONE: u32 = 0;
pub const FAIL_VERSION_CALL: u32 = 101;
pub const FAIL_VERSION_NOT_HIGHER: u32 = 102;
pub const FAIL_SCHEMA_MISMATCH: u32 = 103;
pub const FAIL_STATE_CONTINUITY: u32 = 104;
pub const FAIL_PAUSED: u32 = 105;
pub const FAIL_FEE_CAP_EXCEEDED: u32 = 106;
pub const FAIL_DEPOSIT_TRAPPED: u32 = 107;
pub const FAIL_DEPOSIT_ACCOUNTING: u32 = 108;
pub const FAIL_WITHDRAW_TRAPPED: u32 = 109;
pub const FAIL_XLM_CONSERVATION: u32 = 110;
pub const FAIL_POST_TOTAL_DRIFT: u32 = 111;

#[contract]
pub struct FleetSafeManager;

#[contractimpl]
impl FleetSafeManager {
    pub fn __constructor(
        env: Env,
        admin: Address,
        guardian: Address,
        asset: Address,
        v1_wasm_hash: BytesN<32>,
        max_fee_bps: u32,
    ) {
        let canary_tag = String::from_str(&env, CANARY_TAG);
        let prod_tag = String::from_str(&env, PROD_TAG);

        env.executable_refs().set(&canary_tag, &v1_wasm_hash);
        env.executable_refs().set(&prod_tag, &v1_wasm_hash);
        env.executable_refs()
            .extend_ttl(&canary_tag, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.executable_refs()
            .extend_ttl(&prod_tag, TTL_THRESHOLD, TTL_EXTEND_TO);

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::Asset, &asset);
        env.storage().instance().set(&DataKey::MaxFeeBps, &max_fee_bps);
        env.storage().instance().set(&DataKey::ProdWasm, &v1_wasm_hash);
        env.storage().instance().set(&DataKey::PrevProdWasm, &v1_wasm_hash);
        env.storage().instance().set(&DataKey::ProdVersion, &1_u32);
        env.storage().instance().set(&DataKey::Bootstrapped, &false);

        let history: Vec<UpgradeEventRecord> = Vec::new(&env);
        env.storage().persistent().set(&DataKey::History, &history);
    }

    /// Deploys 1 Canary Vault (pointing to CAP-85 `canary` ref) and `prod_count` Prod Vaults
    /// (pointing to CAP-85 `prod` ref), seeds each vault with real Testnet XLM via SAC,
    /// and funds the Manager's internal probe reserve.
    pub fn bootstrap_fleet(
        env: Env,
        prod_count: u32,
        seed_per_vault: i128,
        probe_reserve: i128,
    ) -> Result<Vec<Address>, ManagerError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        if env
            .storage()
            .instance()
            .get(&DataKey::Bootstrapped)
            .unwrap_or(false)
        {
            return Err(ManagerError::AlreadyBootstrapped);
        }
        if prod_count == 0 || prod_count > 5 {
            return Err(ManagerError::InvalidProdCount);
        }
        if seed_per_vault <= 0 || probe_reserve < PROBE_AMOUNT_STROOPS {
            return Err(ManagerError::InvalidSeedAmount);
        }

        let manager_addr = env.current_contract_address();
        let asset: Address = env.storage().instance().get(&DataKey::Asset).unwrap();
        let xlm = token::Client::new(&env, &asset);

        // Move probe reserve into FleetSafeManager so canary round-trips are self-funded.
        xlm.transfer(&admin, &manager_addr, &probe_reserve);

        // Deploy Canary Vault using CAP-85 ExternalRef("canary")
        let canary_salt = BytesN::from_array(&env, &[0xCA_u8; 32]);
        let canary_exec = ContractExecutable::ExternalRef(ContractExecutableRef {
            owner: manager_addr.clone(),
            tag: String::from_str(&env, CANARY_TAG),
        });
        let canary_addr = env
            .deployer()
            .with_current_contract(canary_salt)
            .deploy_contract(canary_exec, (manager_addr.clone(), asset.clone()));

        // Seed Canary Vault with real XLM from admin
        let _: i128 = env.invoke_contract(
            &canary_addr,
            &Symbol::new(&env, "deposit"),
            vec![&env, admin.into_val(&env), seed_per_vault.into_val(&env)],
        );

        let mut deployed_all: Vec<Address> = Vec::new(&env);
        let mut prod_vaults: Vec<Address> = Vec::new(&env);
        deployed_all.push_back(canary_addr.clone());

        let prod_exec = ContractExecutable::ExternalRef(ContractExecutableRef {
            owner: manager_addr.clone(),
            tag: String::from_str(&env, PROD_TAG),
        });

        for i in 0..prod_count {
            let mut raw = [0x50_u8; 32];
            raw[31] = (i + 1) as u8;
            let salt = BytesN::from_array(&env, &raw);
            let prod_addr = env
                .deployer()
                .with_current_contract(salt)
                .deploy_contract(prod_exec.clone(), (manager_addr.clone(), asset.clone()));

            let _: i128 = env.invoke_contract(
                &prod_addr,
                &Symbol::new(&env, "deposit"),
                vec![&env, admin.into_val(&env), seed_per_vault.into_val(&env)],
            );

            prod_vaults.push_back(prod_addr.clone());
            deployed_all.push_back(prod_addr);
        }

        env.storage().instance().set(&DataKey::CanaryVault, &canary_addr);
        env.storage().instance().set(&DataKey::ProdVaults, &prod_vaults);
        env.storage().instance().set(&DataKey::Bootstrapped, &true);

        let prod_wasm: BytesN<32> = env.storage().instance().get(&DataKey::ProdWasm).unwrap();
        Self::append_history(&env, symbol_short!("boot"), prod_wasm, 1);

        Ok(deployed_all)
    }

    /// Stages a candidate WASM hash onto the CAP-85 `canary` ref only (prod fleet stays untouched).
    pub fn stage_canary(env: Env, candidate_wasm: BytesN<32>) -> Result<(), ManagerError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        Self::require_bootstrapped(&env)?;

        let prod_wasm: BytesN<32> = env.storage().instance().get(&DataKey::ProdWasm).unwrap();
        if candidate_wasm == prod_wasm {
            return Err(ManagerError::SameAsProd);
        }

        // Snapshot canary's healthy total_deposited BEFORE switching the CAP-85 canary executable.
        let canary_addr: Address = env.storage().instance().get(&DataKey::CanaryVault).unwrap();
        let baseline_total: i128 = env.invoke_contract(
            &canary_addr,
            &Symbol::new(&env, "total_deposited"),
            Vec::new(&env),
        );

        // Clear any prior verified receipt so promotion requires a fresh canary pass.
        env.storage().instance().remove(&DataKey::VerifiedReceipt);
        env.storage()
            .instance()
            .set(&DataKey::CanaryBaselineTotal, &baseline_total);
        env.storage()
            .instance()
            .set(&DataKey::StagedCanaryWasm, &candidate_wasm);

        // Flip ONLY the `canary` CAP-85 ref.
        let canary_tag = String::from_str(&env, CANARY_TAG);
        env.executable_refs().set(&canary_tag, &candidate_wasm);

        Self::append_history(&env, symbol_short!("stage"), candidate_wasm, 0);
        Ok(())
    }

    /// Executes 4 on-chain invariants against the live Canary Vault running the staged WASM.
    /// Uses `try_invoke_contract` so a broken/trapping WASM is caught, logged on-chain,
    /// quarantined (canary ref reset to prod), and permanently blocked from promotion.
    pub fn probe_canary(env: Env) -> Result<ProbeReport, ManagerError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        Self::require_bootstrapped(&env)?;

        let candidate_wasm: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::StagedCanaryWasm)
            .ok_or(ManagerError::NoCanaryStaged)?;
        let canary_addr: Address = env.storage().instance().get(&DataKey::CanaryVault).unwrap();
        let prod_wasm: BytesN<32> = env.storage().instance().get(&DataKey::ProdWasm).unwrap();
        let prod_version: u32 = env.storage().instance().get(&DataKey::ProdVersion).unwrap();
        let max_fee_bps: u32 = env.storage().instance().get(&DataKey::MaxFeeBps).unwrap();
        let baseline_total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::CanaryBaselineTotal)
            .unwrap_or(0);
        let asset: Address = env.storage().instance().get(&DataKey::Asset).unwrap();
        let manager_addr = env.current_contract_address();
        let ledger = env.ledger().sequence();

        let mut report = ProbeReport {
            wasm_hash: candidate_wasm.clone(),
            passed: false,
            failure_code: FAIL_NONE,
            observed_version: 0,
            observed_schema: 0,
            observed_fee_bps: 0,
            baseline_total,
            post_total: baseline_total,
            xlm_delta: 0,
            ledger,
        };

        // Invariant 1: Version monotonicity + schema version check
        let ver_res = env.try_invoke_contract::<u32, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "version"),
            Vec::new(&env),
        );
        let observed_version = match ver_res {
            Ok(Ok(v)) => v,
            _ => {
                return Ok(Self::reject_canary(
                    &env,
                    report,
                    FAIL_VERSION_CALL,
                    &prod_wasm,
                ));
            }
        };
        report.observed_version = observed_version;
        if observed_version <= prod_version {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_VERSION_NOT_HIGHER,
                &prod_wasm,
            ));
        }

        let schema_res = env.try_invoke_contract::<u32, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "schema_version"),
            Vec::new(&env),
        );
        let observed_schema = match schema_res {
            Ok(Ok(s)) => s,
            _ => {
                return Ok(Self::reject_canary(
                    &env,
                    report,
                    FAIL_SCHEMA_MISMATCH,
                    &prod_wasm,
                ));
            }
        };
        report.observed_schema = observed_schema;
        if observed_schema != EXPECTED_SCHEMA_VERSION {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_SCHEMA_MISMATCH,
                &prod_wasm,
            ));
        }

        // Invariant 2: Pre-upgrade state continuity
        let pre_total_res = env.try_invoke_contract::<i128, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "total_deposited"),
            Vec::new(&env),
        );
        let pre_total = match pre_total_res {
            Ok(Ok(t)) => t,
            _ => {
                return Ok(Self::reject_canary(
                    &env,
                    report,
                    FAIL_STATE_CONTINUITY,
                    &prod_wasm,
                ));
            }
        };
        if pre_total != baseline_total {
            report.post_total = pre_total;
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_STATE_CONTINUITY,
                &prod_wasm,
            ));
        }

        // Invariant 3: Economic bounds (not paused, fee within ceiling)
        let paused_res = env.try_invoke_contract::<bool, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "is_paused"),
            Vec::new(&env),
        );
        match paused_res {
            Ok(Ok(false)) => {}
            _ => {
                return Ok(Self::reject_canary(
                    &env,
                    report,
                    FAIL_PAUSED,
                    &prod_wasm,
                ));
            }
        }

        let fee_res = env.try_invoke_contract::<u32, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "fee_bps"),
            Vec::new(&env),
        );
        let observed_fee_bps = match fee_res {
            Ok(Ok(f)) => f,
            _ => {
                return Ok(Self::reject_canary(
                    &env,
                    report,
                    FAIL_FEE_CAP_EXCEEDED,
                    &prod_wasm,
                ));
            }
        };
        report.observed_fee_bps = observed_fee_bps;

        // Invariant 4: Real Testnet XLM SAC round-trip conservation (run before checking fee cap
        // so both accounting drift AND fee cap show clearly in ProbeReport!)
        let xlm = token::Client::new(&env, &asset);
        let xlm_before = xlm.balance(&manager_addr);

        // Authorize the token transfer performed inside `canary_vault.deposit(manager, PROBE_AMOUNT_STROOPS)`
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: asset.clone(),
                    fn_name: Symbol::new(&env, "transfer"),
                    args: vec![
                        &env,
                        manager_addr.into_val(&env),
                        canary_addr.into_val(&env),
                        PROBE_AMOUNT_STROOPS.into_val(&env),
                    ],
                },
                sub_invocations: vec![&env],
            }),
        ]);

        let dep_res = env.try_invoke_contract::<i128, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "deposit"),
            vec![
                &env,
                manager_addr.into_val(&env),
                PROBE_AMOUNT_STROOPS.into_val(&env),
            ],
        );
        if !matches!(dep_res, Ok(Ok(_))) {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_DEPOSIT_TRAPPED,
                &prod_wasm,
            ));
        }

        let mid_total: i128 = env.invoke_contract(
            &canary_addr,
            &Symbol::new(&env, "total_deposited"),
            Vec::new(&env),
        );
        if mid_total != baseline_total + PROBE_AMOUNT_STROOPS {
            report.post_total = mid_total;
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_DEPOSIT_ACCOUNTING,
                &prod_wasm,
            ));
        }

        let wdr_res = env.try_invoke_contract::<i128, soroban_sdk::Error>(
            &canary_addr,
            &Symbol::new(&env, "withdraw"),
            vec![
                &env,
                manager_addr.into_val(&env),
                PROBE_AMOUNT_STROOPS.into_val(&env),
            ],
        );
        if !matches!(wdr_res, Ok(Ok(_))) {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_WITHDRAW_TRAPPED,
                &prod_wasm,
            ));
        }

        let xlm_after = xlm.balance(&manager_addr);
        report.xlm_delta = xlm_after - xlm_before;

        let post_total: i128 = env.invoke_contract(
            &canary_addr,
            &Symbol::new(&env, "total_deposited"),
            Vec::new(&env),
        );
        report.post_total = post_total;

        if report.xlm_delta != 0 {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_XLM_CONSERVATION,
                &prod_wasm,
            ));
        }
        if post_total != baseline_total {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_POST_TOTAL_DRIFT,
                &prod_wasm,
            ));
        }
        if observed_fee_bps > max_fee_bps {
            return Ok(Self::reject_canary(
                &env,
                report,
                FAIL_FEE_CAP_EXCEEDED,
                &prod_wasm,
            ));
        }

        // All 4 invariants passed: write cryptographic receipt unlocking `promote_prod`.
        report.passed = true;
        report.failure_code = FAIL_NONE;

        let receipt = VerifiedReceipt {
            wasm_hash: candidate_wasm.clone(),
            version: observed_version,
            fee_bps: observed_fee_bps,
            verified_ledger: ledger,
        };
        env.storage()
            .instance()
            .set(&DataKey::VerifiedReceipt, &receipt);
        env.storage().instance().set(&DataKey::LastProbe, &report);

        Self::append_history(&env, symbol_short!("pass"), candidate_wasm, observed_version);
        Ok(report)
    }

    /// Atomically upgrades the entire production fleet in ONE CAP-85 transaction.
    /// Reverts on-chain with `CanaryNotVerified` unless `probe_canary()` passed for `candidate_wasm`.
    pub fn promote_prod(env: Env, candidate_wasm: BytesN<32>) -> Result<u32, ManagerError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        Self::require_bootstrapped(&env)?;

        let receipt: VerifiedReceipt = env
            .storage()
            .instance()
            .get(&DataKey::VerifiedReceipt)
            .ok_or(ManagerError::CanaryNotVerified)?;

        if receipt.wasm_hash != candidate_wasm {
            return Err(ManagerError::CanaryNotVerified);
        }

        let current_prod: BytesN<32> = env.storage().instance().get(&DataKey::ProdWasm).unwrap();
        env.storage()
            .instance()
            .set(&DataKey::PrevProdWasm, &current_prod);
        env.storage()
            .instance()
            .set(&DataKey::ProdWasm, &candidate_wasm);
        env.storage()
            .instance()
            .set(&DataKey::ProdVersion, &receipt.version);

        // ONE atomic CAP-85 ref write upgrades every Prod Vault simultaneously.
        let prod_tag = String::from_str(&env, PROD_TAG);
        env.executable_refs().set(&prod_tag, &candidate_wasm);
        env.executable_refs()
            .extend_ttl(&prod_tag, TTL_THRESHOLD, TTL_EXTEND_TO);

        // Consume staged/verified flags cleanly.
        env.storage().instance().remove(&DataKey::StagedCanaryWasm);
        env.storage().instance().remove(&DataKey::VerifiedReceipt);

        Self::append_history(&env, symbol_short!("promote"), candidate_wasm, receipt.version);
        Ok(receipt.version)
    }

    /// Instant 1-transaction emergency rollback of both `prod` and `canary` CAP-85 refs.
    /// Callable by `guardian` (independent emergency key) OR `admin`.
    pub fn rollback_prod(env: Env, caller: Address) -> Result<BytesN<32>, ManagerError> {
        caller.require_auth();
        Self::require_bootstrapped(&env)?;

        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        let guardian: Address = env.storage().instance().get(&DataKey::Guardian).unwrap();
        if caller != admin && caller != guardian {
            panic!("unauthorized rollback caller");
        }

        let current_prod: BytesN<32> = env.storage().instance().get(&DataKey::ProdWasm).unwrap();
        let prev_prod: BytesN<32> = env.storage().instance().get(&DataKey::PrevProdWasm).unwrap();
        if prev_prod == current_prod {
            return Err(ManagerError::NoPreviousVersion);
        }

        let prod_tag = String::from_str(&env, PROD_TAG);
        let canary_tag = String::from_str(&env, CANARY_TAG);
        env.executable_refs().set(&prod_tag, &prev_prod);
        env.executable_refs().set(&canary_tag, &prev_prod);
        env.executable_refs()
            .extend_ttl(&prod_tag, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.executable_refs()
            .extend_ttl(&canary_tag, TTL_THRESHOLD, TTL_EXTEND_TO);

        env.storage().instance().set(&DataKey::ProdWasm, &prev_prod);
        env.storage()
            .instance()
            .set(&DataKey::PrevProdWasm, &current_prod);
        env.storage().instance().remove(&DataKey::StagedCanaryWasm);
        env.storage().instance().remove(&DataKey::VerifiedReceipt);

        // Read restored version directly from canary vault
        let canary_addr: Address = env.storage().instance().get(&DataKey::CanaryVault).unwrap();
        let restored_version: u32 = env.invoke_contract(
            &canary_addr,
            &Symbol::new(&env, "version"),
            Vec::new(&env),
        );
        env.storage()
            .instance()
            .set(&DataKey::ProdVersion, &restored_version);

        Self::append_history(
            &env,
            symbol_short!("rollback"),
            prev_prod.clone(),
            restored_version,
        );
        Ok(prev_prod)
    }

    pub fn last_probe(env: Env) -> Option<ProbeReport> {
        env.storage().instance().get(&DataKey::LastProbe)
    }

    pub fn fleet_status(env: Env) -> FleetStatus {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        let guardian: Address = env.storage().instance().get(&DataKey::Guardian).unwrap();
        let asset: Address = env.storage().instance().get(&DataKey::Asset).unwrap();
        let max_fee_bps: u32 = env.storage().instance().get(&DataKey::MaxFeeBps).unwrap();
        let bootstrapped: bool = env
            .storage()
            .instance()
            .get(&DataKey::Bootstrapped)
            .unwrap_or(false);
        let prod_wasm: BytesN<32> = env.storage().instance().get(&DataKey::ProdWasm).unwrap();
        let prev_prod_wasm: BytesN<32> = env.storage().instance().get(&DataKey::PrevProdWasm).unwrap();
        let prod_version: u32 = env.storage().instance().get(&DataKey::ProdVersion).unwrap();

        let canary_tag = String::from_str(&env, CANARY_TAG);
        let canary_wasm = env
            .executable_refs()
            .get(&canary_tag)
            .unwrap_or(prod_wasm.clone());

        let (has_verified_receipt, verified_wasm) = match env
            .storage()
            .instance()
            .get::<DataKey, VerifiedReceipt>(&DataKey::VerifiedReceipt)
        {
            Some(r) => (true, r.wasm_hash),
            None => (false, BytesN::from_array(&env, &[0_u8; 32])),
        };

        let mut vaults: Vec<VaultSnapshot> = Vec::new(&env);
        if bootstrapped {
            let xlm = token::Client::new(&env, &asset);
            let canary_addr: Address = env.storage().instance().get(&DataKey::CanaryVault).unwrap();
            vaults.push_back(Self::snapshot_vault(
                &env,
                &xlm,
                canary_addr,
                symbol_short!("canary"),
            ));

            let prod_vaults: Vec<Address> = env
                .storage()
                .instance()
                .get(&DataKey::ProdVaults)
                .unwrap_or(Vec::new(&env));
            for addr in prod_vaults.iter() {
                vaults.push_back(Self::snapshot_vault(&env, &xlm, addr, symbol_short!("prod")));
            }
        }

        let history: Vec<UpgradeEventRecord> = env
            .storage()
            .persistent()
            .get(&DataKey::History)
            .unwrap_or(Vec::new(&env));

        FleetStatus {
            admin,
            guardian,
            asset,
            max_fee_bps,
            bootstrapped,
            canary_wasm,
            prod_wasm,
            prev_prod_wasm,
            prod_version,
            has_verified_receipt,
            verified_wasm,
            vaults,
            history,
        }
    }

    fn require_bootstrapped(env: &Env) -> Result<(), ManagerError> {
        if !env
            .storage()
            .instance()
            .get(&DataKey::Bootstrapped)
            .unwrap_or(false)
        {
            return Err(ManagerError::NotBootstrapped);
        }
        Ok(())
    }

    fn reject_canary(
        env: &Env,
        mut report: ProbeReport,
        code: u32,
        prod_wasm: &BytesN<32>,
    ) -> ProbeReport {
        report.passed = false;
        report.failure_code = code;

        // Quarantine: immediately reset `canary` CAP-85 ref back to healthy `prod` WASM.
        let canary_tag = String::from_str(env, CANARY_TAG);
        env.executable_refs().set(&canary_tag, prod_wasm);

        env.storage().instance().remove(&DataKey::StagedCanaryWasm);
        env.storage().instance().remove(&DataKey::VerifiedReceipt);
        env.storage().instance().set(&DataKey::LastProbe, &report);

        Self::append_history(
            env,
            symbol_short!("reject"),
            report.wasm_hash.clone(),
            report.observed_version,
        );
        report
    }

    fn snapshot_vault(
        env: &Env,
        xlm: &token::Client,
        address: Address,
        role: Symbol,
    ) -> VaultSnapshot {
        let version: u32 =
            env.invoke_contract(&address, &Symbol::new(env, "version"), Vec::new(env));
        let fee_bps: u32 =
            env.invoke_contract(&address, &Symbol::new(env, "fee_bps"), Vec::new(env));
        let total_deposited: i128 = env.invoke_contract(
            &address,
            &Symbol::new(env, "total_deposited"),
            Vec::new(env),
        );
        let release_tag: Symbol =
            env.invoke_contract(&address, &Symbol::new(env, "release_tag"), Vec::new(env));
        let sac_balance = xlm.balance(&address);

        VaultSnapshot {
            address,
            role,
            version,
            fee_bps,
            total_deposited,
            sac_balance,
            release_tag,
        }
    }

    fn append_history(env: &Env, action: Symbol, wasm_hash: BytesN<32>, version: u32) {
        let mut history: Vec<UpgradeEventRecord> = env
            .storage()
            .persistent()
            .get(&DataKey::History)
            .unwrap_or(Vec::new(env));
        history.push_back(UpgradeEventRecord {
            action,
            wasm_hash,
            version,
            ledger: env.ledger().sequence(),
        });
        env.storage().persistent().set(&DataKey::History, &history);
    }
}

#[cfg(test)]
mod test;
