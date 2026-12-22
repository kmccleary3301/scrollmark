import {
  ItemContentUnion,
  Media,
  Tag,
  TimelineAddToModuleInstruction,
  TimelineAddEntriesInstruction,
  TimelineEntry,
  TimelineInstructions,
  TimelinePinEntryInstruction,
  TimelineTimelineItem,
  TimelineTimelineModule,
  TimelineTweet,
  TimelineTwitterList,
  TimelineUser,
  Tweet,
  TweetArticleResult,
  TweetUnion,
  User,
} from '@/types';
import logger from './logger';
import { parseTwitterDateTime } from './common';
import {
  extractTwitterArticleMarkdown,
  TWITTER_ARTICLE_MARKDOWN_VERSION,
} from './twitter-article-markdown';

const parsedResponseJsonCache = new WeakMap<object, unknown>();

/**
 * Parse and lazily cache the JSON body of an intercepted response object so
 * multiple consumers never JSON.parse() the same 500KB+ payload twice.
 */
export function parseResponseJson<R>(response: XMLHttpRequest): R {
  const cached = parsedResponseJsonCache.get(response);
  if (cached !== undefined) {
    return cached as R;
  }
  const parsed = JSON.parse(response.responseText) as R;
  parsedResponseJsonCache.set(response, parsed);
  return parsed;
}

/**
 * A generic function to extract data from the API response.
 *
 * @param response The XHR object.
 * @param extractInstructionsFromJson Get "TimelineAddEntries" instructions from the JSON object.
 * @param extractDataFromTimelineEntry Get user/tweet data from the timeline entry.
 * @param onNewDataReceived Returns the extracted data.
 */
export function extractDataFromResponse<
  R,
  T extends User | Tweet,
  P extends TimelineUser | TimelineTweet = T extends User ? TimelineUser : TimelineTweet,
>(
  response: XMLHttpRequest,
  extractInstructionsFromJson: (json: R) => TimelineInstructions,
  extractDataFromTimelineEntry: (entry: TimelineEntry<P, TimelineTimelineItem<P>>) => T | null,
): T[] {
  const json: R = parseResponseJson<R>(response);
  const instructions = extractInstructionsFromJson(json);
  const timelineEntries = extractTimelineItemEntries<P>(instructions);
  const seenRestIds = new Set<string>();
  const newData: T[] = [];

  for (const entry of timelineEntries) {
    const data = extractDataFromTimelineEntry(entry);
    if (!data || seenRestIds.has(data.rest_id)) continue;
    seenRestIds.add(data.rest_id);
    newData.push(data);
  }

  return newData;
}

function extractTimelineItemEntries<P extends ItemContentUnion>(
  instructions: TimelineInstructions,
): TimelineEntry<P, TimelineTimelineItem<P>>[] {
  const entries: TimelineEntry<P, TimelineTimelineItem<P>>[] = [];

  for (const instruction of instructions) {
    if (instruction.type === 'TimelineAddEntries') {
      const addEntriesInstruction = instruction as TimelineAddEntriesInstruction<P>;
      for (const entry of addEntriesInstruction.entries ?? []) {
        if (isTimelineEntryItem<P>(entry)) {
          entries.push(entry);
        }
      }
      continue;
    }

    if (instruction.type === 'TimelinePinEntry') {
      const pinInstruction = instruction as TimelinePinEntryInstruction;
      const entry = pinInstruction.entry as TimelineEntry<P>;
      if (entry && isTimelineEntryItem<P>(entry)) {
        entries.push(entry);
      }
      continue;
    }

    if (instruction.type === 'TimelineAddToModule') {
      const addToModuleInstruction = instruction as TimelineAddToModuleInstruction<P>;
      for (const moduleItem of addToModuleInstruction.moduleItems ?? []) {
        const itemContent = moduleItem?.item?.itemContent as P | undefined;
        if (!itemContent) continue;
        entries.push({
          entryId: moduleItem.entryId ?? '',
          sortIndex: '0',
          content: {
            entryType: 'TimelineTimelineItem',
            __typename: 'TimelineTimelineItem',
            itemContent,
            clientEventInfo: moduleItem?.item?.clientEventInfo ?? null,
          },
        });
      }
      continue;
    }

    // Fallback: X frequently experiments with new instruction types. Many still
    // contain `entries` / `entry` / `moduleItems` payloads. Try to extract those
    // conservatively so we don't miss spliced/inserted timeline items.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const instAny = instruction as any;
    if (Array.isArray(instAny?.entries)) {
      for (const entry of instAny.entries) {
        if (entry && isTimelineEntryItem<P>(entry)) {
          entries.push(entry);
        }
      }
      continue;
    }
    if (instAny?.entry && isTimelineEntryItem<P>(instAny.entry)) {
      entries.push(instAny.entry);
      continue;
    }
    if (Array.isArray(instAny?.moduleItems)) {
      for (const moduleItem of instAny.moduleItems ?? []) {
        const itemContent = moduleItem?.item?.itemContent as P | undefined;
        if (!itemContent) continue;
        entries.push({
          entryId: moduleItem.entryId ?? '',
          sortIndex: '0',
          content: {
            entryType: 'TimelineTimelineItem',
            __typename: 'TimelineTimelineItem',
            itemContent,
            clientEventInfo: moduleItem?.item?.clientEventInfo ?? null,
          },
        });
      }
      continue;
    }
  }

  return entries;
}

