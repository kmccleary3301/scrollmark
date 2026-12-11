import { createColumnHelper } from '@tanstack/table-core';
import { IconLink } from '@tabler/icons-preact';
import { formatDateTime, strEntitiesToHTML } from '@/utils/common';
import { options } from '@/core/options';
import { Trans } from '@/i18n';
import { Tweet } from '@/types';
import {
  extractRetweetedTweet,
  extractTweetMedia,
  extractTweetUserScreenName,
  extractTweetCreatedAtMs,
  extractUserProfileImageUrl,
  formatTwitterImage,
  getMediaOriginalUrl,
  getProfileImageOriginalUrl,
  handleTwitterImageError,
  extractQuotedTweet,
  extractTweetFullText,
  getTweetURL,
  getUserURL,
  getInReplyToTweetURL,
  extractTweetMediaTags,
} from '@/utils/api';
import { MediaDisplayColumn } from '../common';

const columnHelper = createColumnHelper<Tweet>();
function renderTableDateTime(timestamp: number) {
  const formatted = formatDateTime(timestamp, options.get('dateTimeFormat'));
  const separator = formatted.indexOf(' ');
  const date = separator === -1 ? formatted : formatted.slice(0, separator);
  const time = separator === -1 ? '' : formatted.slice(separator + 1);

  return (
    <>
      <span class="block whitespace-nowrap font-sm-mono text-ui-xs tabular-nums text-sm-fg">
        {date}
      </span>
      {time ? (
        <span class="block whitespace-nowrap font-sm-mono text-ui-xs tabular-nums text-sm-fg-secondary">
          {time}
        </span>
      ) : null}
    </>
  );
}
type DerivedTweetTableData = {
  createdAtMs: number;
  fullText: string;
  media: ReturnType<typeof extractTweetMedia>;
  mediaTags: ReturnType<typeof extractTweetMediaTags>;
  retweetedTweet: ReturnType<typeof extractRetweetedTweet>;
  quotedTweet: ReturnType<typeof extractQuotedTweet>;
  bookmarkFolderName: string | null;
  bookmarkFolderId: string | null;
};

const tweetTableDerivedCache = new WeakMap<Tweet, DerivedTweetTableData>();

function getDerivedTweetTableData(row: Tweet): DerivedTweetTableData {
  const cached = tweetTableDerivedCache.get(row);
  if (cached) {
    return cached;
  }

  const bookmarkFolderName = (() => {
    const obj = row as unknown as Record<string, unknown>;
    const source = obj.__bookmark_folder_name_source;
    const name = obj.__bookmark_folder_name;
    if (source === 'api' && typeof name === 'string' && name.trim()) return name;
    return null;
  })();

  const bookmarkFolderId = (() => {
    const id = (row as unknown as Record<string, unknown>).__bookmark_folder_id;
    return typeof id === 'string' && id.trim() ? id : null;
  })();

  const derived: DerivedTweetTableData = {
    createdAtMs:
      typeof row.twe_private_fields?.created_at === 'number'
        ? row.twe_private_fields.created_at
        : extractTweetCreatedAtMs(row),
    fullText: extractTweetFullText(row),
    media: extractTweetMedia(row),
    mediaTags: extractTweetMediaTags(row),
    retweetedTweet: extractRetweetedTweet(row),
    quotedTweet: extractQuotedTweet(row),
    bookmarkFolderName,
    bookmarkFolderId,
  };

  tweetTableDerivedCache.set(row, derived);
  return derived;
}

// Extract the screen name of the retweeted tweet.
const rtSourceAccessor = (row: Tweet) => {
  const source = getDerivedTweetTableData(row).retweetedTweet;
  return source ? extractTweetUserScreenName(source) : null;
};

// Extract the screen name of the quoted tweet.
const quoteSourceAccessor = (row: Tweet) => {
  const source = getDerivedTweetTableData(row).quotedTweet;
  return source ? extractTweetUserScreenName(source) : null;
};

// Folder names are trusted only when sourced from BookmarkFoldersSlice API.
const bookmarkFolderNameAccessor = (row: Tweet) => getDerivedTweetTableData(row).bookmarkFolderName;

