import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconArrowLeft, IconBraces } from '@tabler/icons-preact';

import { Modal } from '@/components/common';
import { Button } from '@/components/ui';
import { db } from '@/core/database';
import { applyTextHighlights, clearTextHighlights } from '@/utils/text-highlight';
import type { Tweet } from '@/types';
import type { MediaPreviewContext } from './media-preview-modal';
import {
  MAX_QUOTE_DEPTH,
  MasonryQuote,
  TweetCard,
  buildMasonryItemFromTweet,
  buildMasonryQuote,
  readSavedMultiMediaMode,
} from './tweet-card';

type TweetDetailModalProps = {
  /** The post to show; null hides the dialog. */
  tweet: Tweet | null;
  onClose: () => void;
  onOpenMedia: (url: string, context?: MediaPreviewContext) => void;
  /** Table rows keep their raw JSON inspector one click away. */
  onShowRaw?: (tweet: Tweet) => void;
  highlightTerms?: string[];
};

const DETAIL_HIGHLIGHT_SKIP_SELECTOR = '.sm-tweet-engagement,time,.sm-badge';

const NO_RESOLVED_QUOTES: ReadonlyMap<string, MasonryQuote> = new Map();

/** True for stored tweet rows (as opposed to users, DMs or other module records). */
export function isTweetRecord(value: unknown): value is Tweet {
  if (!value || typeof value !== 'object') return false;
  const row = value as { rest_id?: unknown; legacy?: { full_text?: unknown } };
  return typeof row.rest_id === 'string' && typeof row.legacy?.full_text === 'string';
}

/** A quote's quote that X sent only as an id, looked up in the local archive. */
function useResolvedQuote(quotedTweetId: string | undefined): ReadonlyMap<string, MasonryQuote> {
  const [resolved, setResolved] = useState(NO_RESOLVED_QUOTES);
  useEffect(() => {
    if (!quotedTweetId) return;
    let cancelled = false;
    void db.extGetTweetsByIds([quotedTweetId]).then((tweets) => {
      const found = tweets?.[0];
      if (cancelled || !found) return;
      setResolved(new Map([[found.rest_id, buildMasonryQuote(found, MAX_QUOTE_DEPTH)]]));
    });
    return () => {
      cancelled = true;
    };
  }, [quotedTweetId]);
  return resolved;
}

/**
 * One post enlarged: the masonry card in its `detail` variant (full text, full timestamp).
 * Clicking a quote drills into it; Back returns to the post it came from.
 */
export function TweetDetailModal({
  tweet,
  onClose,
  onOpenMedia,
  onShowRaw,
  highlightTerms,
}: TweetDetailModalProps) {
  const [trail, setTrail] = useState<Tweet[]>([]);
  const detailBodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => setTrail([]), [tweet]);

  const current = trail[trail.length - 1] ?? tweet;
  const item = useMemo(
    () => (current ? buildMasonryItemFromTweet(current, 'all-tweets') : null),
    [current],
  );
  const multiMediaMode = useMemo(() => readSavedMultiMediaMode(), [tweet]);
  const resolvedQuotes = useResolvedQuote(item?.quotedTweet?.quotedTweetId || undefined);

  /**
   * Focus lands inside the dialog so Escape closes it; each drill-in (new key) starts at the top.
   * A callback ref, because the Modal portals its body a render after `show` turns on.
   */
  const focusBody = useCallback(
    (body: HTMLDivElement | null) => {
      detailBodyRef.current = body;
      if (!body) return;
      body.focus({ preventScroll: true });
      body.closest('.sm-modal-body')?.scrollTo({ top: 0 });
      if (highlightTerms?.length) {
        applyTextHighlights(body, highlightTerms, {
          extraSkipSelector: DETAIL_HIGHLIGHT_SKIP_SELECTOR,
        });
      }
    },
    [highlightTerms],
  );

  useEffect(() => {
    const body = detailBodyRef.current;
    if (!body) return;
    if (!highlightTerms?.length) {
      clearTextHighlights(body);
      return;
    }
    applyTextHighlights(body, highlightTerms, {
      extraSkipSelector: DETAIL_HIGHLIGHT_SKIP_SELECTOR,
    });
    return () => {
      clearTextHighlights(body);
    };
  }, [highlightTerms, item, resolvedQuotes]);

  return (
    <Modal
      title={trail.length ? 'Quoted post' : 'Post'}
      class="w-[min(94vw,640px)] max-w-none"
      show={!!item}
      onClose={onClose}
      actions={
        <>
          {trail.length ? (
            <Button size="xs" variant="ghost" onClick={() => setTrail(trail.slice(0, -1))}>
              <IconArrowLeft size={14} />
              Back
            </Button>
          ) : null}
          {onShowRaw && current ? (
            <Button size="xs" variant="ghost" onClick={() => onShowRaw(current)}>
              <IconBraces size={14} />
              Raw JSON
            </Button>
          ) : null}
        </>
      }
    >
      {item ? (
        <div key={item.id} ref={focusBody} tabIndex={-1} class="sm-tweet-detail">
          <TweetCard
            item={item}
            density="comfortable"
            multiMediaMode={multiMediaMode}
            resolvedQuotes={resolvedQuotes}
            onOpenMedia={onOpenMedia}
            onOpenTweet={(next) => setTrail([...trail, next])}
            variant="detail"
          />
        </div>
      ) : null}
    </Modal>
  );
}
