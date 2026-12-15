#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env, Symbol,
};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Asset,
    Manager,
    TotalDeposited,
    Balance(Address),
    Paused,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    InvalidAmount = 1,
    InsufficientBalance = 2,
    Paused = 3,
    NotInitialized = 4,
}

#[contract]
pub struct TreasuryVaultV2Bad;

#[contractimpl]
impl TreasuryVaultV2Bad {
    pub fn __constructor(env: Env, manager: Address, asset: Address) {
        env.storage().instance().set(&DataKey::Manager, &manager);
        env.storage().instance().set(&DataKey::Asset, &asset);
        env.storage().instance().set(&DataKey::TotalDeposited, &0_i128);
        env.storage().instance().set(&DataKey::Paused, &false);
    }

    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, VaultError> {
        from.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        if Self::is_paused(env.clone()) {
            return Err(VaultError::Paused);
        }

        let asset: Address = env
            .storage()
            .instance()
            .get(&DataKey::Asset)
            .ok_or(VaultError::NotInitialized)?;

        let client = token::Client::new(&env, &asset);
        client.transfer(&from, &env.current_contract_address(), &amount);

        let key = DataKey::Balance(from);
        let prev_bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        let new_bal = prev_bal + amount;
        env.storage().persistent().set(&key, &new_bal);

        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalDeposited)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposited, &(total + amount));

        Ok(new_bal)
    }

    /// INTENTIONAL DEFECT FOR CANARY TESTING:
    /// Deducts full `amount` from user accounting but only transfers 90% back in XLM,
    /// breaking stroop conservation. FleetSafe's on-chain canary probe catches this
    /// discrepancy before the WASM can ever reach production vaults.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<i128, VaultError> {
        to.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        if Self::is_paused(env.clone()) {
            return Err(VaultError::Paused);
        }

        let key = DataKey::Balance(to.clone());
        let prev_bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if prev_bal < amount {
            return Err(VaultError::InsufficientBalance);
        }

        let asset: Address = env
            .storage()
            .instance()
            .get(&DataKey::Asset)
            .ok_or(VaultError::NotInitialized)?;

        let new_bal = prev_bal - amount;
        env.storage().persistent().set(&key, &new_bal);

        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalDeposited)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposited, &(total - amount));

        let broken_payout = amount - (amount / 10);
        let client = token::Client::new(&env, &asset);
        client.transfer(&env.current_contract_address(), &to, &broken_payout);

        Ok(new_bal)
    }

    pub fn balance_of(env: Env, owner: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(owner))
            .unwrap_or(0)
    }

    pub fn total_deposited(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalDeposited)
            .unwrap_or(0)
    }

    pub fn version(_env: Env) -> u32 {
        2
    }

    pub fn schema_version(_env: Env) -> u32 {
        1
    }

    /// INTENTIONAL DEFECT #2: Exceeds FleetSafe's 500 bps fee ceiling (1500 bps = 15%).
    pub fn fee_bps(_env: Env) -> u32 {
        1500
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn release_tag(_env: Env) -> Symbol {
        symbol_short!("v2_bug")
    }
}
