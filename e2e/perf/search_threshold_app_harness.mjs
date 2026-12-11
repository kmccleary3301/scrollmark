#!/usr/bin/env node
/* global process, console, window, document */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const [, , outPathArg = 'e2e/perf/out/search-threshold-app.json'] = process.argv;
const outPath = path.resolve(outPathArg);
const userscriptPath = path.resolve(process.env.SCROLLMARK_USERSCRIPT || 'dist/scrollmark.user.js');
const SEARCH_TWEET_COUNT = Math.max(
  1,
  Math.floor(Number(process.env.SCROLLMARK_SEARCH_THRESHOLD_COUNT || 200)),
);
const SEARCH_DOCUMENT_COUNT_OVERRIDE = Math.max(
  0,
  Math.floor(Number(process.env.SCROLLMARK_SEARCH_THRESHOLD_COUNT_OVERRIDE || 50_500)),
);
const RAW_RECORD_MODE = process.env.SCROLLMARK_SEARCH_THRESHOLD_RAW_RECORD_MODE || 'complete';
const SEARCH_QUERY_TIMEOUT_MS = Math.max(
  30_000,
  Math.floor(Number(process.env.SCROLLMARK_SEARCH_THRESHOLD_QUERY_TIMEOUT_MS || 60_000)),
);

if (!fs.existsSync(userscriptPath)) {
  console.error(`Missing built userscript at ${userscriptPath}. Run npm run build first.`);
  process.exit(2);
}

function createServer() {
  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Scrollmark Search Threshold Harness</title></head>
  <body><main id="host-page">host page</main></body>
</html>`;
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(html);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Unable to allocate HTTP port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${address.port}/?scrollmarkSyntheticDb=1` });
    });
  });
}

function summarizePerfEvents(events) {
  const tableSearchDocumentValues = events
    .filter((entry) => entry?.kind === 'viewer' && entry?.name === 'table-search-documents')
    .map((entry) => Number(entry?.value || 0));
  const workerCorpusEvents = events.filter(
    (entry) => entry?.kind === 'search' && entry?.name === 'worker-corpus-candidates',
  );
  const blockedEvents = events.filter(
    (entry) => entry?.kind === 'search' && entry?.name === 'large-corpus-load-blocked',
  );
  const chunkRequiredEvents = events.filter(
    (entry) => entry?.kind === 'search' && entry?.name === 'large-corpus-chunked-load-required',
  );
  const chunkTransferEvents = events.filter(
    (entry) => entry?.kind === 'search' && entry?.name === 'chunked-corpus-transfer',
  );
  const queryTotalEvents = events.filter(
    (entry) => entry?.kind === 'search' && entry?.name === 'query-total',
  );
  const readinessEvents = events.filter(
    (entry) => entry?.kind === 'search' && entry?.name === 'readiness-state',
  );
  return {
    maxTableSearchDocuments: tableSearchDocumentValues.length
      ? Math.max(...tableSearchDocumentValues)
      : 0,
    workerCorpusEvents: workerCorpusEvents.slice(-5),
    blockedEvents,
    chunkRequiredEvents,
    chunkTransferEvents,
    queryTotalEvents,
    readinessEvents,
  };
}

