import { Media, Tweet, User } from '@/types';
import {
  extractTwitterArticleMarkdownFromElement,
  TWITTER_ARTICLE_MARKDOWN_VERSION,
} from '@/utils/twitter-article-markdown';

function isVisibleElement(node: Element | null): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
}

function uniqStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const normalized = String(value || '').trim();
    if (!normalized) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function normalizeText(value: string): string {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\u00a0/g, ' ')
    .trim();
}

function selectTweetArticle(tweetId: string): HTMLElement | null {
  if (typeof document === 'undefined' || !tweetId) return null;
  const anchors = [...document.querySelectorAll(`a[href*="/status/${tweetId}"]`)];
  const visibleArticle = anchors
    .map((anchor) => anchor.closest('article'))
    .find((article) => isVisibleElement(article));
  if (visibleArticle instanceof HTMLElement) {
    return visibleArticle;
  }
  const firstArticle = anchors.map((anchor) => anchor.closest('article')).find(Boolean);
  return firstArticle instanceof HTMLElement ? firstArticle : null;
}

/**
 * Identify a nested quote-tweet card inside an `<article>` so we don't mash quoted
 * tweet text/media/author into the parent tweet's own fields.
 */
function findQuoteContainer(article: HTMLElement, tweetId: string): HTMLElement | null {
  const explicit = article.querySelector('[data-testid="quoteTweet"]');
  if (explicit instanceof HTMLElement) {
    return explicit;
  }
  const nestedLinks = [...article.querySelectorAll('[role="link"][tabindex="0"]')];
  for (const candidate of nestedLinks) {
    if (!(candidate instanceof HTMLElement)) continue;
    const hasNestedUserOrTime = Boolean(
      candidate.querySelector('[data-testid="User-Name"], time, [data-testid="tweetText"]'),
    );
    if (!hasNestedUserOrTime) continue;
    const statusHref = candidate.querySelector('a[href*="/status/"]')?.getAttribute('href') || '';
    if (statusHref && !statusHref.includes(`/status/${tweetId}`)) {
      return candidate;
    }
    // Embedded quote cards often wrap a nested User-Name without an inner anchor.
    const primaryUser = article.querySelector('[data-testid="User-Name"]');
    if (primaryUser && !candidate.contains(primaryUser)) {
      return candidate;
    }
  }
  return null;
}

function isInsideElement(node: Element, container: HTMLElement | null): boolean {
  return Boolean(container && container.contains(node));
}

