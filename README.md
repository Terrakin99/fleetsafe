# FleetSafe

FleetSafe is a Protocol 28 CAP-85 upgrade control plane for Soroban contract fleets, built for **Stellar Hacks: Full Orbit** on `soroban-sdk 30.0.0` and Stellar Testnet. It separates upgrades into two CAP-85 executable references (`canary` and `prod`), blocks unverified promotions on-chain with a four-check invariant probe, and lets an independent guardian roll back an entire fleet in one transaction.

- **Live Interactive Control Plane:** https://fleetsafe-1kv.pages.dev
- **83-Second Demo Video:** https://www.youtube.com/watch?v=2tyglZnjRnA
- **Canonical Testnet Contract:** [`CAEN6SUC5HVEGWNE6WBDP4HMVDIC3DG7TMZFNJDVKFHZY3NSUSB22EPQ`](https://stellar.expert/explorer/testnet/contract/CAEN6SUC5HVEGWNE6WBDP4HMVDIC3DG7TMZFNJDVKFHZY3NSUSB22EPQ)

[![Watch the FleetSafe 83-Second Demo](https://img.youtube.com/vi/2tyglZnjRnA/hqdefault.jpg)](https://www.youtube.com/watch?v=2tyglZnjRnA)

## 60-Second Judge Quickstart

Pick whichever verification path fits best (zero wallet setup or OS-specific scripts required):

1. **Live Interactive Testnet Demo (~60s, zero install):** Open [fleetsafe-1kv.pages.dev](https://fleetsafe-1kv.pages.dev) and click **"Run 1-Click Live Demo (Canary -> Rollback)"** in the top bar. FleetSafe funds an isolated Friendbot account, deploys a 3-vault CAP-85 fleet on Stellar Testnet, catches a buggy `v2` upgrade (`1500 bps` fee + `-0.01 XLM` withdraw leak), verifies a safe `v2` upgrade (`0` stroop drift), promotes both production vaults in 1 tx, and rolls the fleet back in 1 tx.
2. **Local CLI Verification (macOS, Linux, Windows PowerShell):**
   ```bash
   cargo test
   npm install
   npm run verify:testnet
   ```
   (`npm run verify:canonical` checks only the pinned Testnet contract without deploying a fresh sandbox.)
3. **83-Second Walkthrough:** Watch the recorded end-to-end proof at [youtube.com/watch?v=2tyglZnjRnA](https://www.youtube.com/watch?v=2tyglZnjRnA).

![FleetSafe Live Control Plane](docs/media/fleetsafe-control-plane.png)

## Architecture

![FleetSafe Split-Channel CAP-85 Architecture](docs/media/fleetsafe-architecture.png)

![FleetSafe Verified Stellar Testnet Proof Timeline](docs/media/fleetsafe-testnet-proof.png)

## Why This Exists

Protocol 28 shipped CAP-85 (`ContractExecutable::ExternalRef` and `Env::executable_refs()`), allowing one write on a manager contract to upgrade hundreds of vaults, smart wallets, or liquidity pools in a single ledger.

That single write cuts upgrade overhead, but it also widens blast radius. One broken WASM can drain or brick every contract pointing at that reference at once.

FleetSafe puts a contract-enforced safety gate in front of CAP-85 fleet upgrades:

1. `FleetSafeManager` owns two CAP-85 executable references: `canary` and `prod`.
2. Production vaults point at `ExternalRef(manager, "prod")`. A dedicated canary vault holding real Testnet XLM via the native Stellar Asset Contract (SAC) points at `ExternalRef(manager, "canary")`.
3. `stage_canary(candidate_wasm)` updates only the `canary` reference after snapshotting pre-upgrade storage state. Production vaults stay untouched.
4. `probe_canary()` executes four on-chain checks against the live canary vault using `env.try_invoke_contract` so panics or traps in buggy code are caught instead of bricking the manager:
   - Version monotonicity (`version() > current_prod_version`) and matching storage schema (`schema_version() == 1`).
   - Pre-upgrade state continuity (`total_deposited()` reads back identically after the executable swap).
   - Real XLM SAC round-trip conservation (manager deposits and withdraws `0.1 XLM`, then checks both vault accounting and the actual XLM SAC token contract balance to the exact stroop).
   - Economic safety bounds (`fee_bps() <= 500` and `!is_paused()`).
5. If any check fails, `FleetSafeManager` records the failure report on-chain, resets `canary` back to the healthy `prod` WASM, and rejects `promote_prod()` with `ManagerError::CanaryNotVerified` (`Error(Contract, #6)`).
6. If all four checks pass, `FleetSafeManager` stores a `VerifiedReceipt` unlocking `promote_prod(candidate_wasm)`, which flips `prod` in one atomic CAP-85 transaction.
7. An independent `guardian` key (or `admin`) can call `rollback_prod()` at any time to snap both `prod` and `canary` back to `prev_prod_wasm` in one transaction.

## How to Run and Verify (macOS, Linux, Windows)

No manual wallet setup or OS-specific shell scripts are required.

### 1. Run the Offline Soroban v30 Contract Suite

Requires Rust (`>= 1.91.0`):

```bash
cargo test
```

This compiles and executes 6 integration tests against real compiled Soroban v30 vault WASMs (`contracts/manager/testdata/`) inside `soroban-env-host v30.0.1`, proving canary rejection of `vault_v2_bad`, revert of unverified `promote_prod`, exact stroop conservation on `vault_v2_good`, 1-tx multi-vault atomic promotion, and guardian-only rollback.

### 2. Run the Cross-Platform Live Stellar Testnet Verifier

Requires Node.js (`>= 20`):

```bash
npm install
npm run verify:testnet
```

`scripts/verify.mjs` performs two checks against live Stellar Testnet RPC (`soroban-testnet.stellar.org`):
- **Part A (Canonical Check):** Reads the deployed canonical showcase fleet and verifies live contract versions, fees, and XLM SAC balances against `deployments/testnet.json`.
- **Part B (Fresh End-to-End Proof):** Funds fresh disposable Testnet admin and guardian accounts via Friendbot, deploys an isolated 3-vault fleet, proves `vault_v2_bad` is caught on-chain (`code=110`, `-100000` stroop leak) and blocked from `promote_prod`, proves `vault_v2_good` passes all 4 invariants (`0` stroop drift), flips both production vaults atomically in 1 transaction, and rolls the entire fleet back via the guardian key in 1 transaction.

To check only the canonical Testnet deployment without deploying a new sandbox:

```bash
npm run verify:canonical
```

### 3. Rebuild Optimized WASMs or Run the Web Control Plane Locally

Requires `stellar-cli >= 30.0.0` and Rust target `wasm32v1-none`:

```bash
npm run build:contracts
npm --prefix web install
npm run web:dev
```

## Live Stellar Testnet Proof (Verified)

All contract addresses and transactions below are live on Stellar Testnet:

- **Canonical `FleetSafeManager`:** [`CAEN6SUC5HVEGWNE6WBDP4HMVDIC3DG7TMZFNJDVKFHZY3NSUSB22EPQ`](https://stellar.expert/explorer/testnet/contract/CAEN6SUC5HVEGWNE6WBDP4HMVDIC3DG7TMZFNJDVKFHZY3NSUSB22EPQ)
- **Native XLM SAC (Testnet):** `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`

### Uploaded Optimized WASM Hashes

| Contract | Optimized Size | SHA-256 WASM Hash |
|---|---:|---|
| `fleetsafe_manager.wasm` | 13.7 KB | `2ab6604b6789bd6de0a28551d378538dbb36b404503feb2ee59ddc71c4b61f04` |
| `vault_v1.wasm` | 3.5 KB | `2ddd6c9717662811323b5cb731f241576e571500eccec37943f29ef9b5c3464c` |
| `vault_v2_good.wasm` | 3.7 KB | `ea6c0fb973f701b317510d8488cdf0438dcfe8aeb87e650984728b5d0bb19354` |
| `vault_v2_bad.wasm` | 4.2 KB | `973cb25c2ae8eb2e9fa3f4178b7e7dd7a9db13d08d7a637b960ec3f20aae2e7a` |

### Verified Lifecycle Transactions

| Step | Outcome | Ledger | Stellar Expert Transaction |
|---|---|---:|---|
| Deploy `FleetSafeManager` | Initialized | 6260268 | [`c03942b7...fa50cf1`](https://stellar.expert/explorer/testnet/tx/c03942b7a65839c5a1b81ef49360ae57442fc9af1e28b0e63e776d687fa50cf1) |
| Bootstrap 1 Canary + 2 Prod XLM vaults | Verified | 6260269 | [`75cbed08...3615af0`](https://stellar.expert/explorer/testnet/tx/75cbed08321330d3884a32f2b173ed29083e4b8c7abcb81b4bd949e943615af0) |
| Stage `vault_v2_bad` on `canary` only | Staged | 6260270 | [`22faa7b9...6b33be0`](https://stellar.expert/explorer/testnet/tx/22faa7b91f8553b376576c2f5720ce5a8b3695ad543266211b06a05c66b33be0) |
| Probe `vault_v2_bad` (catches `-0.01 XLM` leak + `1500 bps` fee) | Blocked | 6260271 | [`5a5884f1...2fa961`](https://stellar.expert/explorer/testnet/tx/5a5884f1fca77ab44cdbf64390a2acb1c66c2fb969dcd22110c3e4713f2fa961) |
| Stage `vault_v2_good` on `canary` | Staged | 6260272 | [`39a14d80...b835c28`](https://stellar.expert/explorer/testnet/tx/39a14d80755baf8ee71250f8cfce94a2092dc6dcfcbae2b296dc0b764b835c28) |
| Probe `vault_v2_good` (0 stroop drift, `25 bps` fee) | Verified | 6260273 | [`1a703a87...95cf047`](https://stellar.expert/explorer/testnet/tx/1a703a87cad3c45be43241ffa71662fdadca18676676e56eecf87f9b295cf047) |
| 1-tx CAP-85 atomic promotion (`v1 -> v2_safe` on both Prod vaults) | Verified | 6260274 | [`36b73126...75fbab3e`](https://stellar.expert/explorer/testnet/tx/36b73126cd5cc4665c5aa45d0097448cd0b49def969c015e9ea42ebb75fbab3e) |
| 1-tx Guardian emergency rollback (`v2_safe -> v1_base` fleet-wide) | Verified | 6260275 | [`90cdbf00...8031bed0`](https://stellar.expert/explorer/testnet/tx/90cdbf002117f9bd5c166d184a724cab86b00e7881cfa50962996bb38031bed0) |
| Re-promote verified `v2_safe` after rollback drill | Verified | 6260278 | [`6b613f0c...5a70d70`](https://stellar.expert/explorer/testnet/tx/6b613f0ca2a2f129a4ed3fc8eae80626d1c76889c9505fc567ca36db75a70d70) |

## Interactive Web Control Plane (`web/`)

The static React and Vite control plane runs on Cloudflare Pages with zero backend servers or stored keys:

- **Canonical Showcase Mode:** Reads the pinned Testnet showcase fleet directly from Soroban RPC with links to Stellar Expert.
- **Live Testnet Sandbox Mode:** Generates an ephemeral Testnet key in `sessionStorage` (funded via Friendbot) or connects Freighter, deploys an isolated 3-vault fleet in 2 transactions, and lets anyone test the full reject, verify, promote, and rollback flow live on Testnet.

## Demo Scope & Production Hardening Notes

- **Why the canonical Canary Vault holds `10.01 XLM` (vs. `10 XLM` deposited):** During ledger `6260271`, `probe_canary()` ran a real `0.1 XLM` deposit/withdraw round-trip against `vault_v2_bad`, which intentionally leaked `0.01 XLM` on withdraw. `FleetSafeManager` caught the exact `-100000` stroop drift, recorded the rejection on-chain, and reset `canary` before `prod` was touched, leaving that `0.01 XLM` trace inside the isolated canary vault as permanent on-chain proof.
- **Policy signal vs. live fee deduction:** In this showcase, `fee_bps()` is a contract-reported economic safety parameter checked by the invariant gate (rather than deducted inside `deposit`/`withdraw`), keeping XLM round-trip conservation exact at `0` stroops for `vault_v2_good`.
- **Threat-model boundaries:** The four on-chain invariants are a final contract-enforced execution gate, not a substitute for offline audits, fuzzing, or schema-migration testing; hidden side effects outside the checked vault paths are not proved safe by the probe alone. If a candidate WASM exhausts Soroban host CPU/memory budgets during `probe_canary()`, the transaction aborts safely without touching `prod`.
- **Rollback semantics & mainnet checklist:** For hackathon demo repeatability, `rollback_prod()` swaps `prev_prod_wasm` and `prod_wasm` (and the browser sandbox uses a single Friendbot key for both roles, while the canonical deployment uses separate `admin` and `guardian` keys). Mainnet hardening replaces the swap with a one-way rollback lock, adds a dedicated `reset_canary()` admin escape hatch for budget-trapping WASMs, wraps all sub-invocations with `try_invoke_contract` + `sac_balance == total_deposited` checks, adds `#[contractevent]` telemetry, and runs explicit Soroban TTL extension.
- **Historical tx verification:** Older Testnet ledgers age out of Soroban RPC's ~7-day retention window; all 9 canonical proof transactions remain permanently verifiable on Horizon Testnet / Stellar Expert, and `npm run verify:testnet` executes a fresh 6-step proof live on Testnet at any time.

## License

MIT
