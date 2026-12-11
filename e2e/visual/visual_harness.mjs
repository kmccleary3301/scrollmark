#!/usr/bin/env node
/* global process, console, window, document, localStorage */
/**
 * Scrollmark visual harness: renders a built userscript over mock X.com dark/light host pages with
 * synthetic bookmarks and captures PNG screenshots of every major surface.
 *
 * Usage:
 *   node e2e/visual/visual_harness.mjs [--script dist/scrollmark.user.js] [--label current]
 *     [--schemes dark,light] [--viewports 1440x900,1280x800] [--profile variable-heights]
 *     [--count 240] [--theme-dark km-code-dark] [--theme-light km-code] [--states table,wall]
 *
 * Output: e2e/visual/out/<label>/<scheme>-<WxH>-<NN>-<state>.png plus report.json.
 * Each state is best-effort: a failing step is recorded in report.json and the run continues, so the
 * same harness can photograph older builds whose controls differ.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

function readArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key.slice(2)] = true;
    } else {
      args[key.slice(2)] = next;
      i += 1;
    }
  }
  return args;
}

const args = readArgs(process.argv.slice(2));
const scriptPath = path.resolve(args.script || 'dist/scrollmark.user.js');
const label = String(args.label || 'current');
const schemes = String(args.schemes || 'dark,light').split(',');
const viewports = String(args.viewports || '1440x900')
  .split(',')
  .map((value) => {
    const [width, height] = value.split('x').map(Number);
    return { width, height };
  });
const contentProfile = String(args.profile || 'variable-heights');
const seedCount = Number(args.count || 240);
const themeDark = args['theme-dark'] ? String(args['theme-dark']) : null;
const themeLight = args['theme-light'] ? String(args['theme-light']) : null;
const stateFilter = args.states ? new Set(String(args.states).split(',')) : null;
// Retina-equivalent by default so screenshots match what a HiDPI screen shows.
const deviceScaleFactor = Number(args.dpr || 2);
const outDir = path.resolve(import.meta.dirname, 'out', label);

if (!fs.existsSync(scriptPath)) {
  console.error(`Missing userscript at ${scriptPath}. Run npm run build first.`);
  process.exit(2);
}
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// #region Mock X host page

const HOST_PALETTE = {
  dark: { bg: '#000000', fg: '#e7e9ea', muted: '#71767b', border: '#2f3336', card: '#16181c' },
  light: { bg: '#ffffff', fg: '#0f1419', muted: '#536471', border: '#eff3f4', card: '#f7f9f9' },
};

function hostTweet(p, i) {
  const names = ['Ada Lovelace', 'Grace Hopper', 'Alan Kay', 'Barbara Liskov', 'Ken Thompson'];
  const texts = [
    'Shipping a local-first archive means every query has to stay fast at 80k rows. Cursor pagination or bust.',
    'Reminder: the best UI is the one that disappears into the work.',
    'Hot take: virtualized tables are a UX feature, not just a performance trick. #frontend',
    'New paper on retrieval quality for phrase search just dropped. Thread below 🧵',
    'If your design system has three different button styles, it has zero.',
  ];
  return `<article style="display:flex;gap:12px;padding:12px 16px;border-bottom:1px solid ${p.border}">
    <div style="width:40px;height:40px;border-radius:50%;flex:none;background:linear-gradient(135deg,hsl(${i * 67},60%,55%),hsl(${i * 67 + 40},70%,40%))"></div>
    <div style="min-width:0;flex:1">
      <div style="font-size:15px"><b>${names[i % names.length]}</b> <span style="color:${p.muted}">@handle${i} · ${i + 2}h</span></div>
      <div style="font-size:15px;line-height:20px;margin-top:2px">${texts[i % texts.length]}</div>
      ${i % 2 === 0 ? `<div style="margin-top:12px;height:${220 + i * 10}px;border-radius:16px;border:1px solid ${p.border};background:linear-gradient(160deg,hsl(${i * 47},45%,45%),hsl(${i * 47 + 90},50%,25%))"></div>` : ''}
      <div style="display:flex;justify-content:space-between;max-width:425px;margin-top:12px;color:${p.muted};font-size:13px"><span>💬 ${i * 3 + 4}</span><span>🔁 ${i * 7 + 2}</span><span>♡ ${i * 41 + 9}</span><span>📊 ${i * 900 + 120}</span></div>
    </div>
  </article>`;
}

function hostHtml(scheme) {
  const p = HOST_PALETTE[scheme];
  const nav = [
    'Home',
    'Explore',
    'Notifications',
    'Messages',
    'Grok',
    'Bookmarks',
    'Communities',
    'Premium',
    'Profile',
    'More',
  ]
    .map(
      (item) =>
        `<div style="padding:12px;font-size:20px;${item === 'Bookmarks' ? 'font-weight:700' : ''}">${item}</div>`,
    )
    .join('');
  const tweets = Array.from({ length: 8 }, (_, i) => hostTweet(p, i)).join('');
  return `<!doctype html>
<html style="color-scheme:${scheme};font-size:15px;background:${p.bg}">
<head><meta charset="utf-8"><title>Home / X</title>
<style>
  html { -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: rgba(0,0,0,0); }
  body { margin: 0; background: ${p.bg}; color: ${p.fg}; font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; overflow-y: scroll; }
  a { color: #1d9bf0; }
</style></head>
<body>
  <div id="react-root" style="display:flex;justify-content:center;min-height:100vh">
    <header style="width:275px;padding:0 12px;border-right:1px solid ${p.border};box-sizing:border-box">
      <div style="font-size:30px;font-weight:800;padding:12px">𝕏</div>${nav}
      <div style="margin-top:16px;background:${scheme === 'dark' ? '#eff3f4' : '#0f1419'};color:${scheme === 'dark' ? '#0f1419' : '#fff'};border-radius:9999px;text-align:center;font-weight:700;font-size:17px;padding:14px">Post</div>
    </header>
    <main style="width:600px;border-right:1px solid ${p.border}">
      <div style="position:sticky;top:0;backdrop-filter:blur(12px);background:${scheme === 'dark' ? 'rgba(0,0,0,.65)' : 'rgba(255,255,255,.85)'};display:flex;border-bottom:1px solid ${p.border}">
        <div style="flex:1;text-align:center;padding:16px;font-weight:700">For you</div><div style="flex:1;text-align:center;padding:16px;color:${p.muted}">Following</div>
      </div>${tweets}
    </main>
    <aside style="width:350px;padding:12px 24px;box-sizing:border-box">
      <div style="border-radius:9999px;background:${p.card};padding:12px 20px;color:${p.muted}">Search</div>
      <div style="margin-top:16px;border:1px solid ${p.border};border-radius:16px;padding:12px 16px"><div style="font-size:20px;font-weight:800">What's happening</div>
      <div style="margin-top:12px;color:${p.muted};font-size:13px">Trending in Technology</div><div style="font-weight:700">#LocalFirst</div></div>
    </aside>
  </div>
</body></html>`;
}

// #endregion

// #region Synthetic imagery

function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const ASPECTS = [
  [1600, 900],
  [1200, 900],
  [1080, 1080],
  [1080, 1350],
  [900, 1200],
  [1600, 1000],
];

function syntheticImageSvg(url) {
  const hash = hashString(url);
  const hue = hash % 360;
  const avatar = /avatar|profile_images/i.test(url);
  if (avatar) {
    const letter = String.fromCharCode(65 + (hash % 26));
    return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},62%,62%)"/><stop offset="1" stop-color="hsl(${(hue + 50) % 360},58%,38%)"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/><text x="200" y="262" font-family="Helvetica,Arial" font-size="190" font-weight="700" text-anchor="middle" fill="rgba(255,255,255,.92)">${letter}</text></svg>`;
  }
  const [w, h] = ASPECTS[hash % ASPECTS.length];
  const sun = 60 + (hash % 90);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue},55%,${58 + (hash % 18)}%)"/><stop offset="1" stop-color="hsl(${(hue + 35) % 360},60%,82%)"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#sky)"/><circle cx="${w * 0.72}" cy="${h * 0.3}" r="${sun}" fill="hsl(${(hue + 180) % 360},90%,88%)" opacity=".85"/><path d="M0 ${h * 0.72} L${w * 0.22} ${h * 0.46} L${w * 0.4} ${h * 0.64} L${w * 0.62} ${h * 0.38} L${w} ${h * 0.7} L${w} ${h} L0 ${h}Z" fill="hsl(${(hue + 200) % 360},32%,28%)"/><path d="M0 ${h * 0.84} L${w * 0.3} ${h * 0.7} L${w * 0.55} ${h * 0.8} L${w * 0.8} ${h * 0.66} L${w} ${h * 0.78} L${w} ${h} L0 ${h}Z" fill="hsl(${(hue + 210) % 360},38%,18%)"/></svg>`;
}

// #endregion

function createServer() {
  const server = http.createServer((req, res) => {
    const scheme = req.url?.includes('scheme=light') ? 'light' : 'dark';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(hostHtml(scheme));
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Failed to bind'));
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const report = { label, script: scriptPath, contentProfile, seedCount, runs: [] };
const { server, origin } = await createServer();
const browser = await chromium.launch({ headless: true });

const sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

async function waitForImages(page, timeout = 4000) {
  await page
    .waitForFunction(
      () =>
        Array.from(document.querySelectorAll('#twe-root img')).every(
          (img) => img.complete || img.loading === 'lazy',
        ),
      null,
      { timeout },
    )
    .catch(() => {});
}

async function runScheme(scheme, viewport) {
  const run = { scheme, viewport, shots: [], failures: [], errors: [] };
  report.runs.push(run);
  const prefix = `${scheme}-${viewport.width}x${viewport.height}`;
  let shotIndex = 0;

  const context = await browser.newContext({ viewport, colorScheme: scheme, deviceScaleFactor });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (err) => run.errors.push(String(err?.stack || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
      run.errors.push(msg.text());
    }
  });

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(origin)) return route.continue();
    if (
      /\.(jpe?g|png|webp|gif)|format=|avatar|profile_images|pbs\.twimg|example\.invalid/i.test(url)
    ) {
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: syntheticImageSvg(url),
      });
    }
    return route.fulfill({ status: 204, body: '' });
  });

  await page.addInitScript(
    ({ themeDark: dark, themeLight: light }) => {
      window.__META_DATA__ = { userId: 'visual-harness' };
      window.unsafeWindow = window;
      window.__twe_allow_continuity_local_fallback_v1 = true;
      if (localStorage.getItem('__visual_harness_init') === '1') return;
      localStorage.setItem('__visual_harness_init', '1');
      localStorage.setItem('twe_enable_synthetic_db_tools_v1', '1');
      localStorage.setItem(
        'scrollmark',
        JSON.stringify({
          showControlPanel: true,
          safeMode: true,
          hookMode: 'off',
          repairMode: 'off',
          debug: false,
          theme: 'system',
        }),
      );
      const prefs = { mode: 'system' };
      if (dark) prefs.darkThemeId = dark;
      if (light) prefs.lightThemeId = light;
      localStorage.setItem('scrollmark:appearance:v1', JSON.stringify(prefs));
    },
    { themeDark, themeLight },
  );

  const shot = async (name, targetPage = page) => {
    shotIndex += 1;
    const file = `${prefix}-${String(shotIndex).padStart(2, '0')}-${name}.png`;
    await sleep(250);
    await targetPage.evaluate(() => document.fonts.ready.then(() => undefined));
    await targetPage.screenshot({ path: path.join(outDir, file) });
    run.shots.push(file);
  };

  const step = async (name, fn) => {
    if (stateFilter && !stateFilter.has(name.split(':')[0])) return;
    try {
      await fn();
    } catch (err) {
      run.failures.push({ step: name, error: String(err?.message || err).split('\n')[0] });
    }
  };

  const topDialog = () => page.locator('dialog.modal-open').last();
  const closeTopDialog = async () => {
    const dialog = topDialog();
    const close = dialog.getByRole('button', { name: /^(Close|Cancel)$/ }).first();
    const legacyClose = dialog.locator('.modal-box > header svg.tabler-icon-x').first();
    if (await close.count()) await close.click();
    else if (await legacyClose.count()) await legacyClose.click();
    else await dialog.locator('.modal-box button').first().click();
    await sleep(200);
  };
  const openSettingsStorage = async () => {
    const settingsButton = page.locator('#twe-root').getByRole('button', { name: 'Settings' });
    if (await settingsButton.count()) await settingsButton.first().click();
    else await page.locator('#twe-root svg.tabler-icon-settings').first().click();
    await page.waitForSelector('dialog.modal-open', { timeout: 5000 });
    const settingsDialog = topDialog();
    await settingsDialog.getByRole('tab', { name: 'Storage & Bundles' }).click();
    return settingsDialog;
  };
  const loadUserscript = async () => {
    await page.goto(`${origin}/home?scheme=${scheme}&scrollmarkSyntheticDb=1`, {
      waitUntil: 'domcontentloaded',
    });
    await page.addScriptTag({ path: scriptPath });
    await page.waitForSelector('#twe-root', { state: 'attached', timeout: 10_000 });
  };

  try {
    await loadUserscript();
    await page.waitForFunction(
      () => typeof window.__scrollmarkSyntheticDb?.seedBookmarks === 'function',
      null,
      { timeout: 15_000 },
    );
    await page.evaluate(
      async ({ count, profile }) => {
        await window.__scrollmarkSyntheticDb.seedBookmarks({
          count,
          userCount: 18,
          folderDistribution: 'mixed',
          rawRecordMode: 'complete',
          contentProfile: profile,
          clearFirst: true,
          includeSearchDocuments: true,
        });
      },
      { count: seedCount, profile: contentProfile },
    );
    await page.waitForFunction(
      (count) => document.body.innerText.includes(`Captured: ${count}`),
      seedCount,
      { timeout: 20_000 },
    );
    await waitForImages(page);

    await step('panel', async () => shot('panel-expanded'));

    await step('settings', async () => {
      const settingsButton = page.locator('#twe-root').getByRole('button', { name: 'Settings' });
      if (await settingsButton.count()) await settingsButton.first().click();
      else await page.locator('#twe-root svg.tabler-icon-settings').first().click();
      await page.waitForSelector('dialog.modal-open', { timeout: 5000 });
      await shot('settings');
      for (const tab of ['General', 'Storage & Bundles', 'Modules', 'Appearance']) {
        const tabButton = topDialog().getByRole('tab', { name: tab });
        const fallback = topDialog().getByRole('button', { name: tab, exact: true });
        const target = (await tabButton.count()) ? tabButton.first() : fallback.first();
        if (!(await target.count())) continue;
        await target.click();
        await shot(`settings-${tab.toLowerCase().replace(/[^a-z]+/g, '-')}`);
      }
      // Theme preset family filters in the Appearance studio.
      for (const family of ['KM Code', 'Aperture']) {
        const chip = topDialog().getByRole('button', { name: family, exact: true });
        if (!(await chip.count())) continue;
        await chip.first().click();
        await shot(`settings-themes-${family.toLowerCase().replace(/[^a-z]+/g, '-')}`);
      }
      const allChip = topDialog().getByRole('button', { name: 'All', exact: true });
      if (await allChip.count()) await allChip.first().click();
      // Appearance studio scrolled to its lower controls.
      await topDialog()
        .evaluate((dialog) => {
          const scroller = Array.from(dialog.querySelectorAll('*')).find(
            (node) =>
              node.scrollHeight > node.clientHeight + 40 &&
              window.getComputedStyle(node).overflowY !== 'visible',
          );
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
        })
        .catch(() => {});
      await shot('settings-scrolled');
      await closeTopDialog();
    });
    await step('settings-bundle-export', async () => {
      const settingsDialog = await openSettingsStorage();
      await settingsDialog.getByRole('button', { name: 'Bundle Export', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelectorAll('dialog.modal-open').length >= 2,
        null,
        { timeout: 5000 },
      );
      await shot('settings-bundle-export');
      await closeTopDialog();
      await closeTopDialog();
    });

    await step('settings-bundle-library', async () => {
      const settingsDialog = await openSettingsStorage();
      await settingsDialog.getByRole('button', { name: 'Bundle Library', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelectorAll('dialog.modal-open').length >= 2,
        null,
        { timeout: 5000 },
      );
      await shot('settings-bundle-library');
      await closeTopDialog();
      await closeTopDialog();
    });

    await step('runtime-logs', async () => {
      const panel = page.locator('.module-panel').filter({ hasText: 'Runtime Logs' }).first();
      await panel.locator('button').click();
      await page.getByRole('heading', { name: 'Capture health' }).waitFor({ state: 'visible' });
      await shot('runtime-logs');
      await closeTopDialog();
    });

    await step('local-search', async () => {
      const panel = page.locator('.module-panel').filter({ hasText: 'Local Search' }).first();
      await panel.locator('button').click();
      await page.getByRole('heading', { name: 'Local Recorder Search' }).waitFor();
      await shot('local-search');
      await closeTopDialog();
    });

    await step('interaction-events', async () => {
      const panel = page.locator('.module-panel').filter({ hasText: 'Interaction Events' }).first();
      await panel.locator('button').click();
      await page.getByRole('heading', { name: 'Interaction Events' }).waitFor();
      await shot('interaction-events');
      await closeTopDialog();
    });

    await step('direct-messages', async () => {
      const directContext = await browser.newContext({
        viewport,
        colorScheme: scheme,
        deviceScaleFactor,
      });
      try {
        const directPage = await directContext.newPage();
        directPage.setDefaultTimeout(8000);
        directPage.on('pageerror', (err) => run.errors.push(String(err?.stack || err)));
        directPage.on('console', (msg) => {
          if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
            run.errors.push(msg.text());
          }
        });
        await directContext.route('**/*', async (route) => {
          const url = route.request().url();
          if (url.startsWith(origin)) return route.continue();
          if (
            /\.(jpe?g|png|webp|gif)|format=|avatar|profile_images|pbs\.twimg|example\.invalid/i.test(
              url,
            )
          ) {
            return route.fulfill({
              status: 200,
              contentType: 'image/svg+xml',
              body: syntheticImageSvg(url),
            });
          }
          return route.fulfill({ status: 204, body: '' });
        });
        await directPage.addInitScript(
          ({ dark, light }) => {
            window.__META_DATA__ = { userId: 'visual-harness' };
            window.unsafeWindow = window;
            window.__twe_allow_continuity_local_fallback_v1 = true;
            localStorage.setItem('__visual_harness_init', '1');
            localStorage.setItem('twe_enable_synthetic_db_tools_v1', '1');
            localStorage.setItem(
              'scrollmark',
              JSON.stringify({
                showControlPanel: true,
                safeMode: true,
                hookMode: 'off',
                repairMode: 'off',
                debug: false,
                theme: 'system',
                directMessagesCaptureEnabled: true,
              }),
            );
            const prefs = { mode: 'system' };
            if (dark) prefs.darkThemeId = dark;
            if (light) prefs.lightThemeId = light;
            localStorage.setItem('scrollmark:appearance:v1', JSON.stringify(prefs));
          },
          { dark: themeDark, light: themeLight },
        );
        await directPage.goto(`${origin}/home?scheme=${scheme}&scrollmarkSyntheticDb=1`, {
          waitUntil: 'domcontentloaded',
        });
        await directPage.addScriptTag({ path: scriptPath });
        await directPage.waitForSelector('#twe-root', { state: 'attached', timeout: 10_000 });
        console.log(
          '[visual] DirectMessagesModule enabled in isolated context via directMessagesCaptureEnabled.',
        );

        const panel = directPage
          .locator('.module-panel')
          .filter({ hasText: 'Direct Messages' })
          .first();
        await panel.waitFor({ state: 'visible' });
        await panel.getByRole('button', { name: 'Direct Messages' }).click();
        await directPage
          .getByRole('heading', { name: 'Direct Messages' })
          .waitFor({ state: 'visible' });
        await waitForImages(directPage);
        await shot('direct-messages', directPage);
      } finally {
        await directContext.close();
      }
    });

    const bookmarksPanel = page.locator('.module-panel').filter({ hasText: 'Bookmarks' }).first();
    await step('table', async () => {
      await bookmarksPanel.locator('button').first().click();
      await page.waitForSelector('dialog.modal-open tbody tr[data-vrow="1"]', { timeout: 10_000 });
      await waitForImages(page);
      await shot('table');
    });

    await step('table:search', async () => {
      const input = topDialog().locator('input[type="text"]').first();
      await input.fill('phrase checkpoint');
      await input.press('Enter');
      await sleep(900);
      await waitForImages(page);
      await shot('table-search');
      await input.fill('');
      await input.press('Enter');
      await sleep(600);
    });

    await step('table:folders', async () => {
      await topDialog().locator('.dropdown').first().click();
      await sleep(250);
      await shot('table-folder-dropdown');
      // Combobox search: filter by the first option's leading letters, highlight the 2nd match.
      const dropdown = topDialog().locator('.dropdown').first();
      const firstLabel = (await dropdown.locator('label').first().innerText()).trim();
      await dropdown.locator('input[type="search"]').fill(firstLabel.slice(0, 2));
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await sleep(250);
      await shot('table-folder-dropdown-search');
      await page.keyboard.press('Enter'); // untoggle, so later steps see every row
      await page.keyboard.press('Escape');
      await topDialog().locator('h2').first().click({ force: true });
      await sleep(200);
    });

    await step('table:detail', async () => {
      // Tweet rows open the same enlarged card as masonry cards.
      await topDialog().locator('tbody tr[data-vrow="1"]').first().dispatchEvent('click');
      await page.waitForSelector('dialog.modal-open article[data-variant="detail"]', {
        timeout: 5000,
      });
      await sleep(400);
      await waitForImages(page);
      await shot('table-row-detail');
      await closeTopDialog();
    });

    await step('table:fullscreen', async () => {
      await topDialog().getByRole('button', { name: 'Fullscreen' }).first().click();
      await sleep(400);
      await waitForImages(page);
      await shot('table-fullscreen');
    });

    await step('wall', async () => {
      const tableRows = page.locator('dialog.modal-open tbody tr[data-vrow="1"]');
      if (!(await tableRows.count())) {
        await bookmarksPanel.locator('button').first().click();
        await page.waitForSelector('dialog.modal-open tbody tr[data-vrow="1"]', {
          timeout: 10_000,
        });
      }
      await topDialog().getByRole('button', { name: 'Media masonry' }).first().click();
      await page.waitForSelector('dialog.modal-open article[data-masonry-index]', {
        timeout: 10_000,
      });
      await sleep(500);
      await waitForImages(page);
      await shot('wall-fullscreen');
      await topDialog().getByRole('button', { name: 'Compact density' }).first().click();
      await sleep(400);
      await waitForImages(page);
      await shot('wall-fullscreen-compact');
      await topDialog().getByRole('button', { name: 'Comfortable density' }).first().click();
      const exit = topDialog().getByRole('button', { name: 'Exit fullscreen' });
      if (await exit.count()) await exit.first().click();
      await sleep(400);
      await waitForImages(page);
      await shot('wall');
    });

    await step('preview', async () => {
      await topDialog().locator('article .sm-tweet-media-tile').first().click();
      await page.waitForFunction(
        () => document.querySelectorAll('dialog.modal-open').length >= 2,
        null,
        {
          timeout: 5000,
        },
      );
      await sleep(400);
      await shot('media-preview');
      await closeTopDialog();
    });

    await step('wall:detail', async () => {
      // A click on a card's non-interactive area opens the enlarged card dialog.
      await topDialog().locator('article[data-masonry-index] .sm-tweet-engagement').first().click();
      await page.waitForSelector('dialog.modal-open article[data-variant="detail"]', {
        timeout: 5000,
      });
      await sleep(400);
      await waitForImages(page);
      await shot('tweet-detail');
      await closeTopDialog();
    });

    await step('wall:visuals', async () => {
      // Visuals-only mode: one tile per photo or video, no post chrome.
      await topDialog().getByRole('button', { name: 'Visuals Only' }).first().click();
      await page.waitForSelector('dialog.modal-open article.sm-media-wall-tile', { timeout: 5000 });
      await sleep(500);
      await waitForImages(page);
      await shot('wall-visuals');
      await topDialog().locator('article.sm-media-wall-tile .sm-tweet-media-tile').first().click();
      await page.waitForFunction(
        () => document.querySelectorAll('dialog.modal-open').length >= 2,
        null,
        {
          timeout: 5000,
        },
      );
      await sleep(400);
      await shot('wall-visuals-preview');
      await closeTopDialog();
      // The mode is remembered per view; restore the default for later steps and runs.
      await topDialog().getByRole('button', { name: 'Media Only' }).first().click();
    });

    await step('export', async () => {
      const tableView = topDialog().getByRole('button', { name: 'Table view' });
      if (await tableView.count()) await tableView.first().click();
      await topDialog().getByRole('button', { name: 'Export Data' }).first().click();
      await sleep(400);
      await shot('export-data');
      await closeTopDialog();
      await topDialog().getByRole('button', { name: 'Export Media' }).first().click();
      await sleep(400);
      await shot('export-media');
      await closeTopDialog();
    });

    await step('bundle-viewer', async () => {
      if (await page.locator('dialog.modal-open').count()) await closeTopDialog();
      const bookmarksPanel = page.locator('.module-panel').filter({ hasText: 'Bookmarks' }).first();
      await bookmarksPanel.locator('button').click();
      await page.waitForSelector('dialog.modal-open tbody tr[data-vrow="1"]', { timeout: 10_000 });
      const tableModal = topDialog();
      await tableModal.getByRole('button', { name: 'Export Data' }).click();
      const exportModal = topDialog();
      const [bundleDownload] = await Promise.all([
        page.waitForEvent('download', { timeout: 30_000 }),
        exportModal.getByRole('button', { name: 'Export Bundle ZIP' }).click(),
      ]);
      const bundlePath = await bundleDownload.path();
      if (!bundlePath) throw new Error('Bundle ZIP download was not saved');
      await closeTopDialog();
      await closeTopDialog();

      const bundleViewerPanel = page
        .locator('.module-panel')
        .filter({ hasText: 'Bundle Viewer' })
        .first();
      await bundleViewerPanel.locator('button').click();
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('dialog.modal-open')).some((dialog) =>
            dialog.textContent?.includes('Import Bundle'),
          ),
        null,
        { timeout: 5000 },
      );
      await topDialog()
        .locator('input[type="file"]')
        .setInputFiles({
          name: bundleDownload.suggestedFilename(),
          mimeType: 'application/zip',
          buffer: fs.readFileSync(bundlePath),
        });
      await page.waitForSelector('dialog.modal-open dl[aria-label="Bundle details"]', {
        timeout: 30_000,
      });
      await page.waitForSelector('dialog.modal-open tbody tr[data-vrow="1"]', { timeout: 30_000 });
      await sleep(600);
      await shot('bundle-viewer');
      await closeTopDialog();
    });

    await step('launcher', async () => {
      await page.evaluate(() => {
        const options = JSON.parse(localStorage.getItem('scrollmark') || '{}');
        options.showControlPanel = false;
        localStorage.setItem('scrollmark', JSON.stringify(options));
      });
      await loadUserscript();
      await sleep(1200);
      await shot('launcher-collapsed');
    });
  } catch (err) {
    run.failures.push({ step: 'setup', error: String(err?.message || err).split('\n')[0] });
  } finally {
    await context.close();
  }
}

try {
  for (const viewport of viewports) {
    for (const scheme of schemes) {
      await runScheme(scheme, viewport);
    }
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
for (const run of report.runs) {
  console.log(
    `${run.scheme} ${run.viewport.width}x${run.viewport.height}: ${run.shots.length} shots, ${run.failures.length} failures, ${run.errors.length} errors`,
  );
  for (const failure of run.failures) console.log(`  FAIL ${failure.step}: ${failure.error}`);
  for (const error of run.errors.slice(0, 5)) console.log(`  ERR ${error.slice(0, 200)}`);
}
console.log(`Screenshots: ${outDir}`);
