// End-to-end Playwright suite: real Halo server + built React 19 UI against the simulated Unraid host.
// Exercises Full mode (mounts + sockets + Unraid API), API-only mode (narrower GraphQL schema), and First-run setup,
// verifying UI workflows, cookie attributes, CSP compliance, mobile layout, and zero console/page/HTTP errors.
import fs from 'node:fs';
import path from 'node:path';
import { startAll } from './harness.mjs';
import { ROOT_PASSWORD, verifyZip } from './fixtures.mjs';
import { qrSvg } from '../server/qr.mjs';

const PW = process.env.PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(PW);
const SHOTS = process.env.SHOTS ?? path.resolve('.shots');
fs.mkdirSync(SHOTS, { recursive: true });

function resolveBrowserExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return undefined;
  } catch {
    // Fall back to system Chromium/Edge/Chrome
  }
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ];
  return candidates.find((p) => fs.existsSync(p));
}

const results = [];
const problems = [];
let currentPage = null;

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log(
      `  ✗ ${name}\n      ${e.message
        .split('\n')
        .slice(0, 8)
        .join('\n      ')}`,
    );
    if (currentPage) {
      await currentPage
        .screenshot({
          path: path.join(
            SHOTS,
            `FAIL-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 50)}.png`,
          ),
        })
        .catch(() => {});
    }
    await currentPage?.keyboard.press('Escape').catch(() => {});
  }
}

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const waitFor = async (fn, msg, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch {
      // Retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out: ${msg}`);
};

const called = (h, pred) => h.fake.calls.some(pred);

async function newPage(browser, h, viewport = { width: 1440, height: 1000 }, scheme = 'dark') {
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (
      m.type() === 'error' &&
      !/fonts\.g|ERR_TUNNEL|ERR_NAME|net::ERR_FAILED|Failed to load resource/.test(m.text())
    ) {
      problems.push(`console: ${m.text()}`);
    }
  });
  const expected = [
    /^401 POST \/api\/auth\/login/,
    /^401 POST \/api\/auth\/2fa\/verify/,
    /^401 POST \/api\/public\/shares\//,
    /^400 POST \/api\/auth\/2fa\/enable/,
    /^403 GET \/api\/system$/,
    /^403 POST \/api\/array\/state/,
    /^429 POST \/api\/auth\/login/,
    /^503 GET \/api\/logs/,
  ];
  page.on('response', (r) => {
    const k = `${r.status()} ${r.request().method()} ${r.url().replace(h.base, '')}`;
    if (r.status() >= 400 && !r.url().includes('fonts.g') && !expected.some((re) => re.test(k))) {
      problems.push(`HTTP ${k}`);
    }
  });
  currentPage = page;
  await page.goto(`${h.base}/`);
  return { ctx, page };
}

const settle = (page) =>
  page
    .waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5000 })
    .catch(() => {});

const go = async (page, hash) => {
  await settle(page);
  await page.evaluate((x) => {
    window.location.hash = x;
  }, hash);
  await page.waitForTimeout(700);
};

const confirmDialog = async (page, typed) => {
  const dlg = page.locator('dialog[open]').last();
  if (typed) await dlg.locator('#confirm-type').fill(typed);
  await dlg.locator('footer button').last().click();
  await page.waitForTimeout(350);
};

const shot = (page, name) =>
  page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });

async function login(page, user, pass) {
  await page.locator('input[name=username]').fill(user);
  await page.locator('input[name=password]').fill(pass);
  await page.locator('button[type=submit]').click();
  await page.waitForTimeout(900);
}

