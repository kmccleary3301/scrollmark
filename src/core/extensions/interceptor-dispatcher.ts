import logger from '@/utils/logger';
import { isDiagnosticCaptureEnabled, recordDiagnosticParserEvent } from '@/utils/diagnostics';
import { Extension, Interceptor } from './extension';

export type DispatchableRequest = {
  method: string;
  url: string;
  body?: string;
  bookmarkContext?: unknown;
  requestId?: string;
  __twe_hook_revision_v1?: number;
  hookRevision?: number;
};

export type CachedInterceptorEntry = {
  ext: Extension;
  fn: Interceptor;
};

export class ExtensionInterceptorDispatcher {
  public dispatch(
    extensions: Extension[],
    req: DispatchableRequest,
    res: XMLHttpRequest,
    cachedEntries?: readonly CachedInterceptorEntry[],
  ): void {
    const diagEnabled = isDiagnosticCaptureEnabled();

    if (cachedEntries) {
      for (let i = 0; i < cachedEntries.length; i += 1) {
        const { ext, fn } = cachedEntries[i]!;
        if (!ext.enabled) continue;
        this.invokeOne(ext, fn, req, res, diagEnabled);
      }
      return;
    }

    for (let i = 0; i < extensions.length; i += 1) {
      const ext = extensions[i]!;
      if (!ext.enabled) continue;
      const fn = ext.intercept();
      if (!fn) continue;
      this.invokeOne(ext, fn, req, res, diagEnabled);
    }
  }

  private invokeOne(
    ext: Extension,
    fn: Interceptor,
    req: DispatchableRequest,
    res: XMLHttpRequest,
    diagEnabled: boolean,
  ): void {
    try {
      if (!diagEnabled) {
        fn(req, res, ext);
        return;
      }

      const startedAt = Date.now();
      recordDiagnosticParserEvent({
        ts: startedAt,
        extension: ext.name,
        phase: 'claimed',
        request_id: req.requestId,
        method: req.method,
        url: req.url,
        status: res.status,
      });
      fn(req, res, ext);
      recordDiagnosticParserEvent({
        ts: Date.now(),
        extension: ext.name,
        phase: 'completed',
        request_id: req.requestId,
        method: req.method,
        url: req.url,
        status: res.status,
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
    } catch (err) {
      if (diagEnabled) {
        recordDiagnosticParserEvent({
          ts: Date.now(),
          extension: ext.name,
          phase: 'error',
          request_id: req.requestId,
          method: req.method,
          url: req.url,
          status: res.status,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      logger.error(`Interceptor error (${ext.name}):`, err);
    }
  }
}
