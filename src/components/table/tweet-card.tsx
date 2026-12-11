import { useRef, useState } from 'preact/hooks';
import {
  IconBookmark,
  IconChevronLeft,
  IconChevronRight,
  IconDiscountCheckFilled,
  IconExternalLink,
  IconEye,
  IconHeart,
  IconMessageCircle,
  IconPlayerPlayFilled,
  IconPhoto,
  IconRepeat,
} from '@tabler/icons-preact';

import { useTranslation } from '@/i18n';
import { options } from '@/core/options';
import type { EntityURL, Media, Tweet, TweetArticleResult, TweetEntities } from '@/types';
import {
  extractQuotedTweet,
  extractRetweetedTweet,
  extractTweetArticle,
  extractTweetCreatedAtMs,
  extractTweetFullText,
  extractTweetMedia,
  extractUserProfileImageUrl,
  formatTwitterImage,
  getMediaOriginalUrl,
  getProfileImageOriginalUrl,
  getTweetURL,
  handleTwitterImageError,
} from '@/utils/api';
import { formatDateTime, formatVideoDuration, strEntitiesToHTML } from '@/utils/common';
import type { MediaPreviewContext } from './media-preview-modal';

/** Tweet card shared by the media masonry and the tweet detail dialog. */
/**
 * `all-tweets`: every post as a card. `media-only`: only posts with media, as cards.
 * `visuals-only`: each photo or video on its own tile, without the post around it.
 */
export type MasonryContentMode = 'all-tweets' | 'media-only' | 'visuals-only';

export type MasonryAuthor = {
  authorName: string;
  authorAvatarUrl: string;
  authorVerified: boolean;
  screenName: string;
};

export type MasonryQuote = MasonryAuthor & {
  id: string;
  tweet: Tweet;
  createdAtLabel: string;
  createdAtTitle: string;
  createdAtISO: string;
  tweetUrl: string;
  fullText: string;
  fullTextHtml: string;
  /** Text cut at {@link TWEET_PREVIEW_CHAR_LIMIT} for "Show more"; null when it fits. */
  previewText: string | null;
  previewHtml: string | null;
  media: Media[];
  article: TweetArticleResult | null;
  /** The quote's own quote, when the payload embedded it. */
  quotedTweet: MasonryQuote | null;
  /** A quote's quote that X sent only as an id; looked up in the local archive. */
  quotedTweetId: string;
};

export type MasonryItem = MasonryAuthor & {
  id: string;
  /** The tweet whose content the card shows (the original post for reposts). */
  tweet: Tweet;
  /** The stored row (the repost itself for reposts); what the detail dialog opens. */
  record: Tweet;
  repostedBy: string;
  media: Media[];
  fullText: string;
  fullTextHtml: string;
  previewText: string | null;
  previewHtml: string | null;
  createdAtLabel: string;
  createdAtTitle: string;
  createdAtISO: string;
  tweetUrl: string;
  mediaAspectRatio: number;
  bookmarkFolderName: string;
  favoriteCount: number;
  retweetCount: number;
  bookmarkCount: number;
  replyCount: number;
  viewCount: number;
  quotedTweet: MasonryQuote | null;
  article: TweetArticleResult | null;
  /**
   * Visuals-only tiles: the one entry of `media` this tile shows. `tweet` is then the post that
   * owns the media (a quoted post for quote media), so the preview pages through its siblings.
   */
  mediaIndex?: number;
};

/** Quotes render one level deep plus the quote's own quote, like X's nested quote cards. */
export const MAX_QUOTE_DEPTH = 2;
/** X caps a post at four media; larger groups can use a compact mosaic or a carousel. */
const MEDIA_GRID_LIMIT = 4;
const MOSAIC_VISIBLE_MEDIA_LIMIT = 10;
export type MasonryMultiMediaMode = 'mosaic' | 'carousel';
export const MEDIA_MULTI_MODE_STORAGE_KEY = 'scrollmark:masonry-multi-media:v1';

export function readSavedMultiMediaMode(): MasonryMultiMediaMode {
  try {
    return localStorage.getItem(MEDIA_MULTI_MODE_STORAGE_KEY) === 'carousel'
      ? 'carousel'
      : 'mosaic';
  } catch {
    return 'mosaic';
  }
}

function formatCompactMetric(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(value));
}
function extractCardMedia(tweet: Tweet): Media[] {
  return extractTweetMedia(tweet).filter(
    (item) => item.type === 'photo' || item.type === 'video' || item.type === 'animated_gif',
  );
}

function bookmarkFolderName(tweet: Tweet): string {
  const row = tweet as unknown as Record<string, unknown>;
  return row.__bookmark_folder_name_source === 'api' &&
    typeof row.__bookmark_folder_name === 'string'
    ? row.__bookmark_folder_name.trim()
    : '';
}

function mediaPreviewUrl(media: Media): string {
  if (media.type === 'photo') {
    return formatTwitterImage(media.media_url_https, 'large');
  }
  return formatTwitterImage(media.media_url_https, 'medium');
}