/* ================================================================ FULL MODE */
async function fullMode(browser) {
  console.log('\n■ Full mode (host mounts + sockets + unRAID API)');
  const h = await startAll({ mode: 'full' });
  const { ctx, page } = await newPage(browser, h);
  try {
    await step('login rejects a wrong password', async () => {
      await login(page, 'root', 'wrong-password');
      await page
        .getByRole('alert')
        .filter({ hasText: 'Invalid username or password' })
        .waitFor({ timeout: 4000 });
    });

    await step('login with unRAID root password sets HttpOnly SameSite=Lax halo_session cookie', async () => {
      await page.locator('input[name=password]').fill(ROOT_PASSWORD);
      await page.locator('button[type=submit]').click();
      await page
        .getByRole('heading', { name: /Good (morning|afternoon|evening)|Up late/ })
        .waitFor({ timeout: 5000 });
      const cookies = await ctx.cookies();
      const sess = cookies.find((c) => c.name === 'halo_session');
      assert(
        sess && sess.httpOnly === true && sess.sameSite === 'Lax' && sess.path === '/',
        `unexpected halo_session cookie attributes: ${JSON.stringify(cookies)}`,
      );
    });

    await step('dashboard shows real host, array, docker, VMs, sensors, UPS, notifications', async () => {
      await page.waitForTimeout(2500);
      const text = await page.locator('main').innerText();
      for (const s of [
        'Tower',
        '7.2.0',
        'ASRock B650D4U',
        'Tctl',
        'CPU fan',
        'Disk 1',
        'Cache',
        '2 of 3 running',
        '1 of 2 running',
        'Back-UPS XS 1500G',
        'reallocated sector count is 8',
        'eth0 · 2.5 GbE',
        'RTX 3060 Ti',
        'RTX 4060 Ti',
        'Disk 2 needs attention',
      ]) {
        assert(text.includes(s), `dashboard missing "${s}"`);
      }
      assert(!(await page.locator('main [role=alert]').count()), 'dashboard shows an error card');
      for (const sec of ['Performance', 'Services', 'Storage', 'Activity']) {
        assert(
          (await page.getByRole('heading', { name: sec, level: 2 }).count()) === 1,
          `section ${sec}`,
        );
      }
      const services =
        (await page.locator('section[aria-labelledby="sec-services"]').textContent()) ?? '';
      assert(
        services.includes('Docker') &&
          services.includes('Virtual machines') &&
          services.includes('Windows 11') &&
          services.includes('plex'),
        `Services section must show Docker and VMs: ${services.slice(0, 200)}`,
      );
      await shot(page, 'full-dashboard');
    });

    await step('sidebar: Services puts Virtual machines then Docker then rest; System starts with Tools', async () => {
      const groups = await page.locator('nav[aria-label="Main"] > div').evaluateAll((ds) =>
        ds.map((d) => ({
          g: d.querySelector('.eyebrow')?.textContent,
          items: [...d.querySelectorAll('a')].map((a) => a.textContent),
        })),
      );
      const svc = groups.find((x) => x.g === 'Services');
      assert(
        svc &&
          /^Virtual machines1\/2/.test(svc.items[0] ?? '') &&
          /^Docker2\/3/.test(svc.items[1] ?? ''),
        `Services order (VM then Docker): ${JSON.stringify(svc)}`,
      );
      assert(
        svc.items
          .slice(2)
          .map((t) => t.replace(/\d.*/, ''))
          .join(',') === 'Stacks,Images,Networks,Volumes',
        `Services rest: ${JSON.stringify(svc.items)}`,
      );
      const sysGrp = groups.find((x) => x.g === 'System');
      assert(
        sysGrp && /^Tools/.test(sysGrp.items[0] ?? '') && /^Users & Access/.test(sysGrp.items[1] ?? ''),
        `System group starts with Tools: ${JSON.stringify(sysGrp)}`,
      );
      const disks = groups.flatMap((x) => x.items).find((t) => t.startsWith('Disks'));
      assert(/^Disks & Health1/.test(disks ?? ''), `disk badge: ${disks}`);
    });

    await step('shared polling: one /api/system request stream, not one per widget', async () => {
      let n = 0;
      const on = (r) => {
        if (r.url().endsWith('/api/system')) n++;
      };
      page.on('request', on);
      await page.waitForTimeout(6100);
      page.off('request', on);
      assert(n >= 2 && n <= 4, `expected ~3 requests in 6s at a 2s interval, got ${n}`);
    });

    await step('docker: stop (with confirm), start, restart', async () => {
      await go(page, '#/docker');
      await page.getByRole('button', { name: 'Stop nextcloud' }).click();
      await confirmDialog(page);
      await waitFor(
        () =>
          called(h, (c) => c.kind === 'docker' && c.name === '/nextcloud' && c.action === 'stop'),
        'docker stop nextcloud',
      );
      await page.getByRole('button', { name: 'Start sonarr' }).click();
      await waitFor(
        () =>
          called(h, (c) => c.kind === 'docker' && c.name === '/sonarr' && c.action === 'start'),
        'docker start sonarr',
      );
      await page.getByRole('button', { name: 'Restart plex' }).click();
      await waitFor(
        () =>
          called(h, (c) => c.kind === 'docker' && c.name === '/plex' && c.action === 'restart'),
        'docker restart plex',
      );
      await shot(page, 'full-docker');
    });

    await step('docker: detail modal, logs, pause/resume', async () => {
      await page.getByRole('cell', { name: /^plex/ }).first().click();
      const dlg = page.locator('dialog[open]');
      await dlg.getByRole('tab', { name: 'Logs' }).click();
      await dlg.getByText('listening on port 8080').waitFor({ timeout: 4000 });
      await dlg.getByRole('tab', { name: 'Overview' }).click();
      await dlg.getByRole('button', { name: 'Pause' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'docker' && c.name === '/plex' && c.action === 'pause'),
        'pause plex',
      );
      await dlg.getByRole('button', { name: 'Resume' }).click({ timeout: 8000 });
      await waitFor(
        () =>
          called(h, (c) => c.kind === 'docker' && c.name === '/plex' && c.action === 'unpause'),
        'unpause plex',
      );
      await shot(page, 'full-docker-modal');
    });

    await step('docker: update pulls image and recreates container', async () => {
      await page.locator('dialog[open]').getByRole('button', { name: 'Update' }).click();
      await confirmDialog(page);
      await waitFor(
        () => called(h, (c) => c.action === 'pull' && /pms-docker/.test(c.image)),
        'image pulled',
        8000,
      );
      await waitFor(
        () =>
          called(h, (c) => c.action === 'create' && c.name === 'plex') &&
          called(h, (c) => c.action === 'remove' && /halo-old/.test(c.name)),
        'recreated + old removed',
        8000,
      );
      await page.getByText('plex updated').waitFor({ timeout: 10000 });
      await page.keyboard.press('Escape');
      await settle(page);
      const plex = (
        await page.evaluate(() => fetch('/api/docker').then((r) => r.json()))
      ).find((c) => c.name === 'plex');
      assert(plex.updateAvailable === false, 'Update badge clears after updating');
      await page.getByRole('button', { name: 'Check for updates' }).click();
      await page.getByText('Everything is up to date').waitFor({ timeout: 10000 });
    });

    await step('docker: search and filter chips', async () => {
      await page.locator('main input[type=search]').fill('sonar');
      await page.waitForTimeout(400);
      assert((await page.locator('main tbody tr').count()) === 1, 'search should leave 1 row');
      await page.locator('main input[type=search]').fill('');
      await page.getByRole('button', { name: /^Running/ }).click();
      await page.waitForTimeout(300);
      const n = await page.locator('main tbody tr').count();
      assert(n >= 1 && n <= 3, `running filter rows: ${n}`);
      await page.getByRole('button', { name: /^All/ }).click();
    });

    await step('docker resources: images layer history, custom networks, volumes', async () => {
      await go(page, '#/images');
      await page.getByRole('heading', { name: 'Images', level: 1 }).waitFor();
      await page.getByText('plexinc/pms-docker:latest').first().waitFor();
      await page.getByRole('button', { name: 'History for plexinc/pms-docker:latest' }).click();
      let dlg = page.locator('dialog[open]');
      await dlg.getByRole('heading', { name: 'Image history' }).waitFor();
      await dlg.getByRole('columnheader', { name: 'Created by' }).waitFor();
      await page.keyboard.press('Escape');
      await settle(page);
      await shot(page, 'full-images');

      await go(page, '#/networks');
      await page.getByRole('heading', { name: 'Networks', level: 1 }).waitFor();
      await page.getByRole('button', { name: 'Create network' }).click();
      dlg = page.locator('dialog[open]');
      await dlg.getByLabel('Name').fill('media-net');
      await dlg.locator('footer').getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByText('media-net').first().waitFor();
      await settle(page);
      await shot(page, 'full-networks');

      await go(page, '#/volumes');
      await page.getByRole('heading', { name: 'Volumes', level: 1 }).waitFor();
      await page.getByRole('button', { name: 'Create volume' }).click();
      dlg = page.locator('dialog[open]');
      await dlg.getByLabel('Name').fill('scratch-vol');
      await dlg.locator('footer').getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByText('scratch-vol').first().waitFor();
      await settle(page);
      await shot(page, 'full-volumes');
    });

    await step('stacks & Unraid Appstore: browse catalog, preview Compose, create stack', async () => {
      await go(page, '#/stacks?tab=templates');
      await page.getByText('Immich').first().waitFor({ timeout: 6000 });
      await page.getByText('Ollama').first().waitFor();
      await shot(page, 'full-appstore');

      await page.locator('article', { hasText: 'Ollama' }).getByRole('button', { name: 'Install' }).click();
      let dlg = page.locator('dialog[open]');
      await dlg.getByRole('heading', { name: 'Install Ollama' }).waitFor();
      await dlg.getByRole('radio', { name: 'Compose YAML' }).click();
      await dlg.locator('textarea').first().waitFor();
      const yaml = await dlg.locator('textarea').first().inputValue();
      assert(yaml.includes('ollama/ollama'), `expected Compose YAML preview for Ollama, got: ${yaml}`);
      await dlg.locator('footer').getByRole('button', { name: 'Cancel' }).click();
      await settle(page);

      await go(page, '#/stacks?tab=stacks');
      await page.getByRole('button', { name: 'Custom stack' }).first().click();
      // Arcane-style full-page Stack Workspace editor
      await page.getByLabel('Stack name').fill('demo-stack');
      await page.getByText('Schema: ready').waitFor();
      await shot(page, 'full-stack-workspace');
      await page
        .getByLabel('compose.yaml')
        .fill('services:\n  redis:\n    image: redis:alpine\n');
      // Switch split-button mode to "Create without starting"
      await page.getByRole('button', { name: 'More create options' }).click();
      await page.getByRole('button', { name: 'Create without starting' }).click();
      await page.getByRole('button', { name: 'Create Stack' }).click();
      await page.getByText('demo-stack').first().waitFor();
      await settle(page);
      await shot(page, 'full-stacks');
    });

    await step('docker settings tab: Docker & Prune, Automations, and Diagnostics', async () => {
      await go(page, '#/docker?tab=settings');
      await page.getByText('Prune Options').waitFor();
      await page.getByLabel('Docker Registry', { exact: true }).selectOption('ghcr.io');
      await page.getByRole('radio', { name: 'All Unused' }).first().click();
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes('/api/docker/settings') && r.request().method() === 'PUT' && r.ok(),
        ),
        page.getByRole('button', { name: 'Save changes' }).click(),
      ]);
      await page.getByText('Docker settings saved').last().waitFor();
      // Add a custom registry via modal right inside Docker options
      await page.getByRole('button', { name: 'Add registry' }).click();
      const rDlg = page.locator('dialog[open]');
      await rDlg.getByRole('button', { name: 'GitHub (GHCR)' }).click();
      await rDlg.getByLabel('Username').fill('octocat');
      await rDlg.getByRole('button', { name: 'Add registry' }).click();
      await page.getByText('Registry added').waitFor();
      await page.getByText('ghcr.io · octocat').waitFor();
      await shot(page, 'full-docker-settings');
      // Reset default registry back to Docker Hub so subsequent tests use normal refs
      await page.getByLabel('Docker Registry', { exact: true }).selectOption('');
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes('/api/docker/settings') && r.request().method() === 'PUT' && r.ok(),
        ),
        page.getByRole('button', { name: 'Save changes' }).click(),
      ]);
      await page.getByText('Docker settings saved').last().waitFor();

      await page.getByRole('radio', { name: 'Automations' }).click();
      await page.getByText('Image Update Watcher').waitFor();
      await page.getByText('Scheduled Prune').waitFor();
      await page.getByText('Auto-Heal').waitFor();
      await shot(page, 'full-docker-automations');

      await page.getByRole('radio', { name: 'Diagnostics' }).click();
      await page.getByText('Runtime & Docker Diagnostics').waitFor();
      await page.getByText('Memory / Heap').waitFor();
      await shot(page, 'full-docker-diagnostics');
    });

    await step('images builds tab: Build config, Files IDE, and Build History', async () => {
      await go(page, '#/images?tab=builds');
      await page.getByRole('textbox', { name: 'Build context' }).waitFor();
      await page.getByText('Build output will appear here.').waitFor();
      await shot(page, 'full-images-builds');
      await page.getByText('Build options').click();
      await page.getByRole('textbox', { name: 'Dockerfile' }).waitFor();

      await page.getByRole('tab', { name: 'Files' }).click();
      await page.getByRole('textbox', { name: 'Dockerfile' }).waitFor();
      await shot(page, 'full-images-builds-files');
      await page.getByRole('tab', { name: 'Build History' }).click();
      await page.getByText('Recent image builds').waitFor();
    });

    await step('VMs: pause, resume, shut down (passthrough confirm), start, reboot, force off', async () => {
      await go(page, '#/vms');
      const win = page.locator('article', { hasText: 'Windows 11' });
      await win.getByText('8 vCPU').waitFor();
      await win.getByRole('button', { name: 'Pause' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'vm' && c.id === 'vm:1111' && c.action === 'pause'),
        'vm pause',
      );
      await win.getByRole('button', { name: 'Resume' }).click({ timeout: 8000 });
      await waitFor(() => called(h, (c) => c.kind === 'vm' && c.action === 'resume'), 'vm resume');
      await win.getByRole('button', { name: 'Reboot' }).click({ timeout: 8000 });
      await waitFor(() => called(h, (c) => c.kind === 'vm' && c.action === 'reboot'), 'vm reboot');
      await win.getByRole('button', { name: 'Shut down' }).click();
      await confirmDialog(page);
      await waitFor(() => called(h, (c) => c.kind === 'vm' && c.action === 'stop'), 'vm stop');
      await win.getByRole('button', { name: 'Start' }).click({ timeout: 8000 });
      await waitFor(
        () => called(h, (c) => c.kind === 'vm' && c.id === 'vm:1111' && c.action === 'start'),
        'vm start',
      );
      await win.getByRole('button', { name: 'Force off' }).click({ timeout: 8000 });
      await confirmDialog(page);
      await waitFor(
        () => called(h, (c) => c.kind === 'vm' && c.action === 'forceStop'),
        'vm force stop',
      );
      const ha = page.locator('article', { hasText: 'Home Assistant OS' });
      await ha.getByRole('button', { name: 'Start' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'vm' && c.id === 'vm:2222' && c.action === 'start'),
        'HA start',
      );
      await shot(page, 'full-vms');
    });

    await step('array: parity check start → progress, pause, resume, cancel', async () => {
      await go(page, '#/array');
      await page.getByRole('button', { name: 'Start parity check' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'parity' && c.action === 'start'),
        'parity start',
      );
      await page.getByText('Read-check in progress').waitFor({ timeout: 6000 });
      await page.getByText('5.0%').first().waitFor({ timeout: 4000 });
      await shot(page, 'full-array-parity');
      await page.getByRole('button', { name: 'Pause' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'parity' && c.action === 'pause'),
        'parity pause',
      );
      await page.getByRole('button', { name: 'Resume' }).click({ timeout: 6000 });
      await waitFor(
        () => called(h, (c) => c.kind === 'parity' && c.action === 'resume'),
        'parity resume',
      );
      await page.getByRole('button', { name: 'Cancel', exact: true }).click({ timeout: 6000 });
      await confirmDialog(page);
      await waitFor(
        () => called(h, (c) => c.kind === 'parity' && c.action === 'cancel'),
        'parity cancel',
      );
      await page.getByText('Parity is valid').waitFor({ timeout: 6000 });
    });

    await step('array: spin down / spin up through emhttpd', async () => {
      const row = page.locator('li', { hasText: 'Disk 1' }).filter({ hasText: 'sdc' });
      await row.getByRole('button', { name: 'Spin down' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'emcmd' && c.cmd === 'cmdSpindown' && c.disk === 'disk1'),
        'spin down disk1',
      );
      const row3 = page.locator('li', { hasText: 'Disk 3' }).filter({ hasText: 'sde' });
      await row3.getByRole('button', { name: 'Spin up' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'emcmd' && c.cmd === 'cmdSpinup' && c.disk === 'disk3'),
        'spin up disk3',
      );
    });

    await step('array: stop (type server name) and start', async () => {
      await page.getByRole('button', { name: 'Stop array' }).click();
      const dlg = page.locator('dialog[open]').last();
      assert(
        await dlg.locator('footer button').last().isDisabled(),
        'confirm must be disabled until the name is typed',
      );
      await confirmDialog(page, 'Tower');
      await waitFor(
        () => called(h, (c) => c.kind === 'array' && c.desired === 'STOP'),
        'array stop',
      );
      await page.getByRole('button', { name: 'Start array' }).click({ timeout: 6000 });
      await waitFor(
        () => called(h, (c) => c.kind === 'array' && c.desired === 'START'),
        'array start',
      );
      await page.getByRole('button', { name: 'Stop array' }).waitFor({ timeout: 6000 });
    });

    await step('disks: attention banner + real SMART attributes (SATA and NVMe)', async () => {
      await go(page, '#/disks');
      await page.locator('main').getByText(/need(s)? attention/).waitFor();
      await page.getByRole('cell', { name: /Disk 2/ }).first().click();
      const dlg = page.locator('dialog[open]');
      await dlg.getByText('Reallocated Sector Ct').waitFor();
      assert((await dlg.innerText()).includes('35,120 h'), 'power-on hours from SMART');
      await shot(page, 'full-disk-smart');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await page.getByRole('cell', { name: /Cache/ }).first().click();
      await page.locator('dialog[open]').getByText('Percentage Used').waitFor();
      await page.keyboard.press('Escape');
    });

    await step('users: create operator account, edit, share matrix', async () => {
      await go(page, '#/users');
      await page.getByRole('button', { name: 'Add account' }).first().click();
      const dlg = page.locator('dialog[open]');
      await dlg.getByRole('button', { name: 'Create account' }).click();
      await dlg.getByText('Set a password').waitFor();
      await dlg.locator('input[name=username]').fill('maja');
      await dlg.locator('input[name=password]').fill('Maja-Pass-2026');
      await dlg.getByRole('radio', { name: 'Operator' }).click();
      await dlg.getByRole('button', { name: 'Create account' }).click();
      await page.getByRole('cell', { name: /maja/ }).first().waitFor();
      await page.getByRole('tab', { name: /unRAID users/ }).click();
      await page.getByRole('rowheader', { name: /media/ }).waitFor();
      await shot(page, 'full-users-shares');
    });

    await step('RBAC: operator can run containers but not stop the array or manage users', async () => {
      await page.getByRole('button', { name: 'Sign out' }).first().click();
      await login(page, 'maja', 'Maja-Pass-2026');
      await page.getByRole('heading', { name: /maja/ }).waitFor();
      await go(page, '#/array');
      assert(
        !(await page.getByRole('button', { name: 'Stop array' }).count()),
        'operator must not see Stop array',
      );
      await go(page, '#/users');
      assert(
        !(await page.getByRole('tab', { name: 'Halo accounts' }).count()),
        'operator must not see Halo accounts',
      );
      const r = await page.evaluate(() =>
        fetch('/api/array/state', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-halo': '1' },
          body: '{"desired":"STOP"}',
        }).then((x) => x.status),
      );
      assert(r === 403, `server must refuse (got ${r})`);
    });

    await step('settings: change own password, sign back in with it', async () => {
      await go(page, '#/settings?tab=security');
      await page.getByRole('button', { name: 'Change password' }).click();
      const dlg = page.locator('dialog[open]');
      await dlg.locator('input[name=current]').fill('Maja-Pass-2026');
      await dlg.locator('input[name=next]').fill('Maja-New-Pass-99');
      await dlg.locator('footer').getByRole('button', { name: 'Change password' }).click();
      await page.getByText('Password changed').waitFor();
      await page.getByRole('button', { name: 'Sign out' }).first().click();
      await login(page, 'maja', 'Maja-New-Pass-99');
      await page.getByRole('heading', { name: /maja/ }).waitFor();
      await page.getByRole('button', { name: 'Sign out' }).first().click();
      await login(page, 'root', ROOT_PASSWORD);
      await page.getByRole('heading', { name: /root/ }).waitFor();
    });

    await step('users: change role, disable, delete (type name)', async () => {
      await go(page, '#/users?tab=halo');
      await page.getByRole('button', { name: 'Edit maja' }).click();
      const dlg = page.locator('dialog[open]');
      await dlg.getByRole('radio', { name: 'Viewer' }).click();
      await dlg.getByRole('switch', { name: 'Disable sign-in' }).click();
      await dlg.getByRole('button', { name: 'Save changes' }).click();
      await page.getByText('Disabled').waitFor();
      await page.getByRole('button', { name: 'Delete maja' }).click();
      await confirmDialog(page, 'maja');
      await page.getByText('maja deleted').waitFor();
    });

    await step('backups: create job, run, incremental second run, restore copy', async () => {
      await go(page, '#/backups');
      await page.getByRole('button', { name: 'New backup job' }).click();
      const dlg = page.locator('dialog[open]');
      await dlg.locator('input[name=name]').fill('Appdata nightly');
      await dlg.locator('input[name=source]').fill(`${h.root}/mnt/user/appdata`);
      await dlg.locator('input[name=destination]').fill(`${h.root}/mnt/user/backups/appdata`);
      await dlg.getByRole('button', { name: 'Create job' }).click();
      const card = page.locator('article', { hasText: 'Appdata nightly' });
      await card.waitFor();
      await card.getByRole('button', { name: 'Run now' }).click();
      await card.getByText('Succeeded').waitFor({ timeout: 10000 });
      const snaps1 = fs
        .readdirSync(`${h.root}/mnt/user/backups/appdata`)
        .filter((n) => /^\d{4}-/.test(n));
      assert(snaps1.length === 1, `expected 1 snapshot, got ${snaps1.length}`);
      assert(
        fs.existsSync(`${h.root}/mnt/user/backups/appdata/${snaps1[0]}/plex/library.db`),
        'file copied',
      );
      assert(
        !fs.existsSync(
          `${h.root}/mnt/user/backups/appdata/${snaps1[0]}/nextcloud/cache/tmpfile.tmp`,
        ),
        '*.tmp excluded',
      );
      await page.waitForTimeout(1100);
      await card.getByRole('button', { name: 'Run now' }).click();
      await waitFor(
        () =>
          fs
            .readdirSync(`${h.root}/mnt/user/backups/appdata`)
            .filter((n) => /^\d{4}-/.test(n)).length === 2,
        'second snapshot',
        10000,
      );
      const snaps2 = fs
        .readdirSync(`${h.root}/mnt/user/backups/appdata`)
        .filter((n) => /^\d{4}-/.test(n))
        .sort();
      const a = fs.statSync(`${h.root}/mnt/user/backups/appdata/${snaps2[0]}/plex/library.db`);
      const b = fs.statSync(`${h.root}/mnt/user/backups/appdata/${snaps2[1]}/plex/library.db`);
      assert(a.ino === b.ino, 'unchanged file must be hard-linked between snapshots');
      await card.getByText('Succeeded').waitFor({ timeout: 10000 });
      await card.getByRole('button', { name: 'Restore' }).click();
      const rd = page.locator('dialog[open]');
      await rd.getByRole('radio').first().waitFor();
      await rd.getByRole('button', { name: 'Restore copy' }).click();
      await page.getByText(/Restored \d+ files/).waitFor({ timeout: 8000 });
      await settle(page);
      assert(
        fs.readdirSync(`${h.root}/mnt/user`).some((n) => n.startsWith('appdata.restore-')),
        'restore folder created',
      );
      await shot(page, 'full-backups');
    });

    await step('backups: pause schedule, edit, delete', async () => {
      const card = page.locator('article', { hasText: 'Appdata nightly' });
      await card.getByRole('switch').click();
      await card.getByText('Paused').waitFor();
      await card.getByRole('button', { name: 'Edit' }).click();
      const dlg = page.locator('dialog[open]');
      await dlg.getByRole('button', { name: 'Custom cron' }).click();
      await dlg.locator('input[name=cron]').fill('bad cron');
      await dlg.getByRole('button', { name: 'Save changes' }).click();
      await dlg.getByText('Use 5 fields').waitFor();
      await dlg.locator('input[name=cron]').fill('30 2 * * 1-5');
      await dlg.getByRole('button', { name: 'Save changes' }).click();
      await card.getByText('Cron: 30 2 * * 1-5').waitFor();
      await card.getByRole('button', { name: /^Delete/ }).click();
      await confirmDialog(page);
      await page.getByText('Backup job deleted').waitFor();
    });

    await step('logs: real syslog search, level filter, source filter, export, live tail', async () => {
      await go(page, '#/logs');
      await page.getByText('Accepted publickey').first().waitFor();
      await page.locator('main input[type=search]').fill('ata6');
      await page.waitForTimeout(700);
      const lines = await page.locator('ol[aria-label="Log lines"] > li').allInnerTexts();
      assert(lines.length > 0 && lines.every((l) => l.includes('ata6')), 'search results');
      await page.locator('main input[type=search]').fill('');
      await page.getByRole('button', { name: 'error', exact: true }).click();
      await page.waitForTimeout(700);
      const errs = await page.locator('ol[aria-label="Log lines"] > li').allInnerTexts();
      assert(errs.length > 0 && errs.every((l) => /ERROR/i.test(l)), 'level filter');
      await page.getByRole('button', { name: 'all', exact: true }).click();
      await page.locator('select[aria-label="Filter by source"]').selectOption('smartd');
      await page.waitForTimeout(700);
      assert(
        (await page.locator('ol[aria-label="Log lines"] > li').allInnerTexts()).every((l) =>
          l.includes('smartd'),
        ),
        'source filter',
      );
      await page.locator('select[aria-label="Filter by source"]').selectOption('all');
      const dl = page.waitForEvent('download', { timeout: 4000 });
      await page.getByRole('button', { name: 'Export' }).click();
      assert((await dl).suggestedFilename().startsWith('syslog-'), 'export download');
      fs.appendFileSync(
        `${h.root}/log/syslog`,
        `${new Date().toLocaleString('en-US', { month: 'short' })} ${String(new Date().getDate()).padStart(2, ' ')} ${new Date().toTimeString().slice(0, 8)} Tower halo-test: live tail works\n`,
      );
      await page.getByText('live tail works').waitFor({ timeout: 6000 });
      await shot(page, 'full-logs');
    });

    await step('alerts: mark one read, mark all read', async () => {
      await go(page, '#/logs?tab=alerts');
      await page.getByRole('button', { name: 'Mark read' }).first().click();
      await waitFor(
        () => called(h, (c) => c.kind === 'notification' && c.id === 'n1'),
        'archive n1',
      );
      await page.getByRole('button', { name: 'Mark all read' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'notification' && c.id === 'all'),
        'archive all',
      );
    });

    await step('settings: diagnostics all green, theme + accent switch', async () => {
      await go(page, '#/settings?tab=system');
      await page.getByText(/12 of 12 data sources available/).waitFor({ timeout: 6000 });
      await go(page, '#/settings?tab=appearance');
      await page.getByRole('radio', { name: /Light/ }).click();
      await page.waitForTimeout(500);
      await page.getByRole('radio', { name: /Aurora/ }).click();
      await page.waitForTimeout(400);
      assert(
        await page.evaluate(
          () =>
            document.documentElement.dataset.mode === 'light' &&
            document.documentElement.dataset.accent === 'aurora',
        ),
        'theme applied',
      );
      await shot(page, 'full-settings-light');
      for (const want of ['dark', 'light']) {
        await page.locator('header button[aria-label^="Switch to"]').click();
        await page.waitForTimeout(500);
        assert(
          (await page.evaluate(() => document.documentElement.dataset.mode)) === want,
          `topbar toggle → ${want}`,
        );
      }
      await page.getByRole('radio', { name: /Dark/ }).click();
      await page.getByRole('radio', { name: /Opus/ }).click();
    });

    await step('command palette jumps to a VM', async () => {
      await page.keyboard.press('Control+k');
      await page.locator('dialog[open] input[role=combobox]').fill('windows');
      await page.waitForTimeout(300);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(700);
      assert(page.url().includes('#/vms?q=Windows'), `url ${page.url()}`);
    });

    await step('dashboard quick start: start a stopped VM from the Services section', async () => {
      await go(page, '#/');
      const before = h.fake.calls.filter(
        (c) => c.kind === 'vm' && c.id === 'vm:1111' && c.action === 'start',
      ).length;
      await page
        .locator('section[aria-labelledby="sec-services"]')
        .getByRole('button', { name: 'Start Windows 11' })
        .click({ timeout: 8000 });
      await waitFor(
        () =>
          h.fake.calls.filter(
            (c) => c.kind === 'vm' && c.id === 'vm:1111' && c.action === 'start',
          ).length > before,
        'quick start',
      );
      await page.getByText('Windows 11 started').waitFor();
    });

    const mntU = path.join(h.root, 'mnt/user');
    const PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==',
      'base64',
    );
    fs.writeFileSync(path.join(mntU, 'appdata/plex/poster.png'), PNG);

    await step('files: browse shares, preview + edit a text file, image preview and grid thumbnails', async () => {
      await go(page, '#/files');
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'appdata', exact: true })
        .click();
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'plex', exact: true })
        .click();
      await page.waitForTimeout(500);
      assert(
        page.url().includes('path=appdata%2Fplex') || page.url().includes('path=appdata/plex'),
        `url ${page.url()}`,
      );
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'Preferences.xml', exact: true })
        .click();
      const dlg = page.locator('dialog[open]');
      await dlg.getByText('MachineIdentifier').waitFor();
      await dlg.getByRole('button', { name: 'Edit', exact: true }).click();
      await dlg.locator('textarea').fill('<Preferences MachineIdentifier="edited-in-e2e"/>\n');
      await dlg.getByRole('button', { name: 'Save', exact: true }).click();
      await page.getByText('Saved', { exact: true }).first().waitFor();
      await waitFor(
        () =>
          fs
            .readFileSync(path.join(mntU, 'appdata/plex/Preferences.xml'), 'utf8')
            .includes('edited-in-e2e'),
        'written',
      );
      await page.keyboard.press('Escape');
      await settle(page);
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'poster.png', exact: true })
        .click();
      await waitFor(
        () =>
          page
            .locator('dialog[open] img[alt="poster.png"]')
            .evaluate((i) => i.complete && i.naturalWidth === 2),
        'image preview loads',
      );
      await page.keyboard.press('Escape');
      await settle(page);
      await page.getByRole('button', { name: 'Grid view' }).click();
      await waitFor(
        () =>
          page
            .locator('main img[src*="poster.png"]')
            .evaluate((i) => i.complete && i.naturalWidth === 2),
        'grid thumbnail',
      );
      await shot(page, 'full-files-grid');
      await page.getByRole('button', { name: 'List view' }).click();
    });

    await step('files: upload (button, replace prompt, drag & drop), new folder, rename', async () => {
      await page.locator('input[type=file][multiple]').setInputFiles({
        name: 'hello.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello v1'),
      });
      await waitFor(() => fs.existsSync(path.join(mntU, 'appdata/plex/hello.txt')), 'uploaded');
      await page.getByText(/1 upload complete/).waitFor();
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'hello.txt', exact: true })
        .waitFor();
      await page.locator('input[type=file][multiple]').setInputFiles({
        name: 'hello.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello v2 replaced'),
      });
      await page.locator('dialog[open]').getByText('Replace “hello.txt”?').waitFor();
      await confirmDialog(page);
      await waitFor(
        () => fs.readFileSync(path.join(mntU, 'appdata/plex/hello.txt'), 'utf8') === 'hello v2 replaced',
        'replaced',
      );
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['dropped!'], 'dropped.txt', { type: 'text/plain' }));
        const zone = document.querySelector('section[aria-label="File browser"]');
        for (const t of ['dragenter', 'dragover', 'drop']) {
          zone.dispatchEvent(
            new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }),
          );
        }
      });
      await waitFor(
        () => fs.existsSync(path.join(mntU, 'appdata/plex/dropped.txt')),
        'dropped file uploaded',
      );
      await page.getByRole('button', { name: 'New folder' }).click();
      await page.locator('dialog[open] input[name=name]').fill('e2e-folder');
      await page.locator('dialog[open] footer').getByRole('button', { name: 'Create folder' }).click();
      await waitFor(
        () => fs.statSync(path.join(mntU, 'appdata/plex/e2e-folder')).isDirectory(),
        'folder created',
      );
      await settle(page);
      await page.getByRole('checkbox', { name: 'Select hello.txt' }).click();
      await page
        .getByRole('toolbar', { name: 'Selection actions' })
        .getByRole('button', { name: 'Rename' })
        .click();
      await page.locator('dialog[open] input[name=name]').fill('hello2.txt');
      await page.locator('dialog[open] footer').getByRole('button', { name: 'Rename' }).click();
      await waitFor(
        () =>
          fs.existsSync(path.join(mntU, 'appdata/plex/hello2.txt')) &&
          !fs.existsSync(path.join(mntU, 'appdata/plex/hello.txt')),
        'renamed',
      );
    });

    await step('files: public share page (/s/:token) unlocks with password and sets scoped HttpOnly cookie', async () => {
      const share = await page.evaluate(() =>
        fetch('/api/files/shares', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-halo': '1' },
          body: JSON.stringify({
            root: 'shares',
            path: 'appdata/plex/hello2.txt',
            password: 'Share-Pass-2026',
            note: 'E2E share test',
          }),
        }).then((r) => r.json()),
      );
      assert(share && share.id, 'share created');
      const guestCtx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
      const guestPage = await guestCtx.newPage();
      guestPage.on('pageerror', (e) => problems.push(`share pageerror: ${e.message}`));
      try {
        await guestPage.goto(`${h.base}/s/${share.id}`);
        await guestPage.getByRole('heading', { name: 'hello2.txt' }).waitFor();
        await guestPage.locator('input[name=password]').fill('Share-Pass-2026');
        await guestPage.getByRole('button', { name: 'Unlock' }).click();
        await guestPage.getByRole('link', { name: /Download file/ }).waitFor();
        const guestCookies = await guestCtx.cookies(`${h.base}/api/public/shares/${share.id}`);
        const shCookie = guestCookies.find((c) => c.name.startsWith('halo_sh_'));
        assert(
          shCookie &&
            shCookie.httpOnly === true &&
            shCookie.sameSite === 'Lax' &&
            shCookie.path === `/api/public/shares/${share.id}`,
          `scoped share cookie attributes: ${JSON.stringify(guestCookies)}`,
        );
      } finally {
        await guestCtx.close();
        await page.evaluate(
          (id) => fetch(`/api/files/shares/${id}`, { method: 'DELETE', headers: { 'x-halo': '1' } }),
          share.id,
        );
      }
    });

    await step('files: copy and move with inline clipboard paste, search, folder zip download, delete', async () => {
      await settle(page);
      await page.getByRole('checkbox', { name: 'Select hello2.txt' }).click();
      await page
        .getByRole('toolbar', { name: 'Selection actions' })
        .getByRole('button', { name: 'Copy', exact: true })
        .click();
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'e2e-folder', exact: true })
        .click();
      await page
        .getByRole('toolbar', { name: 'Clipboard actions' })
        .getByRole('button', { name: 'Paste here', exact: true })
        .click();
      await waitFor(
        () =>
          fs.existsSync(path.join(mntU, 'appdata/plex/e2e-folder/hello2.txt')) &&
          fs.existsSync(path.join(mntU, 'appdata/plex/hello2.txt')),
        'copied',
      );
      await page.getByRole('button', { name: 'Up one folder' }).click();
      await page.getByRole('checkbox', { name: 'Select dropped.txt' }).click();
      await page
        .getByRole('toolbar', { name: 'Selection actions' })
        .getByRole('button', { name: 'Move', exact: true })
        .click();
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'e2e-folder', exact: true })
        .click();
      await page
        .getByRole('toolbar', { name: 'Clipboard actions' })
        .getByRole('button', { name: 'Move here', exact: true })
        .click();
      await waitFor(
        () =>
          fs.existsSync(path.join(mntU, 'appdata/plex/e2e-folder/dropped.txt')) &&
          !fs.existsSync(path.join(mntU, 'appdata/plex/dropped.txt')),
        'moved',
      );
      await page.getByRole('button', { name: 'Up one folder' }).click();
      await page.getByRole('checkbox', { name: 'Select e2e-folder' }).waitFor();
      await page.getByRole('searchbox', { name: 'Search files and folders' }).fill('hello');
      await page.getByText(/2 matches for “hello”/).waitFor();
      await page.getByRole('searchbox', { name: 'Search files and folders' }).fill('');
      await page
        .locator('section[aria-label="File browser"]')
        .getByRole('button', { name: 'e2e-folder', exact: true })
        .waitFor();
      await page
        .getByRole('region', { name: 'Uploads' })
        .waitFor({ state: 'detached', timeout: 8000 })
        .catch(() => {});
      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('link', { name: 'Download e2e-folder as zip' }).click(),
      ]);
      const zp = path.join(h.root, 'e2e-folder.zip');
      await dl.saveAs(zp);
      const zip = verifyZip(fs.readFileSync(zp));
      assert(
        dl.suggestedFilename() === 'e2e-folder.zip' &&
          zip.names.includes('e2e-folder/dropped.txt') &&
          zip.names.includes('e2e-folder/hello2.txt'),
        zip.names.join(','),
      );
      await page.getByRole('checkbox', { name: 'Select e2e-folder' }).click();
      await page.getByRole('checkbox', { name: 'Select hello2.txt' }).click();
      await page
        .getByRole('toolbar', { name: 'Selection actions' })
        .getByRole('button', { name: 'Delete' })
        .click();
      await confirmDialog(page, 'delete');
      await waitFor(
        () =>
          !fs.existsSync(path.join(mntU, 'appdata/plex/e2e-folder')) &&
          !fs.existsSync(path.join(mntU, 'appdata/plex/hello2.txt')),
        'deleted',
      );
      await shot(page, 'full-files');
    });

    const { hotp, base32Decode, timeStep } = await import('../server/totp.mjs');
    let secret = '';
    let recovery = [];
    await step('2FA: enrol with QR (matches ISO QR SVG encoder) + recovery codes', async () => {
      await go(page, '#/settings?tab=security');
      await page.getByRole('button', { name: 'Set up two-factor' }).click();
      const dlg = page.locator('dialog[open]');
      const qr = dlg.getByRole('img', { name: /QR code to add root/ });
      await qr.waitFor();
      secret = (await dlg.getByLabel('Setup key').textContent()).replace(/\s/g, '');
      assert(/^[A-Z2-7]{32}$/.test(secret), `secret ${secret}`);
      const expectedUri = `otpauth://totp/Halo%3Aroot?secret=${secret}&issuer=Halo&algorithm=SHA1&digits=6&period=30`;
      const imgInfo = await qr.evaluate((el) => ({
        ok: el.complete && el.naturalWidth > 0 && el.naturalHeight > 0,
        src: el.getAttribute('src') ?? '',
      }));
      assert(
        imgInfo.ok && imgInfo.src.startsWith('data:image/svg+xml;utf8,'),
        `QR image failed to render: ${JSON.stringify(imgInfo)}`,
      );
      const renderedSvg = decodeURIComponent(
        imgInfo.src.slice('data:image/svg+xml;utf8,'.length),
      );
      assert(renderedSvg === qrSvg(expectedUri), 'rendered QR SVG did not match expected otpauth URI');

      await dlg.locator('input[name=otp]').fill('000000');
      await dlg.getByRole('button', { name: 'Verify & turn on' }).click();
      await dlg.getByText(/didn’t match/).waitFor();
      await dlg.locator('input[name=otp]').fill(hotp(base32Decode(secret), timeStep()));
      await dlg.getByRole('button', { name: 'Verify & turn on' }).click();
      const list = dlg.getByRole('list', { name: 'Recovery codes' });
      await list.waitFor();
      recovery = (await list.locator('li').allTextContents()).map((s) => s.trim());
      assert(
        recovery.length === 10 &&
          recovery.every((c) => /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(c)),
        recovery.join(),
      );
      assert(await dlg.getByRole('button', { name: 'Done' }).isDisabled());
      await dlg.getByLabel('I’ve saved my recovery codes').check();
      await dlg.getByRole('button', { name: 'Done' }).click();
      await page.getByText('On — your account is protected').waitFor();
      await shot(page, 'full-security');
    });

    await step('2FA: sign-in asks for a code (wrong code refused), recovery code works', async () => {
      await page.getByRole('button', { name: 'Sign out' }).first().click();
      await login(page, 'root', ROOT_PASSWORD);
      await page.getByRole('heading', { name: 'Two-factor authentication' }).waitFor();
      await page.locator('input[name=otp]').fill('123456');
      await page.getByRole('button', { name: 'Verify' }).click();
      await page.getByRole('alert').filter({ hasText: /code/i }).waitFor();
      await page.locator('input[name=otp]').fill(hotp(base32Decode(secret), timeStep() + 1));
      await page.getByRole('button', { name: 'Verify' }).click();
      await page.getByRole('heading', { name: /root/ }).waitFor();
      await go(page, '#/settings?tab=security');
      await page.getByRole('button', { name: 'Sign out' }).first().click();
      await login(page, 'root', ROOT_PASSWORD);
      await page.locator('input[name=otp]').fill(recovery[0]);
      await page.getByRole('button', { name: 'Verify' }).click();
      await page.getByText('Recovery code used').waitFor();
      await page.getByRole('heading', { name: /root/ }).waitFor();
    });

    await step('security: sessions list, audit log search, admin 2FA policy gates other admins', async () => {
      await go(page, '#/settings?tab=security');
      await page.getByText('This device', { exact: true }).waitFor();
      await page.getByText('9 of 10').waitFor();
      await page.getByRole('searchbox', { name: 'Filter audit log' }).fill('two-factor');
      await page.getByRole('cell', { name: 'Turn on two-factor' }).first().waitFor();
      assert(
        (await page
          .getByRole('row')
          .filter({ hasText: 'Turn on two-factor' })
          .filter({ hasText: 'didn’t match' })
          .count()) === 1,
        'the failed attempt is audited too',
      );
      await page.getByRole('switch', { name: 'Require two-factor for every admin' }).click();
      await page.getByText('Two-factor is now required for admins').waitFor();
      await page.evaluate(() =>
        fetch('/api/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-halo': '1' },
          body: JSON.stringify({
            name: 'admin2',
            role: 'admin',
            description: '',
            password: 'Admin-Two-Pass-1',
          }),
        }),
      );
      const o = await newPage(browser, h, { width: 1280, height: 900 });
      await login(o.page, 'admin2', 'Admin-Two-Pass-1');
      await o.page.getByRole('heading', { name: 'Protect your account' }).waitFor();
      await o.page.getByRole('img', { name: /QR code to add admin2/ }).waitFor();
      const gated = await o.page.evaluate(() => fetch('/api/system').then((r) => r.status));
      assert(gated === 403, `unenrolled admin is gated (got ${gated})`);
      await shot(o.page, 'full-enrol-required');
      await o.ctx.close();
      currentPage = page;
      await page.getByRole('switch', { name: 'Require two-factor for every admin' }).click();
      await page.getByText('Two-factor is optional for admins').waitFor();
      await page.getByRole('button', { name: 'Turn off' }).click();
      await page.locator('dialog[open] input[name=otp]').fill(recovery[1]);
      await page.locator('dialog[open] footer').getByRole('button', { name: 'Turn off' }).click();
      await page.getByText('Off — password only').waitFor();
    });

    await step('notifications: add a webhook channel, test delivery, toggle a rule', async () => {
      const http = await import('node:http');
      const got = [];
      const rx = http.createServer((req, res) => {
        let b = '';
        req.on('data', (c) => (b += c));
        req.on('end', () => {
          got.push(JSON.parse(b));
          res.end('ok');
        });
      });
      await new Promise((r) => rx.listen(18299, '127.0.0.1', r));
      try {
        await go(page, '#/settings?tab=notifications');
        await page.getByRole('button', { name: 'Add channel' }).first().click();
        const dlg = page.locator('dialog[open]');
        await dlg.getByRole('radio', { name: 'Webhook' }).click();
        await dlg.locator('input[name=url]').fill('http://127.0.0.1:18299/hook');
        await dlg.locator('footer').getByRole('button', { name: 'Add channel' }).click();
        await page.getByText('Channel added').waitFor();
        await settle(page);
        await page.getByRole('button', { name: 'Test Webhook' }).click();
        await waitFor(
          () => got.some((m) => m.title === 'Halo test notification' && m.source === 'halo'),
          'test message received',
        );
        await page.getByText(/Delivered/).first().waitFor();
        await page.getByRole('switch', { name: 'Backup finished' }).click();
        await waitFor(
          async () =>
            (await page.evaluate(() => fetch('/api/notify').then((r) => r.json()))).rules
              .backupSucceeded === true,
          'rule saved',
        );
        await shot(page, 'full-notifications');
      } finally {
        rx.close();
      }
    });

    await step('dashboard: customize (hide, reorder), app launcher + custom links, reset', async () => {
      const ctrs = await page.evaluate(() => fetch('/api/docker').then((r) => r.json()));
      const plex = ctrs.find((c) => c.name === 'plex');
      if (plex.state !== 'running') {
        await page.evaluate(
          (id) => fetch(`/api/docker/${id}/start`, { method: 'POST', headers: { 'x-halo': '1' } }),
          plex.id,
        );
      }
      await go(page, '#/');
      const plexTile = page.locator('section[aria-labelledby="sec-apps"] a', { hasText: 'plex' });
      await waitFor(() => plexTile.count(), 'running plex shows as a launchable tile', 8000);
      assert(/:32400\/web$/.test(await plexTile.getAttribute('href')), 'plex web UI resolved');

      await page.getByRole('button', { name: 'Edit links' }).click();
      let dlg = page.locator('dialog[open]');
      await dlg.getByLabel('plex shortcut name').waitFor();
      await dlg.getByRole('button', { name: 'Add link' }).click();
      await dlg.getByLabel('Link 1 name').fill('Router');
      await dlg.getByLabel('Link 1 address').fill('192.168.1.1');
      await dlg.locator('footer').getByRole('button', { name: 'Save links' }).click();
      await page.getByText('Links saved').waitFor();
      assert(
        (await page
          .locator('section[aria-labelledby="sec-apps"] a', { hasText: 'Router' })
          .getAttribute('href')) === 'http://192.168.1.1/',
        'link saved',
      );
      await settle(page);

      await page
        .locator('section[aria-labelledby="sec-apps"]')
        .getByRole('button', { name: 'Edit plex' })
        .click({ force: true });
      dlg = page.locator('dialog[open]');
      await dlg.getByLabel('Display name').fill('Plex Media');
      await dlg.getByLabel('Web address (URL)').fill('https://plex.home.lan');
      await dlg.getByRole('button', { name: 'Save shortcut' }).click();
      await page.getByText('Shortcut updated').waitFor();
      await settle(page);
      const editedPlex = page.locator('section[aria-labelledby="sec-apps"] a', {
        hasText: 'Plex Media',
      });
      assert(
        (await editedPlex.getAttribute('href')) === 'https://plex.home.lan/',
        'container shortcut edited',
      );
      await page
        .locator('section[aria-labelledby="sec-apps"]')
        .getByRole('button', { name: 'Edit Plex Media' })
        .click({ force: true });
      dlg = page.locator('dialog[open]');
      await dlg.getByRole('button', { name: 'Reset to default' }).click();
      await page.getByText('Reset to container defaults').waitFor();
      await settle(page);

      await page.getByRole('button', { name: 'Customize' }).click();
      dlg = page.locator('dialog[open]');
      await dlg.getByRole('switch', { name: /Performance/ }).click();
      await dlg.getByRole('button', { name: 'Move Activity up' }).click();
      await dlg.getByRole('button', { name: 'Save layout' }).click();
      await page.getByText('Dashboard updated').waitFor();
      await settle(page);
      const heads = await page.locator('main .section-head h2').allTextContents();
      assert(heads.join() === 'Apps,Services,Storage,Activity,ZFS Master', heads.join());
      await page.reload();
      await page.waitForTimeout(1500);
      assert(
        (await page.locator('main .section-head h2').allTextContents()).join() ===
          'Apps,Services,Storage,Activity,ZFS Master',
        'layout persisted server-side',
      );
      await page.getByRole('button', { name: 'Customize' }).click();
      dlg = page.locator('dialog[open]');
      await dlg.getByRole('button', { name: 'Reset' }).click();
      await dlg.getByRole('button', { name: 'Save layout' }).click();
      await settle(page);
      assert(
        (await page.locator('main .section-head h2').allTextContents()).join() ===
          'Apps,Performance,Services,Storage,ZFS Master,Activity',
        'reset',
      );
    });

    await step('tools: SSH terminal, maintenance & mover, unRAID settings, devices & CPU pinning, plugins & processes', async () => {
      await go(page, '#/tools');
      await page.getByRole('heading', { name: 'Tools', level: 1 }).waitFor();
      await page.getByRole('button', { name: 'Connect SSH' }).waitFor();
      await shot(page, 'full-tools-ssh');

      await page.getByRole('tab', { name: 'Maintenance' }).click();
      await page.getByText('Home Media Server').waitFor();
      await page.getByText('American Megatrends').waitFor();
      await page.getByRole('button', { name: 'Move now' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'emcmd' && c.cmd === 'cmdStartMover'),
        'mover started',
      );
      await shot(page, 'full-tools-maintenance');

      await page.getByRole('tab', { name: 'unRAID Settings' }).click();
      await page.getByText('Array & disk behavior').waitFor();
      await page.getByText('Daily at 03:40').first().waitFor();
      await shot(page, 'full-tools-settings');

      await page.getByRole('tab', { name: 'Devices & CPU' }).click();
      await page.getByText('4 physical cores · 8 threads').waitFor();
      await page.getByText('Cruzer Fit').waitFor();
      await shot(page, 'full-tools-devices');

      await page.getByRole('tab', { name: 'Plugins & Processes' }).click();
      await page.getByText('community.applications').waitFor();
      await page.getByText('emhttpd').first().waitFor();
      await shot(page, 'full-tools-system');
    });

    await step('PWA: manifest, icons and service worker', async () => {
      const m = await fetch(`${h.base}/manifest.webmanifest`);
      const j = await m.json();
      assert(
        m.headers.get('content-type').includes('manifest+json') &&
          j.display === 'standalone' &&
          j.icons.some((i) => i.purpose === 'maskable'),
        'manifest',
      );
      for (const i of j.icons) {
        const r = await fetch(h.base + i.src);
        assert(r.ok, `${i.src} ${r.status}`);
      }
      const sw = await page.evaluate(() =>
        Promise.race([
          navigator.serviceWorker.ready.then((r) => Boolean(r.active)),
          new Promise((r) => setTimeout(() => r(false), 5000)),
        ]),
      );
      assert(sw, 'service worker active');
      const apiCached = await page.evaluate(
        async () =>
          (await caches.keys()).length &&
          (await (await caches.open((await caches.keys())[0])).keys()).some((r) =>
            r.url.includes('/api/'),
          ),
      );
      assert(!apiCached, 'API responses never cached');
    });

    await step('security: CSRF header required, anonymous requests refused, login throttled', async () => {
      const noHeader = await page.evaluate(() =>
        fetch('/api/array/state', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"desired":"STOP"}',
        }).then((r) => r.status),
      );
      assert(noHeader === 403, `missing X-Halo should be 403 (got ${noHeader})`);
      const anon = await fetch(`${h.base}/api/system`).then((r) => r.status);
      assert(anon === 401, `anonymous should be 401 (got ${anon})`);
      let last = 0;
      for (let i = 0; i < 11; i++) {
        last = await fetch(`${h.base}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-halo': '1' },
          body: JSON.stringify({ username: 'root', password: 'nope' }),
        }).then((r) => r.status);
      }
      assert(last === 429, `brute force should be throttled (got ${last})`);
    });

    await step('mobile layout: drawer navigation, no horizontal scroll', async () => {
      const m = await newPage(browser, h, { width: 390, height: 844 }, 'light');
      await m.ctx.addCookies((await ctx.cookies()).map((c) => ({ ...c })));
      await m.page.goto(`${h.base}/#/`);
      await m.page.reload();
      await m.page.waitForTimeout(2500);
      const tabs = m.page.getByRole('navigation', { name: 'Quick navigation' });
      await tabs.getByRole('link', { name: /^VMs/ }).click();
      await m.page.getByRole('heading', { name: 'Virtual machines', level: 1 }).waitFor();
      assert(
        (await tabs.getByRole('link', { name: /^VMs/ }).getAttribute('aria-current')) === 'page',
        'VMs tab active',
      );
      let w = await m.page.evaluate(() => document.documentElement.scrollWidth);
      assert(w <= 390, `VMs page is ${w}px wide on a 390px screen`);
      await shot(m.page, 'mobile-vms');
      await tabs.getByRole('button', { name: /More pages/ }).click();
      const drawer = m.page.getByRole('complementary', { name: 'Primary' });
      await drawer.getByRole('link', { name: /^Backups/ }).click();
      await m.page.getByRole('heading', { name: 'Backups' }).waitFor();
      await tabs.getByRole('link', { name: /^Home/ }).click();
      await m.page.waitForTimeout(2500);
      w = await m.page.evaluate(() => document.documentElement.scrollWidth);
      assert(w <= 390, `dashboard is ${w}px wide on a 390px screen`);
      await shot(m.page, 'mobile-dashboard');
      await m.ctx.close();
      currentPage = page;
    });
  } finally {
    await ctx.close();
    await h.stop();
  }
}

