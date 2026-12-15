# Project: FleetSafe

**Goal:** Ship a Protocol 28 CAP-85 atomic fleet upgrade control plane with an on-chain canary invariant gate, 1-tx guardian rollback, static Cloudflare Pages demo, and 1-command cross-platform judge verifier for Stellar Hacks: Full Orbit.

## Canonical Commands
- **Rust Contract Tests (offline):** `cargo test`
- **Build Optimized WASMs:** `npm run build:contracts` (runs `stellar contract build --optimize`)
- **Live Testnet Verification (macOS/Linux/Windows):** `npm run verify:testnet`
- **Verify Canonical Deployment Only:** `npm run verify:canonical`
- **Web Dev / Build:** `npm run web:dev` / `npm run web:build`

## Key Architecture Facts
- `contracts/manager`: `FleetSafeManager` owns two CAP-85 executable refs (`"canary"` and `"prod"` via `env.executable_refs()`) and deploys the fleet using `ContractExecutable::ExternalRef`.
- `contracts/vault-v1`, `contracts/vault-v2-good`, `contracts/vault-v2-bad`: three standalone XLM SAC treasury vault WASMs sharing one storage layout so CAP-85 ref swaps keep state intact.
- `probe_canary()` uses `env.try_invoke_contract` to isolate traps and enforces 4 on-chain invariants (version monotonicity + schema, pre-upgrade state continuity, real XLM SAC round-trip stroop conservation, and fee cap <= 500 bps).
- `web/`: 100% static React + Vite SPA reading Stellar Testnet via Soroban RPC (`https://soroban-testnet.stellar.org`). Zero backend server or private keys.

## Guardrails & Landmines
- Requires Rust `>= 1.91.0` with `wasm32v1-none` target and `stellar-cli >= 30.0.0` matching `soroban-sdk = "30.0.0"`.
- CAP-85 executable ref tags are `soroban_sdk::String` (`"canary"`, `"prod"`), not `Symbol`.
- Never commit secrets, funded mainnet keys, or `.env` files. Only disposable Friendbot Testnet keys are generated at runtime.
- Keep `deployments/testnet.json` synced with `web/src/config/testnet.json` whenever the canonical showcase fleet is redeployed.