function mediaAspectRatio(media: Media): number {
  const width = media.original_info?.width || media.sizes?.large?.w || media.sizes?.medium?.w || 1;
  const height =
    media.original_info?.height || media.sizes?.large?.h || media.sizes?.medium?.h || 1;
  if (!width || !height) return 1;
  return Math.max(0.56, Math.min(1.8, width / height));
}

type MosaicTile = { media: Media; index: number };

function buildMosaicRows(media: Media[]): MosaicTile[][] {
  const visibleMedia = media.slice(0, MOSAIC_VISIBLE_MEDIA_LIMIT);
  if (!visibleMedia.length) return [];

  const rowCount = Math.ceil(visibleMedia.length / MEDIA_GRID_LIMIT);
  const baseRowSize = Math.floor(visibleMedia.length / rowCount);
  const largerRows = visibleMedia.length % rowCount;
  const rows: MosaicTile[][] = [];
  let offset = 0;

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const rowSize = baseRowSize + (rowIndex < largerRows ? 1 : 0);
    rows.push(
      visibleMedia.slice(offset, offset + rowSize).map((item, index) => ({
        media: item,
        index: offset + index,
      })),
    );
    offset += rowSize;
  }

  return rows;
}

function estimateMosaicMediaHeight(media: Media[], width: number): number {
  const visibleCount = Math.min(media.length, MOSAIC_VISIBLE_MEDIA_LIMIT);
  if (!visibleCount) return 0;

  const rowCount = Math.ceil(visibleCount / MEDIA_GRID_LIMIT);
  const baseRowSize = Math.floor(visibleCount / rowCount);
  const largerRows = visibleCount % rowCount;
  let offset = 0;
  let height = 2 * (rowCount - 1) + 2;

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const rowSize = baseRowSize + (rowIndex < largerRows ? 1 : 0);
    let aspectTotal = 0;
    for (let index = offset; index < offset + rowSize; index += 1) {
      aspectTotal += mediaAspectRatio(media[index]!);
    }
    height += (width - 2 - 2 * Math.max(0, rowSize - 1)) / aspectTotal;
    offset += rowSize;
  }

  return height;
}
function tweetScreenName(tweet: Tweet): string {
  const user = tweet.core?.user_results?.result;
  const legacyUser = user?.legacy as unknown as { screen_name?: string } | undefined;
  return user?.core?.screen_name || legacyUser?.screen_name || '';
}

function tweetAuthor(tweet: Tweet): MasonryAuthor {
  const userResult = tweet.core?.user_results?.result;
  const screenName = tweetScreenName(tweet);
  return {
    authorName: userResult?.core?.name?.trim() || screenName,
    authorAvatarUrl: extractUserProfileImageUrl(userResult),
    authorVerified: Boolean(userResult?.is_blue_verified || userResult?.verification?.verified),
    screenName,
  };
}