/* ================================================================ API MODE */
async function apiMode(browser) {
  console.log('\n■ API-only mode (no mounts, no sockets — a narrower unRAID schema)');
  const h = await startAll({ mode: 'api', port: 18090, gqlPort: 18191, upsPort: 13552 });
  const { ctx, page } = await newPage(browser, h);
  try {
    await step('sign in with the seeded admin (HALO_ADMIN_USER)', async () => {
      await login(page, 'admin', 'Admin-Pass-123');
      await page.getByRole('heading', { name: /admin/ }).waitFor();
    });

    await step('dashboard renders from the API despite unknown fields (no 400s)', async () => {
      await page.waitForTimeout(2500);
      const text = await page.locator('main').innerText();
      for (const s of ['AMD Ryzen 9 7950X', '2 of 3 running', 'Disk 1', '1 of 2 running']) {
        assert(text.includes(s), `missing "${s}"`);
      }
      assert(!(await page.locator('main [role=alert]').count()), 'error card on dashboard');
      await shot(page, 'api-dashboard');
    });

    await step('docker via API: start and stop', async () => {
      await go(page, '#/docker');
      await page.getByRole('button', { name: 'Start sonarr' }).click();
      await waitFor(
        () => called(h, (c) => c.kind === 'gql-docker' && c.action === 'start'),
        'gql docker start',
      );
      await page.getByRole('button', { name: 'Stop nextcloud' }).click();
      await confirmDialog(page);
      await waitFor(
        () => called(h, (c) => c.kind === 'gql-docker' && c.action === 'stop'),
        'gql docker stop',
      );
    });

    await step('VMs via API', async () => {
      await go(page, '#/vms');
      await page
        .locator('article', { hasText: 'Home Assistant OS' })
        .getByRole('button', { name: 'Start' })
        .click();
      await waitFor(
        () => called(h, (c) => c.kind === 'vm' && c.id === 'vm:2222' && c.action === 'start'),
        'vm start via api',
      );
    });

    await step('array via API: stop and start', async () => {
      await go(page, '#/array');
      await page.getByRole('button', { name: 'Stop array' }).click();
      await confirmDialog(page, 'Tower');
      await waitFor(
        () => called(h, (c) => c.kind === 'array' && c.desired === 'STOP'),
        'array stop',
      );
      await page.getByRole('button', { name: 'Start array' }).click({ timeout: 8000 });
      await waitFor(
        () => called(h, (c) => c.kind === 'array' && c.desired === 'START'),
        'array start',
      );
    });

    await step('logs page explains the missing mount instead of failing silently', async () => {
      await go(page, '#/logs');
      await page.getByText(/Mount \/var\/log/).waitFor();
    });

    await step('diagnostics lists what is missing with fixes; pruned fields are reported', async () => {
      await go(page, '#/settings?tab=system');
      await page.getByText(/data sources available/).waitFor();
      const t = await page.locator('main').innerText();
      assert(t.includes('Fix: Add path: container /host/proc'), 'fix text');
      assert(/skipped automatically/.test(t) && /baseboard/.test(t), 'pruned fields listed');
      await shot(page, 'api-diagnostics');
    });

    const gqlFails = h.fake.calls.filter((c) => c.kind === 'gql' && !c.ok).length;
    const gqlOk = h.fake.calls.filter((c) => c.kind === 'gql' && c.ok).length;
    console.log(
      `    (unRAID API: ${gqlOk} valid queries, ${gqlFails} rejected-and-pruned attempts)`,
    );
  } finally {
    await ctx.close();
    await h.stop();
  }
}

