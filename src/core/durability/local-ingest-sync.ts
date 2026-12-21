import type { CaptureResultCursor } from '@/core/database/result-source';
import { db } from '@/core/database';
import { ExtensionType } from '@/core/extensions';
import type { Tweet } from '@/types';

import {
  fetchLocalIngestHealth,
  pushLocalIngestBatch,
  resolveLocalIngestBaseUrl,
} from './local-ingest-client';

export type LocalIngestSyncMode = 'bookmarks' | 'all';
export type LocalIngestSyncPhase = 'checking' | 'bookmarks' | 'likes' | 'tweets' | 'done';

export interface LocalIngestSyncProgress {
  phase: LocalIngestSyncPhase;
  synced: number;
  total: number;
  bookmarksSynced: number;
  likesSynced: number;
  otherSynced: number;
  batches: number;
}

export interface LocalIngestSyncResult extends LocalIngestSyncProgress {
  cancelled: boolean;
  elapsedMs: number;
}

const SYNC_BATCH_SIZE = 200;

async function yieldToMainThread(): Promise<void> {
  await new Promise<void>((resolve) => {
    globalThis.setTimeout(resolve, 0);
  });
}

function tagTweetForSource(tweet: Tweet, source: string): Tweet {
  if (source !== 'BookmarksModule' && source !== 'LikesModule') {
    return tweet;
  }
  const copy = { ...(tweet as unknown as Record<string, unknown>) };
  if (source === 'BookmarksModule') {
    copy.bookmarked = true;
  } else if (source === 'LikesModule') {
    copy.favorited = true;
  }
  return copy as unknown as Tweet;
}

async function streamModuleTweets(args: {
  extName: string;
  baseUrl: string;
  pushedIds: Set<string>;
  signal?: AbortSignal;
  onBatch: (pushedCount: number) => void;
}): Promise<boolean> {
  let cursor: CaptureResultCursor | undefined;
  for (;;) {
    if (args.signal?.aborted) return true;
    const page = await db.extGetCaptureIdsCursorPage(args.extName, {
      type: ExtensionType.TWEET,
      after: cursor,
      limit: SYNC_BATCH_SIZE,
      order: 'newest',
    });
    const freshIds = page.ids.filter((id) => !args.pushedIds.has(id));
    if (freshIds.length > 0) {
      const tweets = (await db.extGetTweetsByIds(freshIds)) ?? [];
      if (tweets.length > 0) {
        const tagged = tweets.map((tweet) => tagTweetForSource(tweet, args.extName));
        await pushLocalIngestBatch(args.extName, tagged, [], args.baseUrl);
        for (const tweet of tweets) {
          if (tweet.rest_id) args.pushedIds.add(tweet.rest_id);
        }
        args.onBatch(tweets.length);
      }
    }
    if (!page.hasAfter || !page.cursorAfter) {
      break;
    }
    cursor = page.cursorAfter;
    await yieldToMainThread();
  }
  return false;
}

/**
 * Streams existing IndexedDB tweets to the local SQLite ingest daemon in bounded batches
 * (200 tweets/request) without loading the full archive into memory.
 */
export async function syncArchiveToLocalIngest(args: {
  mode: LocalIngestSyncMode;
  baseUrl?: string;
  signal?: AbortSignal;
  onProgress?: (progress: LocalIngestSyncProgress) => void;
}): Promise<LocalIngestSyncResult> {
  const startedAt = Date.now();
  const baseUrl = args.baseUrl ?? resolveLocalIngestBaseUrl() ?? '';
  const health = await fetchLocalIngestHealth(baseUrl);
  if (!health.ok) {
    throw new Error(health.error || 'Localhost SQLite daemon is not reachable.');
  }

  const bookmarkCount = await db.extGetCaptureCount('BookmarksModule', ExtensionType.TWEET);
  const counts = await db.count();
  const totalTweets = Number(counts?.tweets || 0);
  const estimatedTotal =
    args.mode === 'bookmarks' ? bookmarkCount : Math.max(totalTweets, bookmarkCount);

  const progress: LocalIngestSyncProgress = {
    phase: 'bookmarks',
    synced: 0,
    total: estimatedTotal,
    bookmarksSynced: 0,
    likesSynced: 0,
    otherSynced: 0,
    batches: 0,
  };
  const emit = () => args.onProgress?.({ ...progress });
  emit();

  const pushedIds = new Set<string>();

  // 1. Always stream bookmarks first so bookmarks are searchable immediately.
  const cancelledInBookmarks = await streamModuleTweets({
    extName: 'BookmarksModule',
    baseUrl: health.baseUrl,
    pushedIds,
    signal: args.signal,
    onBatch: (count) => {
      progress.bookmarksSynced += count;
      progress.synced += count;
      progress.batches += 1;
      emit();
    },
  });
  if (cancelledInBookmarks) {
    return { ...progress, cancelled: true, elapsedMs: Date.now() - startedAt };
  }

  if (args.mode === 'all') {
    // 2. Stream likes so favorited flags are preserved.
    progress.phase = 'likes';
    emit();
    const cancelledInLikes = await streamModuleTweets({
      extName: 'LikesModule',
      baseUrl: health.baseUrl,
      pushedIds,
      signal: args.signal,
      onBatch: (count) => {
        progress.likesSynced += count;
        progress.synced += count;
        progress.batches += 1;
        emit();
      },
    });
    if (cancelledInLikes) {
      return { ...progress, cancelled: true, elapsedMs: Date.now() - startedAt };
    }

    // 3. Stream all remaining cached tweets via keyset cursor over primary key `rest_id`.
    progress.phase = 'tweets';
    emit();
    let afterId: string | null = null;
    for (;;) {
      if (args.signal?.aborted) {
        return { ...progress, cancelled: true, elapsedMs: Date.now() - startedAt };
      }
      const batch = await db.getTweetsBatchAfterId(afterId, SYNC_BATCH_SIZE);
      if (!batch.length) {
        break;
      }
      afterId = batch[batch.length - 1]?.rest_id ?? null;
      const unsent = batch.filter((tweet) => tweet.rest_id && !pushedIds.has(tweet.rest_id));
      if (unsent.length > 0) {
        await pushLocalIngestBatch('HomeTimelineModule', unsent, [], health.baseUrl);
        for (const tweet of unsent) {
          if (tweet.rest_id) pushedIds.add(tweet.rest_id);
        }
        progress.otherSynced += unsent.length;
        progress.synced += unsent.length;
        progress.batches += 1;
        emit();
      }
      if (batch.length < SYNC_BATCH_SIZE || !afterId) {
        break;
      }
      await yieldToMainThread();
    }
  }

  progress.phase = 'done';
  emit();
  return {
    ...progress,
    cancelled: false,
    elapsedMs: Date.now() - startedAt,
  };
}
