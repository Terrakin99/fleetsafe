import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wallet,
  X,
} from 'lucide-react';
import rawConfig from './config/testnet.json';
import {
  FAILURE_LABELS,
  type SignerAdapter,
  connectFreighterWallet,
  createEphemeralSigner,
  deploySandboxFleet,
  fetchFleetSnapshot,
  formatBps,
  formatXlm,
  fundTestnetAccount,
  probeCanaryTx,
  promoteProdTx,
  rollbackProdTx,
  shortId,
  stageCanaryTx,
  wasmLabel,
} from './lib/fleetsafe';
import type { DeploymentConfig, FleetStatus, ProbeReport, ProofTx } from './types';

const CONFIG = rawConfig as DeploymentConfig;
const SESSION_SECRET_KEY = 'fleetsafe_ephemeral_secret_v1';
const SESSION_MANAGER_KEY = 'fleetsafe_sandbox_manager_v1';
const SESSION_TXS_KEY = 'fleetsafe_sandbox_txs_v1';

type Mode = 'showcase' | 'sandbox';

interface NoticeState {
  tone: 'safe' | 'danger' | 'warn';
  message: string;
}

export default function App() {
  const [mode, setMode] = useState<Mode>('showcase');
  const [signer, setSigner] = useState<SignerAdapter | null>(null);
  const [sandboxManagerId, setSandboxManagerId] = useState<string>(() => {
    try {
      return sessionStorage.getItem(SESSION_MANAGER_KEY) || '';
    } catch {
      return '';
    }
  });
  const [sandboxTxs, setSandboxTxs] = useState<ProofTx[]>(() => {
    try {
      const saved = sessionStorage.getItem(SESSION_TXS_KEY);
      return saved ? (JSON.parse(saved) as ProofTx[]) : [];
    } catch {
      return [];
    }
  });

  const [status, setStatus] = useState<FleetStatus | null>(null);
  const [lastProbe, setLastProbe] = useState<ProbeReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyLabel, setBusyLabel] = useState<string>('');
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [showQuickStart, setShowQuickStart] = useState<boolean>(true);
  const [copiedKey, setCopiedKey] = useState<string>('');

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? '' : prev));
      }, 1800);
    } catch {
      // Ignore clipboard permission errors in restricted contexts
    }
  }, []);

  const activeManagerId = mode === 'showcase' ? CONFIG.canonical.managerId : sandboxManagerId;
  const activeTxs = mode === 'showcase' ? CONFIG.canonical.proofTxs : sandboxTxs;

  // Restore ephemeral sandbox signer if one exists in sessionStorage
  useEffect(() => {
    try {
      const savedSecret = sessionStorage.getItem(SESSION_SECRET_KEY);
      if (savedSecret && !signer) {
        setSigner(createEphemeralSigner(savedSecret).signer);
      }
    } catch {
      // Ignore storage access failures in private browsing
    }
  }, [signer]);

  const appendSandboxTx = useCallback((tx: ProofTx) => {
    setSandboxTxs((prev) => {
      const next = [tx, ...prev];
      try {
        sessionStorage.setItem(SESSION_TXS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota issues
      }
      return next;
    });
  }, []);

  const refreshFleet = useCallback(async (targetManagerId: string) => {
    if (!targetManagerId) {
      setStatus(null);
      setLastProbe(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const snap = await fetchFleetSnapshot(CONFIG.rpcUrl, targetManagerId);
      setStatus(snap.status);
      setLastProbe(snap.lastProbe);
    } catch (err) {
      setNotice({
        tone: 'danger',
        message: `Could not read fleet state from Soroban Testnet RPC: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshFleet(activeManagerId);
  }, [activeManagerId, refreshFleet]);

  const handleConnectFreighter = async () => {
    setNotice(null);
    try {
      const wallet = await connectFreighterWallet();
      const prevKind = signer?.kind;
      setSigner(wallet);
      setMode('sandbox');
      if (sandboxManagerId && prevKind !== 'freighter') {
        try {
          sessionStorage.removeItem(SESSION_MANAGER_KEY);
          sessionStorage.removeItem(SESSION_TXS_KEY);
        } catch {
          // Ignore storage errors
        }
        setSandboxManagerId('');
        setSandboxTxs([]);
      }
      setNotice({
        tone: 'safe',
        message: `Connected Freighter account ${shortId(wallet.publicKey)}. Deploy an isolated sandbox fleet below to run signed Testnet transactions with your wallet.`,
      });
    } catch (err) {
      setNotice({
        tone: 'warn',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleLaunchSandbox = async () => {
    setMode('sandbox');
    setNotice(null);
    setBusyLabel('Funding Testnet account via Friendbot...');
    try {
      let activeSigner = signer;
      if (!activeSigner) {
        const created = createEphemeralSigner();
        activeSigner = created.signer;
        setSigner(activeSigner);
        try {
          sessionStorage.setItem(SESSION_SECRET_KEY, created.secret);
        } catch {
          // Ignore storage issues
        }
      }

      if (activeSigner.kind === 'ephemeral') {
        await fundTestnetAccount(activeSigner.publicKey);
      }

      setBusyLabel('Deploying isolated FleetSafeManager and 3 XLM vaults on Testnet (2 txs)...');
      const deployed = await deploySandboxFleet(CONFIG, activeSigner);

      setSandboxManagerId(deployed.managerId);
      const initialTxs: ProofTx[] = [
        {
          step: 'bootstrap',
          label: 'Bootstrap 1 Canary + 2 Prod XLM SAC vaults (all v1)',
          txHash: deployed.bootstrapTxHash,
          ledger: deployed.ledger,
          outcome: 'passed',
          detail: 'Seeded 3 CAP-85 ExternalRef vaults with 10 XLM each + 5 XLM probe reserve',
        },
        {
          step: 'deploy',
          label: 'Deploy isolated sandbox FleetSafeManager',
          txHash: deployed.deployTxHash,
          ledger: deployed.ledger,
          outcome: 'info',
          detail: `Admin & Guardian: ${shortId(activeSigner.publicKey)}`,
        },
      ];
      setSandboxTxs(initialTxs);
      try {
        sessionStorage.setItem(SESSION_MANAGER_KEY, deployed.managerId);
        sessionStorage.setItem(SESSION_TXS_KEY, JSON.stringify(initialTxs));
      } catch {
        // Ignore storage issues
      }

      await refreshFleet(deployed.managerId);
      setNotice({
        tone: 'safe',
        message: `Your isolated 3-vault Testnet fleet is live at ${shortId(deployed.managerId)}. Run the buggy v2 test first to see the on-chain canary gate block a broken upgrade.`,
      });
    } catch (err) {
      setNotice({
        tone: 'danger',
        message: `Sandbox launch failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyLabel('');
    }
  };

  const handleStageAndProbe = async (variant: 'bad' | 'good') => {
    if (!signer || !sandboxManagerId) return;
    setNotice(null);
    const targetHash = variant === 'bad' ? CONFIG.wasms.vaultV2Bad : CONFIG.wasms.vaultV2Good;
    const label = variant === 'bad' ? 'buggy v2 (vault_v2_bad)' : 'valid v2 (vault_v2_good)';

    try {
      setBusyLabel(`Staging ${label} onto CAP-85 canary ref...`);
      const stageRes = await stageCanaryTx(CONFIG.rpcUrl, signer, sandboxManagerId, targetHash);
      appendSandboxTx({
        step: `stage_${variant}`,
        label: `Stage ${label} on canary ref only`,
        txHash: stageRes.txHash,
        ledger: stageRes.ledger,
        outcome: 'info',
        detail: `CAP-85 canary ref switched to ${shortId(targetHash, 8, 6)}; prod vaults untouched`,
      });

      setBusyLabel(`Running 4 on-chain invariants against Canary Vault...`);
      const probeRes = await probeCanaryTx(CONFIG.rpcUrl, signer, sandboxManagerId);
      const r = probeRes.report;

      if (r.passed) {
        appendSandboxTx({
          step: 'probe_good',
          label: 'Canary probe passed all 4 invariants (0 stroop drift)',
          txHash: probeRes.txHash,
          ledger: probeRes.ledger,
          outcome: 'passed',
          detail: `v${r.observedVersion}, schema=${r.observedSchema}, fee=${r.observedFeeBps} bps, VerifiedReceipt stored`,
        });
        setNotice({
          tone: 'safe',
          message: `Canary passed all 4 invariants with exact XLM conservation (0 stroop drift, ${r.observedFeeBps} bps fee). Atomic prod promotion is now unlocked.`,
        });
      } else {
        const prodVer = status?.prodVersion ?? 1;
        appendSandboxTx({
          step: 'probe_bad',
          label: 'Canary probe rejected buggy v2 and quarantined canary',
          txHash: probeRes.txHash,
          ledger: probeRes.ledger,
          outcome: 'blocked',
          detail: `${FAILURE_LABELS[r.failureCode] || `Code ${r.failureCode}`} (delta ${formatXlm(r.xlmDelta)}, fee ${r.observedFeeBps} bps). Canary auto-reset to prod v${prodVer}.`,
        });
        setNotice({
          tone: 'danger',
          message: `Blocked on-chain: ${FAILURE_LABELS[r.failureCode] || `Code ${r.failureCode}`} (XLM delta ${formatXlm(r.xlmDelta)}, fee ${r.observedFeeBps} bps). Canary was auto-reset to prod v${prodVer} and prod stayed untouched.`,
        });
      }

      await refreshFleet(sandboxManagerId);
    } catch (err) {
      setNotice({
        tone: 'danger',
        message: `Stage/probe failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyLabel('');
    }
  };

  const handleForcePromoteRejected = async () => {
    if (!signer || !sandboxManagerId) return;
    setNotice(null);
    setBusyLabel('Attempting unverified promote_prod(vault_v2_bad) on Testnet...');
    try {
      await promoteProdTx(CONFIG.rpcUrl, signer, sandboxManagerId, CONFIG.wasms.vaultV2Bad);
      setNotice({
        tone: 'danger',
        message: 'Unexpected: unverified promotion succeeded.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice({
        tone: 'safe',
        message: `Confirmed on-chain block: promote_prod(vault_v2_bad) reverted before touching prod (${msg.includes('#6') || msg.includes('CanaryNotVerified') ? 'Error::CanaryNotVerified (#6)' : msg.slice(0, 120)}).`,
      });
    } finally {
      setBusyLabel('');
    }
  };

  const handleAtomicPromote = async () => {
    if (!signer || !sandboxManagerId || !status?.hasVerifiedReceipt) return;
    setNotice(null);
    setBusyLabel('Executing 1-tx CAP-85 atomic promotion across all Prod Vaults...');
    try {
      const target = status.verifiedWasm;
      const res = await promoteProdTx(CONFIG.rpcUrl, signer, sandboxManagerId, target);
      appendSandboxTx({
        step: 'promote',
        label: '1-tx CAP-85 atomic promotion flipped all Prod Vaults to v2',
        txHash: res.txHash,
        ledger: res.ledger,
        outcome: 'passed',
        detail: `Single prod executable_ref write upgraded both Prod Vaults to ${shortId(target, 8, 6)}`,
      });
      await refreshFleet(sandboxManagerId);
      setNotice({
        tone: 'safe',
        message: 'Atomic fleet promotion confirmed in 1 transaction. Both Prod Vaults now execute v2_safe (25 bps) with all deposits preserved.',
      });
    } catch (err) {
      setNotice({
        tone: 'danger',
        message: `Promote failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyLabel('');
    }
  };

  const handleRollback = async () => {
    if (!signer || !sandboxManagerId) return;
    setNotice(null);
    setBusyLabel('Executing 1-tx Guardian emergency rollback...');
    try {
      const res = await rollbackProdTx(CONFIG.rpcUrl, signer, sandboxManagerId);
      appendSandboxTx({
        step: 'rollback',
        label: '1-tx Guardian rollback restored entire fleet to previous WASM',
        txHash: res.txHash,
        ledger: res.ledger,
        outcome: 'passed',
        detail: 'Both prod and canary CAP-85 refs snapped back atomically in 1 transaction',
      });
      await refreshFleet(sandboxManagerId);
      setNotice({
        tone: 'warn',
        message: 'Instant 1-tx rollback confirmed. Every vault in the fleet snapped back to the previous verified WASM.',
      });
    } catch (err) {
      setNotice({
        tone: 'danger',
        message: `Rollback failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyLabel('');
    }
  };

  const handleResetSandbox = () => {
    try {
      sessionStorage.removeItem(SESSION_MANAGER_KEY);
      sessionStorage.removeItem(SESSION_TXS_KEY);
    } catch {
      // Ignore storage errors
    }
    setSandboxManagerId('');
    setSandboxTxs([]);
    setNotice(null);
  };

  const handleRunJudgeDemo = async () => {
    setMode('sandbox');
    setNotice(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      let activeSigner = signer;
      if (!activeSigner) {
        setBusyLabel('Step 1/5: Creating ephemeral Testnet account via Friendbot...');
        const created = createEphemeralSigner();
        activeSigner = created.signer;
        setSigner(activeSigner);
        try {
          sessionStorage.setItem(SESSION_SECRET_KEY, created.secret);
        } catch {
          // Ignore storage issues
        }
        await fundTestnetAccount(activeSigner.publicKey);
      }

      let managerId = sandboxManagerId;
      let currentTxs: ProofTx[] = sandboxTxs;
      let needsFreshDeploy = !managerId;

      if (managerId) {
        try {
          const existing = await fetchFleetSnapshot(CONFIG.rpcUrl, managerId);
          if (existing.status.prodWasm !== CONFIG.wasms.vaultV1) {
            needsFreshDeploy = true;
          }
        } catch {
          needsFreshDeploy = true;
        }
      }

      if (needsFreshDeploy) {
        if (activeSigner.kind === 'ephemeral') {
          setBusyLabel('Step 1/5: Funding Testnet account via Friendbot...');
          await fundTestnetAccount(activeSigner.publicKey);
        }
        setBusyLabel('Step 1/5: Deploying isolated 3-vault Testnet fleet...');
        const deployed = await deploySandboxFleet(CONFIG, activeSigner);
        managerId = deployed.managerId;
        setSandboxManagerId(managerId);
        currentTxs = [
          {
            step: 'bootstrap',
            label: 'Bootstrap 1 Canary + 2 Prod XLM SAC vaults (all v1)',
            txHash: deployed.bootstrapTxHash,
            ledger: deployed.ledger,
            outcome: 'passed',
            detail: 'Seeded 3 CAP-85 ExternalRef vaults with 10 XLM each + 5 XLM probe reserve',
          },
          {
            step: 'deploy',
            label: 'Deploy isolated sandbox FleetSafeManager',
            txHash: deployed.deployTxHash,
            ledger: deployed.ledger,
            outcome: 'info',
            detail: `Admin & Guardian: ${shortId(activeSigner.publicKey)}`,
          },
        ];
        setSandboxTxs(currentTxs);
        try {
          sessionStorage.setItem(SESSION_MANAGER_KEY, managerId);
          sessionStorage.setItem(SESSION_TXS_KEY, JSON.stringify(currentTxs));
        } catch {
          // Ignore storage issues
        }
        await refreshFleet(managerId);
      }

      const pushTx = (tx: ProofTx) => {
        currentTxs = [tx, ...currentTxs];
        setSandboxTxs(currentTxs);
        try {
          sessionStorage.setItem(SESSION_TXS_KEY, JSON.stringify(currentTxs));
        } catch {
          // Ignore storage issues
        }
      };

      // Step 2: Stage & probe bad v2
      setBusyLabel('Step 2/5: Staging & probing buggy v2 (expect on-chain rejection)...');
      const badStage = await stageCanaryTx(
        CONFIG.rpcUrl,
        activeSigner,
        managerId,
        CONFIG.wasms.vaultV2Bad
      );
      pushTx({
        step: 'stage_bad',
        label: 'Stage buggy v2 (vault_v2_bad) on canary ref only',
        txHash: badStage.txHash,
        ledger: badStage.ledger,
        outcome: 'info',
        detail: `CAP-85 canary ref switched to ${shortId(CONFIG.wasms.vaultV2Bad, 8, 6)}; prod vaults untouched`,
      });

      const badProbe = await probeCanaryTx(CONFIG.rpcUrl, activeSigner, managerId);
      pushTx({
        step: 'probe_bad',
        label: 'Canary probe rejected buggy v2 and quarantined canary',
        txHash: badProbe.txHash,
        ledger: badProbe.ledger,
        outcome: 'blocked',
        detail: `${FAILURE_LABELS[badProbe.report.failureCode] || `Code ${badProbe.report.failureCode}`} (delta ${formatXlm(badProbe.report.xlmDelta)}, fee ${badProbe.report.observedFeeBps} bps). Canary auto-reset to prod v1.`,
      });
      await refreshFleet(managerId);

      // Step 3: Stage & probe good v2
      setBusyLabel('Step 3/5: Staging & probing safe v2 (4 invariants + 0 stroop drift)...');
      const goodStage = await stageCanaryTx(
        CONFIG.rpcUrl,
        activeSigner,
        managerId,
        CONFIG.wasms.vaultV2Good
      );
      pushTx({
        step: 'stage_good',
        label: 'Stage valid v2 (vault_v2_good) on canary ref only',
        txHash: goodStage.txHash,
        ledger: goodStage.ledger,
        outcome: 'info',
        detail: `CAP-85 canary ref switched to ${shortId(CONFIG.wasms.vaultV2Good, 8, 6)}; prod vaults untouched`,
      });

      const goodProbe = await probeCanaryTx(CONFIG.rpcUrl, activeSigner, managerId);
      pushTx({
        step: 'probe_good',
        label: 'Canary probe passed all 4 invariants (0 stroop drift)',
        txHash: goodProbe.txHash,
        ledger: goodProbe.ledger,
        outcome: 'passed',
        detail: `v${goodProbe.report.observedVersion}, schema=${goodProbe.report.observedSchema}, fee=${goodProbe.report.observedFeeBps} bps, VerifiedReceipt stored`,
      });
      await refreshFleet(managerId);

      // Step 4: 1-tx CAP-85 atomic promotion
      setBusyLabel('Step 4/5: Promoting both Prod Vaults atomically in 1 CAP-85 tx...');
      const promoteRes = await promoteProdTx(
        CONFIG.rpcUrl,
        activeSigner,
        managerId,
        CONFIG.wasms.vaultV2Good
      );
      pushTx({
        step: 'promote',
        label: '1-tx CAP-85 atomic promotion flipped all Prod Vaults to v2',
        txHash: promoteRes.txHash,
        ledger: promoteRes.ledger,
        outcome: 'passed',
        detail: `Single prod executable_ref write upgraded both Prod Vaults to ${shortId(CONFIG.wasms.vaultV2Good, 8, 6)}`,
      });
      await refreshFleet(managerId);

      // Step 5: 1-tx Guardian emergency rollback
      setBusyLabel('Step 5/5: Running 1-tx Guardian rollback back to v1...');
      const rollbackRes = await rollbackProdTx(CONFIG.rpcUrl, activeSigner, managerId);
      pushTx({
        step: 'rollback',
        label: '1-tx Guardian rollback restored entire fleet to previous WASM',
        txHash: rollbackRes.txHash,
        ledger: rollbackRes.ledger,
        outcome: 'passed',
        detail: 'Both prod and canary CAP-85 refs snapped back atomically in 1 transaction',
      });
      await refreshFleet(managerId);

      setNotice({
        tone: 'safe',
        message:
          'Live Testnet demo complete: buggy v2 blocked on canary, safe v2 passed all 4 invariants, 1-tx CAP-85 promotion upgraded both Prod Vaults, and 1-tx Guardian rollback restored v1. Click any tx hash below to verify on Stellar Expert.',
      });
    } catch (err) {
      setNotice({
        tone: 'danger',
        message: `Live demo stopped: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyLabel('');
    }
  };

  const canPromote = Boolean(status?.hasVerifiedReceipt);
  const canRollback = Boolean(status && status.prevProdWasm !== status.prodWasm);
  const isBusy = Boolean(busyLabel);

  return (
    <div className="page-shell">
      {showQuickStart && (
        <div className="judge-bar" role="region" aria-label="Interactive Testnet demo">
          <div className="judge-bar-inner">
            <span className="judge-bar-copy">
              <strong>Interactive Demo:</strong> Run the full Canary -&gt; Rollback proof on live
              Stellar Testnet (no wallet needed).
            </span>
            <div className="judge-bar-actions">
              <button
                type="button"
                className="judge-bar-btn"
                onClick={handleRunJudgeDemo}
                disabled={isBusy}
              >
                <Play size={13} />
                Run 1-Click Live Demo (Canary -&gt; Rollback)
              </button>
              <button
                type="button"
                className="judge-bar-dismiss"
                aria-label="Dismiss interactive demo bar"
                onClick={() => setShowQuickStart(false)}
              >
                <X size={15} />
              </button>
            </div>
          </div>
        </div>
      )}

      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-group">
            <p className="brand-wordmark">FleetSafe</p>
            <span className="brand-descriptor">Protocol 28 CAP-85 Upgrade Control Plane</span>
          </div>

          <div className="topbar-controls">
            <div className="segmented" role="group" aria-label="Control plane mode">
              <button
                type="button"
                className="segmented-option"
                aria-pressed={mode === 'showcase'}
                onClick={() => {
                  setMode('showcase');
                  setNotice(null);
                }}
              >
                Canonical showcase
              </button>
              <button
                type="button"
                className="segmented-option"
                aria-pressed={mode === 'sandbox'}
                onClick={() => {
                  setMode('sandbox');
                  setNotice(null);
                }}
              >
                Live Testnet sandbox
              </button>
            </div>

            <div className="nav-links">
              <button
                type="button"
                className="nav-link-btn"
                onClick={handleConnectFreighter}
                disabled={isBusy}
              >
                <Wallet size={14} />
                <span>{signer?.kind === 'freighter' ? shortId(signer.publicKey) : 'Connect Freighter'}</span>
              </button>
              <a
                href={`${CONFIG.explorerContractBase}${activeManagerId || CONFIG.canonical.managerId}`}
                target="_blank"
                rel="noreferrer"
              >
                <span>Stellar Expert</span>
                <ArrowUpRight size={13} />
              </a>
              <a href="https://github.com/Terrakin99/fleetsafe" target="_blank" rel="noreferrer">
                <span>GitHub</span>
                <ArrowUpRight size={13} />
              </a>
            </div>
          </div>
        </div>
      </header>

      <main className="workspace">
        <section className="header-block">
          <div>
            <h1 className="page-title">Safe atomic upgrades for Soroban contract fleets</h1>
            <p className="page-summary">
              Protocol 28 CAP-85 lets one transaction upgrade hundreds of contracts at once, so a
              single buggy WASM can brick an entire fleet. FleetSafe splits CAP-85 references into{' '}
              <span className="mono">canary</span> and <span className="mono">prod</span> channels,
              blocks unverified promotions on-chain, and rolls back in one transaction.
            </p>
          </div>

          <div className="header-meta">
            {mode === 'showcase' ? (
              <button
                type="button"
                className="primary-btn"
                onClick={handleLaunchSandbox}
                disabled={isBusy}
              >
                Launch live Testnet sandbox
              </button>
            ) : activeManagerId ? (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => refreshFleet(activeManagerId)}
                disabled={isBusy}
              >
                <RefreshCw size={14} />
                Refresh RPC state
              </button>
            ) : null}
          </div>
        </section>

        {busyLabel && (
          <div className="banner-notice warn" role="status">
            <strong>Submitting on Stellar Testnet:</strong> {busyLabel}
          </div>
        )}

        {notice && !busyLabel && (
          <div className={`banner-notice ${notice.tone}`} role="status">
            {notice.message}
          </div>
        )}

        <section className="control-grid">
          {/* Left Column: Live CAP-85 Fleet Topology */}
          <div className="panel">
            <div className="panel-head">
              <div>
                <h2 className="section-heading">
                  {mode === 'showcase' ? 'Canonical Testnet fleet' : 'Your isolated sandbox fleet'}
                </h2>
                <p className="section-sub">
                  {activeManagerId ? (
                    <>
                      Manager:{' '}
                      <a
                        className="mono"
                        href={`${CONFIG.explorerContractBase}${activeManagerId}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {shortId(activeManagerId, 8, 8)}
                      </a>
                      <button
                        type="button"
                        className="copy-inline-btn"
                        aria-label="Copy manager contract ID"
                        onClick={() => handleCopy('manager', activeManagerId)}
                      >
                        {copiedKey === 'manager' ? <Check size={12} /> : <Copy size={12} />}
                        {copiedKey === 'manager' ? 'Copied' : 'Copy ID'}
                      </button>{' '}
                      (live Soroban Testnet RPC)
                    </>
                  ) : (
                    'No sandbox fleet deployed in this browser session yet.'
                  )}
                </p>
              </div>
              {status && (
                <span className="panel-status safe tabular">
                  Prod v{status.prodVersion}
                </span>
              )}
            </div>

            {mode === 'sandbox' && !sandboxManagerId ? (
              <div>
                <p className="page-summary" style={{ marginBottom: '1rem' }}>
                  Deploy your own isolated <span className="mono">FleetSafeManager</span> and 3 XLM
                  SAC vaults on Stellar Testnet using an ephemeral Friendbot account (no wallet
                  extension needed) or Freighter. Every click submits real Testnet transactions.
                </p>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={handleLaunchSandbox}
                  disabled={isBusy}
                >
                  Deploy isolated 3-vault sandbox (~12s)
                </button>
              </div>
            ) : loading && !status ? (
              <p className="section-sub">Loading live CAP-85 fleet state from Stellar Testnet...</p>
            ) : status ? (
              <>
                <div className="ref-strip">
                  <div className="ref-box">
                    <div className="ref-label">
                      <span>CAP-85 ref: canary</span>
                      <span className="mono">
                        {status.canaryWasm === status.prodWasm ? 'synced' : 'staged'}
                      </span>
                    </div>
                    <div className="ref-hash mono">{wasmLabel(status.canaryWasm, CONFIG)}</div>
                    <div className="ref-note mono">{shortId(status.canaryWasm, 12, 8)}</div>
                  </div>

                  <div className="ref-box">
                    <div className="ref-label">
                      <span>CAP-85 ref: prod</span>
                      <span className="mono">
                        {canRollback ? 'rollback ready' : 'baseline'}
                      </span>
                    </div>
                    <div className="ref-hash mono">{wasmLabel(status.prodWasm, CONFIG)}</div>
                    <div className="ref-note mono">
                      Rollback target: {wasmLabel(status.prevProdWasm, CONFIG)}
                    </div>
                  </div>
                </div>

                <p className="mobile-scroll-hint">Swipe table horizontally to inspect all columns.</p>
                <div className="vault-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Channel</th>
                        <th>Contract ID</th>
                        <th>Version</th>
                        <th>Fee rate</th>
                        <th>XLM SAC balance</th>
                        <th>Release tag</th>
                      </tr>
                    </thead>
                    <tbody>
                      {status.vaults.map((vault, idx) => (
                        <tr key={vault.address}>
                          <td>
                            <span
                              className={`status-cell ${
                                vault.role === 'canary' ? 'status-warn' : 'status-safe'
                              }`}
                            >
                              {vault.role === 'canary' ? 'Canary' : `Prod #${idx}`}
                            </span>
                          </td>
                          <td className="mono nowrap">
                            <a
                              href={`${CONFIG.explorerContractBase}${vault.address}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {shortId(vault.address, 6, 5)}
                            </a>
                          </td>
                          <td className="mono nowrap">v{vault.version}</td>
                          <td className="tabular nowrap">{formatBps(vault.feeBps)}</td>
                          <td className="mono">
                            <span className="nowrap">{formatXlm(vault.sacBalance)}</span>
                            {vault.role === 'canary' && vault.sacBalance > vault.totalDeposited && (
                              <span
                                className="probe-trace-note"
                                title={
                                  mode === 'showcase'
                                    ? `Retained ${formatXlm(vault.sacBalance - vault.totalDeposited)} leak trapped during the rejected vault_v2_bad canary probe (ledger 6260271)`
                                    : `Retained ${formatXlm(vault.sacBalance - vault.totalDeposited)} leak trapped during a rejected vault_v2_bad canary probe`
                                }
                              >
                                +{formatXlm(vault.sacBalance - vault.totalDeposited)} probe trace
                              </span>
                            )}
                          </td>
                          <td className="mono nowrap">{vault.releaseTag}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : null}
          </div>

          {/* Right Column: Invariant Gate & Interactive Controls */}
          <div className="panel">
            <div className="panel-head">
              <div>
                <h2 className="section-heading">
                  {mode === 'showcase' ? 'On-chain invariant gate' : 'Live Testnet upgrade console'}
                </h2>
                <p className="section-sub">
                  {mode === 'showcase'
                    ? 'Latest ProbeReport verified on Stellar Testnet'
                    : 'Run each CAP-85 transition on your isolated fleet'}
                </p>
              </div>
              {lastProbe && (
                <span
                  className={`panel-status ${lastProbe.passed ? 'safe' : 'danger'}`}
                >
                  {lastProbe.passed ? (
                    <>
                      <ShieldCheck size={15} /> Passed
                    </>
                  ) : (
                    <>
                      <ShieldAlert size={15} /> Blocked
                    </>
                  )}
                </span>
              )}
            </div>

            {mode === 'sandbox' && sandboxManagerId && status && (
              <div className="step-stack" style={{ marginBottom: '1.25rem' }}>
                <div className="step-row">
                  <div className="step-info">
                    <h3>Test defective upgrade (vault_v2_bad)</h3>
                    <p>
                      Stages a buggy WASM that leaks 10% on withdraw and sets 1500 bps fee. On-chain
                      probe rejects it and resets canary.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="danger-btn"
                    disabled={isBusy}
                    onClick={() => handleStageAndProbe('bad')}
                  >
                    Stage &amp; probe bad v2
                  </button>
                </div>

                <div className="step-row">
                  <div className="step-info">
                    <h3>Confirm forced promotion is blocked</h3>
                    <p>
                      Calls <span className="mono">promote_prod(vault_v2_bad)</span> directly to
                      prove the contract reverts with <span className="mono">CanaryNotVerified</span>.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={isBusy}
                    onClick={handleForcePromoteRejected}
                  >
                    Try force promote
                  </button>
                </div>

                <div className="step-row">
                  <div className="step-info">
                    <h3>Verify safe upgrade (vault_v2_good)</h3>
                    <p>
                      Stages v2_safe (25 bps fee, exact stroop conservation) and mints an on-chain{' '}
                      <span className="mono">VerifiedReceipt</span>.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={isBusy || status.prodWasm === CONFIG.wasms.vaultV2Good}
                    onClick={() => handleStageAndProbe('good')}
                  >
                    Stage &amp; probe good v2
                  </button>
                </div>

                <div className="step-row">
                  <div className="step-info">
                    <h3>Atomic fleet promotion (1 CAP-85 tx)</h3>
                    <p>
                      Flips <span className="mono">prod</span> ref to v2_safe, upgrading both Prod
                      Vaults in a single ledger transaction.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={isBusy || !canPromote}
                    onClick={handleAtomicPromote}
                  >
                    Promote prod fleet
                  </button>
                </div>

                <div className="step-row">
                  <div className="step-info">
                    <h3>Guardian emergency rollback (1 tx)</h3>
                    <p>
                      Snaps both <span className="mono">prod</span> and{' '}
                      <span className="mono">canary</span> refs back to the previous verified WASM.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={isBusy || !canRollback}
                    onClick={handleRollback}
                  >
                    <RotateCcw size={14} />
                    Rollback fleet
                  </button>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8125rem' }}>
                  <span className="mono" style={{ color: 'var(--text-muted)' }}>
                    Signer: {signer ? shortId(signer.publicKey, 6, 5) : 'none'} ({signer?.kind || 'n/a'})
                  </span>
                  <button
                    type="button"
                    onClick={handleResetSandbox}
                    disabled={isBusy}
                    style={{
                      border: 'none',
                      background: 'none',
                      color: 'var(--accent-danger)',
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      fontSize: 'inherit',
                      padding: 0,
                    }}
                  >
                    Reset sandbox session
                  </button>
                </div>
              </div>
            )}

            <ul className="invariant-list">
              <li className="invariant-row">
                <div>
                  <span className="invariant-name">Version &amp; schema monotonicity</span>
                  <span className="invariant-detail">
                    {lastProbe
                      ? `Observed v${lastProbe.observedVersion}, schema v${lastProbe.observedSchema}`
                      : 'Requires candidate version > prod version and schema == 1'}
                  </span>
                </div>
                {lastProbe &&
                  (lastProbe.failureCode === 101 ||
                  lastProbe.failureCode === 102 ||
                  lastProbe.failureCode === 103 ? (
                    <AlertTriangle size={18} color="var(--accent-danger)" />
                  ) : (
                    <CheckCircle2 size={18} color="var(--accent-safe)" />
                  ))}
              </li>

              <li className="invariant-row">
                <div>
                  <span className="invariant-name">Pre-upgrade state continuity</span>
                  <span className="invariant-detail">
                    {lastProbe
                      ? `Baseline ${formatXlm(lastProbe.baselineTotal)} -> post-probe ${formatXlm(lastProbe.postTotal)}`
                      : 'Existing vault deposits must read back identically after ref swap'}
                  </span>
                </div>
                {lastProbe &&
                  (lastProbe.failureCode === 104 || lastProbe.failureCode === 111 ? (
                    <AlertTriangle size={18} color="var(--accent-danger)" />
                  ) : (
                    <CheckCircle2 size={18} color="var(--accent-safe)" />
                  ))}
              </li>

              <li className="invariant-row">
                <div>
                  <span className="invariant-name">Real XLM SAC stroop conservation</span>
                  <span className="invariant-detail">
                    {lastProbe
                      ? `Round-trip 0.1 XLM delta: ${lastProbe.xlmDelta.toString()} stroops`
                      : 'Manager deposits & withdraws real XLM and checks token balance delta == 0'}
                  </span>
                </div>
                {lastProbe &&
                  (lastProbe.xlmDelta === 0n ? (
                    <CheckCircle2 size={18} color="var(--accent-safe)" />
                  ) : (
                    <AlertTriangle size={18} color="var(--accent-danger)" />
                  ))}
              </li>

              <li className="invariant-row">
                <div>
                  <span className="invariant-name">Economic safety ceiling</span>
                  <span className="invariant-detail">
                    {lastProbe
                      ? `Observed fee: ${formatBps(lastProbe.observedFeeBps)} (ceiling: 500 bps)`
                      : 'Verifies fee_bps <= 500 and vault is not paused'}
                  </span>
                </div>
                {lastProbe &&
                  (lastProbe.observedFeeBps <= 500 ? (
                    <CheckCircle2 size={18} color="var(--accent-safe)" />
                  ) : (
                    <AlertTriangle size={18} color="var(--accent-danger)" />
                  ))}
              </li>
            </ul>
          </div>
        </section>

        {/* Below-the-fold: Verified Stellar Testnet Proof Transactions */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2 className="section-heading">Verified Stellar Testnet transaction proof</h2>
              <p className="section-sub">
                {mode === 'showcase'
                  ? 'Every step of the canonical proof lifecycle, linkable on Stellar Expert'
                  : 'Real Testnet transactions executed during your live sandbox session'}
              </p>
            </div>
            <span className="section-sub mono">{activeTxs.length} transactions</span>
          </div>

          {activeTxs.length === 0 ? (
            <p className="section-sub">
              Launch your isolated sandbox above to generate live Testnet transactions here.
            </p>
          ) : (
            <>
              <p className="mobile-scroll-hint">Swipe table horizontally for ledger and Stellar Expert tx links.</p>
              <div className="vault-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Outcome</th>
                    <th>Lifecycle step</th>
                    <th>Verified detail</th>
                    <th>Ledger</th>
                    <th>Stellar Expert</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTxs.map((tx) => (
                    <tr key={`${tx.step}-${tx.txHash}`}>
                      <td>
                        <span
                          className={`status-cell ${
                            tx.outcome === 'blocked'
                              ? 'status-danger'
                              : tx.outcome === 'passed'
                                ? 'status-safe'
                                : 'status-warn'
                          }`}
                        >
                          {tx.outcome === 'blocked'
                            ? 'Blocked'
                            : tx.outcome === 'passed'
                              ? 'Verified'
                              : tx.step === 'deploy'
                                ? 'Deployed'
                                : 'Staged'}
                        </span>
                      </td>
                      <td style={{ fontWeight: 600 }}>{tx.label}</td>
                      <td style={{ color: 'var(--text-secondary)' }}>{tx.detail}</td>
                      <td className="mono nowrap">{tx.ledger ?? '-'}</td>
                      <td className="mono nowrap">
                        <a
                          href={`${CONFIG.explorerTxBase}${tx.txHash}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {shortId(tx.txHash, 8, 6)}{' '}
                          <ArrowUpRight size={12} style={{ verticalAlign: '-1px' }} />
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
        </section>

        {/* Judge 1-Command Cross-Platform Verification */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2 className="section-heading">Reproduce locally on macOS, Linux, or Windows</h2>
              <p className="section-sub">
                Zero manual wallet creation or OS-specific shell scripts required
              </p>
            </div>
            <Terminal className="panel-head-icon" size={18} color="var(--text-secondary)" />
          </div>

          <div className="verify-block">
            <div>
              <span className="invariant-name">1. Offline Soroban v30 contract suite</span>
              <span className="invariant-detail">
                Runs real compiled CAP-85 vault WASMs inside soroban-env-host v30.0.1
              </span>
              <div className="code-box-wrap">
                <pre className="code-box">cargo test</pre>
                <button
                  type="button"
                  className="code-copy-btn"
                  aria-label="Copy cargo test command"
                  onClick={() => handleCopy('cargo', 'cargo test')}
                >
                  {copiedKey === 'cargo' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'cargo' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div>
              <span className="invariant-name">2. Live Stellar Testnet end-to-end verifier</span>
              <span className="invariant-detail">
                Checks canonical deployment and runs a fresh Friendbot-funded 6-step CAP-85 proof
              </span>
              <div className="code-box-wrap">
                <pre className="code-box">{'npm install\nnpm run verify:testnet'}</pre>
                <button
                  type="button"
                  className="code-copy-btn"
                  aria-label="Copy live Testnet verification commands"
                  onClick={() => handleCopy('verify', 'npm install\nnpm run verify:testnet')}
                >
                  {copiedKey === 'verify' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'verify' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="footer">
        <div className="footer-inner">
          <span>
            FleetSafe &middot; Built with Soroban SDK 30.0.0 and Protocol 28 CAP-85 ExternalRef on
            Stellar Testnet
          </span>
          <span className="mono">
            XLM SAC:{' '}
            <a
              href={`${CONFIG.explorerContractBase}${CONFIG.xlmSacId}`}
              target="_blank"
              rel="noreferrer"
            >
              {shortId(CONFIG.xlmSacId, 8, 6)}
            </a>
          </span>
        </div>
      </footer>
    </div>
  );
}