/** The tweet's own text (articles render as their own card, so their markdown body is not repeated). */
function tweetTextWithoutTrailingMediaURL(tweet: Tweet): string {
  const ownText =
    tweet.note_tweet?.note_tweet_results.result.text?.trim() || tweet.legacy?.full_text?.trim();
  // X sends full_text HTML-escaped (&amp; &lt; &gt;); the card escapes again when rendering.
  const text = (ownText || (extractTweetArticle(tweet) ? '' : extractTweetFullText(tweet)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const mediaUrls = new Set<string>();
  const addMediaUrls = (media: Media[] | undefined) => {
    for (const item of media ?? []) {
      if (typeof item.url === 'string') mediaUrls.add(item.url.toLowerCase());
    }
  };
  addMediaUrls(tweet.note_tweet?.note_tweet_results.result.entity_set?.media);
  addMediaUrls(tweet.legacy?.entities?.media);
  addMediaUrls(tweet.legacy?.extended_entities?.media);
  const trailingMediaUrl = /\s+(https?:\/\/t\.co\/\S+)\s*$/i.exec(text);
  if (!trailingMediaUrl || !mediaUrls.has(trailingMediaUrl[1]!.toLowerCase())) {
    return text.trimEnd();
  }
  return text.slice(0, trailingMediaUrl.index).trimEnd();
}

function tweetTextHTML(tweet: Tweet, text: string): string {
  const entitySet: TweetEntities | undefined =
    tweet.note_tweet?.note_tweet_results.result.entity_set ?? tweet.legacy?.entities;
  const codePoints = Array.from(text);
  const utf16Offsets = [0];
  for (const point of codePoints) {
    utf16Offsets.push(utf16Offsets[utf16Offsets.length - 1]! + point.length);
  }
  const verifiedIndices = (
    indices: number[] | undefined,
    expected: string | undefined,
  ): number[] | undefined => {
    if (
      !Array.isArray(indices) ||
      indices.length < 2 ||
      typeof expected !== 'string' ||
      !expected
    ) {
      return undefined;
    }
    const start = indices[0]!;
    const end = indices[1]!;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > codePoints.length
    ) {
      return undefined;
    }
    const actual = codePoints.slice(start, end).join('');
    if (actual.toLowerCase() !== expected.toLowerCase()) return undefined;
    return [utf16Offsets[start]!, utf16Offsets[end]!];
  };
  const links: EntityURL[] = [];

  for (const url of entitySet?.urls ?? []) {
    const indices = verifiedIndices(url.indices, url.url);
    if (indices) links.push({ ...url, indices });
  }

  for (const mention of entitySet?.user_mentions ?? []) {
    if (typeof mention.screen_name !== 'string' || !mention.screen_name) continue;
    const handle = `@${mention.screen_name}`;
    const indices = verifiedIndices(mention.indices, handle);
    if (!indices) continue;
    const profileUrl = `https://x.com/${encodeURIComponent(mention.screen_name)}`;
    links.push({ display_url: handle, expanded_url: profileUrl, url: profileUrl, indices });
  }

  for (const hashtag of entitySet?.hashtags ?? []) {
    if (typeof hashtag.text !== 'string' || !hashtag.text) continue;
    const tag = `#${hashtag.text}`;
    const indices = verifiedIndices(hashtag.indices, tag);
    if (!indices) continue;
    const hashtagUrl = `https://x.com/hashtag/${encodeURIComponent(hashtag.text)}`;
    links.push({ display_url: tag, expanded_url: hashtagUrl, url: hashtagUrl, indices });
  }

  return strEntitiesToHTML(text, links);
}

/** X collapses long posts behind "Show more" after 280 characters. */
export const TWEET_PREVIEW_CHAR_LIMIT = 280;
/** How far back from the limit a cut may move to land on a word boundary. */
const PREVIEW_WORD_BOUNDARY_WINDOW = 40;

/** The text cut to the preview limit (by code point, at a word boundary when one is near), or null. */
function truncateTweetText(text: string): string | null {
  const points = Array.from(text);
  if (points.length <= TWEET_PREVIEW_CHAR_LIMIT) return null;
  let end = TWEET_PREVIEW_CHAR_LIMIT;
  for (
    let index = TWEET_PREVIEW_CHAR_LIMIT;
    index > TWEET_PREVIEW_CHAR_LIMIT - PREVIEW_WORD_BOUNDARY_WINDOW;
    index -= 1
  ) {
    if (/\s/.test(points[index]!)) {
      end = index;
      break;
    }
  }
  return `${points.slice(0, end).join('').trimEnd()}…`;
}

/** Full and preview text plus their linkified HTML; entities cut by the preview stay plain text. */
function tweetTextFields(tweet: Tweet, text: string) {
  const previewText = truncateTweetText(text);
  return {
    fullText: text,
    fullTextHtml: tweetTextHTML(tweet, text),
    previewText,
    previewHtml: previewText === null ? null : tweetTextHTML(tweet, previewText),
  };
}

function formatTweetTimestamp(timestamp: number) {
  const date = new Date(timestamp);
  const now = new Date();
  const elapsed = Math.max(0, now.getTime() - date.getTime());
  let label: string;

  if (elapsed < 24 * 60 * 60 * 1000) {
    label =
      elapsed < 60_000
        ? 'now'
        : elapsed < 60 * 60 * 1000
          ? `${Math.floor(elapsed / 60_000)}m`
          : `${Math.floor(elapsed / (60 * 60 * 1000))}h`;
  } else {
    const dateOptions: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
    if (date.getFullYear() !== now.getFullYear()) dateOptions.year = 'numeric';
    label = new Intl.DateTimeFormat(undefined, dateOptions).format(date);
  }

  return {
    label,
    title: formatDateTime(timestamp, options.get('dateTimeFormat')),
    iso: date.toISOString(),
  };
}

function estimateMediaHeight(
  media: Media[],
  width: number,
  maxSingleHeight: number,
  multiMediaMode: MasonryMultiMediaMode,
): number {
  if (!media.length) return 0;
  if (media.length === 1) return Math.min(maxSingleHeight, width / mediaAspectRatio(media[0]!));
  if (media.length > MEDIA_GRID_LIMIT) {
    return multiMediaMode === 'mosaic' ? estimateMosaicMediaHeight(media, width) : width / 1.28;
  }
  const aspect = media.length === 2 ? 1.72 : media.length === 3 ? 1.54 : 1.28;
  return width / aspect;
}

function estimateQuoteHeight(
  quote: MasonryQuote,
  width: number,
  multiMediaMode: MasonryMultiMediaMode,
): number {
  const innerWidth = Math.max(120, width - 24);
  const charsPerLine = Math.max(18, Math.floor(innerWidth / 7));
  const visibleText = quote.previewText ?? quote.fullText;
  const textLines = visibleText ? Math.ceil(visibleText.length / charsPerLine) : 0;
  const mediaHeight = quote.media.length
    ? estimateMediaHeight(quote.media, innerWidth, 300, multiMediaMode) + 10
    : 0;
  const nestedHeight = quote.quotedTweet
    ? estimateQuoteHeight(quote.quotedTweet, innerWidth, multiMediaMode) + 10
    : quote.quotedTweetId
      ? 120
      : 0;
  return 54 + textLines * 20 + (quote.article ? 48 : 0) + mediaHeight + nestedHeight;
}

export function estimateItemHeight(
  item: MasonryItem,
  columnWidth: number,
  density: 'comfortable' | 'compact',
  multiMediaMode: MasonryMultiMediaMode,
): number {
  if (item.mediaIndex !== undefined) {
    const media = item.media[item.mediaIndex];
    return (media ? columnWidth / mediaAspectRatio(media) : columnWidth) + VISUAL_TILE_GAP_ESTIMATE;
  }
  const contentWidth = columnWidth - 24;
  const mediaHeight = estimateMediaHeight(item.media, contentWidth, 480, multiMediaMode);
  const charsPerLine = Math.max(18, Math.floor(contentWidth / 7));
  const visibleText = item.previewText ?? item.fullText;
  const textLines = visibleText ? Math.ceil(visibleText.length / charsPerLine) : 0;
  const textHeight = Math.min(36, textLines) * (density === 'compact' ? 19 : 22);
  const headerHeight = (density === 'compact' ? 64 : 72) + (item.repostedBy ? 22 : 0);
  const footerHeight = 38;
  const folderHeight = item.bookmarkFolderName ? 24 : 0;
  const contextHeight =
    (item.quotedTweet
      ? estimateQuoteHeight(item.quotedTweet, contentWidth, multiMediaMode) + 12
      : 0) + (item.article ? 92 : 0);
  const spacing = density === 'compact' ? 22 : 28;
  return (
    mediaHeight + headerHeight + footerHeight + folderHeight + contextHeight + textHeight + spacing
  );
}
export function buildMasonryQuote(tweet: Tweet, depth: number): MasonryQuote {
  const fullText = tweetTextWithoutTrailingMediaURL(tweet);
  const createdAt = formatTweetTimestamp(extractTweetCreatedAtMs(tweet));
  const canNest = depth < MAX_QUOTE_DEPTH;
  const embeddedQuote = canNest ? extractQuotedTweet(tweet) : null;
  const quoteRef = tweet.quotedRefResult?.result as { rest_id?: string } | undefined;
  return {
    ...tweetAuthor(tweet),
    id: tweet.rest_id,
    tweet,
    createdAtLabel: createdAt.label,
    createdAtTitle: createdAt.title,
    createdAtISO: createdAt.iso,
    tweetUrl: getTweetURL(tweet),
    ...tweetTextFields(tweet, fullText),
    media: extractCardMedia(tweet),
    article: extractTweetArticle(tweet),
    quotedTweet: embeddedQuote ? buildMasonryQuote(embeddedQuote, depth + 1) : null,
    quotedTweetId:
      canNest && !embeddedQuote
        ? quoteRef?.rest_id || tweet.legacy?.quoted_status_id_str || ''
        : '',
  };
}

function quoteHasMedia(quote: MasonryQuote | null): boolean {
  return Boolean(quote && (quote.media.length || quoteHasMedia(quote.quotedTweet)));
}

export function buildMasonryItemFromTweet(
  tweet: Tweet,
  contentMode: MasonryContentMode,
): MasonryItem | null {
  // A repost card shows the original post, credited to the reposter.
  const retweeted = extractRetweetedTweet(tweet);
  const source = retweeted ?? tweet;
  const media = extractCardMedia(source);
  const quoted = extractQuotedTweet(source);
  const quotedTweet = quoted ? buildMasonryQuote(quoted, 1) : null;
  if (contentMode === 'media-only' && !media.length && !quoteHasMedia(quotedTweet)) return null;

  const fullText = tweetTextWithoutTrailingMediaURL(source);
  const createdAt = formatTweetTimestamp(extractTweetCreatedAtMs(source));

  return {
    ...tweetAuthor(source),
    id: tweet.rest_id,
    tweet: source,
    record: tweet,
    repostedBy: retweeted ? tweetAuthor(tweet).authorName : '',
    media,
    ...tweetTextFields(source, fullText),
    createdAtLabel: createdAt.label,
    createdAtTitle: createdAt.title,
    createdAtISO: createdAt.iso,
    tweetUrl: getTweetURL(source),
    mediaAspectRatio: media[0] ? mediaAspectRatio(media[0]) : 1,
    bookmarkFolderName: bookmarkFolderName(tweet),
    favoriteCount: Number(source.legacy?.favorite_count || 0),
    retweetCount: Number(source.legacy?.retweet_count || 0),
    bookmarkCount: Number(source.legacy?.bookmark_count || 0),
    replyCount: Number(source.legacy?.reply_count || 0),
    viewCount: Number(source.views?.count || 0),
    quotedTweet,
    article: extractTweetArticle(source),
  };
}

/** Space under a visuals-only tile (the column gap, see `MediaWallTile`). */
const VISUAL_TILE_GAP_ESTIMATE = 16;

/** Visual tiles for one post's own media, then the media of its quote chain. */
function buildVisualItems(base: MasonryItem): MasonryItem[] {
  const tiles: MasonryItem[] = [];
  const addTiles = (owner: Tweet, media: Media[]) => {
    media.forEach((item, mediaIndex) => {
      tiles.push({
        ...base,
        id: `${base.id}:${owner.rest_id}:${item.media_key || item.id_str || mediaIndex}`,
        tweet: owner,
        media,
        mediaIndex,
        quotedTweet: null,
        article: null,
      });
    });
  };
  addTiles(base.tweet, base.media);
  for (let quote = base.quotedTweet; quote; quote = quote.quotedTweet) {
    addTiles(quote.tweet, quote.media);
  }
  return tiles;
}

/** The masonry items for one stored row: one card, one tile per visual, or none. */
export function buildMasonryItems(tweet: Tweet, contentMode: MasonryContentMode): MasonryItem[] {
  if (contentMode === 'visuals-only') {
    const base = buildMasonryItemFromTweet(tweet, 'media-only');
    return base ? buildVisualItems(base) : [];
  }
  const item = buildMasonryItemFromTweet(tweet, contentMode);
  return item ? [item] : [];
}

type OpenMedia = (url: string, context?: MediaPreviewContext) => void;
/** Opens the detail dialog for a tweet: a card's own record, or a quote. */
type OpenTweet = (tweet: Tweet) => void;

/** Selectors whose clicks belong to the element itself, not to "open this tweet". */
const CARD_CLICK_IGNORE = 'a, button, input, label, select, textarea, video, summary';

/** True when a click on a card should open its tweet: not on a control, not ending a text selection. */
function isOpenTweetClick(event: MouseEvent): boolean {
  const target = event.target;
  if (target instanceof Element && target.closest(CARD_CLICK_IGNORE)) return false;
  const selection = window.getSelection();
  return !selection || selection.isCollapsed;
}

function MediaTile({
  media,
  tweet,
  index,
  total,
  onOpenMedia,
  aspectRatio,
  mosaic = false,
  bare = false,
  overflowCount = 0,
}: {
  media: Media;
  tweet: Tweet;
  index: number;
  total: number;
  onOpenMedia: OpenMedia;
  aspectRatio?: number;
  mosaic?: boolean;
  /** Visuals only: no kind label or ALT badge; videos keep a small play marker. */
  bare?: boolean;
  overflowCount?: number;
}) {
  const { t } = useTranslation();
  const mediaType =
    media.type === 'photo' ? t('Photo') : media.type === 'animated_gif' ? 'GIF' : t('Video');
  const durationLabel =
    media.type === 'photo' ? '' : formatVideoDuration(media.video_info?.duration_millis);
  const tileAspectRatio = aspectRatio ?? (mosaic ? mediaAspectRatio(media) : undefined);

  return (
    <button
      type="button"
      class="sm-tweet-media-tile"
      style={
        tileAspectRatio
          ? {
              aspectRatio: `${tileAspectRatio}`,
              ...(mosaic ? { flex: `${tileAspectRatio} 1 0` } : {}),
            }
          : undefined
      }
      onClick={() => onOpenMedia(getMediaOriginalUrl(media), { tweet, media, index, total })}
      aria-label={`Open media preview: ${mediaType} ${index + 1}${
        overflowCount ? `, ${overflowCount} more` : ''
      }`}
      title="Open media preview"
    >
      <img
        class="sm-tweet-media-image"
        src={mediaPreviewUrl(media)}
        alt={media.ext_alt_text || ''}
        loading="lazy"
        decoding="async"
        onError={(event) => {
          const img = event.currentTarget as HTMLImageElement;
          handleTwitterImageError(img, media.media_url_https, {
            onExhausted: () => {
              img.style.opacity = '0';
            },
          });
        }}
      />
      {mosaic || bare ? (
        media.type !== 'photo' ? (
          <span class="sm-tweet-media-overlay" data-compact="true">
            <span class="sm-tweet-media-kind">
              <IconPlayerPlayFilled size={11} aria-hidden="true" />
              {durationLabel ? <span>{durationLabel}</span> : null}
            </span>
          </span>
        ) : null
      ) : (
        <span class="sm-tweet-media-overlay">
          <span class="sm-tweet-media-kind">
            {media.type === 'photo' ? (
              <IconPhoto size={13} aria-hidden="true" />
            ) : (
              <IconPlayerPlayFilled size={13} aria-hidden="true" />
            )}
            {mediaType}
          </span>
          {durationLabel ? <span class="sm-tweet-media-duration">{durationLabel}</span> : null}
        </span>
      )}
      {overflowCount ? (
        <span class="sm-tweet-media-overflow" aria-hidden="true">
          +{overflowCount}
        </span>
      ) : null}
      {media.ext_alt_text && !bare ? <span class="sm-tweet-media-alt">ALT</span> : null}
    </button>
  );
}

/** A visuals-only masonry tile: one photo or video at its own shape, nothing else of the post. */
export function MediaWallTile({
  item,
  density,
  masonryIndex,
  onOpenMedia,
}: {
  item: MasonryItem;
  density: 'comfortable' | 'compact';
  masonryIndex: number;
  onOpenMedia: OpenMedia;
}) {
  const index = item.mediaIndex ?? 0;
  const media = item.media[index];
  if (!media) return null;
  return (
    <article
      class={`sm-media-wall-tile ${density === 'compact' ? 'mb-3.5' : 'mb-4'}`}
      style={{ aspectRatio: `${mediaAspectRatio(media)}` }}
      data-masonry-index={masonryIndex}
      data-masonry-key={item.id}
    >
      <MediaTile
        media={media}
        tweet={item.tweet}
        index={index}
        total={item.media.length}
        onOpenMedia={onOpenMedia}
        bare
      />
    </article>
  );
}

function MediaMosaic({
  media,
  tweet,
  onOpenMedia,
}: {
  media: Media[];
  tweet: Tweet;
  onOpenMedia: OpenMedia;
}) {
  const rows = buildMosaicRows(media);
  const visibleCount = Math.min(media.length, MOSAIC_VISIBLE_MEDIA_LIMIT);
  const overflowCount = media.length - visibleCount;

  return (
    <div class="sm-tweet-media-mosaic" data-count={visibleCount}>
      {rows.map((row, rowIndex) => (
        <div class="sm-tweet-media-mosaic-row" key={`row-${rowIndex}`}>
          {row.map(({ media: item, index }) => (
            <MediaTile
              key={item.media_key || item.id_str || index}
              media={item}
              tweet={tweet}
              index={index}
              total={media.length}
              onOpenMedia={onOpenMedia}
              mosaic
              overflowCount={index === visibleCount - 1 ? overflowCount : 0}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function MediaCarousel({
  media,
  tweet,
  onOpenMedia,
}: {
  media: Media[];
  tweet: Tweet;
  onOpenMedia: OpenMedia;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const scrollToIndex = (index: number) => {
    const track = trackRef.current;
    if (!track) return;
    const next = Math.max(0, Math.min(media.length - 1, index));
    track.scrollTo({ left: next * track.clientWidth, behavior: 'smooth' });
  };

  return (
    <div class="sm-tweet-media-carousel">
      <div
        ref={trackRef}
        class="sm-tweet-media-track"
        onScroll={(event) => {
          const track = event.currentTarget;
          if (track.clientWidth > 0) {
            setActiveIndex(Math.round(track.scrollLeft / track.clientWidth));
          }
        }}
      >
        {media.map((item, index) => (
          <MediaTile
            key={item.media_key || item.id_str || index}
            media={item}
            tweet={tweet}
            index={index}
            total={media.length}
            onOpenMedia={onOpenMedia}
          />
        ))}
      </div>
      {activeIndex > 0 ? (
        <button
          type="button"
          class="sm-tweet-carousel-nav"
          data-side="prev"
          aria-label="Previous media"
          title="Previous media"
          onClick={() => scrollToIndex(activeIndex - 1)}
        >
          <IconChevronLeft size={16} />
        </button>
      ) : null}
      {activeIndex < media.length - 1 ? (
        <button
          type="button"
          class="sm-tweet-carousel-nav"
          data-side="next"
          aria-label="Next media"
          title="Next media"
          onClick={() => scrollToIndex(activeIndex + 1)}
        >
          <IconChevronRight size={16} />
        </button>
      ) : null}
      <span class="sm-tweet-carousel-count font-sm-mono tabular-nums">
        {activeIndex + 1} / {media.length}
      </span>
    </div>
  );
}

/** One post's media: X's 1-4 grid, then a mosaic or carousel. */
function MediaBlock({
  media,
  tweet,
  onOpenMedia,
  multiMediaMode,
}: {
  media: Media[];
  tweet: Tweet;
  onOpenMedia: OpenMedia;
  multiMediaMode: MasonryMultiMediaMode;
}) {
  if (!media.length) return null;
  if (media.length > MEDIA_GRID_LIMIT) {
    return multiMediaMode === 'mosaic' ? (
      <MediaMosaic media={media} tweet={tweet} onOpenMedia={onOpenMedia} />
    ) : (
      <MediaCarousel media={media} tweet={tweet} onOpenMedia={onOpenMedia} />
    );
  }
  return (
    <div class="sm-tweet-media-grid" data-count={media.length}>
      {media.map((item, index) => (
        <MediaTile
          key={item.media_key || item.id_str || index}
          media={item}
          tweet={tweet}
          index={index}
          total={media.length}
          onOpenMedia={onOpenMedia}
          aspectRatio={media.length === 1 ? mediaAspectRatio(item) : undefined}
        />
      ))}
    </div>
  );
}

function AuthorAvatar({ author, size }: { author: MasonryAuthor; size: 'card' | 'quote' }) {
  const sizeClass = size === 'card' ? 'h-10 w-10 text-xs' : 'h-5 w-5 text-[9px]';
  return (
    <div
      class={`${sizeClass} relative flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-sm-border bg-sm-raised font-sm-mono font-semibold uppercase text-sm-fg-muted`}
    >
      <span>{(author.screenName || '?').slice(0, 2)}</span>
      {author.authorAvatarUrl ? (
        <img
          key={author.authorAvatarUrl}
          src={author.authorAvatarUrl}
          alt=""
          loading="lazy"
          decoding="async"
          class="absolute inset-0 h-full w-full object-cover"
          onError={(event) => {
            const img = event.currentTarget as HTMLImageElement;
            handleTwitterImageError(img, author.authorAvatarUrl, {
              fallbackUrls: [getProfileImageOriginalUrl(author.authorAvatarUrl)],
              onExhausted: () => {
                img.style.display = 'none';
              },
            });
          }}
        />
      ) : null}
    </div>
  );
}

function QuoteCard({
  quote,
  depth,
  resolvedQuotes,
  onOpenMedia,
  onOpenTweet,
  multiMediaMode,
  expandText,
}: {
  quote: MasonryQuote;
  depth: number;
  resolvedQuotes: ReadonlyMap<string, MasonryQuote>;
  onOpenMedia: OpenMedia;
  onOpenTweet?: OpenTweet;
  multiMediaMode: MasonryMultiMediaMode;
  expandText: boolean;
}) {
  const nested =
    quote.quotedTweet ?? (quote.quotedTweetId ? resolvedQuotes.get(quote.quotedTweetId) : null);

  return (
    <blockquote
      class="sm-tweet-quote"
      data-depth={depth}
      data-clickable={onOpenTweet ? 'true' : undefined}
      onClick={
        onOpenTweet
          ? (event) => {
              if (!isOpenTweetClick(event)) return;
              event.stopPropagation();
              onOpenTweet(quote.tweet);
            }
          : undefined
      }
    >
      <div class="sm-tweet-quote-header">
        <AuthorAvatar author={quote} size="quote" />
        <span class="sm-tweet-quote-name truncate" title={quote.authorName}>
          {quote.authorName}
        </span>
        {quote.authorVerified ? (
          <IconDiscountCheckFilled size={14} class="shrink-0 text-sm-info" title="Verified" />
        ) : null}
        <span class="truncate text-sm-fg-muted">@{quote.screenName}</span>
        {quote.createdAtLabel ? (
          <>
            <span aria-hidden="true" class="text-sm-fg-muted">
              ·
            </span>
            <time
              class="shrink-0 text-sm-fg-muted"
              dateTime={quote.createdAtISO}
              title={quote.createdAtTitle}
            >
              {quote.createdAtLabel}
            </time>
          </>
        ) : null}
        <a
          href={quote.tweetUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="Open quoted tweet"
          aria-label="Open quoted tweet"
        >
          <IconExternalLink size={13} />
        </a>
      </div>
      {quote.fullText ? (
        <TweetText
          key={quote.id}
          class="sm-tweet-quote-text font-sm-tweet"
          html={quote.fullTextHtml}
          previewHtml={expandText ? null : quote.previewHtml}
        />
      ) : null}
      {quote.article ? (
        <div class="sm-tweet-quote-article">
          <span class="sm-badge" data-tone="info">
            Article
          </span>
          <span class="truncate">{quote.article.title || 'Article'}</span>
        </div>
      ) : null}
      <MediaBlock
        media={quote.media}
        tweet={quote.tweet}
        onOpenMedia={onOpenMedia}
        multiMediaMode={multiMediaMode}
      />
      {nested ? (
        <QuoteCard
          quote={nested}
          depth={depth + 1}
          resolvedQuotes={resolvedQuotes}
          onOpenMedia={onOpenMedia}
          onOpenTweet={onOpenTweet}
          multiMediaMode={multiMediaMode}
          expandText={expandText}
        />
      ) : quote.quotedTweetId ? (
        <a
          class="sm-tweet-quote-ref"
          href={`https://x.com/i/status/${quote.quotedTweetId}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <IconExternalLink size={13} aria-hidden="true" />
          Quoted post not in the archive
        </a>
      ) : null}
    </blockquote>
  );
}

/** Post text; past the preview limit it shows the cut text and an inline "Show more", like X. */
function TweetText({
  class: className,
  html,
  previewHtml,
}: {
  class: string;
  html: string;
  /** Null renders the full text. */
  previewHtml: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsed = previewHtml !== null && !expanded;
  return (
    <div class={className}>
      <span dangerouslySetInnerHTML={{ __html: collapsed ? previewHtml : html }} />
      {collapsed ? (
        <button
          type="button"
          class="sm-tweet-show-more"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded(true);
          }}
        >
          Show more
        </button>
      ) : null}
    </div>
  );
}

type TweetCardProps = {
  item: MasonryItem;
  density: 'comfortable' | 'compact';
  multiMediaMode: MasonryMultiMediaMode;
  resolvedQuotes: ReadonlyMap<string, MasonryQuote>;
  onOpenMedia: OpenMedia;
  /** Clicking the card (or one of its quotes) opens that tweet in the detail dialog. */
  onOpenTweet?: OpenTweet;
  /** `detail`: the enlarged card inside the detail dialog, with full text. */
  variant?: 'card' | 'detail';
  /** Position in the masonry; `article[data-masonry-index]` is a layout and E2E hook. */
  masonryIndex?: number;
};

export function TweetCard({
  item,
  density,
  multiMediaMode,
  resolvedQuotes,
  onOpenMedia,
  onOpenTweet,
  variant = 'card',
  masonryIndex,
}: TweetCardProps) {
  const { t } = useTranslation();
  const detail = variant === 'detail';
  const openSelf = !detail && onOpenTweet ? onOpenTweet : undefined;

  return (
    <article
      data-masonry-index={masonryIndex}
      data-masonry-key={masonryIndex === undefined ? undefined : item.id}
      data-density={density}
      data-variant={variant}
      data-clickable={openSelf ? 'true' : undefined}
      tabIndex={openSelf ? 0 : -1}
      aria-label={openSelf ? `Open post by ${item.authorName}` : undefined}
      class={`sm-tweet-card ${detail ? '' : density === 'compact' ? 'mb-3' : 'mb-4'}`}
      onClick={
        openSelf
          ? (event) => {
              if (isOpenTweetClick(event)) openSelf(item.record);
            }
          : undefined
      }
      onKeyDown={
        openSelf
          ? (event) => {
              if (event.target === event.currentTarget && event.key === 'Enter') {
                event.preventDefault();
                openSelf(item.record);
              }
            }
          : undefined
      }
    >
      {item.repostedBy ? (
        <div class="sm-tweet-repost px-3 pt-2.5">
          <IconRepeat size={13} aria-hidden="true" />
          <span class="truncate">{item.repostedBy} reposted</span>
        </div>
      ) : null}
      <header
        class={`sm-tweet-header flex items-start gap-2.5 px-3 ${
          density === 'compact' ? 'pt-2.5 pb-1.5' : 'pt-3 pb-2'
        }`}
      >
        <AuthorAvatar author={item} size="card" />
        <div class="min-w-0 flex-1 leading-tight">
          <div class="flex min-w-0 items-center gap-1">
            <span
              class="sm-tweet-author-name truncate text-sm font-bold text-sm-fg"
              title={item.authorName}
            >
              {item.authorName}
            </span>
            {item.authorVerified ? (
              <IconDiscountCheckFilled size={15} class="shrink-0 text-sm-info" title="Verified" />
            ) : null}
          </div>
          <div class="mt-1 flex min-w-0 items-center gap-1 text-xs text-sm-fg-muted">
            <span class="truncate">@{item.screenName}</span>
            <span aria-hidden="true">·</span>
            <time
              class="shrink-0 font-sm-tweet text-ui-3xs text-sm-fg-faint"
              dateTime={item.createdAtISO}
              title={item.createdAtTitle}
            >
              {detail ? item.createdAtTitle : item.createdAtLabel}
            </time>
          </div>
        </div>
        <a
          class="sm-btn sm-btn-ghost sm-btn-icon-sm shrink-0 text-sm-fg-muted hover:text-sm-fg"
          href={item.tweetUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={t('Open tweet')}
          aria-label={t('Open tweet')}
        >
          <IconExternalLink size={15} />
        </a>
      </header>

      {item.bookmarkFolderName ? (
        <div class="sm-tweet-folder px-3 pb-2">
          <span class="sm-pill" data-tone="warning">
            <IconBookmark size={12} />
            {item.bookmarkFolderName}
          </span>
        </div>
      ) : null}

      {item.fullText ? (
        <TweetText
          key={item.id}
          class={`sm-tweet-copy font-sm-tweet ${
            density === 'compact' ? 'sm-tweet-copy-compact' : ''
          }`}
          html={item.fullTextHtml}
          previewHtml={detail ? null : item.previewHtml}
        />
      ) : null}

      {item.article ? (
        <div class="sm-tweet-article-card">
          <span class="sm-badge" data-tone="info">
            Article
          </span>
          <h3 class="sm-tweet-article-title">{item.article.title || 'Article'}</h3>
          {item.article.preview_text || item.article.plain_text ? (
            <p class="sm-tweet-article-preview">
              {item.article.preview_text || item.article.plain_text}
            </p>
          ) : null}
        </div>
      ) : null}

      <MediaBlock
        media={item.media}
        tweet={item.tweet}
        onOpenMedia={onOpenMedia}
        multiMediaMode={multiMediaMode}
      />

      {item.quotedTweet ? (
        <QuoteCard
          quote={item.quotedTweet}
          depth={1}
          resolvedQuotes={resolvedQuotes}
          onOpenMedia={onOpenMedia}
          onOpenTweet={onOpenTweet}
          multiMediaMode={multiMediaMode}
          expandText={detail}
        />
      ) : null}

      <div class="sm-tweet-engagement font-sm-mono tabular-nums">
        <span title={t('Replies')}>
          <IconMessageCircle size={14} aria-hidden="true" />
          {formatCompactMetric(item.replyCount)}
        </span>
        <span title="Reposts">
          <IconRepeat size={14} aria-hidden="true" />
          {formatCompactMetric(item.retweetCount)}
        </span>
        <span title={t('Likes')}>
          <IconHeart size={14} aria-hidden="true" />
          {formatCompactMetric(item.favoriteCount)}
        </span>
        <span title={t('Bookmarks')}>
          <IconBookmark size={14} aria-hidden="true" />
          {formatCompactMetric(item.bookmarkCount)}
        </span>
        <span title={t('Views')}>
          <IconEye size={14} aria-hidden="true" />
          {formatCompactMetric(item.viewCount)}
        </span>
      </div>
    </article>
  );
}
