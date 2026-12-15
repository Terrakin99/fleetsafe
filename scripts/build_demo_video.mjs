#!/usr/bin/env node
/**
 * Builds the 1920x1080 MP4 demo video for FleetSafe (Stellar Hacks: Full Orbit).
 *
 * Captures REAL live Stellar Testnet UI states from https://fleetsafe-1kv.pages.dev
 * via headless Microsoft Edge CDP, pairs them with real verbatim `cargo test` and
 * `npm run verify:testnet` outputs, and stitches a crisp 5-beat 1080p MP4 with ffmpeg.
 *
 * Usage:
 *   node scripts/build_demo_video.mjs                 # full live capture + render
 *   node scripts/build_demo_video.mjs --skip-capture  # re-render slides/video from existing raw PNGs
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEMO_DIR = path.join(REPO_ROOT, 'demo');
const RAW_DIR = path.join(DEMO_DIR, 'raw');
const FRAMES_DIR = path.join(DEMO_DIR, 'frames');
const OUT_MP4 = path.join(DEMO_DIR, 'fleetsafe_demo.mp4');

const LIVE_URL = process.env.FLEETSAFE_URL || 'https://fleetsafe-1kv.pages.dev';

function findBrowser() {
  const candidates = [
    process.env.BROWSER_PATH,
    process.env.EDGE_PATH,
    // Windows
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    // macOS
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    // Linux
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chromium/Edge/Chrome binary found. Set BROWSER_PATH to your browser executable.');
}

const TOP_VIEWPORT_W = 1520;
const TOP_VIEWPORT_H = 757; // matches 1920x952 stage aspect ratio
const TIMELINE_VIEWPORT_W = 1680;
const TIMELINE_VIEWPORT_H = 836; // fits all 9 Stellar Expert proof rows cleanly
const SANDBOX_VIEWPORT_W = 1800;
const SANDBOX_VIEWPORT_H = 893; // lands cleanly in the blank gap below all 5 sandbox controls + signer footer
const DPR = 1.25; // crisp supersampling for 1080p output without software-compositor stalls

const SKIP_CAPTURE = process.argv.includes('--skip-capture');
const REUSE_SHOWCASE = process.argv.includes('--reuse-showcase');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findFfmpeg() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return 'ffmpeg';
  } catch {
    throw new Error('ffmpeg not found in PATH. Install ffmpeg or set FFMPEG_PATH.');
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function escapeHTML(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        }
      });
    });
  }

  send(method, params = {}, timeoutMs = 20000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async waitFor(fnExpr, timeoutMs = 90000, label = 'condition', failExpr = null) {
    const started = Date.now();
    let lastLog = started;
    while (Date.now() - started < timeoutMs) {
      const ok = await this.evaluate(`Boolean((${fnExpr})())`);
      if (ok) return;
      if (failExpr) {
        const failedMsg = await this.evaluate(`(${failExpr})()`);
        if (failedMsg) {
          throw new Error(`Page reported failure during "${label}": ${failedMsg}`);
        }
      }
      if (Date.now() - lastLog > 12000) {
        const banner = await this.evaluate(
          `document.querySelector('.banner-notice')?.innerText?.trim() || '(no banner)'`,
        );
        console.log(`    ...waiting for ${label} (${Math.round((Date.now() - started) / 1000)}s): ${banner}`);
        lastLog = Date.now();
      }
      await sleep(400);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }

  async clickButtonByText(textSubstring) {
    const clicked = await this.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const target = btns.find((b) => !b.disabled && b.textContent && b.textContent.includes(${JSON.stringify(textSubstring)}));
      if (!target) return false;
      target.scrollIntoView({ block: 'center', behavior: 'instant' });
      target.click();
      return true;
    })()`);
    if (!clicked) {
      throw new Error(`Could not find enabled button containing "${textSubstring}"`);
    }
  }

  async screenshotPng(outPath) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { data } = await this.send(
          'Page.captureScreenshot',
          {
            format: 'png',
            fromSurface: true,
            optimizeForSpeed: true,
          },
          45000,
        );
        fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
        return;
      } catch (err) {
        if (attempt === 2) throw err;
        await sleep(500);
      }
    }
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchEdgeCdp() {
  const port = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsafe-edge-'));
  const proc = spawn(
    findBrowser(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let wsUrl = '';
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // wait for Edge to bind port
    }
    await sleep(250);
  }
  if (!wsUrl) {
    proc.kill();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw new Error('Edge CDP endpoint failed to start.');
  }

  const cdp = new CdpClient(wsUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const cleanup = () => {
    cdp.close();
    try {
      proc.kill();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }, 300);
  };

  return { cdp, cleanup };
}

async function setViewport(cdp, width, height, dpr = 1) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile: false,
  });
}

async function scrollSandboxOptimal(cdp) {
  await cdp.evaluate(`(() => {
    const notice = document.querySelector('.banner-notice');
    const grid = document.querySelector('.control-grid');
    const target = notice || grid;
    if (target) {
      const topbarH = document.querySelector('.topbar')?.getBoundingClientRect().height || 58;
      const y = window.scrollY + target.getBoundingClientRect().top - topbarH - 14;
      window.scrollTo(0, Math.max(0, y));
    }
  })()`);
  await sleep(300);
}

async function clickAndWaitWithRetry(cdp, btnText, waitFn, label, timeoutMs = 90000) {
  const failCheck = `() => {
    const b = document.querySelector('.banner-notice.danger');
    if (!b) return '';
    const txt = b.innerText || '';
    if (txt.includes('failed:') || txt.includes('Could not read')) return txt;
    return '';
  }`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    await cdp.clickButtonByText(btnText);
    try {
      await cdp.waitFor(waitFn, timeoutMs, label, failCheck);
      return;
    } catch (err) {
      if (attempt === 2) throw err;
      console.log(`    Retrying "${btnText}" after transient error: ${err.message}`);
      await sleep(2000);
    }
  }
}

async function captureLiveWebStates(cdp) {
  console.log(`[1/3] Capturing live Stellar Testnet states from ${LIVE_URL} ...`);
  await setViewport(cdp, TOP_VIEWPORT_W, TOP_VIEWPORT_H, DPR);
  await cdp.send('Page.navigate', { url: LIVE_URL });

  // Wait for fonts + live canonical RPC snapshot (3 vaults loaded)
  await cdp.waitFor(
    `() => document.readyState === 'complete' && document.querySelectorAll('.control-grid .data-table tbody tr').length === 3 && document.body.innerText.includes('Prod v2')`,
    45000,
    'canonical Testnet fleet load',
  );
  await cdp.evaluate('document.fonts ? document.fonts.ready : Promise.resolve()');
  await sleep(700);

  if (!REUSE_SHOWCASE) {
    // Shot 02: Canonical showcase top (1520x757 @ 1.25x DPR)
    await cdp.evaluate('window.scrollTo(0, 0)');
    await sleep(300);
    await cdp.screenshotPng(path.join(RAW_DIR, '02_canonical_fleet.png'));
    console.log('  Captured 02_canonical_fleet.png');

    // Shot 03: Verified Stellar Testnet proof timeline (1680x836 @ 1.25x DPR)
    await setViewport(cdp, TIMELINE_VIEWPORT_W, TIMELINE_VIEWPORT_H, DPR);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const headings = Array.from(document.querySelectorAll('h2.section-heading'));
      const proofH = headings.find((h) => h.textContent && h.textContent.includes('Verified Stellar Testnet transaction proof'));
      if (proofH) {
        const panel = proofH.closest('section.panel');
        const topbarH = document.querySelector('.topbar')?.getBoundingClientRect().height || 58;
        const y = window.scrollY + panel.getBoundingClientRect().top - topbarH - 12;
        window.scrollTo(0, Math.max(0, y));
      }
    })()`);
    await sleep(400);
    await cdp.screenshotPng(path.join(RAW_DIR, '03_proof_timeline.png'));
    console.log('  Captured 03_proof_timeline.png');
  } else {
    console.log('  Reusing existing 02_canonical_fleet.png and 03_proof_timeline.png (--reuse-showcase).');
  }

  // Switch to 1800x893 so all 5 sandbox controls + signer footer fit with zero bottom clipping
  await setViewport(cdp, SANDBOX_VIEWPORT_W, SANDBOX_VIEWPORT_H, DPR);
  await sleep(300);

  // Launch Live Testnet Sandbox (deploys real isolated 3-vault fleet on Testnet)
  await cdp.evaluate('window.scrollTo(0, 0)');
  await sleep(250);
  console.log('  Launching live Testnet sandbox (Friendbot + 2 txs)...');
  await clickAndWaitWithRetry(
    cdp,
    'Launch live Testnet sandbox',
    `() => !document.body.innerText.includes('Submitting on Stellar Testnet:') && document.body.innerText.includes('Stage & probe bad v2') && document.body.innerText.includes('Prod v1')`,
    'sandbox fleet deployment',
    120000,
  );
  await sleep(600);
  console.log('  Sandbox fleet live on Testnet.');

  // Shot 04: Stage & probe bad v2 -> catches -0.01 XLM leak & 1500 bps fee
  console.log('  Running Stage & probe bad v2...');
  await clickAndWaitWithRetry(
    cdp,
    'Stage & probe bad v2',
    `() => !document.body.innerText.includes('Submitting on Stellar Testnet:') && document.body.innerText.includes('Blocked on-chain:')`,
    'bad v2 canary rejection',
  );
  await scrollSandboxOptimal(cdp);
  await cdp.screenshotPng(path.join(RAW_DIR, '04_bad_v2_caught.png'));
  console.log('  Captured 04_bad_v2_caught.png');

  // Shot 05: Try force promote -> reverts with CanaryNotVerified (#6)
  console.log('  Running Try force promote...');
  await clickAndWaitWithRetry(
    cdp,
    'Try force promote',
    `() => !document.body.innerText.includes('Submitting on Stellar Testnet:') && document.body.innerText.includes('Confirmed on-chain block:')`,
    'force promote revert',
    60000,
  );
  await scrollSandboxOptimal(cdp);
  await cdp.screenshotPng(path.join(RAW_DIR, '05_force_promote_blocked.png'));
  console.log('  Captured 05_force_promote_blocked.png');

  // Shot 06: Stage & probe good v2 -> passes all 4 invariants (0 stroop drift)
  console.log('  Running Stage & probe good v2...');
  await clickAndWaitWithRetry(
    cdp,
    'Stage & probe good v2',
    `() => !document.body.innerText.includes('Submitting on Stellar Testnet:') && document.body.innerText.includes('Canary passed all 4 invariants')`,
    'good v2 canary pass',
  );
  await scrollSandboxOptimal(cdp);
  await cdp.screenshotPng(path.join(RAW_DIR, '06_good_v2_verified.png'));
  console.log('  Captured 06_good_v2_verified.png');

  // Shot 07: Promote prod fleet -> 1-tx CAP-85 atomic flip v1 -> v2
  console.log('  Running Promote prod fleet (1 CAP-85 tx)...');
  await clickAndWaitWithRetry(
    cdp,
    'Promote prod fleet',
    `() => !document.body.innerText.includes('Submitting on Stellar Testnet:') && document.body.innerText.includes('Atomic fleet promotion confirmed in 1 transaction') && document.body.innerText.includes('Prod v2')`,
    '1-tx atomic prod promotion',
  );
  await scrollSandboxOptimal(cdp);
  await cdp.screenshotPng(path.join(RAW_DIR, '07_atomic_flip.png'));
  console.log('  Captured 07_atomic_flip.png');

  // Shot 08: Rollback fleet -> 1-tx Guardian emergency rollback v2 -> v1
  console.log('  Running Rollback fleet (1 tx)...');
  await clickAndWaitWithRetry(
    cdp,
    'Rollback fleet',
    `() => !document.body.innerText.includes('Submitting on Stellar Testnet:') && document.body.innerText.includes('Instant 1-tx rollback confirmed') && document.body.innerText.includes('Prod v1')`,
    '1-tx guardian rollback',
  );
  await scrollSandboxOptimal(cdp);
  await cdp.screenshotPng(path.join(RAW_DIR, '08_guardian_rollback.png'));
  console.log('  Captured 08_guardian_rollback.png');
}

function loadVerificationLogs() {
  const cargoPath = process.env.CARGO_LOG || path.join(RAW_DIR, 'cargo_test.txt');
  const verifyPath = process.env.VERIFY_LOG || path.join(RAW_DIR, 'verify_testnet.txt');

  if (!fs.existsSync(cargoPath)) {
    console.log('  Running cargo test to capture verbatim CLI proof...');
    const out = execFileSync('cargo', ['test'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 180000,
    });
    fs.writeFileSync(cargoPath, out, 'utf8');
  }
  if (!fs.existsSync(verifyPath)) {
    console.log('  Running node scripts/verify.mjs to capture verbatim Testnet proof...');
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify.mjs')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 180000,
    });
    fs.writeFileSync(verifyPath, out, 'utf8');
  }

  const rawCargo = fs.readFileSync(cargoPath, 'utf8');
  const cargoTestLines = rawCargo
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('test test::') || l.startsWith('test result: ok. 6 passed'));
  if (cargoTestLines.length < 7) {
    throw new Error(`Expected 6 passing tests in ${cargoPath}`);
  }
  const cargoLines = [
    '$ cargo test',
    'running 6 tests',
    ...cargoTestLines.slice(0, 6),
    '',
    cargoTestLines[6],
  ];

  const rawVerify = fs.readFileSync(verifyPath, 'utf8');
  const verifyCleaned = rawVerify
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(
      (l) =>
        l.trim() &&
        !l.startsWith('>') &&
        !l.includes('Explorer:') &&
        !l.includes('Tx: https://'),
    );
  if (!verifyCleaned.some((l) => l.includes('VERIFY OK'))) {
    throw new Error(`Expected VERIFY OK in ${verifyPath}`);
  }
  const verifyLines = ['$ npm run verify:testnet', ...verifyCleaned];

  return { cargoText: cargoLines.join('\n'), verifyText: verifyLines.join('\n') };
}

function frameWrapper({ beatIndex, step, title, caption, accent = '#0d6e52', imagePath, customBodyHTML }) {
  const beats = ['1 Risk', '2 Fleet', '3 Catch', '4 Flip', '5 Verify'];
  const progressPct = Math.round(((beatIndex + 1) / beats.length) * 100);
  const beatPills = beats
    .map((label, idx) => {
      const active = idx === beatIndex;
      const done = idx < beatIndex;
      const bg = active ? accent : done ? '#24302a' : 'transparent';
      const fg = active ? '#ffffff' : done ? '#b9c6be' : '#6f7c74';
      const border = active ? accent : '#2b3630';
      return `<span style="font-family:'IBM Plex Mono',Consolas,monospace;font-size:13px;font-weight:600;padding:4px 9px;border-radius:5px;background:${bg};color:${fg};border:1px solid ${border};white-space:nowrap;">${escapeHTML(label)}</span>`;
    })
    .join('');

  const imgTag = imagePath
    ? `<img src="file:///${imagePath.replace(/\\/g, '/')}" alt="${escapeHTML(title)}" />`
    : customBodyHTML;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600;700&family=Space+Grotesk:wght@400;500;600;700&display=swap" rel="stylesheet" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 1920px; height: 1080px; overflow: hidden;
    background: #f4f5f2; color: #111613;
    font-family: 'Space Grotesk', 'Segoe UI', system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: 'IBM Plex Mono', Consolas, monospace; font-variant-numeric: tabular-nums; }
  .stage {
    width: 1920px; height: 952px; display: flex; align-items: center; justify-content: center;
    background: #f4f5f2; overflow: hidden;
  }
  .stage > img {
    width: 1920px; height: 952px; object-fit: contain; object-position: top center; display: block;
  }
  .progress-track {
    width: 1920px; height: 4px; background: #232c27;
  }
  .progress-fill {
    height: 4px; background: ${accent}; width: ${progressPct}%;
  }
  .caption-bar {
    height: 124px; width: 1920px; background: #111613; color: #f7f8f6;
    padding: 0 44px; display: flex; align-items: center; justify-content: space-between; gap: 22px;
  }
  .cap-left {
    display: flex; align-items: center; gap: 20px; min-width: 0; flex: 1;
  }
  .step-pill {
    background: ${accent}; color: #ffffff; font-weight: 700; font-size: 16px;
    padding: 8px 14px; border-radius: 6px; white-space: nowrap;
    font-family: 'IBM Plex Mono', Consolas, monospace; letter-spacing: 0.02em;
  }
  .cap-text { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .cap-title {
    font-size: 25px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.18;
    color: #ffffff; white-space: nowrap;
  }
  .cap-sub {
    font-size: 18px; color: #c4cec8; line-height: 1.25;
    white-space: nowrap;
  }
  .beat-strip {
    display: flex; align-items: center; gap: 6px; flex-shrink: 0;
  }
</style>
</head>
<body>
  <div class="stage">${imgTag}</div>
  <div class="progress-track"><div class="progress-fill"></div></div>
  <div class="caption-bar">
    <div class="cap-left">
      <span class="step-pill">${escapeHTML(step)}</span>
      <div class="cap-text">
        <div class="cap-title">${escapeHTML(title)}</div>
        <div class="cap-sub">${escapeHTML(caption)}</div>
      </div>
    </div>
    <div class="beat-strip">${beatPills}</div>
  </div>
</body>
</html>`;
}

function hookSlideHTML() {
  return frameWrapper({
    beatIndex: 0,
    step: '01 / THE RISK',
    title: 'One bad CAP-85 upgrade can brick every Soroban vault in one ledger',
    caption: 'FleetSafe adds a canary ref, four on-chain checks, and 1-tx guardian rollback on Testnet.',
    accent: '#b92c25',
    customBodyHTML: `
      <div style="width:1920px;height:952px;background:#f4f5f2;padding:64px 92px;display:flex;flex-direction:column;justify-content:space-between;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <div style="display:flex;align-items:baseline;gap:18px;">
            <span style="font-size:38px;font-weight:700;letter-spacing:-0.03em;color:#111613;">FleetSafe</span>
            <span style="font-size:21px;color:#49544c;font-weight:500;">Protocol 28 CAP-85 Upgrade Control Plane</span>
          </div>
          <span class="mono" style="font-size:17px;font-weight:600;background:#e8f5f0;color:#0d6e52;border:1px solid #b8dfcf;padding:9px 16px;border-radius:6px;">
            STELLAR TESTNET &middot; SOROBAN SDK 30.0.0 &middot; CAP-85
          </span>
        </div>

        <div style="max-width:1540px;">
          <h1 style="font-size:58px;line-height:1.08;letter-spacing:-0.03em;margin:0 0 18px 0;color:#111613;">
            CAP-85 upgrades an entire Soroban fleet in one write. A single faulty WASM hits every vault at once.
          </h1>
          <p style="font-size:24px;color:#49544c;margin:0;line-height:1.42;max-width:1380px;">
            <span class="mono" style="color:#111613;font-weight:600;">ContractExecutable::ExternalRef</span> cuts fleet upgrade overhead to a single manager transaction, but it expands the blast radius to every vault pointing at that ref.
          </p>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:32px;">
          <!-- Left: Unprotected CAP-85 -->
          <div style="background:#ffffff;border:2px solid #e6b8b5;border-radius:12px;padding:34px 36px;display:flex;flex-direction:column;gap:22px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:25px;font-weight:700;color:#111613;">Unprotected CAP-85 ref</span>
              <span class="mono" style="font-size:15px;font-weight:700;color:#b92c25;background:#fcedec;padding:6px 12px;border-radius:5px;">FULL BLAST RADIUS</span>
            </div>
            <div style="display:flex;align-items:center;gap:14px;">
              <div style="background:#fcedec;border:1.5px solid #b92c25;border-radius:8px;padding:16px 20px;flex:1;">
                <div class="mono" style="font-size:14px;color:#b92c25;font-weight:700;">1 WRITE TO prod REF</div>
                <div class="mono" style="font-size:20px;font-weight:700;color:#111613;margin-top:4px;">vault_v2_bad.wasm</div>
                <div style="font-size:15px;color:#616d64;margin-top:4px;">-10% withdraw leak &middot; 1500 bps fee</div>
              </div>
              <div style="font-size:32px;font-weight:700;color:#b92c25;">&rarr;</div>
              <div style="display:flex;flex-direction:column;gap:10px;flex:1;">
                <div style="background:#fcedec;border:1px solid #e6b8b5;border-radius:7px;padding:11px 16px;display:flex;justify-content:space-between;">
                  <span style="font-weight:600;font-size:17px;">Prod Vault #1</span>
                  <span class="mono" style="color:#b92c25;font-weight:700;font-size:15px;">BROKEN</span>
                </div>
                <div style="background:#fcedec;border:1px solid #e6b8b5;border-radius:7px;padding:11px 16px;display:flex;justify-content:space-between;">
                  <span style="font-weight:600;font-size:17px;">Prod Vault #2</span>
                  <span class="mono" style="color:#b92c25;font-weight:700;font-size:15px;">BROKEN</span>
                </div>
                <div style="background:#fcedec;border:1px solid #e6b8b5;border-radius:7px;padding:11px 16px;display:flex;justify-content:space-between;">
                  <span style="font-weight:600;font-size:17px;">Prod Vault #N</span>
                  <span class="mono" style="color:#b92c25;font-weight:700;font-size:15px;">BROKEN</span>
                </div>
              </div>
            </div>
            <div style="font-size:18px;color:#49544c;line-height:1.4;">
              One broken release hits live user deposits across every contract in the same ledger with no on-chain verification gate.
            </div>
          </div>

          <!-- Right: FleetSafe Control Plane -->
          <div style="background:#ffffff;border:2px solid #9fd4c0;border-radius:12px;padding:34px 36px;display:flex;flex-direction:column;gap:22px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:25px;font-weight:700;color:#111613;">FleetSafe two-channel gate</span>
              <span class="mono" style="font-size:15px;font-weight:700;color:#0d6e52;background:#e8f5f0;padding:6px 12px;border-radius:5px;">ON-CHAIN GUARDED</span>
            </div>
            <div style="display:flex;align-items:center;gap:14px;">
              <div style="background:#fdf3e4;border:1.5px solid #d79c4c;border-radius:8px;padding:14px 16px;flex:1;">
                <div class="mono" style="font-size:13px;color:#a15507;font-weight:700;">1. CANARY REF</div>
                <div style="font-size:18px;font-weight:700;color:#111613;margin-top:4px;">Stage &amp; Probe</div>
                <div style="font-size:14px;color:#49544c;margin-top:4px;">Real 0.1 XLM SAC round-trip + 4 checks</div>
              </div>
              <div style="font-size:28px;font-weight:700;color:#0d6e52;">&rarr;</div>
              <div style="background:#e8f5f0;border:1.5px solid #0d6e52;border-radius:8px;padding:14px 16px;flex:1;">
                <div class="mono" style="font-size:13px;color:#0d6e52;font-weight:700;">2. VERIFIED PROD</div>
                <div style="font-size:18px;font-weight:700;color:#111613;margin-top:4px;">1-Tx Atomic Flip</div>
                <div style="font-size:14px;color:#49544c;margin-top:4px;">Locked until VerifiedReceipt passes</div>
              </div>
              <div style="font-size:28px;font-weight:700;color:#0d6e52;">&harr;</div>
              <div style="background:#eceee9;border:1.5px solid #616d64;border-radius:8px;padding:14px 16px;flex:0.85;">
                <div class="mono" style="font-size:13px;color:#111613;font-weight:700;">3. GUARDIAN</div>
                <div style="font-size:18px;font-weight:700;color:#111613;margin-top:4px;">1-Tx Rollback</div>
                <div style="font-size:14px;color:#49544c;margin-top:4px;">Independent key snaps fleet back</div>
              </div>
            </div>
            <div style="font-size:18px;color:#49544c;line-height:1.4;">
              Defective WASMs fail on-chain, auto-reset <span class="mono" style="color:#111613;">canary</span>, and revert unverified <span class="mono" style="color:#111613;">promote_prod()</span> calls before Prod Vaults move.
            </div>
          </div>
        </div>
      </div>
    `,
  });
}

function closingVerifySlideHTML(cargoText, verifyText) {
  return frameWrapper({
    beatIndex: 4,
    step: '05 / VERIFY',
    title: 'Reproduce every check in two commands on macOS, Linux, or Windows',
    caption: 'Run cargo test and npm run verify:testnet, or test live at fleetsafe-1kv.pages.dev.',
    accent: '#0d6e52',
    customBodyHTML: `
      <div style="width:1920px;height:952px;background:#f4f5f2;padding:44px 68px;display:flex;flex-direction:column;justify-content:space-between;gap:22px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-end;">
          <div>
            <div class="mono" style="font-size:15px;font-weight:700;color:#0d6e52;letter-spacing:0.04em;margin-bottom:8px;">JUDGE VERIFICATION PROOF</div>
            <h2 style="font-size:42px;line-height:1.1;letter-spacing:-0.03em;margin:0;color:#111613;">
              Zero manual wallet setup. Passing offline and on live Stellar Testnet.
            </h2>
          </div>
          <span class="mono" style="font-size:16px;font-weight:700;background:#e8f5f0;color:#0d6e52;border:1px solid #b8dfcf;padding:8px 16px;border-radius:6px;">
            6/6 CARGO TESTS &middot; 6/6 TESTNET PROOF
          </span>
        </div>

        <div style="display:grid;grid-template-columns:0.92fr 1.28fr;gap:22px;flex:1;min-height:0;">
          <div style="background:#111613;border:1px solid #2b352f;border-radius:10px;padding:24px 26px;display:flex;flex-direction:column;gap:14px;">
            <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #26302a;padding-bottom:12px;">
              <span class="mono" style="font-size:16.5px;font-weight:700;color:#f7f8f6;">1. Offline Soroban v30 Contract Suite</span>
              <span class="mono" style="font-size:13.5px;font-weight:700;color:#4de3a4;background:#163326;padding:4px 10px;border-radius:4px;">EXIT 0 &middot; 6/6 PASS</span>
            </div>
            <pre class="mono" style="margin:0;color:#dce6e0;font-size:14.5px;line-height:1.58;white-space:pre-wrap;overflow:hidden;">${escapeHTML(cargoText)}</pre>
          </div>

          <div style="background:#111613;border:1px solid #2b352f;border-radius:10px;padding:24px 26px;display:flex;flex-direction:column;gap:14px;">
            <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #26302a;padding-bottom:12px;">
              <span class="mono" style="font-size:16.5px;font-weight:700;color:#f7f8f6;">2. Live Stellar Testnet Verifier</span>
              <span class="mono" style="font-size:13.5px;font-weight:700;color:#4de3a4;background:#163326;padding:4px 10px;border-radius:4px;">EXIT 0 &middot; VERIFY OK</span>
            </div>
            <pre class="mono" style="margin:0;color:#dce6e0;font-size:13.8px;line-height:1.52;white-space:pre;overflow:hidden;">${escapeHTML(verifyText)}</pre>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr 1.35fr;gap:18px;">
          <div style="background:#ffffff;border:1px solid #d8dcd3;border-radius:10px;padding:18px 22px;">
            <div style="font-size:14px;font-weight:600;color:#616d64;margin-bottom:4px;">Live Control Plane</div>
            <div class="mono" style="font-size:20px;font-weight:700;color:#0d6e52;">https://fleetsafe-1kv.pages.dev</div>
          </div>
          <div style="background:#ffffff;border:1px solid #d8dcd3;border-radius:10px;padding:18px 22px;">
            <div style="font-size:14px;font-weight:600;color:#616d64;margin-bottom:4px;">GitHub Repository (MIT)</div>
            <div class="mono" style="font-size:20px;font-weight:700;color:#0d6e52;">github.com/Terrakin99/fleetsafe</div>
          </div>
          <div style="background:#ffffff;border:1px solid #d8dcd3;border-radius:10px;padding:18px 22px;">
            <div style="font-size:14px;font-weight:600;color:#616d64;margin-bottom:4px;">Canonical Testnet FleetSafeManager</div>
            <div class="mono" style="font-size:16.5px;font-weight:600;color:#111613;">CAEN6SUC5HVEGWNE6WBDP4HMVDIC3DG7TMZFNJDVKFHZY3NSUSB22EPQ</div>
          </div>
        </div>
      </div>
    `,
  });
}

async function renderHtmlSlide(cdp, html, outPng) {
  const tmpHtml = path.join(FRAMES_DIR, '_slide.html');
  fs.writeFileSync(tmpHtml, html, 'utf8');
  await setViewport(cdp, 1920, 1080, 1);
  await cdp.send('Page.navigate', { url: 'file:///' + tmpHtml.replace(/\\/g, '/') });
  await cdp.waitFor(`() => document.readyState === 'complete'`, 15000, 'slide render');
  await cdp.evaluate('document.fonts ? document.fonts.ready : Promise.resolve()');
  await sleep(250);
  await cdp.screenshotPng(outPng);
}

async function main() {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.mkdirSync(FRAMES_DIR, { recursive: true });

  const { cdp, cleanup } = await launchEdgeCdp();
  try {
    if (!SKIP_CAPTURE) {
      await captureLiveWebStates(cdp);
    } else {
      console.log('[1/3] Skipping live web capture (--skip-capture), reusing raw PNGs...');
    }

    console.log('[2/3] Rendering 9 1080p storyboard frames...');
    const { cargoText, verifyText } = loadVerificationLogs();

    const slides = [
      {
        name: 'slide_01_hook.png',
        duration: 10.0,
        html: hookSlideHTML(),
      },
      {
        name: 'slide_02_canonical.png',
        duration: 8.0,
        html: frameWrapper({
          beatIndex: 1,
          step: '02 / LIVE FLEET',
          title: 'Live canonical fleet on Stellar Testnet at fleetsafe-1kv.pages.dev',
          caption: 'Reads live Soroban RPC state: FleetSafeManager, 3 XLM SAC vaults, and the latest ProbeReport.',
          accent: '#0d6e52',
          imagePath: path.join(RAW_DIR, '02_canonical_fleet.png'),
        }),
      },
      {
        name: 'slide_03_timeline.png',
        duration: 8.5,
        html: frameWrapper({
          beatIndex: 1,
          step: '02 / PROOF LOG',
          title: 'Nine verified Testnet transactions linked directly to Stellar Expert',
          caption: 'Ledgers 6260268 to 6260278 record bad v2 block, good v2 pass, 1-tx flip, and 1-tx rollback.',
          accent: '#0d6e52',
          imagePath: path.join(RAW_DIR, '03_proof_timeline.png'),
        }),
      },
      {
        name: 'slide_04_bad_caught.png',
        duration: 10.5,
        html: frameWrapper({
          beatIndex: 2,
          step: '03 / BAD V2',
          title: 'probe_canary() catches the -0.01 XLM leak and 1500 bps fee on-chain',
          caption: 'Canary auto-resets to v1 right after the failed check. Both Prod Vaults stay untouched on v1.',
          accent: '#b92c25',
          imagePath: path.join(RAW_DIR, '04_bad_v2_caught.png'),
        }),
      },
      {
        name: 'slide_05_force_blocked.png',
        duration: 9.5,
        html: frameWrapper({
          beatIndex: 2,
          step: '03 / BLOCKED',
          title: 'Direct promote_prod(vault_v2_bad) reverts with CanaryNotVerified (#6)',
          caption: 'Without a VerifiedReceipt on-chain, the manager refuses to touch the prod reference.',
          accent: '#b92c25',
          imagePath: path.join(RAW_DIR, '05_force_promote_blocked.png'),
        }),
      },
      {
        name: 'slide_06_good_verified.png',
        duration: 10.0,
        html: frameWrapper({
          beatIndex: 3,
          step: '04 / PASSED',
          title: 'v2-good passes all four on-chain invariants with 0 stroop drift',
          caption: 'Real 0.1 XLM SAC round-trip balances to the stroop at 25 bps fee, unlocking prod promotion.',
          accent: '#0d6e52',
          imagePath: path.join(RAW_DIR, '06_good_v2_verified.png'),
        }),
      },
      {
        name: 'slide_07_atomic_flip.png',
        duration: 10.0,
        html: frameWrapper({
          beatIndex: 3,
          step: '04 / 1-TX FLIP',
          title: 'One CAP-85 transaction flips both Prod Vaults from v1 to v2',
          caption: 'A single prod executable_ref write upgrades every Prod Vault atomically with deposits intact.',
          accent: '#0d6e52',
          imagePath: path.join(RAW_DIR, '07_atomic_flip.png'),
        }),
      },
      {
        name: 'slide_08_rollback.png',
        duration: 10.0,
        html: frameWrapper({
          beatIndex: 3,
          step: '04 / ROLLBACK',
          title: 'Guardian rollback snaps the entire fleet back to v1 in one transaction',
          caption: 'rollback_prod() restores prod and canary CAP-85 refs to prev_prod_wasm in 1 tx.',
          accent: '#a15507',
          imagePath: path.join(RAW_DIR, '08_guardian_rollback.png'),
        }),
      },
      {
        name: 'slide_09_verify_close.png',
        duration: 10.5,
        html: closingVerifySlideHTML(cargoText, verifyText),
      },
    ];

    for (const sl of slides) {
      const outPng = path.join(FRAMES_DIR, sl.name);
      await renderHtmlSlide(cdp, sl.html, outPng);
      console.log(`  Rendered ${sl.name}`);
    }

    // Clean up temporary _slide.html
    const tmpHtml = path.join(FRAMES_DIR, '_slide.html');
    if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml);

    console.log('[3/3] Encoding 1920x1080 MP4 with ffmpeg xfade transitions...');
    const ffmpeg = findFfmpeg();
    const inputs = [];
    for (const sl of slides) {
      inputs.push('-loop', '1', '-t', String(sl.duration), '-i', path.join(FRAMES_DIR, sl.name));
    }

    const fade = 0.5;
    let offset = 0;
    const filters = [];
    for (let i = 0; i < slides.length; i++) {
      filters.push(`[${i}:v]fps=30,format=yuv420p,setsar=1[v${i}]`);
    }
    let prev = 'v0';
    for (let i = 1; i < slides.length; i++) {
      offset += slides[i - 1].duration - fade;
      const outLabel = i === slides.length - 1 ? 'vout' : `vx${i}`;
      filters.push(
        `[${prev}][v${i}]xfade=transition=fade:duration=${fade}:offset=${offset.toFixed(2)}[${outLabel}]`,
      );
      prev = outLabel;
    }

    const ffArgs = [
      '-y',
      ...inputs,
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[vout]',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      OUT_MP4,
    ];
    execFileSync(ffmpeg, ffArgs, { stdio: 'inherit', timeout: 180000 });

    const sizeMB = (fs.statSync(OUT_MP4).size / (1024 * 1024)).toFixed(2);
    const totalSec = (offset + slides[slides.length - 1].duration).toFixed(1);
    console.log(`\nDONE: ${OUT_MP4} (${sizeMB} MB, ${totalSec}s)`);
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
