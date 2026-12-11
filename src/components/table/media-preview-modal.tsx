import { JSX } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  IconChevronLeft,
  IconChevronRight,
  IconExternalLink,
  IconRefresh,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-preact';

import { Modal } from '@/components/common';
import { Badge, Button, Switch } from '@/components/ui';
import { useTranslation } from '@/i18n';
import type { Media, Tweet, User } from '@/types';
import {
  extractTweetFullText,
  extractTweetUserScreenName,
  formatTwitterImage,
  getTweetURL,
  getUserURL,
  handleTwitterImageError,
} from '@/utils/api';

export type MediaPreviewContext = {
  tweet?: Tweet;
  user?: User;
  media?: Media;
  /** Zero-based position in the media collection, when known. */
  index?: number;
  total?: number;
  onPrevious?: () => void;
  onNext?: () => void;
};

type MediaPreviewModalProps = {
  show: boolean;
  url: string;
  dockAfterClose: boolean;
  onDockAfterCloseChange: (enabled: boolean) => void;
  onClose: () => void;
  context?: MediaPreviewContext;
};

type Point = {
  x: number;
  y: number;
};

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function isVideoUrl(url: string) {
  return /\.mp4(?:[?#].*)?$/i.test(url);
}

export function MediaPreviewModal({
  show,
  url,
  dockAfterClose,
  onDockAfterCloseChange,
  onClose,
  context,
}: MediaPreviewModalProps) {
  const { t } = useTranslation();
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 });
  const draggingRef = useRef(false);
  const dragStartRef = useRef<Point>({ x: 0, y: 0 });
  const dragOffsetRef = useRef<Point>({ x: 0, y: 0 });
  const video = isVideoUrl(url);
  const previewUser = context?.user ?? context?.tweet?.core?.user_results?.result;
  const previewUserLegacy = (
    previewUser as { legacy?: { screen_name?: string; name?: string } } | undefined
  )?.legacy;
  const screenName =
    previewUser?.core?.screen_name ||
    previewUserLegacy?.screen_name ||
    (context?.tweet ? extractTweetUserScreenName(context.tweet) : '');
  const authorName = previewUser?.core?.name || previewUserLegacy?.name || screenName;
  const tweetText = context?.tweet ? extractTweetFullText(context.tweet) : '';
  const tweetUrl = context?.tweet ? getTweetURL(context.tweet) : '';
  const rawTweetUrls = context?.tweet?.legacy?.entities?.urls;
  const tweetLinks = Array.isArray(rawTweetUrls)
    ? rawTweetUrls.filter((entity) => !!entity?.expanded_url || !!entity?.url).slice(0, 3)
    : [];
  const hasMetadata = Boolean(context?.tweet || context?.user);

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [url]);

  const zoomTo = useCallback((nextScale: number) => {
    setScale((current) => {
      const next = clamp(nextScale, MIN_ZOOM, MAX_ZOOM);
      if (next <= 1 && current > 1) {
        setOffset({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const zoomBy = useCallback((factor: number) => {
    setScale((current) => {
      const next = clamp(current * factor, MIN_ZOOM, MAX_ZOOM);
      if (next <= 1) {
        setOffset({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const handleWheel = (event: JSX.TargetedWheelEvent<HTMLDivElement>) => {
    if (video) return;
    if (event.ctrlKey || event.metaKey || event.altKey) {
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.12 : 0.88);
      return;
    }
    if (scale > 1) {
      event.preventDefault();
      setOffset((current) => ({
        x: current.x - event.deltaX,
        y: current.y - event.deltaY,
      }));
    }
  };

  const handlePointerDown = (event: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (video || scale <= 1) return;
    draggingRef.current = true;
    dragStartRef.current = { x: event.clientX, y: event.clientY };
    dragOffsetRef.current = offset;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    event.preventDefault();
    setOffset({
      x: dragOffsetRef.current.x + event.clientX - dragStartRef.current.x,
      y: dragOffsetRef.current.y + event.clientY - dragStartRef.current.y,
    });
  };

  const stopDragging = (event: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };

  const handleDoubleClick = () => {
    if (video) return;
    if (scale > 1) {
      resetView();
    } else {
      zoomTo(2);
    }
  };

  return (
    <Modal
      title={t('Media View')}
      class="h-[min(92vh,980px)] w-[min(96vw,1480px)] max-w-none max-h-[92vh] overflow-hidden"
      show={show && !!url}
      onClose={onClose}
      flush
    >
      <div class="flex min-h-0 flex-1 flex-col gap-2.5 p-3">
        <div class="flex flex-wrap items-center gap-2 border-b border-sm-border pb-2">
          <div class="flex flex-wrap items-center gap-1.5">
            {video ? null : (
              <>
                <Button size="xs" variant="outline" onClick={() => zoomBy(1 / ZOOM_STEP)}>
                  <IconZoomOut size={14} />
                  <span class="font-sm-mono tabular-nums">{Math.round(scale * 100)}%</span>
                </Button>
                <Button size="xs" variant="outline" onClick={() => zoomBy(ZOOM_STEP)}>
                  <IconZoomIn size={14} />
                </Button>
                <Button size="xs" variant="outline" onClick={resetView}>
                  <IconRefresh size={13} />
                  Reset
                </Button>
              </>
            )}
            <a
              class="sm-btn sm-btn-outline sm-btn-xs"
              href={url}
              target="_blank"
              rel="noreferrer noopener"
            >
              <IconExternalLink size={13} />
              Open
            </a>
          </div>
          <div class="ml-auto flex flex-wrap items-center gap-2">
            {context?.onPrevious ? (
              <Button
                size="icon-xs"
                variant="outline"
                aria-label="Previous media"
                title="Previous media"
                onClick={context.onPrevious}
              >
                <IconChevronLeft size={15} />
              </Button>
            ) : null}
            {typeof context?.index === 'number' && typeof context.total === 'number' ? (
              <Badge tone="neutral" outline>
                {context.index + 1} / {context.total}
              </Badge>
            ) : null}
            {context?.onNext ? (
              <Button
                size="icon-xs"
                variant="outline"
                aria-label="Next media"
                title="Next media"
                onClick={context.onNext}
              >
                <IconChevronRight size={15} />
              </Button>
            ) : null}
            <label class="flex cursor-pointer items-center gap-2 select-none">
              <Switch size="sm" checked={dockAfterClose} onChange={onDockAfterCloseChange} />
              <span class="text-ui-sm text-sm-fg-secondary">Keep mini preview after close</span>
            </label>
          </div>
        </div>

        <div
          class={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-sm-control border border-sm-border bg-[#08090b] select-none ${
            !video && scale > 1 ? 'cursor-grab active:cursor-grabbing' : ''
          }`}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={stopDragging}
          onPointerCancel={stopDragging}
          onDblClick={handleDoubleClick}
        >
          {video ? (
            <video controls class="max-h-full max-w-full object-contain" src={url} />
          ) : (
            <img
              key={url}
              class="max-h-full max-w-full object-contain outline outline-1 outline-white/10 transition-transform duration-75"
              src={url}
              alt={context?.media?.ext_alt_text || ''}
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={(event) => {
                const img = event.currentTarget as HTMLImageElement;
                const rawUrl = context?.media?.media_url_https || url;
                handleTwitterImageError(img, rawUrl, {
                  fallbackUrls: [formatTwitterImage(rawUrl, 'large'), rawUrl],
                });
              }}
              style={{
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                transformOrigin: 'center center',
              }}
            />
          )}
        </div>

        {hasMetadata ? (
          <aside class="flex shrink-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 border-t border-sm-border pt-3">
            <div class="min-w-0 flex-1 space-y-1">
              {authorName || screenName ? (
                <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  {previewUser && authorName ? (
                    <a
                      class="text-ui-sm font-semibold text-sm-fg hover:text-sm-accent"
                      href={getUserURL(previewUser)}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {authorName}
                    </a>
                  ) : (
                    <span class="text-ui-sm font-semibold text-sm-fg">{authorName}</span>
                  )}
                  {screenName ? (
                    <span class="font-sm-mono text-mono-2xs text-sm-fg-muted">@{screenName}</span>
                  ) : null}
                </div>
              ) : null}
              {tweetText ? (
                <p class="m-0 line-clamp-3 whitespace-pre-wrap break-words text-ui-sm leading-relaxed text-sm-fg-secondary">
                  {tweetText}
                </p>
              ) : null}
              {tweetLinks.length || tweetUrl ? (
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
                  {tweetLinks.map((entity) => {
                    const href = entity.expanded_url || entity.url;
                    return (
                      <a
                        key={entity.url}
                        class="sm-link text-ui-xs"
                        href={href}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        {entity.display_url || href}
                      </a>
                    );
                  })}
                  {tweetUrl ? (
                    <a
                      class="sm-link text-ui-xs"
                      href={tweetUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      View post
                    </a>
                  ) : null}
                </div>
              ) : null}
            </div>
            {context?.media?.ext_alt_text ? (
              <Badge class="max-w-full whitespace-normal" tone="neutral" outline>
                Alt text available
              </Badge>
            ) : null}
          </aside>
        ) : null}
      </div>
    </Modal>
  );
}