const errors = [];
const consoleMessages = [];
const { server, url } = await createServer();
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => {
    errors.push(error?.stack || error?.message || String(error));
  });
  page.on('console', (message) => {
    const text = message.text();
    consoleMessages.push({ type: message.type(), text });
    if (
      message.type() === 'error' &&
      !text.includes('suppressed global error') &&
      !text.includes('Failed to load resource:')
    ) {
      errors.push(text);
    }
  });
  await page.route('**/*', async (route) => {
    const requestUrl = route.request().url();
    if (requestUrl.startsWith(url.replace(/\?.*$/, ''))) {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 204, body: '' });
  });

  await page.addInitScript(
    ({ countOverride, rawRecordMode }) => {
      window.__scrollmarkSearchDocumentCountOverride = countOverride;
      window.__scrollmarkSearchThresholdRawRecordMode = rawRecordMode;
      window.__META_DATA__ = { userId: 'search-threshold-harness' };
      window.unsafeWindow = window;
      window.__twe_allow_continuity_local_fallback_v1 = true;
      window.localStorage.setItem('twe_enable_synthetic_db_tools_v1', '1');
      window.localStorage.removeItem('twe_allow_large_search_corpus_v1');
      if (window.__scrollmarkSearchDocumentCountOverride > 0) {
        window.localStorage.setItem(
          'twe_search_document_full_load_count_override_v1',
          String(window.__scrollmarkSearchDocumentCountOverride),
        );
      } else {
        window.localStorage.removeItem('twe_search_document_full_load_count_override_v1');
      }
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
    },
    { countOverride: SEARCH_DOCUMENT_COUNT_OVERRIDE, rawRecordMode: RAW_RECORD_MODE },
  );

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ path: userscriptPath });
  await page.waitForSelector('#twe-root', { state: 'attached', timeout: 10_000 });
  await page.waitForFunction(() => {
    return typeof window.__scrollmarkSyntheticDb?.seedBookmarks === 'function';
  });

  const seed = await page.evaluate(async (count) => {
    return await window.__scrollmarkSyntheticDb.seedBookmarks({
      count,
      userCount: 50,
      folderDistribution: 'none',
      rawRecordMode: window.__scrollmarkSearchThresholdRawRecordMode,
      clearFirst: true,
    });
  }, SEARCH_TWEET_COUNT);

  await page.waitForFunction(
    (count) => document.body.innerText.includes(`Captured: ${count}`),
    SEARCH_TWEET_COUNT,
    { timeout: 120_000 },
  );

  const bookmarksPanel = page.locator('.module-panel').filter({ hasText: 'Bookmarks' }).first();
  await bookmarksPanel.locator('button').click();
  await page.waitForSelector('dialog.modal-open', { timeout: 20_000 });
  await page.waitForFunction(() => {
    const dialog = document.querySelector('dialog.modal-open');
    return Boolean(dialog && dialog.textContent?.includes('Synthetic bookmark'));
  });

  await page.locator('dialog.modal-open input[type="text"]').first().fill('synthetic bookmark');
  await page.waitForFunction(
    (queryLength) => {
      const events = Array.isArray(window.__twe_perf_events_v1) ? window.__twe_perf_events_v1 : [];
      return events.some(
        (entry) =>
          entry?.kind === 'search' &&
          entry?.name === 'query-total' &&
          entry?.tags?.queryLength === queryLength,
      );
    },
    'synthetic bookmark'.length,
    { timeout: SEARCH_QUERY_TIMEOUT_MS },
  );

  const dialogText = String(await page.locator('dialog.modal-open').textContent());
  const perfEvents = await page.evaluate(() => {
    const events = Array.isArray(window.__twe_perf_events_v1) ? window.__twe_perf_events_v1 : [];
    return events.map((entry) => ({
      kind: entry?.kind,
      name: entry?.name,
      value: entry?.value,
      durationMs: entry?.durationMs,
      tags: entry?.tags,
    }));
  });
  const perfSummary = summarizePerfEvents(perfEvents);
  const diagnostics = await page.evaluate(() => {
    const map = window.__scrollmark_result_source_diagnostics_v1;
    if (!(map instanceof Map)) return [];
    return Array.from(map.values()).map((entry) => ({
      mode: entry?.mode,
      totalCount: Number(entry?.totalCount || 0),
      cachedRows: Number(entry?.cachedRows || 0),
      sourceKey: String(entry?.sourceKey || ''),
    }));
  });

  const checks = [
    {
      name: 'search document total exceeds legacy full-search threshold',
      ok:
        seed?.ok === true &&
        seed?.tweetCount === SEARCH_TWEET_COUNT &&
        (SEARCH_DOCUMENT_COUNT_OVERRIDE > 50_000 ||
          Number(seed?.searchDocumentCount || 0) > 50_000),
      details: {
        seed,
        searchDocumentCountOverride: SEARCH_DOCUMENT_COUNT_OVERRIDE,
        rawRecordMode: RAW_RECORD_MODE,
      },
    },
    {
      name: 'search query reaches ready state without blocked-corpus warning',
      ok:
        dialogText.includes('search ready') &&
        !dialogText.includes('Full in-memory search is blocked above') &&
        !dialogText.includes('search degraded'),
      details: { dialogText },
    },
    {
      name: 'high-count search does not hydrate search documents into table state',
      ok: perfSummary.maxTableSearchDocuments === 0,
      details: perfSummary,
    },
    {
      name: 'high-count search records chunked corpus requirement instead of blocked guard',
      ok:
        perfSummary.blockedEvents.length === 0 &&
        perfSummary.chunkRequiredEvents.some((entry) => Number(entry?.value || 0) > 50_000),
      details: {
        blockedEvents: perfSummary.blockedEvents,
        chunkRequiredEvents: perfSummary.chunkRequiredEvents,
      },
    },
    {
      name: 'high-count search transfers corpus chunks and completes a worker query',
      ok:
        perfSummary.chunkTransferEvents.some((entry) => Number(entry?.value || 0) > 0) &&
        perfSummary.queryTotalEvents.some((entry) => Number(entry?.tags?.corpusSize || 0) > 0),
      details: {
        chunkTransferEvents: perfSummary.chunkTransferEvents,
        queryTotalEvents: perfSummary.queryTotalEvents,
      },
    },
    {
      name: 'high-count search records ready readiness state without degraded state',
      ok:
        perfSummary.readinessEvents.some((entry) => entry?.tags?.phase === 'ready') &&
        !perfSummary.readinessEvents.some((entry) => entry?.tags?.phase === 'degraded'),
      details: perfSummary.readinessEvents,
    },
    {
      name: 'search threshold harness has no page errors',
      ok: errors.length === 0,
      details: { errors },
    },
  ];

  const report = {
    ok: checks.every((check) => check.ok),
    generated_at: new Date().toISOString(),
    checks,
    diagnostics,
    consoleMessages,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
