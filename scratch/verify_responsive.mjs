import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browserPath = fs.existsSync(CHROME_PATH) ? CHROME_PATH : EDGE_PATH;

const tmpUserDir = path.resolve('scratch/chrome-profile');
fs.mkdirSync(tmpUserDir, { recursive: true });

function waitForUrl(url, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) return resolve(res);
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timeout waiting for ${url}`));
      setTimeout(check, 200);
    };
    check();
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res.exceptionDetails) {
      throw new Error(JSON.stringify(res.exceptionDetails));
    }
    return res.result?.value;
  }
  close() {
    this.ws.close();
  }
}

async function main() {
  const preview = spawn(process.execPath, [path.resolve('node_modules/vite/bin/vite.js'), 'preview', '--port', '4173', '--host', '127.0.0.1', '--strictPort'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browser;
  let cdp;

  try {
    await waitForUrl('http://127.0.0.1:4173/', 12000);
    console.log('Vite preview started at http://127.0.0.1:4173/');

    browser = spawn(browserPath, [
      '--headless=new',
      '--remote-debugging-port=9222',
      '--no-sandbox',
      '--disable-gpu',
      `--user-data-dir=${tmpUserDir}`,
      'about:blank'
    ], { stdio: 'ignore' });

    const targetsRes = await waitForUrl('http://127.0.0.1:9222/json/list', 10000);
    const targets = await targetsRes.json();
    const pageTarget = targets.find(t => t.type === 'page') || targets[0];
    cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: 'http://127.0.0.1:4173/' });
    await new Promise(r => setTimeout(r, 1500));

    const viewports = [320, 375, 390, 430, 768, 1024, 1440];
    let allPassed = true;

    for (const width of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 850,
        deviceScaleFactor: 1,
        mobile: width < 768
      });
      await new Promise(r => setTimeout(r, 250));

      const report = await cdp.evaluate(`(() => {
        const vw = window.innerWidth;
        const docScrollW = document.documentElement.scrollWidth;
        const bodyScrollW = document.body.scrollWidth;
        const overflowEls = [];
        document.querySelectorAll('body *').forEach(el => {
          if (el.closest('.ambient-background') || el.closest('.nav-menu') || el.closest('.cert-modal-backdrop')) return;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return;
          if (rect.right > vw + 1 || rect.left < -1) {
            overflowEls.push({
              tag: el.tagName,
              id: el.id || '',
              className: typeof el.className === 'string' ? el.className : '',
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              vw
            });
          }
        });
        const certGridCols = window.getComputedStyle(document.querySelector('.cert-gallery-grid')).gridTemplateColumns.split(' ').length;
        const projGridCols = window.getComputedStyle(document.querySelector('.projects-grid')).gridTemplateColumns.split(' ').length;
        return { vw, docScrollW, bodyScrollW, certGridCols, projGridCols, overflowCount: overflowEls.length, overflowEls: overflowEls.slice(0, 10) };
      })()`);

      const ok = report.docScrollW <= report.vw && report.overflowCount === 0;
      if (!ok) allPassed = false;
      console.log(`[${ok ? 'PASS' : 'FAIL'}] ${width}px -> innerWidth=${report.vw}, docScrollWidth=${report.docScrollW}, bodyScrollWidth=${report.bodyScrollW}, projCols=${report.projGridCols}, certCols=${report.certGridCols}, overflowEls=${report.overflowCount}`);
      if (report.overflowCount > 0) {
        console.log('  Overflowing elements:', JSON.stringify(report.overflowEls));
      }
    }

    // Test mobile hamburger menu open/close and cert modal at 375px
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 850, deviceScaleFactor: 1, mobile: true });
    await new Promise(r => setTimeout(r, 200));

    const interactionTest = await cdp.evaluate(`(() => {
      const toggle = document.getElementById('nav-toggle');
      const menu = document.getElementById('nav-menu');
      toggle.click();
      const opened = menu.classList.contains('open') && toggle.getAttribute('aria-expanded') === 'true';
      const menuOverflow = menu.getBoundingClientRect().right > window.innerWidth + 1;
      menu.querySelector('a[href="#projects"]').click();
      const closedAfterClick = !menu.classList.contains('open') && toggle.getAttribute('aria-expanded') === 'false';

      const firstCert = document.querySelector('.cert-gallery-card');
      firstCert.click();
      const modal = document.getElementById('cert-viewer-modal');
      const modalOpened = modal.classList.contains('active');
      document.getElementById('cert-modal-close-btn').click();
      const modalClosed = !modal.classList.contains('active');

      const pfp = document.getElementById('profile-user-image');
      const pfpLoaded = pfp.complete && pfp.naturalWidth > 0;
      const certCount = document.querySelectorAll('.cert-gallery-card').length;

      return { opened, menuOverflow, closedAfterClick, modalOpened, modalClosed, pfpLoaded, certCount };
    })()`);

    console.log('Interaction & Media Check:', JSON.stringify(interactionTest));
    if (!allPassed || !interactionTest.opened || interactionTest.menuOverflow || !interactionTest.closedAfterClick || !interactionTest.modalOpened || !interactionTest.modalClosed || !interactionTest.pfpLoaded) {
      process.exitCode = 1;
    }
  } finally {
    try { if (cdp) cdp.close(); } catch {}
    try { if (browser) browser.kill('SIGKILL'); } catch {}
    try { preview.kill('SIGKILL'); } catch {}
    try { fs.rmSync(tmpUserDir, { recursive: true, force: true }); } catch {}
    process.exit(process.exitCode || 0);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