function extractScreenName(article: HTMLElement, tweetId: string): string {
  const statusAnchor = article.querySelector(
    `a[href*="/status/${tweetId}"]`,
  ) as HTMLAnchorElement | null;
  const href = statusAnchor?.getAttribute('href') || '';
  const match = href.match(/^\/([^/?#]+)\/status\//);
  return match?.[1] || 'unknown';
}

function extractDisplayName(
  article: HTMLElement,
  screenName: string,
  quoteContainer: HTMLElement | null,
): string {
  const userNames = [...article.querySelectorAll('[data-testid="User-Name"] span')].filter(
    (node) => !isInsideElement(node, quoteContainer),
  );
  const explicit = userNames[0]?.textContent || '';
  const normalized = normalizeText(explicit);
  if (normalized) return normalized.replace(/^@/, '');
  return screenName;
}

function extractTweetText(article: HTMLElement, quoteContainer: HTMLElement | null): string {
  const primaryNodes = [...article.querySelectorAll('[data-testid="tweetText"]')].filter(
    (node) => !isInsideElement(node, quoteContainer),
  );
  const tweetText = uniqStrings(primaryNodes.map((node) => normalizeText(node.textContent || '')));
  if (tweetText.length) {
    return tweetText.join('\n\n');
  }

  const langNodes = [...article.querySelectorAll('div[lang]')].filter(
    (node) => !isInsideElement(node, quoteContainer),
  );
  const langText = uniqStrings(langNodes.map((node) => normalizeText(node.textContent || '')));
  if (langText.length) {
    return langText.join('\n\n');
  }

  const fallback = normalizeText(article.innerText || article.textContent || '');
  return fallback;
}

function extractQuotedStatusId(
  article: HTMLElement,
  tweetId: string,
  quoteContainer: HTMLElement | null,
): string | null {
  if (!quoteContainer) return null;
  const anchors = [...quoteContainer.querySelectorAll('a[href*="/status/"]')];
  for (const anchor of anchors) {
    const href = anchor.getAttribute('href') || '';
    const match = href.match(/\/status\/(\d{5,25})/);
    if (match?.[1] && match[1] !== tweetId) {
      return match[1];
    }
  }
  return null;
}

function toUtcStringFromDatetime(value: string | null): string {
  if (!value) return new Date().toUTCString();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return new Date().toUTCString();
  return new Date(parsed).toUTCString();
}

function extractProfileImage(article: HTMLElement, quoteContainer: HTMLElement | null): string {
  const candidate = [...article.querySelectorAll('img')].find((img) => {
    if (isInsideElement(img, quoteContainer)) return false;
    const src = img.getAttribute('src') || '';
    return /profile_images/.test(src);
  });
  return candidate?.getAttribute('src') || '';
}

function parseCompactCount(raw: string | null | undefined): number {
  const text = normalizeText(raw || '').replace(/,/g, '');
  if (!text) return 0;
  const match = text.match(/(\d+(?:\.\d+)?)\s*([KMB])?/i);
  if (!match) return 0;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return 0;
  const suffix = (match[2] || '').toUpperCase();
  const multiplier =
    suffix === 'K' ? 1_000 : suffix === 'M' ? 1_000_000 : suffix === 'B' ? 1_000_000_000 : 1;
  return Math.round(base * multiplier);
}

function extractMetricFromAction(article: HTMLElement, testIds: string[]): number {
  for (const testId of testIds) {
    const el = article.querySelector(`[data-testid="${testId}"]`);
    if (!el) continue;
    const textCount = parseCompactCount(el.textContent);
    if (textCount > 0) return textCount;
    const ariaCount = parseCompactCount(el.getAttribute('aria-label'));
    if (ariaCount > 0) return ariaCount;
  }
  return 0;
}

function extractViewsCount(article: HTMLElement, tweetId: string): number {
  const analyticsLink = article.querySelector(`a[href*="/status/${tweetId}/analytics"]`);
  if (analyticsLink) {
    const fromText = parseCompactCount(analyticsLink.textContent);
    if (fromText > 0) return fromText;
    const fromAria = parseCompactCount(analyticsLink.getAttribute('aria-label'));
    if (fromAria > 0) return fromAria;
  }
  const viewsMatch = (article.textContent || '').match(/(\d+(?:\.\d+)?[KMB]?)\s+Views/i);
  return viewsMatch?.[1] ? parseCompactCount(viewsMatch[1]) : 0;
}

function extractMedia(
  article: HTMLElement,
  tweetId: string,
  quoteContainer: HTMLElement | null,
): Media[] {
  const entries: Array<{
    src: string;
    type: 'photo' | 'video';
    width: number;
    height: number;
  }> = [];

  // Capture HTML5 video posters (including reposted/embedded videos).
  for (const video of article.querySelectorAll('video')) {
    if (isInsideElement(video, quoteContainer)) continue;
    const poster = (video.getAttribute('poster') || '').trim();
    if (!poster || !/twimg\.com\//.test(poster)) continue;
    entries.push({
      src: poster,
      type: 'video',
      width: video.videoWidth || video.clientWidth || 1280,
      height: video.videoHeight || video.clientHeight || 720,
    });
  }

  for (const img of article.querySelectorAll('img')) {
    if (isInsideElement(img, quoteContainer)) continue;
    const src = (img.getAttribute('src') || '').trim();
    const alt = img.getAttribute('alt') || '';
    if (!src) continue;
    if (/profile_images/.test(src)) continue;
    if (/emoji/.test(src)) continue;
    if (!/twimg\.com\//.test(src)) continue;
    const isVideoThumb = /\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(
      src,
    );
    const isMediaImg =
      alt === 'Image' ||
      alt === 'Embedded video' ||
      isVideoThumb ||
      /\/media\//.test(src) ||
      /name=/.test(src);
    if (!isMediaImg) continue;
    entries.push({
      src,
      type: isVideoThumb ? 'video' : 'photo',
      width: img.naturalWidth || img.clientWidth || 1200,
      height: img.naturalHeight || img.clientHeight || 675,
    });
  }

  const seen = new Set<string>();
  const deduped = entries.filter((item) => {
    if (seen.has(item.src)) return false;
    seen.add(item.src);
    return true;
  });

  return deduped.slice(0, 8).map((item, index) => {
    return {
      type: item.type,
      media_url_https: item.src,
      media_url: item.src,
      id_str: `${tweetId}${index}`,
      media_key: `dom:${tweetId}:${index}`,
      indices: [0, 0],
      url: item.src,
      display_url: item.src,
      expanded_url: item.src,
      sizes: {
        medium: { w: item.width || 1200, h: item.height || 675, resize: 'fit' },
        large: { w: item.width || 1200, h: item.height || 675, resize: 'fit' },
        small: { w: item.width || 680, h: item.height || 382, resize: 'fit' },
        thumb: { w: 150, h: 150, resize: 'crop' },
      },
      original_info: {
        width: item.width || 1200,
        height: item.height || 675,
      },
      features: {},
    } as unknown as Media;
  });
}

function buildSyntheticUser(
  screenName: string,
  displayName: string,
  profileImageUrl: string,
): User {
  return {
    __typename: 'User',
    id: screenName || 'unknown',
    rest_id: screenName || 'unknown',
    affiliates_highlighted_label: null,
    has_graduated_access: false,
    is_blue_verified: false,
    profile_image_shape: 'Circle',
    legacy: {
      default_profile: false,
      default_profile_image: !profileImageUrl,
      description: '',
      entities: { description: { urls: [] } },
      fast_followers_count: 0,
      favourites_count: 0,
      followers_count: 0,
      friends_count: 0,
      has_custom_timelines: false,
      is_translator: false,
      listed_count: 0,
      media_count: 0,
      normal_followers_count: 0,
      pinned_tweet_ids_str: [],
      possibly_sensitive: false,
      profile_interstitial_type: '',
      statuses_count: 0,
      translator_type: '',
      want_retweets: true,
      withheld_in_countries: [],
    },
    avatar: {
      image_url: profileImageUrl,
    },
    core: {
      name: displayName || screenName || 'unknown',
      screen_name: screenName || 'unknown',
      created_at: new Date(0).toUTCString(),
    },
    dm_permissions: { can_dm: false },
    location: { location: '' },
    media_permissions: { can_media_tag: false },
    privacy: { protected: false },
    verification: { verified: false },
    relationship_perspectives: { following: false, followed_by: false },
    twe_private_fields: {
      created_at: 0,
      updated_at: Date.now(),
    },
  } as User;
}

export function buildSyntheticTweetFromDomSnapshot(input: {
  tweetId: string;
  bookmarked?: boolean;
  bookmarkFolderId?: string | null;
  bookmarkFolderName?: string | null;
}): Tweet | null {
  const tweetId = String(input.tweetId || '').trim();
  if (!tweetId) return null;

  const article = selectTweetArticle(tweetId);
  if (!article) return null;

  const quoteContainer = findQuoteContainer(article, tweetId);
  const screenName = extractScreenName(article, tweetId);
  const displayName = extractDisplayName(article, screenName, quoteContainer);
  const articleMarkdown = extractTwitterArticleMarkdownFromElement(article);
  const fullText = articleMarkdown || extractTweetText(article, quoteContainer);
  const primaryTimeEl = [...article.querySelectorAll('time')].find(
    (node) => !isInsideElement(node, quoteContainer),
  ) as HTMLTimeElement | undefined;
  const createdAtIso = primaryTimeEl?.getAttribute('datetime') || null;
  const createdAt = toUtcStringFromDatetime(createdAtIso);
  const profileImageUrl = extractProfileImage(article, quoteContainer);
  const media = extractMedia(article, tweetId, quoteContainer);
  const quotedStatusId = extractQuotedStatusId(article, tweetId, quoteContainer);
  const replyCount = extractMetricFromAction(article, ['reply']);
  const retweetCount = extractMetricFromAction(article, ['retweet', 'unretweet']);
  const favoriteCount = extractMetricFromAction(article, ['like', 'unlike']);
  const bookmarkCount = extractMetricFromAction(article, ['bookmark', 'removeBookmark']);
  const viewsCount = extractViewsCount(article, tweetId);
  const folderId = input.bookmarkFolderId ? String(input.bookmarkFolderId) : '';
  const folderName = input.bookmarkFolderName ? String(input.bookmarkFolderName).trim() : '';
  const now = Date.now();

  const tweet = {
    __typename: 'Tweet',
    rest_id: tweetId,
    core: {
      user_results: {
        result: buildSyntheticUser(screenName, displayName, profileImageUrl),
      },
    },
    edit_control: {
      edit_tweet_ids: [tweetId],
      editable_until_msecs: '0',
      is_edit_eligible: false,
      edits_remaining: '0',
    },
    is_translatable: false,
    views: {
      count: String(viewsCount),
      state: 'Enabled',
    },
    source: 'dom-snapshot',
    legacy: {
      bookmark_count: bookmarkCount,
      bookmarked: input.bookmarked === true,
      created_at: createdAt,
      conversation_id_str: tweetId,
      display_text_range: [0, fullText.length],
      entities: {
        media: media.length ? media : undefined,
        user_mentions: [],
        urls: [],
        hashtags: [],
        symbols: [],
        timestamps: [],
      },
      extended_entities: media.length ? ({ media } as never) : undefined,
      favorite_count: favoriteCount,
      favorited: false,
      full_text: fullText,
      is_quote_status: Boolean(quotedStatusId),
      ...(quotedStatusId ? { quoted_status_id_str: quotedStatusId } : {}),
      lang: '',
      possibly_sensitive: false,
      possibly_sensitive_editable: false,
      quote_count: 0,
      reply_count: replyCount,
      retweet_count: retweetCount,
      retweeted: false,
      user_id_str: screenName || 'unknown',
      id_str: tweetId,
    },
    twe_private_fields: {
      created_at: Date.parse(createdAt) || now,
      updated_at: now,
      media_count: media.length,
      ...(articleMarkdown
        ? {
            article_markdown: articleMarkdown,
            article_markdown_version: TWITTER_ARTICLE_MARKDOWN_VERSION,
          }
        : {}),
    },
    ...(input.bookmarked === true ? { __bookmarked_at_ms: now } : {}),
    ...(folderId
      ? {
          __bookmark_folder_id: folderId,
          __bookmark_folder_url: `https://x.com/i/bookmarks/${folderId}`,
          __bookmark_folder_name_source: folderName ? 'api' : 'id-only',
          ...(folderName ? { __bookmark_folder_name: folderName } : {}),
        }
      : {}),
  } as unknown as Tweet;

  return tweet;
}
