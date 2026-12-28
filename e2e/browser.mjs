import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

export const HOME = '/tmp/lab';
export const PASSWORD = 'lab-only-master-password';
export const iconSelector = '[data-mypass-inline-icon]';
const extension = '/lab/extension';
const nativeHost = 'com.mypass.chromehost';
const pollMs = 40;

export async function until(description, check, timeout = 3500) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await sleep(pollMs);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}

function shippingHostProbe() {
  const request = Buffer.from('{"type":"getPasskeyProxyStatus"}');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(request.length);
  const stdout = execFileSync('/lab/bin/mypass-host', [], {
    input: Buffer.concat([header, request]), timeout: 5000,
  });
  const reply = JSON.parse(stdout.subarray(4, 4 + stdout.readUInt32LE()).toString());
  if (reply.type === 'error' && reply.message === 'app_not_running') return reply.message;
  if (['pairingRequired', 'passkeyProxyStatus'].includes(reply.type)) return reply.type;
  throw new Error(`The shipping host probe returned an unexpected response type: ${reply.type}`);
}

export async function startBridge(manifest) {
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
  const extensionId = digest.slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  const child = spawn('/lab/bin/browser-lab', { stdio: ['pipe', 'pipe', 'inherit'] });
  const events = [];
  createInterface({ input: child.stdout }).on('line', line => events.push(JSON.parse(line)));
  const event = (name, from = 0) => until(`bridge ${name}`, () =>
    events.slice(from).find(value => value.event === name), 5000);
  try {
    await event('ready');
    const shippingProbe = shippingHostProbe();
    const useRelay = shippingProbe === 'app_not_running';
    const relay = `${HOME}/linux-relay`;
    if (useRelay) await symlink('/lab/bin/browser-lab', relay);
    const directory = `${HOME}/profile/NativeMessagingHosts`;
    await mkdir(directory, { recursive: true });
    await writeFile(`${directory}/${nativeHost}.json`, JSON.stringify({
      name: nativeHost,
      description: 'MyPass disposable lab',
      path: useRelay ? relay : '/lab/bin/mypass-host',
      type: 'stdio',
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }));
    return {
      events, extensionId, event, shippingProbe,
      host: useRelay ? 'production relay with explicit Linux test paths' : 'shipping mypass-host',
      async command(command) {
        const cursor = events.length;
        child.stdin.write(command + '\n');
        await event(command, cursor);
      },
      async close() {
        if (child.exitCode === null) {
          const exit = once(child, 'exit');
          child.stdin.end('quit\n');
          await exit;
        }
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.id = 0;
    this.pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('CDP session closed'));
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return (method, params) => this.send(method, params, sessionId);
  }
}

async function connect() {
  const version = await until('Chromium debugging socket', async () => {
    try {
      const response = await fetch('http://127.0.0.1:9222/json/version');
      return await response.json();
    } catch { return null; }
  });
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return new Cdp(socket);
}

export async function openBrowser(extensionId) {
  const context = await chromium.launchPersistentContext(`${HOME}/profile`, {
    channel: 'chromium',
    headless: false,
    ignoreHTTPSErrors: true,
    viewport: null,
    locale: 'en-US',
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      '--host-resolver-rules=MAP *.test 127.0.0.1',
      '--ignore-certificate-errors',
      '--no-proxy-server',
      '--window-position=0,0',
      '--window-size=1240,880',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=9222',
      '--disable-features=AutofillServerCommunication,PasswordManagerOnboarding',
    ],
  });
  context.setDefaultTimeout(3500);
  const cdp = await connect();
  let worker = context.serviceWorkers().find(worker => worker.url().includes(extensionId));
  if (!worker) worker = await context.waitForEvent('serviceworker', {
    predicate: candidate => candidate.url().includes(extensionId), timeout: 8000,
  });
  const warnings = [];
  context.on('console', message => {
    const text = message.text();
    if (text.startsWith('MyPass:')) warnings.push(text);
  });
  const page = context.pages()[0];
  const pageCdp = await context.newCDPSession(page);
  const popupUrl = `chrome-extension://${extensionId}/popup.html`;

  async function popupTarget() {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.find(target => target.url === popupUrl);
  }

  async function promptTarget() {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.find(target => target.url.startsWith(`chrome-extension://${extensionId}/prompt.html?`));
  }

  async function popup({ open = true, viaKeyboard = true, prompt = false } = {}) {
    if (open && !await popupTarget()) {
      if (viaKeyboard) {
        for (let attempt = 0; attempt < 3 && !await popupTarget(); attempt++) {
          await page.bringToFront();
          execFileSync('python3', ['/lab/keypress.py', 'Control_L', 'Shift_L', 'y']);
          const opened = await until('extension shortcut to open the toolbar popup', popupTarget, 850)
            .catch(error => {
              if (!error.message.startsWith('Timed out waiting for')) throw error;
              return null;
            });
          if (opened) break;
        }
      } else {
        await worker.evaluate(async () => chrome.action.openPopup());
      }
    }
    const target = await until('the actual Chromium toolbar popup', prompt ? promptTarget : popupTarget);
    const send = await cdp.attach(target.targetId);
    async function evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error('Evaluation in toolbar popup failed');
      return result.result.value;
    }
    async function locate(selector, contains) {
      const args = JSON.stringify([selector, contains ?? null]);
      let previous;
      return until(`popup control ${selector}${contains ? ` (${contains})` : ''}`, async () => {
        const point = await evaluate(`(([selector, contains]) => {
          const element = Array.from(document.querySelectorAll(selector)).find(node =>
            node.checkVisibility() && !node.disabled && (!contains || node.textContent.includes(contains)));
          if (!element) return null;
          const {x,y,width,height} = element.getBoundingClientRect();
          const left = x + width/2, top = y + height/2;
          if (!element.contains(document.elementFromPoint(left, top))) return null;
          return {x:left, y:top};
        })(${args})`);
        const stable = point && point.x === previous?.x && point.y === previous?.y;
        previous = point;
        return stable ? point : null;
      });
    }
    async function click(selector, contains, button = 'left') {
      const point = await locate(selector, contains);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button, clickCount: 1 });
      await sleep(60);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, clickCount: 1 });
    }
    return {
      evaluate, locate, click,
      async type(selector, value) {
        await click(selector);
        await send('Input.insertText', { text: value });
      },
      async screenshot(path) {
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        await writeFile(path, Buffer.from(data, 'base64'));
      },
      close: () => cdp.send('Target.closeTarget', { targetId: target.targetId }),
    };
  }

  return {
    context, page, worker, popup, pageCdp, popupTarget, promptTarget, warnings,
    async closePopup() {
      for (const target of [await popupTarget(), await promptTarget()]) {
        if (target) {
          await cdp.send('Target.closeTarget', { targetId: target.targetId });
          await until('the previous extension surface to close', async () =>
            !(await cdp.send('Target.getTargets')).targetInfos.some(info => info.targetId === target.targetId));
        }
      }
    },
    async close() {
      cdp.socket.close();
      await context.close();
    },
  };
}

