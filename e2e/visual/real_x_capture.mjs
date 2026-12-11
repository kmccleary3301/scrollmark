#!/usr/bin/env node
/* global process, console, window, document, localStorage */
/**
 * Screenshots Scrollmark on real x.com, using a throwaway copy of the local Helium profile
 * (its X login cookies plus the x.com IndexedDB archive). The live profile is only read.
 *
 * Usage: node e2e/visual/real_x_capture.mjs --label real/parchment \
 *   --theme-dark parchment-dark --theme-light parchment [--schemes dark,light] [--refresh-profile]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, token, index, all) => {
    if (!token.startsWith('--')) return pairs;
    const next = all[index + 1];
    pairs.push([token.slice(2), next && !next.startsWith('--') ? next : true]);
    return pairs;
  }, []),
);

const scriptPath = path.resolve(String(args.script || 'dist/scrollmark.user.js'));
const label = String(args.label || 'real');
const themeDark = String(args['theme-dark'] || 'km-code-dark');
const themeLight = String(args['theme-light'] || 'km-code');
const schemes = String(args.schemes || 'dark,light').split(',');
const executablePath = String(args.exe || '/Applications/Helium.app/Contents/MacOS/Helium');
const sourceRoot = String(
  args['profile-src'] || path.join(os.homedir(), 'Library/Application Support/net.imput.helium'),
);
const workRoot = String(args['profile-copy'] || path.join(os.tmpdir(), 'sm-real-x-profile'));
const outDir = path.resolve(import.meta.dirname, 'out', label);
const viewport = { width: 1440, height: 900 };

const sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

function copyProfile() {
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(workRoot, 'Default', 'IndexedDB'), { recursive: true });
  const copy = (relative) => {
    const from = path.join(sourceRoot, relative);
    if (fs.existsSync(from)) {
      fs.cpSync(from, path.join(workRoot, relative), { recursive: true });
    }
  };
  copy('Local State');
  for (const entry of ['Cookies', 'Cookies-journal', 'Local Storage', 'Preferences']) {
    copy(path.join('Default', entry));
  }
  for (const entry of fs.readdirSync(path.join(sourceRoot, 'Default', 'IndexedDB'))) {
    if (entry.startsWith('https_x.com_')) copy(path.join('Default', 'IndexedDB', entry));
  }
}

if (args['refresh-profile'] || !fs.existsSync(path.join(workRoot, 'Default', 'Cookies'))) {
  console.log(`[real-x] copying Helium profile to ${workRoot}`);
  copyProfile();
}
fs.mkdirSync(outDir, { recursive: true });

const report = { label, themeDark, themeLight, shots: [], failures: [], notes: [], errors: [] };

for (const scheme of schemes) {
  const context = await chromium.launchPersistentContext(workRoot, {
    executablePath,
    headless: true,
    viewport,
    deviceScaleFactor: 2,
    colorScheme: scheme,
    bypassCSP: true,
    // The real keychain decrypts the copied login cookies.
    ignoreDefaultArgs: ['--use-mock-keychain'],
  });
  let shotIndex = 0;
  try {
    await context.addCookies([
      { name: 'night_mode', value: scheme === 'dark' ? '2' : '0', domain: '.x.com', path: '/' },
    ]);
    await context.addInitScript(
      ({ dark, light }) => {
        if (window.top !== window) return;
        window.unsafeWindow = window;
        // No userscript manager here, so let continuity use page storage like the visual harness.
        window.__twe_allow_continuity_local_fallback_v1 = true;
        const prefs = JSON.parse(localStorage.getItem('scrollmark:appearance:v1') || '{}');
        localStorage.setItem(
          'scrollmark:appearance:v1',
          JSON.stringify({ ...prefs, mode: 'system', darkThemeId: dark, lightThemeId: light }),
        );
        const options = JSON.parse(localStorage.getItem('scrollmark') || '{}');
        localStorage.setItem('scrollmark', JSON.stringify({ ...options, showControlPanel: true }));
      },
      { dark: themeDark, light: themeLight },
    );

    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => report.errors.push(`${scheme}: ${error}`));
    page.on('console', (message) => {
      if (message.type() === 'error') report.errors.push(`${scheme} console: ${message.text()}`);
    });

    const shot = async (name, target = page) => {
      shotIndex += 1;
      const file = `${scheme}-${String(shotIndex).padStart(2, '0')}-${name}.png`;
      await sleep(400);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await target.screenshot({ path: path.join(outDir, file) });
      report.shots.push(file);
    };
    const step = async (name, fn) => {
      try {
        await fn();
      } catch (error) {
        report.failures.push(
          `${scheme} ${name}: ${String(error?.message || error).split('\n')[0]}`,
        );
      }
    };
    /** Scrolls the wall until a card containing `selector` renders, then shoots that card. */
    const cardShot = async (name, selector) => {
      const cards = page.locator('dialog.modal-open article[data-masonry-index]');
      const { height } = page.viewportSize();
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const matches = cards.filter({ has: page.locator(selector) });
        const count = Math.min(8, await matches.count());
        if (count) {
          // Prefer a card that fits on screen so the shot shows the whole card.
          let card = matches.first();
          for (let index = 0; index < count; index += 1) {
            const box = await matches.nth(index).boundingBox();
            if (box && box.height <= height - 200) {
              card = matches.nth(index);
              break;
            }
          }
          await card.evaluate((node) => node.scrollIntoView({ block: 'center' }));
          await sleep(2000);
          await shot(name, card);
          return;
        }
        await page.mouse.move(viewport.width / 2, height / 2);
        await page.mouse.wheel(0, 2400);
        await sleep(800);
      }
      report.notes.push(`${scheme} ${name}: no card with ${selector} in the scanned wall`);
    };
    const topDialog = () => page.locator('dialog.modal-open').last();

    await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page
      .waitForSelector('[data-testid="primaryColumn"]', { timeout: 30_000 })
      .catch(() => {});
    if (/\/(login|i\/flow)/.test(page.url())) {
      throw new Error(`Not logged in on x.com (landed on ${page.url()})`);
    }
    await sleep(2500);
    await page.addScriptTag({ path: scriptPath });
    await page.waitForSelector('#twe-root .module-panel', { timeout: 30_000 });
    await sleep(1500);

    await step('panel', () => shot('panel'));

    const bookmarksPanel = page.locator('.module-panel').filter({ hasText: 'Bookmarks' }).first();
    await step('table', async () => {
      await bookmarksPanel.locator('button').first().click();
      await page.waitForSelector('dialog.modal-open tbody tr[data-vrow="1"]', { timeout: 30_000 });
      await sleep(2500);
      await shot('table');
      // A tweet row click opens the enlarged card; Escape closes it.
      await topDialog().locator('tbody tr[data-vrow="1"]').first().dispatchEvent('click');
      await page.waitForSelector('dialog.modal-open article[data-variant="detail"]', {
        timeout: 10_000,
      });
      await sleep(1500);
      await shot('table-row-detail');
      await page.keyboard.press('Escape');
      await sleep(500);
    });
    await step('wall', async () => {
      await topDialog().getByRole('button', { name: 'Media masonry' }).first().click();
      await page.waitForSelector('dialog.modal-open article[data-masonry-index]', {
        timeout: 30_000,
      });
      await sleep(3500);
      await shot('wall');
      await topDialog().getByRole('button', { name: 'Fullscreen' }).first().click();
      await sleep(3500);
      await shot('wall-fullscreen');
    });
    await step('cards', async () => {
      // A tall window so whole cards (quotes stack up) fit in one shot.
      await page.setViewportSize({ width: viewport.width, height: 2200 });
      await sleep(1500);
      await cardShot('card-quote-with-media', '.sm-tweet-quote .sm-tweet-media-tile');
      await cardShot('card-nested-quote', '.sm-tweet-quote .sm-tweet-quote');
      await cardShot('card-media-mosaic', '.sm-tweet-media-mosaic');
      await cardShot('card-show-more', '.sm-tweet-show-more');
      const longCard = topDialog()
        .locator('article[data-masonry-index]:has(.sm-tweet-show-more)')
        .first();
      if (await longCard.count()) {
        await longCard.locator('.sm-tweet-engagement').click();
        await page.waitForSelector('dialog.modal-open article[data-variant="detail"]', {
          timeout: 10_000,
        });
        await sleep(1500);
        await shot('tweet-detail-long');
        await page.keyboard.press('Escape');
        await sleep(500);
      }
      // Multi-media presentation is a persisted toggle; shoot the carousel, then restore Mosaic.
      await topDialog().getByRole('button', { name: 'Carousel', exact: true }).first().click();
      await sleep(1200);
      await cardShot('card-media-carousel', '.sm-tweet-media-carousel');
      await topDialog().getByRole('button', { name: 'Mosaic', exact: true }).first().click();
      await sleep(600);
      await page.setViewportSize(viewport);
      await sleep(500);
      const exit = topDialog().getByRole('button', { name: 'Exit fullscreen' });
      if (await exit.count()) await exit.first().click();
      await sleep(500);
      const tableView = topDialog().getByRole('button', { name: 'Table view' });
      if (await tableView.count()) await tableView.first().click();
    });
    await step('export', async () => {
      await topDialog().getByRole('button', { name: 'Export Data' }).first().click();
      await sleep(600);
      await shot('export-data');
      await topDialog()
        .getByRole('button', { name: /^(Close|Cancel)$/ })
        .first()
        .click();
      await sleep(300);
      await topDialog().getByRole('button', { name: 'Close' }).first().click();
      await sleep(300);
    });
    await step('settings', async () => {
      await page.locator('#twe-root').getByRole('button', { name: 'Settings' }).first().click();
      await page.waitForSelector('dialog.modal-open', { timeout: 10_000 });
      await sleep(500);
      await shot('settings-appearance');
    });
  } catch (error) {
    report.failures.push(`${scheme} setup: ${String(error?.message || error).split('\n')[0]}`);
    await context
      .pages()[0]
      ?.screenshot({ path: path.join(outDir, `${scheme}-failure.png`) })
      .catch(() => {});
  } finally {
    await context.close();
  }
}

fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
console.log(
  `${report.shots.length} shots, ${report.failures.length} failures, ${report.errors.length} page errors`,
);
for (const failure of report.failures) console.log(`  FAIL ${failure}`);
for (const note of report.notes) console.log(`  NOTE ${note}`);
for (const error of report.errors.slice(0, 5)) console.log(`  ERR ${error}`);
console.log(`Screenshots: ${outDir}`);