/**
 * Tweets with visibility limitation have an additional layer of nesting.
 * Extract the real tweet object from the wrapper.
 */
export function extractTimelineTweet(itemContent: TimelineTweet): Tweet | null {
  const tweetUnion = itemContent.tweet_results.result;

  if (!tweetUnion) {
    logger.warn(
      "TimelineTweet is empty. This could happen when the tweet's visibility is limited by Twitter.",
      itemContent,
    );
    return null;
  }

  return extractTweetUnion(tweetUnion);
}

/**
 * Extract the user object from the timeline entry, ignoring unavailable users.
 */
export function extractTimelineUser(itemContent: TimelineUser): User | null {
  const user = itemContent.user_results.result;

  if (!user || user.__typename !== 'User') {
    logger.warn(
      "TimelineUser is empty. This could happen when the user's account is suspended or deleted.",
      itemContent,
    );
    return null;
  }

  return user;
}

/*
|--------------------------------------------------------------------------
| Type predicates.
|
| Use these functions to narrow down the type of timeline entries.
|--------------------------------------------------------------------------
*/

export function isTimelineEntryItem<T extends ItemContentUnion>(
  entry: TimelineEntry,
): entry is TimelineEntry<T, TimelineTimelineItem<T>> {
  return entry.content.entryType === 'TimelineTimelineItem';
}