function attrs(node) {
  const output = {};
  for (let i = 0; i < (node.attributes?.length ?? 0); i += 2) {
    output[node.attributes[i]] = node.attributes[i + 1];
  }
  return output;
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
  for (const shadow of node.shadowRoots ?? []) walk(shadow, visit);
  if (node.contentDocument) walk(node.contentDocument, visit);
}

export async function inlineIcon(scope, locator) {
  const field = await locator.boundingBox();
  if (!field) return null;
  let best = null;
  for (const icon of await scope.locator(iconSelector).all()) {
    const box = await icon.boundingBox();
    if (!box || box.width === 0 || box.height === 0) continue;
    const dy = Math.abs((box.y + box.height / 2) - (field.y + field.height / 2));
    const dx = Math.abs((box.x + box.width / 2) - (field.x + field.width));
    if (dy < field.height / 2 && dx < 55 && (!best || dx < best.distance)) {
      best = { x: box.x + box.width / 2, y: box.y + box.height / 2, distance: dx };
    }
  }
  return best;
}

export async function closedButtons(cdp, scope) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const buttons = [];
  walk(root, host => {
    if (scope === 'page-sheet') {
      let isSheet = false;
      for (const shadow of host.shadowRoots ?? []) {
        walk(shadow, node => { if (attrs(node).id === 'mypass-sheet-title') isSheet = true; });
      }
      if (!isSheet) return;
    } else if (!Object.hasOwn(attrs(host), scope)) return;
    for (const shadow of host.shadowRoots ?? []) {
      walk(shadow, node => { if (node.nodeName === 'BUTTON') buttons.push(node); });
    }
  });
  return Promise.all(buttons.map(async button => {
    try {
      const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: button.backendNodeId });
      const { result } = await cdp.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () {
          const {x,y,width,height} = this.getBoundingClientRect();
          let view = this.ownerDocument.defaultView;
          let left = x + width/2, top = y + height/2;
          while (view.frameElement) {
            const frame = view.frameElement.getBoundingClientRect();
            left += frame.left + view.frameElement.clientLeft;
            top += frame.top + view.frameElement.clientTop;
            view = view.parent;
          }
          return { x:left, y:top, label:this.getAttribute('aria-label') || this.textContent.trim(),
            text:[this.textContent.trim(), ...Array.from(this.querySelectorAll('[data-label]'), n => n.dataset.label)].join(' '),
            className:this.className, visible:this.checkVisibility() && width > 0 && height > 0,
            disabled:this.disabled || this.getAttribute('aria-disabled') === 'true' };
        }`,
        returnByValue: true,
      });
      await cdp.send('Runtime.releaseObject', { objectId: object.objectId });
      return { ...result.value, backendNodeId: button.backendNodeId };
    } catch (error) {
      // A transient retired panel can disappear between the DOM snapshot and the query.
      if (!/node|context|object/i.test(error.message)) throw error;
      return null;
    }
  })).then(values => values.filter(button => button?.visible));
}

export async function shadowClick(browser, scope, label, { stableVisibility = false } = {}) {
  const deadline = Date.now() + 3500;
  const button = await until(`shadow control ${label}`, async () =>
    (await closedButtons(browser.pageCdp, scope)).find(button =>
      !button.disabled && (label.test(button.label) || label.test(button.text) || label.test(button.className))));
  if (!stableVisibility) {
    await browser.page.mouse.click(button.x, button.y);
    return;
  }
  await browser.page.mouse.move(button.x, button.y);
  await clickVisibleApproval(browser.pageCdp, button, Math.max(0, deadline - Date.now()));
}

async function clickVisibleApproval(cdp, button, timeoutMs) {
  // A mounted guard may still refuse consent. Observe the actual button in the renderer,
  // since gaps between animation frames can reset the 500 ms stability window.
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: button.backendNodeId });
  try {
    const { result } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: `function (timeoutMs) {
        const node = this;
        const host = node.getRootNode().host;
        return new Promise(resolve => {
          let visible = false, stableSince, lastFrame, geometry, animation;
          const observerDelay = 100;
          // The extension's observer can report visibility one delivery interval later.
          const stableFor = 500 + observerDelay;
          const observer = new IntersectionObserver(([entry]) => {
            visible = entry.isVisible === true;
            if (!visible) stableSince = undefined;
          }, { trackVisibility: true, delay: observerDelay });
          observer.observe(node);
          const finish = point => {
            clearTimeout(timeout);
            cancelAnimationFrame(animation);
            observer.disconnect();
            resolve(point);
          };
          const timeout = setTimeout(() => finish(null), timeoutMs);
          function sample() {
            const at = performance.now();
            if (!node.isConnected) { finish(null); return; }
            const rect = node.getBoundingClientRect();
            const sheet = host.getBoundingClientRect();
            const next = [rect.x, rect.y, rect.width, rect.height, sheet.x, sheet.y, sheet.width, sheet.height];
            if (!visible || document.hidden) stableSince = undefined;
            else if (stableSince === undefined || at - lastFrame > 100 ||
                next.some((value, i) => Math.abs(value - geometry[i]) > 1)) {
              geometry = next;
              stableSince = at;
            } else if (at - stableSince >= stableFor) {
              const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
              if (document.elementFromPoint(x, y) === host && node.contains(node.getRootNode().elementFromPoint(x, y))) {
                finish({ x, y });
                return;
              }
            }
            lastFrame = at;
            animation = requestAnimationFrame(sample);
          }
          animation = requestAnimationFrame(sample);
        });
      }`,
      arguments: [{ value: timeoutMs }],
      returnByValue: true,
      awaitPromise: true,
    });
    if (!result.value) throw new Error('Timed out waiting for a stably visible passkey approval control');
    const event = { ...result.value, button: 'left', clickCount: 1 };
    await Promise.all([
      cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...event }),
      cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...event }),
    ]);
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId: object.objectId });
  }
}
