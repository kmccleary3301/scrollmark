import {
  appendPreparedSearchCorpusDocs,
  createEmptyPreparedSearchCorpus,
  prepareAdvancedTableSearchCorpus,
  runAdvancedTableSearchPrepared,
  type PreparedAdvancedTableSearchCorpus,
} from '@/utils/advanced-table-search';
import { getSearchAutocompleteSuggestions } from '@/utils/search-autocomplete';
import type { SearchWorkerRecord, SearchWorkerRequest, SearchWorkerResponse } from './contracts';
import { nowMs } from '@/core/perf/metrics';

type SearchCorpus = {
  ids: string[];
  prepared: PreparedAdvancedTableSearchCorpus<unknown>;
};

const corpora = new Map<string, SearchCorpus>();
const pendingCorpora = new Map<string, SearchCorpus>();
const cancelledRequests = new Set<string>();
let externalAuthorNames: Record<string, string> | undefined;
let externalAuthorNamesVersion = 0;

function post(message: SearchWorkerResponse): void {
  self.postMessage(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildCorpus(_scopeKey: string, rows: SearchWorkerRecord[]): SearchCorpus {
  const len = rows.length;
  const records = new Array<unknown>(len);
  const ids = new Array<string>(len);
  for (let index = 0; index < len; index += 1) {
    const row = rows[index]!;
    records[index] = row.record;
    ids[index] = row.id || `row-${index}`;
  }
  return {
    ids,
    prepared: prepareAdvancedTableSearchCorpus(records),
  };
}

self.onmessage = (event: MessageEvent<SearchWorkerRequest>) => {
  const request = event.data;
  if (!request || typeof request !== 'object') return;

  if (request.type === 'search:set-author-names') {
    externalAuthorNames = request.authorNames || undefined;
    externalAuthorNamesVersion += 1;
    return;
  }

  if (request.type === 'search:cancel') {
    cancelledRequests.add(request.requestId);
    return;
  }

  if (request.type === 'search:dispose') {
    if (request.scopeKey) {
      corpora.delete(request.scopeKey);
      pendingCorpora.delete(request.scopeKey);
    } else {
      corpora.clear();
      pendingCorpora.clear();
    }
    cancelledRequests.delete(request.requestId);
    return;
  }

  const start = nowMs();
  try {
    if (request.type === 'search:set-corpus') {
      const corpus = buildCorpus(request.scopeKey, request.records || []);
      corpora.set(request.scopeKey, corpus);
      post({
        type: 'search:corpus-ready',
        requestId: request.requestId,
        scopeKey: request.scopeKey,
        corpusSize: corpus.ids.length,
        elapsedMs: nowMs() - start,
      });
      return;
    }

    if (request.type === 'search:begin-corpus') {
      if (cancelledRequests.has(request.requestId)) {
        pendingCorpora.delete(request.scopeKey);
        cancelledRequests.delete(request.requestId);
        return;
      }
      corpora.delete(request.scopeKey);
      pendingCorpora.set(request.scopeKey, {
        ids: [],
        prepared: createEmptyPreparedSearchCorpus(),
      });
      return;
    }

    if (request.type === 'search:append-corpus') {
      if (cancelledRequests.has(request.requestId)) {
        pendingCorpora.delete(request.scopeKey);
        cancelledRequests.delete(request.requestId);
        return;
      }
      let streaming = pendingCorpora.get(request.scopeKey);
      if (!streaming) {
        streaming = {
          ids: [],
          prepared: createEmptyPreparedSearchCorpus(),
        };
        pendingCorpora.set(request.scopeKey, streaming);
      }
      const chunk = request.records || [];
      if (chunk.length) {
        const chunkRecords = new Array<unknown>(chunk.length);
        const baseOffset = streaming.ids.length;
        for (let i = 0; i < chunk.length; i += 1) {
          const row = chunk[i]!;
          chunkRecords[i] = row.record;
          streaming.ids.push(row.id || `row-${baseOffset + i}`);
        }
        appendPreparedSearchCorpusDocs(streaming.prepared, chunkRecords);
      }
      return;
    }

    if (request.type === 'search:commit-corpus') {
      if (cancelledRequests.has(request.requestId)) {
        pendingCorpora.delete(request.scopeKey);
        cancelledRequests.delete(request.requestId);
        return;
      }
      const streaming = pendingCorpora.get(request.scopeKey);
      if (!streaming) {
        post({
          type: 'search:error',
          requestId: request.requestId,
          scopeKey: request.scopeKey,
          error: `Search corpus chunks not ready for scope: ${request.scopeKey}`,
          elapsedMs: nowMs() - start,
        });
        return;
      }
      pendingCorpora.delete(request.scopeKey);
      corpora.set(request.scopeKey, streaming);
      post({
        type: 'search:corpus-ready',
        requestId: request.requestId,
        scopeKey: request.scopeKey,
        corpusSize: streaming.ids.length,
        elapsedMs: nowMs() - start,
      });
      return;
    }

    if (request.type === 'search:upsert-corpus') {
      let existing = corpora.get(request.scopeKey);
      if (!existing) {
        existing = {
          ids: [],
          prepared: createEmptyPreparedSearchCorpus(),
        };
        corpora.set(request.scopeKey, existing);
      }
      const chunk = request.records || [];
      if (chunk.length) {
        const chunkRecords = new Array<unknown>(chunk.length);
        const baseOffset = existing.ids.length;
        for (let i = 0; i < chunk.length; i += 1) {
          const row = chunk[i]!;
          chunkRecords[i] = row.record;
          existing.ids.push(row.id || `row-${baseOffset + i}`);
        }
        appendPreparedSearchCorpusDocs(existing.prepared, chunkRecords);
      }
      post({
        type: 'search:corpus-ready',
        requestId: request.requestId,
        scopeKey: request.scopeKey,
        corpusSize: existing.ids.length,
        elapsedMs: nowMs() - start,
      });
      return;
    }

    if (request.type === 'search:query') {
      const corpus = corpora.get(request.scopeKey);
      if (!corpus) {
        post({
          type: 'search:error',
          requestId: request.requestId,
          scopeKey: request.scopeKey,
          error: `Search corpus not ready for scope: ${request.scopeKey}`,
          elapsedMs: nowMs() - start,
        });
        return;
      }

      if (cancelledRequests.has(request.requestId)) {
        cancelledRequests.delete(request.requestId);
        return;
      }

      const result = runAdvancedTableSearchPrepared(
        corpus.prepared,
        request.query,
        request.options,
      );
      if (cancelledRequests.has(request.requestId)) {
        cancelledRequests.delete(request.requestId);
        return;
      }

      const matchedIndices = result.matchedIndices;
      const ids = matchedIndices
        ? matchedIndices.map((docIndex, index) => corpus.ids[docIndex] || `row-${index}`)
        : result.records.map((_, index) => corpus.ids[index] || `row-${index}`);
      post({
        type: 'search:result',
        requestId: request.requestId,
        scopeKey: request.scopeKey,
        query: request.query,
        ids,
        elapsedMs: nowMs() - start,
        corpusSize: corpus.ids.length,
        result: {
          highlightTerms: result.highlightTerms,
          matchReasons: result.matchReasons,
          didYouMean: result.didYouMean,
          totalMatches: result.totalMatches,
          warnings: result.warnings,
          warningObjects: result.warningObjects,
          parsed: result.parsed,
        },
      });
      return;
    }

    if (request.type === 'search:autocomplete') {
      const corpus = corpora.get(request.scopeKey) || null;
      const suggestions = getSearchAutocompleteSuggestions(
        corpus ? corpus.prepared : null,
        request.query,
        request.cursorOffset,
        {
          limit: request.limit,
          authorNames: externalAuthorNames,
          authorNamesVersion: externalAuthorNamesVersion,
        },
      );
      post({
        type: 'search:autocomplete-result',
        requestId: request.requestId,
        scopeKey: request.scopeKey,
        query: request.query,
        suggestions,
        elapsedMs: nowMs() - start,
      });
    }
  } catch (error) {
    post({
      type: 'search:error',
      requestId: request.requestId,
      scopeKey: 'scopeKey' in request ? request.scopeKey : undefined,
      error: errorMessage(error),
      elapsedMs: nowMs() - start,
    });
  }
};
