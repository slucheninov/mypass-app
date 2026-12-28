import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { HOME, openBrowser, startBridge, until } from './browser.mjs';
import { serve } from './fixtures.mjs';
import { Observation, scenarios } from './scenarios.mjs';

const output = '/output';
const artifact = name => join(output, name);
const started = performance.now();
const results = {
  schema: 1,
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, headless: false, network: 'none' },
  scenarios: [],
};
let stopServer;
let bridge;
let browser;

async function report() {
  results.durationSeconds = Math.round((performance.now() - started) / 100) / 10;
  await writeFile(artifact('results.json'), JSON.stringify(results, null, 2) + '\n');
}

function record(result) {
  results.scenarios.push(result);
  console.log(`${result.outcome.padEnd(16)} ${result.id} — ${result.evidence}`);
}

async function pair() {
  const popup = await browser.popup({viaKeyboard: false});
  const code = await until('the real bridge pairing challenge', () =>
    bridge.events.find(event => event.pairingCode)?.pairingCode).catch(async error => {
    const diagnostic = await browser.worker.evaluate(() => new Promise(resolve => {
      chrome.runtime.sendNativeMessage('com.mypass.chromehost', {type: 'status'}, reply =>
        resolve(chrome.runtime.lastError?.message || reply?.type));
    }));
    throw new Error(`${error.message}. Chromium native messaging reported ${diagnostic}`);
  });
  await popup.type('#code-input', code);
  await popup.click('#submit-code-btn');
  await bridge.event('paired');
  await until('the pairing panel to close', () => popup.evaluate('document.querySelector("#pairing-panel").hidden'));
  await popup.screenshot(artifact('paired-popup.png'));
  await browser.closePopup();
}

try {
  assert.ok(existsSync('/.dockerenv') && process.env.HOME === HOME, 'Use bash e2e/run.sh');
  await mkdir(HOME, { recursive: true, mode: 0o700 });
  const manifest = JSON.parse(await readFile('/lab/extension/manifest.json', 'utf8'));
  bridge = await startBridge(manifest);
  stopServer = await serve(HOME);
  browser = await openBrowser(bridge.extensionId);
  const browserVersion = await browser.page.evaluate(() => navigator.userAgent);
  results.environment.browser = browserVersion;
  results.environment.host = bridge.host;
  results.environment.shippingHostProbe = bridge.shippingProbe;
  results.environment.presence = 'FakeDeviceUnlock';
  await browser.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://otp.test:8443' });
  await browser.page.goto('https://shop.example.test:8443/plain');
  await pair();
  const protocol = await browser.worker.evaluate(async () => {
    const url = 'https://lab-preflight.test/';
    const login = await sendNativeMessageWithPairing({ type: 'checkSubmittedLogin', url, username: '', password: '' });
    const code = await sendNativeMessageWithPairing({ type: 'getAutomaticTotp', url, id: '' });
    return [login?.message, code?.message];
  });
  assert.deepEqual(protocol, ['invalid request', 'entry not found or domain mismatch'],
    'The lab bridge must recognize checkSubmittedLogin and getAutomaticTotp before scenarios run');

  // An optional prefix filter is for iterating on individual fixtures. Passkey get and picker
  // require passkey-create in the same run because the vault is always new.
  const filters = process.argv.slice(2);
  const suite = scenarios(browser, bridge, artifact)
    .filter(test => !filters.length || filters.some(prefix => test.id.startsWith(prefix)));
  assert.ok(suite.length, 'No scenarios matched the supplied filter');
  for (const test of suite) {
    if (test.reason) {
      record({ id: test.id, name: test.name, outcome: 'not testable', evidence: test.reason });
      continue;
    }
    const before = performance.now();
    const warningStart = browser.warnings.length;
    const result = { id: test.id, name: test.name };
    try {
      result.evidence = await test.verify();
      result.outcome = test.expectedFailure ? 'unexpected pass' : 'pass';
    } catch (error) {
      const known = test.expectedFailure && error instanceof Observation
        && test.expectedFailure.match.test(error.message);
      result.outcome = known ? 'expected failure' : 'fail';
      result.evidence = error.message.split('\n').slice(0, 5).join(' ');
    }
    if (test.expectedFailure) result.expectedFailure = test.expectedFailure.reason;
    const warnings = browser.warnings.slice(warningStart);
    if (warnings.length) result.browserWarnings = warnings;
    result.durationSeconds = Math.round((performance.now() - before) / 100) / 10;
    try {
      result.screenshot = `${test.id}.png`;
      await browser.page.screenshot({path: artifact(result.screenshot), timeout: 3500});
    } catch (error) {
      delete result.screenshot;
      result.screenshotError = error.message;
    }
    record(result);
    await report();
  }
} catch (error) {
  results.fatal = error.stack;
  if (browser) {
    try {
      await browser.page.screenshot({ path: artifact('setup-error.png'), timeout: 3500 });
      const popup = await browser.popupTarget();
      if (popup) {
        const view = await browser.popup({ open: false });
        await view.screenshot(artifact('setup-error-popup.png'));
      }
    } catch { /* Preserve the original setup failure. */ }
  }
  console.error(error);
} finally {
  for (const close of [browser?.close, stopServer, bridge?.close]) {
    try { await close?.(); } catch (error) { results.cleanupError = error.message; }
  }
  await report();
}

if (results.fatal || results.cleanupError ||
    results.scenarios.some(test => ['fail', 'unexpected pass'].includes(test.outcome))) {
  process.exitCode = 1;
}