const bookmarkFolderIdAccessor = (row: Tweet) => getDerivedTweetTableData(row).bookmarkFolderId;

/**
 * Table columns definition for tweets.
 */
export const columns = [
  columnHelper.display({
    id: 'select',
    size: 48,
    minSize: 48,
    maxSize: 48,
    meta: { exportable: false, defaultVisible: true },
    header: ({ table }) => (
      <input
        type="checkbox"
        class="sm-checkbox sm-checkbox-sm align-middle"
        checked={table.options.meta?.isAllResultRowsSelected?.() ?? table.getIsAllRowsSelected()}
        indeterminate={
          table.options.meta?.isSomeResultRowsSelected?.() ?? table.getIsSomeRowsSelected()
        }
        onChange={() => {
          if (table.options.meta?.toggleAllResultRowsSelected) {
            table.options.meta.toggleAllResultRowsSelected();
            return;
          }
          table.toggleAllRowsSelected();
        }}
      />
    ),
    cell: ({ row, table }) => (
      <input
        type="checkbox"
        class="sm-checkbox sm-checkbox-sm"
        checked={table.options.meta?.isResultRowSelected?.(row.id) ?? row.getIsSelected()}
        disabled={!row.getCanSelect()}
        indeterminate={row.getIsSomeSelected()}
        onChange={() => {
          if (table.options.meta?.toggleResultRowSelected) {
            table.options.meta.toggleResultRowSelected(row.id);
            return;
          }
          row.toggleSelected();
        }}
      />
    ),
  }),
  columnHelper.accessor('rest_id', {
    id: 'tweet_id',
    size: 92,
    minSize: 88,
    meta: { exportKey: 'id', exportHeader: 'ID' },
    header: () => <Trans i18nKey="ID" />,
    cell: (info) => (
      <span
        class="break-all font-sm-mono text-mono-2xs tabular-nums text-sm-fg-faint"
        title={String(info.getValue())}
      >
        {info.getValue()}
      </span>
    ),
  }),
  columnHelper.accessor((row) => getDerivedTweetTableData(row).createdAtMs, {
    id: 'created_at',
    size: 136,
    minSize: 136,
    maxSize: 136,
    meta: {
      exportKey: 'created_at',
      exportHeader: 'Date',
      defaultVisible: true,
      exportValue: (row) =>
        formatDateTime(
          getDerivedTweetTableData(row.original).createdAtMs,
          options.get('dateTimeFormat'),
        ),
    },
    header: () => <Trans i18nKey="Date" />,
    cell: (info) => (
      <a class="sm-link inline-flex flex-col" target="_blank" href={getTweetURL(info.row.original)}>
        {renderTableDateTime(info.getValue())}
      </a>
    ),
  }),
  columnHelper.display({
    id: 'author',
    size: 240,
    minSize: 220,
    maxSize: 240,
    meta: { exportable: false, defaultVisible: true },
    header: () => <Trans i18nKey="Profile Name" />,
    cell: (info) => {
      const author = info.row.original.core?.user_results?.result;
      const screenName = author?.core?.screen_name || extractTweetUserScreenName(info.row.original);
      const name = author?.core?.name || `@${screenName}`;
      const profileImage = extractUserProfileImageUrl(author);

      return (
        <a
          class="flex min-w-0 items-center gap-2.5 text-sm-fg no-underline"
          target="_blank"
          rel="noreferrer"
          href={getUserURL(author ?? screenName)}
        >
          <span class="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full border border-sm-border bg-sm-inset font-semibold text-sm-fg-secondary">
            <span>{name.slice(0, 1).toUpperCase()}</span>
            {profileImage ? (
              <img
                key={profileImage}
                class="absolute inset-0 h-full w-full object-cover"
                src={profileImage}
                alt=""
                loading="lazy"
                decoding="async"
                onError={(event) => {
                  const img = event.currentTarget as HTMLImageElement;
                  handleTwitterImageError(img, profileImage, {
                    fallbackUrls: [getProfileImageOriginalUrl(profileImage)],
                    onExhausted: () => {
                      img.style.display = 'none';
                    },
                  });
                }}
              />
            ) : null}
          </span>
          <span class="min-w-0">
            <span class="block truncate text-ui-sm font-semibold">{name}</span>
            <span class="block truncate text-ui-xs text-sm-fg-secondary">@{screenName}</span>
          </span>
        </a>
      );
    },
  }),
  columnHelper.accessor('legacy.full_text', {
    id: 'full_text',
    size: 520,
    minSize: 380,
    maxSize: 720,
    meta: {
      exportKey: 'full_text',
      exportHeader: 'Content',
      defaultVisible: true,
      exportValue: (row) => getDerivedTweetTableData(row.original).fullText,
    },
    header: () => <Trans i18nKey="Content" />,
    cell: (info) => {
      const fullText = getDerivedTweetTableData(info.row.original).fullText;

      return (
        <p
          class="sm-tweet-content m-0 whitespace-pre-wrap break-words text-ui-base leading-relaxed"
          dangerouslySetInnerHTML={{
            __html: strEntitiesToHTML(fullText, [
              ...(info.row.original.legacy?.entities?.urls ?? []),
              ...(info.row.original.legacy?.entities?.media ?? []),
            ]),
          }}
        />
      );
    },
  }),
  columnHelper.accessor((row) => getDerivedTweetTableData(row).media.length, {
    id: 'media',
    size: 176,
    minSize: 176,
    maxSize: 176,
    meta: {
      defaultVisible: true,
      exportKey: 'media',
      exportHeader: 'Media',
      exportValue: (row) =>
        getDerivedTweetTableData(row.original).media.map((media) => ({
          type: media.type,
          url: media.url,
          thumbnail: formatTwitterImage(media.media_url_https, 'thumb'),
          original: getMediaOriginalUrl(media),
          ext_alt_text: media.ext_alt_text,
        })),
    },
    header: () => <Trans i18nKey="Media" />,
    cell: (info) => {
      const tweetMedia = getDerivedTweetTableData(info.row.original).media;
      const openMediaAt = (index: number) => {
        const media = tweetMedia[index];
        if (!media) return;

        info.table.options.meta?.setMediaPreview(getMediaOriginalUrl(media), {
          tweet: info.row.original,
          media,
          index,
          total: tweetMedia.length,
          onPrevious: index > 0 ? () => openMediaAt(index - 1) : undefined,
          onNext: index < tweetMedia.length - 1 ? () => openMediaAt(index + 1) : undefined,
        });
      };

      return (
        <MediaDisplayColumn data={tweetMedia} onClick={(_media, index) => openMediaAt(index)} />
      );
    },
  }),
  columnHelper.accessor('core.user_results.result.core.screen_name', {
    id: 'author_screen_name',
    size: 144,
    minSize: 120,
    meta: { exportKey: 'screen_name', exportHeader: 'Screen Name' },
    header: () => <Trans i18nKey="Screen Name" />,
    cell: (info) => (
      <p class="whitespace-pre">
        <a
          class="sm-link"
          target="_blank"
          href={getUserURL(info.row.original.core.user_results.result)}
        >
          @{info.getValue()}
        </a>
      </p>
    ),
  }),
  columnHelper.accessor('core.user_results.result.core.name', {
    id: 'author_name',
    size: 184,
    minSize: 144,
    meta: { exportKey: 'name', exportHeader: 'Profile Name' },
    header: () => <Trans i18nKey="Profile Name" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('core.user_results.result.avatar.image_url', {
    id: 'author_avatar',
    size: 96,
    minSize: 84,
    meta: { exportKey: 'profile_image_url', exportHeader: 'Profile Image' },
    header: () => <Trans i18nKey="Profile Image" />,
    cell: (info) => (
      <button
        type="button"
        class="cursor-pointer"
        aria-label={info.row.original.core.user_results.result.core.name}
        onClick={() =>
          info.table.options.meta?.setMediaPreview(getProfileImageOriginalUrl(info.getValue()), {
            tweet: info.row.original,
          })
        }
      >
        <img
          class="h-12 w-12 rounded-full object-cover"
          src={info.getValue()}
          alt=""
          loading="lazy"
          decoding="async"
          onError={(event) => {
            const img = event.currentTarget as HTMLImageElement;
            const rawUrl = info.getValue() || '';
            handleTwitterImageError(img, rawUrl, {
              fallbackUrls: [getProfileImageOriginalUrl(rawUrl)],
              onExhausted: () => {
                img.style.opacity = '0';
              },
            });
          }}
        />
      </button>
    ),
  }),
  columnHelper.accessor('core.user_results.result.rest_id', {
    id: 'user_id',
    size: 112,
    minSize: 112,
    meta: { exportKey: 'user_id', exportHeader: 'User ID' },
    header: () => <Trans i18nKey="User ID" />,
    cell: (info) => (
      <span class="break-all font-sm-mono text-mono-2xs tabular-nums text-sm-fg-faint">
        {info.getValue()}
      </span>
    ),
  }),
  columnHelper.accessor('legacy.in_reply_to_screen_name', {
    size: 144,
    minSize: 120,
    meta: {
      defaultVisible: true,
      exportKey: 'in_reply_to',
      exportHeader: 'Replying To',
      exportValue: (row) => row.original.legacy.in_reply_to_status_id_str,
    },
    header: () => <Trans i18nKey="Replying To" />,
    cell: (info) => (
      <p class="whitespace-pre">
        {info.row.original.legacy.in_reply_to_status_id_str ? (
          <a class="sm-link" target="_blank" href={getInReplyToTweetURL(info.row.original)}>
            @{info.getValue()}
          </a>
        ) : (
          'N/A'
        )}
      </p>
    ),
  }),
  columnHelper.accessor(rtSourceAccessor, {
    id: 'rt_source',
    size: 144,
    minSize: 120,
    meta: {
      defaultVisible: true,
      exportKey: 'retweeted_status',
      exportHeader: 'RT Source',
      exportValue: (row) => extractRetweetedTweet(row.original)?.rest_id,
    },
    header: () => <Trans i18nKey="RT Source" />,
    cell: (info) => {
      const source = getDerivedTweetTableData(info.row.original).retweetedTweet;
      return (
        <p class="whitespace-pre">
          {source ? (
            <a class="sm-link" target="_blank" href={getTweetURL(source)}>
              @{info.getValue()}
            </a>
          ) : (
            'N/A'
          )}
        </p>
      );
    },
  }),
  columnHelper.accessor(quoteSourceAccessor, {
    id: 'quote_source',
    size: 144,
    minSize: 120,
    meta: {
      defaultVisible: true,
      exportKey: 'quoted_status',
      exportHeader: 'Quote Source',
      exportValue: (row) => extractQuotedTweet(row.original)?.rest_id,
    },
    header: () => <Trans i18nKey="Quote Source" />,
    cell: (info) => {
      const source = getDerivedTweetTableData(info.row.original).quotedTweet;
      return (
        <p class="whitespace-pre">
          {source ? (
            <a class="sm-link" target="_blank" href={getTweetURL(source)}>
              @{info.getValue()}
            </a>
          ) : (
            'N/A'
          )}
        </p>
      );
    },
  }),
  columnHelper.display({
    id: 'media_tags',
    size: 184,
    minSize: 144,
    meta: {
      defaultVisible: true,
      exportKey: 'media_tags',
      exportHeader: 'Media Tags',
      exportValue: (row) => getDerivedTweetTableData(row.original).mediaTags,
    },
    header: () => <Trans i18nKey="Media Tags" />,
    cell: (info) => (
      <p>
        {getDerivedTweetTableData(info.row.original).mediaTags.length
          ? getDerivedTweetTableData(info.row.original).mediaTags.map((tag) => (
              <a class="sm-link inline-block" target="_blank" href={getUserURL(tag.screen_name)}>
                @{tag.screen_name}
              </a>
            ))
          : 'N/A'}
      </p>
    ),
  }),
  columnHelper.accessor('legacy.favorite_count', {
    size: 96,
    minSize: 88,
    meta: { defaultVisible: true, exportKey: 'favorite_count', exportHeader: 'Favorites' },
    header: () => <Trans i18nKey="Favorites" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('legacy.retweet_count', {
    size: 96,
    minSize: 88,
    meta: { defaultVisible: true, exportKey: 'retweet_count', exportHeader: 'Retweets' },
    header: () => <Trans i18nKey="Retweets" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('legacy.bookmark_count', {
    size: 104,
    minSize: 96,
    meta: { defaultVisible: true, exportKey: 'bookmark_count', exportHeader: 'Bookmarks' },
    header: () => <Trans i18nKey="Bookmarks" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('legacy.quote_count', {
    size: 88,
    minSize: 80,
    meta: { defaultVisible: true, exportKey: 'quote_count', exportHeader: 'Quotes' },
    header: () => <Trans i18nKey="Quotes" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('legacy.reply_count', {
    size: 88,
    minSize: 80,
    meta: { defaultVisible: true, exportKey: 'reply_count', exportHeader: 'Replies' },
    header: () => <Trans i18nKey="Replies" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('views.count', {
    size: 88,
    minSize: 80,
    meta: {
      defaultVisible: true,
      exportKey: 'views_count',
      exportHeader: 'Views',
      exportValue: (row) =>
        typeof row.original.views?.count === 'undefined' ? null : +row.original.views.count,
    },
    header: () => <Trans i18nKey="Views" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('legacy.favorited', {
    size: 104,
    minSize: 96,
    meta: { exportKey: 'favorited', exportHeader: 'Favorited' },
    header: () => <Trans i18nKey="Favorited" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor('legacy.retweeted', {
    size: 104,
    minSize: 96,
    meta: { exportKey: 'retweeted', exportHeader: 'Retweeted' },
    header: () => <Trans i18nKey="Retweeted" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor('legacy.bookmarked', {
    size: 112,
    minSize: 104,
    meta: { exportKey: 'bookmarked', exportHeader: 'Bookmarked' },
    header: () => <Trans i18nKey="Bookmarked" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor(bookmarkFolderNameAccessor, {
    id: 'bookmark_folder_name',
    size: 184,
    minSize: 152,
    meta: {
      defaultVisible: true,
      exportKey: 'bookmark_folder_name',
      exportHeader: 'Bookmark Folder',
      exportValue: (row) => bookmarkFolderNameAccessor(row.original),
    },
    header: () => <Trans i18nKey="Bookmark Folder" />,
    cell: (info) => {
      const val = info.getValue();
      return val ? (
        <p class="truncate" title={String(val)}>
          {val}
        </p>
      ) : (
        <p class="text-sm-fg-faint">—</p>
      );
    },
  }),
  columnHelper.accessor(bookmarkFolderIdAccessor, {
    id: 'bookmark_folder_id',
    size: 168,
    minSize: 144,
    meta: {
      exportKey: 'bookmark_folder_id',
      exportHeader: 'Bookmark Folder ID',
      exportValue: (row) => bookmarkFolderIdAccessor(row.original),
    },
    header: () => <span>Bookmark Folder ID</span>,
    cell: (info) => {
      const val = info.getValue();
      return val ? (
        <p class="break-all font-sm-mono text-mono-xs text-sm-fg-faint">{val}</p>
      ) : (
        <p class="text-sm-fg-faint">—</p>
      );
    },
  }),
  columnHelper.display({
    id: 'url',
    size: 64,
    minSize: 56,
    maxSize: 72,
    meta: {
      defaultVisible: true,
      exportKey: 'url',
      exportHeader: 'URL',
      exportValue: (row) => getTweetURL(row.original),
    },
    header: () => <Trans i18nKey="URL" />,
    cell: (info) => (
      <a class="sm-link" href={getTweetURL(info.row.original)} target="_blank">
        <IconLink />
      </a>
    ),
  }),
  columnHelper.display({
    id: 'actions',
    size: 112,
    minSize: 104,
    meta: { exportable: false, defaultVisible: true },
    header: () => <Trans i18nKey="Actions" />,
    cell: (info) => (
      <div class="flex flex-row items-start space-x-1">
        <button
          onClick={() => info.table.options.meta?.setRawDataPreview(info.row.original)}
          class="sm-btn sm-btn-ghost sm-btn-xs whitespace-nowrap"
        >
          <Trans i18nKey="Details" />
        </button>
      </div>
    ),
  }),
];
