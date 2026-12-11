#!/usr/bin/env node
/* global process, console, window, document, getComputedStyle */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const userscriptPath = path.resolve(process.env.SCROLLMARK_USERSCRIPT || 'dist/scrollmark.user.js');
if (!fs.existsSync(userscriptPath)) {
  console.error(`Missing built userscript at ${userscriptPath}. Run npm run build first.`);
  process.exit(2);
}

function createServer() {
  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Scrollmark Appearance UI Smoke</title></head>
  <body style="background:#000;color:#fff;"><main id="host-page">x host</main></body>
</html>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}/?scrollmarkSyntheticDb=1` });
    });
  });
}

const errors = [];
const { server, url } = await createServer();
const browser = await chromium.launch({ headless: true });

try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();

  page.on('pageerror', (err) => errors.push(err?.stack || err?.message || String(err)));
  page.on('console', (msg) => {
    const text = msg.text();
    if (
      msg.type() === 'error' &&
      !text.includes('suppressed global error') &&
      !text.includes('Failed to load resource:')
    ) {
      errors.push(text);
    }
  });

  await page.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith(url.replace(/\?.*$/, ''))) {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 204, body: '' });
  });

  await page.addInitScript(() => {
    window.__META_DATA__ = { userId: 'appearance-ui-smoke' };
    window.unsafeWindow = window;
    window.__twe_allow_continuity_local_fallback_v1 = true;
    window.localStorage.setItem('twe_enable_synthetic_db_tools_v1', '1');
    window.localStorage.setItem(
      'scrollmark',
      JSON.stringify({
        showControlPanel: true,
        safeMode: true,
        hookMode: 'off',
        repairMode: 'off',
        debug: false,
      }),
    );
  });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ path: userscriptPath });
  await page.waitForSelector('#twe-root', { state: 'attached', timeout: 10_000 });
  await page.waitForFunction(
    () => typeof window.__scrollmarkSyntheticDb?.seedBookmarks === 'function',
    null,
    { timeout: 15_000 },
  );

  // Verify initial theme tokens applied on #twe-root
  const initialTheme = await page.evaluate(() => {
    const root = document.getElementById('twe-root');
    const style = root ? getComputedStyle(root) : null;
    return {
      themeId: root?.getAttribute('data-sm-theme'),
      scheme: root?.getAttribute('data-sm-scheme'),
      surface: style?.getPropertyValue('--sm-surface').trim(),
      accent: style?.getPropertyValue('--sm-accent').trim(),
    };
  });
  if (!initialTheme.themeId || !initialTheme.surface || !initialTheme.accent) {
    throw new Error(`Missing initial theme tokens: ${JSON.stringify(initialTheme)}`);
  }

  // Open Settings -> Appearance Studio and switch to Mint Terminal & Paper Evidence
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.waitForSelector('dialog.modal-open', { timeout: 10_000 });
  const settingsModal = page.locator('dialog.modal-open').last();
  await settingsModal.getByText('Mint Terminal').click();

  const mintState = await page.evaluate(() => {
    const root = document.getElementById('twe-root');
    return {
      themeId: root?.getAttribute('data-sm-theme'),
      scheme: root?.getAttribute('data-sm-scheme'),
      accent: root?.style.getPropertyValue('--sm-accent').trim(),
    };
  });
  if (mintState.themeId !== 'mint-terminal' || mintState.accent !== '#4cf0a9') {
    throw new Error(`Mint Terminal failed to apply: ${JSON.stringify(mintState)}`);
  }

  // Switch to Light mode & Paper Evidence
  await settingsModal.getByRole('button', { name: 'Light', exact: true }).first().click();
  await settingsModal.getByText('Paper Evidence').click();
  const paperState = await page.evaluate(() => {
    const root = document.getElementById('twe-root');
    return {
      themeId: root?.getAttribute('data-sm-theme'),
      scheme: root?.getAttribute('data-sm-scheme'),
      surface: root?.style.getPropertyValue('--sm-surface').trim(),
    };
  });
  if (paperState.themeId !== 'paper-evidence' || paperState.scheme !== 'light') {
    throw new Error(`Paper Evidence failed to apply: ${JSON.stringify(paperState)}`);
  }

  // Close Settings
  await settingsModal.getByRole('button', { name: 'Close' }).click();

  // Seed synthetic bookmarks and verify virtualized Table View + Tweet Media Wall
  await page.evaluate(async () => {
    await window.__scrollmarkSyntheticDb.seedBookmarks({
      count: 120,
      userCount: 12,
      folderDistribution: 'mixed',
      rawRecordMode: 'complete',
      contentProfile: 'variable-heights',
      clearFirst: true,
      includeSearchDocuments: true,
    });
  });

  await page.waitForFunction(() => document.body.innerText.includes('Captured: 120'), null, {
    timeout: 15_000,
  });

  const bookmarksPanel = page.locator('.module-panel').filter({ hasText: 'Bookmarks' }).first();
  await bookmarksPanel.locator('button').click();
  await page.waitForSelector('dialog.modal-open', { timeout: 10_000 });
  const tableModal = page.locator('dialog.modal-open').last();

  await page.waitForFunction(
    () => document.querySelectorAll('dialog.modal-open tbody tr[data-vrow="1"]').length > 0,
    null,
    { timeout: 15_000 },
  );
  const tableRowCount = await tableModal.locator('tbody tr[data-vrow="1"]').count();

  // Switch to Media masonry (Tweet Wall)
  await tableModal.getByRole('button', { name: 'Media masonry' }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('dialog.modal-open article.sm-tweet-card').length > 0,
    null,
    { timeout: 15_000 },
  );
  const cardCount = await tableModal.locator('article.sm-tweet-card').count();

  // Toggle density and click first media card button to open Media Preview
  await tableModal.getByRole('button', { name: 'Compact density' }).click();
  await tableModal.getByRole('button', { name: 'Comfortable density' }).click();
  await tableModal.locator('article .sm-tweet-media-tile').first().click();
  await page.waitForFunction(
    () => document.querySelectorAll('dialog.modal-open').length >= 2,
    null,
    { timeout: 10_000 },
  );

  if (errors.length > 0) {
    throw new Error(`Console/page errors detected: ${JSON.stringify(errors)}`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      initialTheme,
      mintState,
      paperState,
      tableRowCount,
      cardCount,
      errors,
    }),
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