export function isTimelineEntryTweet(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTweet, TimelineTimelineItem<TimelineTweet>> {
  return (
    isTimelineEntryItem<TimelineTweet>(entry) &&
    entry.entryId.startsWith('tweet-') &&
    entry.content.itemContent.__typename === 'TimelineTweet'
  );
}

export function isTimelineEntryUser(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineUser, TimelineTimelineItem<TimelineUser>> {
  return (
    isTimelineEntryItem<TimelineUser>(entry) &&
    entry.entryId.startsWith('user-') &&
    entry.content.itemContent.__typename === 'TimelineUser'
  );
}

export function isTimelineEntryModule<T extends ItemContentUnion>(
  entry: TimelineEntry,
): entry is TimelineEntry<T, TimelineTimelineModule<T>> {
  return entry.content.entryType === 'TimelineTimelineModule';
}

export function isTimelineEntryConversationThread(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTweet, TimelineTimelineModule<TimelineTweet>> {
  return (
    isTimelineEntryModule<TimelineTweet>(entry) &&
    entry.entryId.startsWith('conversationthread-') &&
    Array.isArray(entry.content.items)
  );
}

export function isTimelineEntryProfileConversation(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTweet, TimelineTimelineModule<TimelineTweet>> {
  return (
    isTimelineEntryModule<TimelineTweet>(entry) &&
    entry.entryId.startsWith('profile-conversation-') &&
    Array.isArray(entry.content.items)
  );
}

export function isTimelineEntryProfileGrid(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTweet, TimelineTimelineModule<TimelineTweet>> {
  return (
    isTimelineEntryModule<TimelineTweet>(entry) &&
    entry.entryId.startsWith('profile-grid-') &&
    Array.isArray(entry.content.items)
  );
}

export function isTimelineEntrySearchGrid(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTweet, TimelineTimelineModule<TimelineTweet>> {
  return (
    isTimelineEntryModule<TimelineTweet>(entry) &&
    entry.entryId.startsWith('search-grid-') &&
    Array.isArray(entry.content.items)
  );
}

export function isTimelineEntryListSearch(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTwitterList, TimelineTimelineModule<TimelineTwitterList>> {
  return (
    isTimelineEntryModule<TimelineTwitterList>(entry) &&
    entry.entryId.startsWith('list-search-') &&
    Array.isArray(entry.content.items)
  );
}

export function isTimelineEntryCommunitiesGrid(
  entry: TimelineEntry,
): entry is TimelineEntry<TimelineTwitterList, TimelineTimelineModule<TimelineTwitterList>> {
  return (
    isTimelineEntryModule<TimelineTwitterList>(entry) &&
    entry.entryId.startsWith('communities-grid-') &&
    Array.isArray(entry.content.items)
  );
}

/*
|--------------------------------------------------------------------------
| Object extractors.
|
| Use these functions to extract data from the API response.
|--------------------------------------------------------------------------
*/

export function extractTweetUnion(tweet: TweetUnion): Tweet | null {
  try {
    if (!tweet || typeof tweet !== 'object') {
      return null;
    }

    if (tweet.__typename === 'Tweet') {
      return filterEmptyTweet(tweet);
    }

    if (tweet.__typename === 'TweetWithVisibilityResults') {
      return tweet.tweet ? filterEmptyTweet(tweet.tweet) : null;
    }

    if (tweet.__typename === 'TweetTombstone') {
      logger.warn(`TweetTombstone received (Reason: ${tweet.tombstone?.text?.text})`, tweet);
      return null;
    }

    if (tweet.__typename === 'TweetUnavailable') {
      logger.warn('TweetUnavailable received (Reason: unknown)', tweet);
      return null;
    }

    // Defensive fallback for newer X GraphQL wrappers that omit or rename `__typename`
    // while still embedding a valid tweet payload.
    const raw = tweet as unknown as Record<string, unknown>;
    if (raw.tweet && typeof raw.tweet === 'object') {
      return filterEmptyTweet(raw.tweet as Tweet);
    }
    if (typeof raw.rest_id === 'string' && raw.rest_id && (raw.legacy || raw.article)) {
      return filterEmptyTweet(raw as unknown as Tweet);
    }

    logger.debug(tweet);
    logger.errorWithBanner('Unknown tweet type received');
  } catch (err) {
    logger.debug(tweet);
    logger.errorWithBanner('Failed to extract tweet', err as Error);
  }

  return null;
}

export function extractRetweetedTweet(tweet: Tweet): Tweet | null {
  if (tweet?.legacy?.retweeted_status_result?.result) {
    return extractTweetUnion(tweet.legacy.retweeted_status_result.result);
  }

  return null;
}

export function extractQuotedTweet(tweet: Tweet): Tweet | null {
  if (tweet?.quoted_status_result?.result) {
    return extractTweetUnion(tweet.quoted_status_result.result);
  }

  return null;
}

export function extractTweetArticle(tweet: Tweet): TweetArticleResult | null {
  const article = tweet?.article?.article_results?.result;
  return article && typeof article === 'object' ? article : null;
}

function normalizeSyntheticImageUrl(url: string): string {
  const value = String(url || '').trim();
  if (!value) return '';
  return value.replace(/\?(?:format|name)=[^&]+(?:&name=[^&]+)?$/i, '');
}

function buildSyntheticPhotoMedia(params: {
  tweet: Tweet;
  url: string;
  mediaId?: string | number | null;
  mediaKey?: string | null;
  width?: number | null;
  height?: number | null;
  altText?: string | null;
  idPrefix?: string;
}): Media | null {
  const originalUrl = String(params.url || '').trim();
  if (!originalUrl) return null;

  const tweetUrl = getTweetURL(params.tweet);
  const mediaId = String(
    params.mediaId || `${params.idPrefix || 'synthetic'}_${params.tweet.rest_id}`,
  ).trim();
  const mediaKey = String(params.mediaKey || `${params.idPrefix || 'synthetic'}_${mediaId}`).trim();
  const width = Number(params.width || 0) || 0;
  const height = Number(params.height || 0) || 0;

  return {
    display_url: originalUrl,
    expanded_url: tweetUrl,
    id_str: mediaId || params.tweet.rest_id,
    indices: [0, 0],
    media_url_https: originalUrl,
    type: 'photo',
    url: originalUrl,
    sizes: {
      large: { h: height, w: width, resize: 'fit' },
      medium: { h: height, w: width, resize: 'fit' },
      small: { h: height, w: width, resize: 'fit' },
      thumb: { h: height, w: width, resize: 'fit' },
    },
    original_info: {
      height,
      width,
    },
    media_results: {
      result: {
        media_key: mediaKey || `synthetic_${params.tweet.rest_id}`,
      },
    },
    ext_alt_text: String(params.altText || '').trim() || undefined,
    media_key: mediaKey || `synthetic_${params.tweet.rest_id}`,
  };
}

function buildSyntheticArticleMedia(tweet: Tweet, article: TweetArticleResult | null): Media[] {
  if (!article) return [];

  const deduped = new Map<string, Media>();
  const pushMedia = (media: Media | null) => {
    if (!media) return;
    const key = normalizeSyntheticImageUrl(media.media_url_https);
    if (!key || deduped.has(key)) return;
    deduped.set(key, media);
  };

  for (const entity of article.media_entities ?? []) {
    pushMedia(
      buildSyntheticPhotoMedia({
        tweet,
        url: entity?.media_info?.original_img_url || '',
        mediaId: entity?.media_id || entity?.id || article?.rest_id || tweet.rest_id,
        mediaKey: entity?.media_key || null,
        width: entity?.media_info?.original_img_width || 0,
        height: entity?.media_info?.original_img_height || 0,
        altText: article?.title || article?.preview_text || null,
        idPrefix: 'article',
      }),
    );
  }

  const coverMedia = article.cover_media;
  pushMedia(
    buildSyntheticPhotoMedia({
      tweet,
      url: coverMedia?.media_info?.original_img_url || '',
      mediaId: coverMedia?.media_id || article?.rest_id || tweet.rest_id,
      mediaKey: coverMedia?.media_key || null,
      width: coverMedia?.media_info?.original_img_width || 0,
      height: coverMedia?.media_info?.original_img_height || 0,
      altText: article?.title || article?.preview_text || null,
      idPrefix: 'article',
    }),
  );

  return Array.from(deduped.values());
}

function extractCardImageMedia(tweet: Tweet): Media[] {
  const cardCandidates = [tweet.card, tweet.unified_card];
  const urls = new Map<string, string>();

  const visit = (value: unknown, depth = 0): void => {
    if (!value || depth > 8) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;

    const obj = value as Record<string, unknown>;
    for (const [key, nested] of Object.entries(obj)) {
      if (
        (key === 'url' || key === 'media_url_https') &&
        typeof nested === 'string' &&
        /https:\/\/pbs\.twimg\.com\/(?:card_img|media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(
          nested,
        )
      ) {
        const canonical = normalizeSyntheticImageUrl(nested);
        if (canonical && !urls.has(canonical)) {
          urls.set(canonical, nested);
        }
        continue;
      }
      if (
        key === 'string_value' &&
        typeof nested === 'string' &&
        nested.length > 2 &&
        nested.charCodeAt(0) === 123 /* '{' */ &&
        nested.includes('pbs.twimg.com')
      ) {
        try {
          visit(JSON.parse(nested), depth + 1);
        } catch {
          // Ignore malformed JSON card payloads.
        }
        continue;
      }
      visit(nested, depth + 1);
    }
  };

  for (const candidate of cardCandidates) {
    visit(candidate);
  }

  let index = 0;
  return Array.from(urls.values())
    .slice(0, 12)
    .map((url) =>
      buildSyntheticPhotoMedia({
        tweet,
        url,
        mediaId: `${tweet.rest_id}_${index++}`,
        mediaKey: `card_${tweet.rest_id}_${index}`,
        altText: extractTweetFullText(tweet),
        idPrefix: 'card',
      }),
    )
    .filter((media): media is Media => !!media);
}

export function extractTweetCreatedAtMs(tweet: Tweet): number {
  const legacyCreatedAt = tweet.legacy?.created_at;
  if (typeof legacyCreatedAt === 'string' && legacyCreatedAt.trim()) {
    const parsed = +parseTwitterDateTime(legacyCreatedAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  const articleCreatedAtSecs = Number(
    extractTweetArticle(tweet)?.metadata?.first_published_at_secs || 0,
  );
  if (Number.isFinite(articleCreatedAtSecs) && articleCreatedAtSecs > 0) {
    return articleCreatedAtSecs * 1000;
  }

  return Date.now();
}

export function extractTweetUserScreenName(tweet: Tweet): string {
  const user = tweet?.core?.user_results?.result;
  const userLegacy = (user as { legacy?: { screen_name?: string } } | undefined)?.legacy;
  return user?.core?.screen_name || userLegacy?.screen_name || '';
}

export function extractTweetMedia(tweet: Tweet): Media[] {
  // Always use the real tweet object for retweeted tweets
  // since Twitter may truncate the media list for retweets.
  const realTweet = extractRetweetedTweet(tweet) ?? tweet;

  // Prefer `extended_entities` over `entities` for media list.
  if (Array.isArray(realTweet?.legacy?.extended_entities?.media)) {
    return realTweet.legacy.extended_entities.media;
  }

  const legacyMedia = Array.isArray(realTweet?.legacy?.entities?.media)
    ? realTweet.legacy.entities.media
    : [];
  if (legacyMedia.length) {
    return legacyMedia;
  }

  const articleMedia = buildSyntheticArticleMedia(realTweet, extractTweetArticle(realTweet));
  if (articleMedia.length) {
    return articleMedia;
  }

  const expectedMediaCount = Number(realTweet.twe_private_fields?.media_count || 0) || 0;
  if (expectedMediaCount > 0) {
    const cardMedia = extractCardImageMedia(realTweet);
    if (cardMedia.length) {
      return cardMedia;
    }
  }

  return [];
}

export function hasOwnTweetMedia(tweet: Tweet): boolean {
  if (extractRetweetedTweet(tweet)) {
    return false;
  }

  return extractTweetMedia(tweet).length > 0;
}

export function extractTweetMediaTags(tweet: Tweet): Tag[] {
  const media = extractTweetMedia(tweet);
  const dedupedTags: Tag[] = [];

  for (const item of media) {
    const tags = getMediaTags(item);
    for (const tag of tags) {
      if (dedupedTags.some((t) => t.user_id === tag.user_id)) {
        continue;
      }
      dedupedTags.push(tag);
    }
  }

  return dedupedTags;
}

export function extractTweetFullText(tweet: Tweet): string {
  const article = extractTweetArticle(tweet);
  const storedArticleMarkdown = tweet.twe_private_fields?.article_markdown;
  const articleMarkdown =
    (storedArticleMarkdown && storedArticleMarkdown.trim()) ||
    extractTwitterArticleMarkdown(article);
  if (articleMarkdown) {
    return articleMarkdown;
  }

  const noteTweetText = tweet.note_tweet?.note_tweet_results.result.text;
  if (noteTweetText && noteTweetText.trim()) {
    return noteTweetText;
  }

  const legacyText = tweet.legacy?.full_text;
  if (legacyText && legacyText.trim()) {
    return legacyText;
  }

  return '';
}

export function filterEmptyTweet(tweet: Tweet): Tweet | null {
  if (!tweet.legacy) {
    const article = extractTweetArticle(tweet);
    if (!article || !tweet.core?.user_results?.result) {
      logger.warn('Empty tweet received', tweet);
      return null;
    }

    const createdAtMs = extractTweetCreatedAtMs(tweet);
    const fullText = extractTweetFullText(tweet);
    const syntheticMedia = buildSyntheticArticleMedia(tweet, article);
    const userRestId =
      tweet.core.user_results.result.rest_id ||
      String(tweet.core.user_results.result.id || '')
        .split(':')
        .pop() ||
      '';

    tweet.legacy = {
      bookmark_count: 0,
      bookmarked: false,
      created_at: new Date(createdAtMs).toUTCString(),
      conversation_id_str: tweet.rest_id,
      display_text_range: [0, fullText.length],
      entities: {
        media: syntheticMedia.length ? syntheticMedia : undefined,
        user_mentions: [],
        urls: [],
        hashtags: [],
        symbols: [],
        timestamps: [],
      },
      extended_entities: syntheticMedia.length
        ? {
            media: syntheticMedia,
          }
        : undefined,
      favorite_count: 0,
      favorited: false,
      full_text: fullText,
      is_quote_status: false,
      lang: 'und',
      possibly_sensitive: false,
      possibly_sensitive_editable: false,
      quote_count: 0,
      reply_count: 0,
      retweet_count: 0,
      retweeted: false,
      user_id_str: userRestId,
      id_str: tweet.rest_id,
    };
  }

  const articleMarkdown = extractTwitterArticleMarkdown(extractTweetArticle(tweet));
  if (articleMarkdown) {
    tweet.twe_private_fields = {
      ...tweet.twe_private_fields,
      article_markdown: articleMarkdown,
      article_markdown_version: TWITTER_ARTICLE_MARKDOWN_VERSION,
    };
  }

  return tweet;
}

/*
|--------------------------------------------------------------------------
| Media operations.
|
| Use these functions to manipulate media URLs.
|--------------------------------------------------------------------------
*/

export function getMediaIndex(tweet: Tweet, media: Media): number {
  const key = media.media_key;
  return extractTweetMedia(tweet).findIndex((value) => value.media_key === key);
}

export function getMediaOriginalUrl(media: Media): string {
  // For videos, use the highest bitrate variant.
  if (media.type === 'video' || media.type === 'animated_gif') {
    const variants = media.video_info?.variants ?? [];
    let maxBitrateVariant = variants[0];

    for (const variant of variants) {
      if (variant.bitrate && variant.bitrate > (maxBitrateVariant?.bitrate ?? 0)) {
        maxBitrateVariant = variant;
      }
    }

    return maxBitrateVariant?.url ?? media.media_url_https;
  }

  // For photos, use the original size.
  return formatTwitterImage(media.media_url_https, 'orig');
}

export function getMediaTags(media: Media): Tag[] {
  return media.features?.all?.tags ?? [];
}

export function formatTwitterImage(
  imgUrl: string,
  name: 'thumb' | 'small' | 'medium' | 'large' | 'orig' = 'medium',
): string {
  if (!imgUrl) return '';

  try {
    const parsed = new URL(imgUrl);
    if (parsed.hostname === 'pbs.twimg.com') {
      const path = parsed.pathname;
      const isTweetMedia = path.startsWith('/media/');
      const isCardImg = path.startsWith('/card_img/');
      const isVideoThumb =
        path.startsWith('/ext_tw_video_thumb/') ||
        path.startsWith('/amplify_video_thumb/') ||
        path.startsWith('/tweet_video_thumb/') ||
        path.startsWith('/semantic_core_img/');

      // Video thumbnails and semantic_core_img frequently 404 when synthetic `name=` params
      // are appended; serve their native URL for thumbnails/previews unless explicitly requesting orig.
      if (isVideoThumb) {
        if (name === 'orig' && !parsed.searchParams.has('name')) {
          return parsed.toString();
        }
        return parsed.toString();
      }

      // `/card_img/` rejects `name=thumb` with HTTP 404; clamp `thumb` -> `small`.
      const safeName = isCardImg && name === 'thumb' ? 'small' : name;

      if (isTweetMedia) {
        const format = parsed.searchParams.get('format');
        const pathnameMatch = path.match(/^(\/media\/.+)\.(\w+)$/);
        if (pathnameMatch) {
          const [, pathWithoutExtension, ext] = pathnameMatch;
          parsed.pathname = pathWithoutExtension || path;
          parsed.search = '';
          parsed.searchParams.set('format', ext || format || 'jpg');
          parsed.searchParams.set('name', safeName);
          return parsed.toString();
        }
      }

      const format = parsed.searchParams.get('format');
      if (format || parsed.searchParams.has('name')) {
        parsed.searchParams.set('name', safeName);
        return parsed.toString();
      }

      // For other pbs.twimg.com assets (e.g. profile_images, banners), return untouched.
      return parsed.toString();
    }
  } catch {
    // Fall through to legacy formatting.
  }

  const regex = /^(https?:\/\/pbs\.twimg\.com\/media\/.+)\.(\w+)$/;
  const match = imgUrl.match(regex);

  if (!match) {
    return imgUrl;
  }

  const [, url, ext] = match;
  return `${url}?format=${ext}&name=${name}`;
}

export function extractUserProfileImageUrl(user: User | undefined | null): string {
  if (!user || typeof user !== 'object') return '';
  const obj = user as unknown as {
    avatar?: { image_url?: unknown };
    legacy?: { profile_image_url_https?: unknown; profile_image_url?: unknown };
  };
  const candidates = [
    obj.avatar?.image_url,
    obj.legacy?.profile_image_url_https,
    obj.legacy?.profile_image_url,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

export function getProfileImageOriginalUrl(url: string): string {
  if (!url) return '';
  return url.replace(/_normal\.(jpe?g|png|gif|webp)$/i, '.$1');
}

/**
 * Progressive fallback handler for Twitter/X CDN images (`pbs.twimg.com`).
 * Handles variant 404s (e.g. `name=thumb` or `orig`) and transient HTTP/2 / 429 bursts
 * without requiring per-image React state.
 */
export function handleTwitterImageError(
  img: HTMLImageElement,
  rawUrl: string,
  options?: {
    fallbackUrls?: string[];
    onExhausted?: () => void;
  },
): void {
  const step = Number(img.dataset.smImgStep || '0');
  const currentSrc = img.currentSrc || img.src || '';

  const candidates: string[] = [];
  const pushUnique = (u: string | undefined) => {
    if (!u || u === currentSrc || candidates.includes(u)) return;
    candidates.push(u);
  };

  if (options?.fallbackUrls) {
    for (const u of options.fallbackUrls) pushUnique(u);
  }
  if (rawUrl) {
    pushUnique(formatTwitterImage(rawUrl, 'small'));
    pushUnique(formatTwitterImage(rawUrl, 'medium'));
    pushUnique(rawUrl);
  }

  if (step < candidates.length) {
    const nextUrl = candidates[step]!;
    img.dataset.smImgStep = String(step + 1);
    img.src = nextUrl;
    return;
  }

  // One jittered retry of the raw URL to recover from transient CDN / HTTP2 bursts during fast scrolling.
  if (step === candidates.length && rawUrl) {
    img.dataset.smImgStep = String(step + 1);
    const delayMs = 350 + Math.floor(Math.random() * 350);
    globalThis.setTimeout(() => {
      if (!img.isConnected) return;
      if (img.complete && img.naturalWidth > 0) return;
      img.src = rawUrl;
    }, delayMs);
    return;
  }

  img.dataset.smImgFailed = 'true';
  options?.onExhausted?.();
}

export function getFileExtensionFromUrl(url: string): string {
  // https://pbs.twimg.com/media/F1aT_M9aAAEgJwi.jpg
  // https://pbs.twimg.com/media/F1aT_M9aAAEgJwi?format=jpg&name=orig
  // https://video.twimg.com/ext_tw_video/1724535034051166208/pu/vid/avc1/1508x1080/xU8GJO6bXmUurBIf.mp4?tag=14
  // https://pbs.twimg.com/card_img/1740118695274536960/Y1NUiWkZ?format=png&name=orig
  // https://pbs.twimg.com/profile_images/1652878800311427073/j0-3owJd_normal.jpg
  // https://pbs.twimg.com/profile_banners/4686835494/1698680296
  const regex = /format=(\w+)|\.(\w+)$|\.(\w+)\?.+$/;
  const match = regex.exec(url);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? 'jpg';
}

export function getTweetURL(tweet: Tweet): string {
  const tweetId = String(tweet.legacy?.id_str || tweet.rest_id || '').trim();
  return `https://twitter.com/${extractTweetUserScreenName(tweet)}/status/${tweetId}`;
}

export function getUserURL(user: User | string): string {
  if (typeof user === 'string') {
    return `https://twitter.com/${user}`;
  }
  const userLegacy = (user as { legacy?: { screen_name?: string } } | undefined)?.legacy;
  const screenName = user?.core?.screen_name || userLegacy?.screen_name || '';
  return `https://twitter.com/${screenName}`;
}

export function getInReplyToTweetURL(tweet: Tweet): string {
  return `https://twitter.com/${tweet.legacy.in_reply_to_screen_name}/status/${tweet.legacy.in_reply_to_status_id_str}`;
}

const TWITTER_SNOWFLAKE_EPOCH_MS = 1288834974657n;
const SNOWFLAKE_DIGITS_PATTERN = /^\d{15,20}$/;

/**
 * Decode a Twitter timeline `sortIndex` Snowflake ID into epoch milliseconds.
 * Twitter's Bookmarks and Likes GraphQL timelines assign a Snowflake `sortIndex`
 * generated when the user bookmarked or liked the tweet, giving true interaction
 * timestamps even for tweets saved long before Scrollmark observed them.
 */
export function decodeTwitterSortIndexMs(
  sortIndex: string | undefined,
  minValidMs?: number,
): number | undefined {
  if (typeof sortIndex !== 'string') return undefined;
  const trimmed = sortIndex.trim();
  if (!SNOWFLAKE_DIGITS_PATTERN.test(trimmed)) return undefined;
  try {
    const ms = Number((BigInt(trimmed) >> 22n) + TWITTER_SNOWFLAKE_EPOCH_MS);
    if (!Number.isFinite(ms)) return undefined;
    const maxValidMs = Date.now() + 86_400_000;
    if (ms < 1288834974657 || ms > maxValidMs) return undefined;
    if (minValidMs && Number.isFinite(minValidMs) && ms < minValidMs - 60_000) {
      return undefined;
    }
    return Math.floor(ms);
  } catch {
    return undefined;
  }
}

/**
 * Stamp timeline `sortIndex` and decoded timestamp metadata onto a tweet extracted
 * from Bookmarks or Likes GraphQL timelines so search recency & sorting can use
 * true interaction timestamps.
 */
export function stampTimelineEntrySortMetadata(
  tweet: Tweet | null,
  sortIndex: string | undefined,
  kind: 'bookmark' | 'like',
): Tweet | null {
  if (!tweet || typeof tweet !== 'object' || typeof sortIndex !== 'string') {
    return tweet;
  }
  const trimmed = sortIndex.trim();
  if (!trimmed || trimmed === '0') return tweet;

  const obj = tweet as unknown as Record<string, unknown>;
  const createdAtMs = extractTweetCreatedAtMs(tweet);
  const decodedMs = decodeTwitterSortIndexMs(trimmed, createdAtMs > 0 ? createdAtMs : undefined);

  if (kind === 'bookmark') {
    obj.__bookmarked_sort_index = trimmed;
    if (decodedMs !== undefined) {
      obj.__bookmarked_at_ms = decodedMs;
    }
  } else {
    obj.__liked_sort_index = trimmed;
    if (decodedMs !== undefined) {
      obj.__liked_at_ms = decodedMs;
    }
  }
  return tweet;
}

/**
 * Extract human-readable text (titles, descriptions, vanity domains) from Twitter
 * link preview cards (`card.legacy.binding_values`, including JSON `unified_card` payloads).
 */
export function extractTweetCardText(record: Record<string, unknown>): string {
  const card = record.card;
  if (!card || typeof card !== 'object') return '';
  const cardObj = card as Record<string, unknown>;
  const cardLegacy = cardObj.legacy;
  if (!cardLegacy || typeof cardLegacy !== 'object') return '';
  const bindingValues = (cardLegacy as Record<string, unknown>).binding_values;
  if (!Array.isArray(bindingValues) || !bindingValues.length) return '';

  const parts: string[] = [];
  const pushUnique = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (!parts.includes(trimmed)) parts.push(trimmed);
  };

  for (let i = 0; i < bindingValues.length; i += 1) {
    const entry = bindingValues[i];
    if (!entry || typeof entry !== 'object') continue;
    const entryObj = entry as Record<string, unknown>;
    const key = typeof entryObj.key === 'string' ? entryObj.key : '';
    const valObj = entryObj.value;
    if (!valObj || typeof valObj !== 'object') continue;
    const strVal = (valObj as Record<string, unknown>).string_value;
    if (typeof strVal !== 'string' || !strVal) continue;

    if (key === 'title' || key === 'description' || key === 'vanity_url') {
      pushUnique(strVal);
      continue;
    }

    if (key === 'unified_card' && strVal.charCodeAt(0) === 123 /* '{' */) {
      try {
        const parsed = JSON.parse(strVal) as Record<string, unknown>;
        const components = parsed.component_objects;
        if (components && typeof components === 'object' && !Array.isArray(components)) {
          for (const comp of Object.values(components as Record<string, unknown>)) {
            if (!comp || typeof comp !== 'object') continue;
            const data = (comp as Record<string, unknown>).data;
            if (!data || typeof data !== 'object') continue;
            const dataObj = data as Record<string, unknown>;
            const title = dataObj.title;
            if (title && typeof title === 'object') {
              pushUnique((title as Record<string, unknown>).content);
            } else if (typeof title === 'string') {
              pushUnique(title);
            }
            const subtitle = dataObj.subtitle;
            if (subtitle && typeof subtitle === 'object') {
              pushUnique((subtitle as Record<string, unknown>).content);
            } else if (typeof subtitle === 'string') {
              pushUnique(subtitle);
            }
          }
        }
      } catch {
        // Ignore malformed unified_card JSON.
      }
    }
  }

  return parts.length ? parts.join(' ') : '';
}

/**
 * Extract image/GIF accessibility alt text (`ext_alt_text` / `alt_text`) from tweet media entities.
 */
export function extractTweetMediaAltText(record: Record<string, unknown>): string {
  const legacy = record.legacy;
  if (!legacy || typeof legacy !== 'object') return '';
  const legObj = legacy as Record<string, unknown>;
  const extEntities = legObj.extended_entities as Record<string, unknown> | undefined;
  const entities = legObj.entities as Record<string, unknown> | undefined;
  const media = Array.isArray(extEntities?.media) ? extEntities.media : entities?.media;
  if (!Array.isArray(media) || !media.length) return '';

  const parts: string[] = [];
  for (let i = 0; i < media.length; i += 1) {
    const item = media[i];
    if (!item || typeof item !== 'object') continue;
    const itemObj = item as Record<string, unknown>;
    const alt =
      typeof itemObj.ext_alt_text === 'string'
        ? itemObj.ext_alt_text.trim()
        : typeof itemObj.alt_text === 'string'
          ? itemObj.alt_text.trim()
          : '';
    if (alt && !parts.includes(alt)) {
      parts.push(alt);
    }
  }
  return parts.length ? parts.join(' ') : '';
}