/* =============================================================== FIRST RUN */
async function firstRun(browser) {
  console.log('\n■ First run (no accounts, no unRAID root login available)');
  const h3 = await startAll({ mode: 'firstrun', port: 18097, gqlPort: 18198, upsPort: 13555 });
  const { ctx, page } = await newPage(browser, h3);
  try {
    await step('setup screen creates the first admin with validation', async () => {
      await page.getByRole('heading', { name: 'Create your admin' }).waitFor();
      await page.locator('input[name=password]').fill('short');
      await page.locator('button[type=submit]').click();
      await page.getByText(/At least 10 characters/).waitFor();
      await page.locator('input[name=username]').fill('ante');
      await page.locator('input[name=password]').fill('Ante-Admin-2026');
      await page.locator('input[name=password2]').fill('Ante-Admin-2026');
      await page.locator('button[type=submit]').click();
      await page.getByRole('heading', { name: /ante/ }).waitFor({ timeout: 5000 });
      const again = await fetch(`${h3.base}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-halo': '1' },
        body: JSON.stringify({ name: 'evil', password: 'Evil-Pass-12345' }),
      }).then((r) => r.status);
      assert(again === 409, `setup must lock after first admin (got ${again})`);
    });
  } finally {
    await ctx.close();
    await h3.stop();
  }
}

const executablePath = resolveBrowserExecutable();
const browser = await chromium.launch(executablePath ? { executablePath } : undefined);
try {
  await fullMode(browser);
  await apiMode(browser);
  await firstRun(browser);
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (problems.length) {
  console.log(`Browser console/network problems:\n  ${[...new Set(problems)].join('\n  ')}`);
}
fs.writeFileSync(
  path.join(SHOTS, 'results.json'),
  JSON.stringify({ results, problems }, null, 2),
);
process.exit(failed.length || problems.length ? 1 : 0);
