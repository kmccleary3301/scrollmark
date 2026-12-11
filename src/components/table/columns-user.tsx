import { createColumnHelper } from '@tanstack/table-core';
import { IconLink } from '@tabler/icons-preact';
import {
  formatDateTime,
  formatTwitterBirthdate,
  parseTwitterDateTime,
  strEntitiesToHTML,
} from '@/utils/common';
import {
  extractUserProfileImageUrl,
  getProfileImageOriginalUrl,
  getUserURL,
  handleTwitterImageError,
} from '@/utils/api';
import { options } from '@/core/options';
import { Trans } from '@/i18n';
import { User } from '@/types';

const columnHelper = createColumnHelper<User>();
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

/**
 * Table columns definition for users.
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
    id: 'user_id',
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
  columnHelper.display({
    id: 'author',
    size: 240,
    minSize: 220,
    maxSize: 240,
    meta: { exportable: false, defaultVisible: true },
    header: () => <Trans i18nKey="Profile Name" />,
    cell: (info) => {
      const user = info.row.original;
      const screenName = user.core?.screen_name || '';
      const name = user.core?.name || `@${screenName}`;
      const profileImage = extractUserProfileImageUrl(user);

      return (
        <a
          class="flex min-w-0 items-center gap-2.5 text-sm-fg no-underline"
          target="_blank"
          rel="noreferrer"
          href={getUserURL(user)}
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
  columnHelper.accessor('core.screen_name', {
    id: 'screen_name',
    size: 144,
    minSize: 120,
    meta: { exportKey: 'screen_name', exportHeader: 'Screen Name' },
    header: () => <Trans i18nKey="Screen Name" />,
    cell: (info) => (
      <p class="whitespace-pre">
        <a class="sm-link" target="_blank" href={getUserURL(info.row.original)}>
          @{info.getValue()}
        </a>
      </p>
    ),
  }),
  columnHelper.accessor('core.name', {
    id: 'profile_name',
    size: 184,
    minSize: 144,
    meta: { exportKey: 'name', exportHeader: 'Profile Name' },
    header: () => <Trans i18nKey="Profile Name" />,
    cell: (info) => <p>{info.getValue()}</p>,
  }),
  columnHelper.accessor('legacy.description', {
    id: 'description',
    size: 336,
    minSize: 260,
    maxSize: 520,
    meta: {
      exportKey: 'description',
      exportHeader: 'Description',
      defaultVisible: true,
    },
    header: () => <Trans i18nKey="Description" />,
    cell: (info) => (
      <p
        class="m-0 break-words text-ui-sm leading-relaxed"
        dangerouslySetInnerHTML={{
          __html: strEntitiesToHTML(
            info.row.original.legacy.description || 'N/A',
            info.row.original.legacy.entities?.description.urls,
          ),
        }}
      />
    ),
  }),
  columnHelper.accessor('avatar.image_url', {
    id: 'profile_image_url',
    size: 104,
    minSize: 92,
    meta: { exportKey: 'profile_image_url', exportHeader: 'Profile Image' },
    header: () => <Trans i18nKey="Profile Image" />,
    cell: (info) => (
      <button
        type="button"
        class="cursor-pointer"
        aria-label={info.row.original.core.name}
        onClick={() =>
          info.table.options.meta?.setMediaPreview(getProfileImageOriginalUrl(info.getValue()), {
            user: info.row.original,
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
  columnHelper.accessor('legacy.profile_banner_url', {
    size: 184,
    minSize: 160,
    meta: { exportKey: 'profile_banner_url', exportHeader: 'Profile Banner' },
    header: () => <Trans i18nKey="Profile Banner" />,
    cell: (info) => (
      <button
        type="button"
        class="flex h-12 max-w-full cursor-pointer items-center p-0"
        aria-label={info.row.original.core.name}
        onClick={() =>
          info.table.options.meta?.setMediaPreview(info.getValue() ?? '', {
            user: info.row.original,
          })
        }
      >
        {info.getValue() ? (
          <img
            class="h-12 max-w-full rounded object-contain"
            src={`${info.getValue()}/600x200`}
            alt=""
            loading="lazy"
            decoding="async"
          />
        ) : (
          <span class="leading-[48px]">N/A</span>
        )}
      </button>
    ),
  }),
  columnHelper.accessor('legacy.followers_count', {
    size: 104,
    minSize: 96,
    meta: { defaultVisible: true, exportKey: 'followers_count', exportHeader: 'Followers' },
    header: () => <Trans i18nKey="Followers" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('legacy.friends_count', {
    size: 120,
    minSize: 104,
    meta: { defaultVisible: true, exportKey: 'friends_count', exportHeader: 'FollowingCount' },
    header: () => <Trans i18nKey="FollowingCount" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('legacy.statuses_count', {
    size: 104,
    minSize: 96,
    meta: { defaultVisible: true, exportKey: 'statuses_count', exportHeader: 'Statuses' },
    header: () => <Trans i18nKey="Statuses" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('legacy.favourites_count', {
    size: 112,
    minSize: 104,
    meta: { defaultVisible: true, exportKey: 'favourites_count', exportHeader: 'Favourites' },
    header: () => <Trans i18nKey="Favourites" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('legacy.listed_count', {
    size: 88,
    minSize: 80,
    meta: { defaultVisible: true, exportKey: 'listed_count', exportHeader: 'Listed' },
    header: () => <Trans i18nKey="Listed" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('location.location', {
    size: 176,
    minSize: 136,
    meta: { defaultVisible: true, exportKey: 'location', exportHeader: 'Location' },
    header: () => <Trans i18nKey="Location" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('legacy.url', {
    size: 220,
    minSize: 160,
    meta: { defaultVisible: true, exportKey: 'website', exportHeader: 'Website' },
    header: () => <Trans i18nKey="Website" />,
    cell: (info) => (
      <p
        dangerouslySetInnerHTML={{
          __html: strEntitiesToHTML(
            info.row.original.legacy.url || 'N/A',
            info.row.original.legacy.entities?.url?.urls,
          ),
        }}
      />
    ),
  }),
  columnHelper.accessor('legacy_extended_profile.birthdate', {
    size: 120,
    minSize: 104,
    meta: {
      exportKey: 'birthdate',
      exportHeader: 'Birthdate',
      exportValue: (row) => formatTwitterBirthdate(row.original.legacy_extended_profile?.birthdate),
    },
    header: () => <Trans i18nKey="Birthdate" />,
    cell: (info) => <p>{formatTwitterBirthdate(info.getValue()) ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('verification.verified_type', {
    size: 128,
    minSize: 112,
    meta: { defaultVisible: true, exportKey: 'verified_type', exportHeader: 'Verified Type' },
    header: () => <Trans i18nKey="Verified Type" />,
    cell: (info) => <p>{info.getValue() ?? 'N/A'}</p>,
  }),
  columnHelper.accessor('is_blue_verified', {
    size: 128,
    minSize: 112,
    meta: { defaultVisible: true, exportKey: 'is_blue_verified', exportHeader: 'Blue Verified' },
    header: () => <Trans i18nKey="Blue Verified" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor('relationship_perspectives.following', {
    size: 112,
    minSize: 104,
    meta: { defaultVisible: true, exportKey: 'following', exportHeader: 'Following' },
    header: () => <Trans i18nKey="Following" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor('relationship_perspectives.followed_by', {
    size: 112,
    minSize: 104,
    meta: { defaultVisible: true, exportKey: 'followed_by', exportHeader: 'Follows You' },
    header: () => <Trans i18nKey="Follows You" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor((row) => row.twe_relationship_fields?.relation_types?.join(', ') || '', {
    id: 'relation_types',
    size: 160,
    minSize: 128,
    meta: { defaultVisible: true, exportKey: 'relation_types', exportHeader: 'Relation Types' },
    header: () => <Trans i18nKey="Relation Types" />,
    cell: (info) => <p>{info.getValue() || 'N/A'}</p>,
  }),
  columnHelper.accessor(
    (row) => row.twe_relationship_fields?.subject_screen_names?.join(', ') || '',
    {
      id: 'subject_screen_names',
      size: 192,
      minSize: 160,
      meta: { exportKey: 'subject_screen_names', exportHeader: 'Subject Accounts' },
      header: () => <Trans i18nKey="Subject Accounts" />,
      cell: (info) => <p class="break-words">{info.getValue() || 'N/A'}</p>,
    },
  ),
  columnHelper.accessor((row) => row.twe_relationship_fields?.subject_user_ids?.join(', ') || '', {
    id: 'subject_user_ids',
    size: 152,
    minSize: 136,
    meta: { exportKey: 'subject_user_ids', exportHeader: 'Subject User IDs' },
    header: () => <Trans i18nKey="Subject User IDs" />,
    cell: (info) => <p class="break-all font-sm-mono text-mono-xs">{info.getValue() || 'N/A'}</p>,
  }),
  columnHelper.accessor((row) => row.twe_relationship_fields?.last_observed_at || 0, {
    id: 'last_observed_at',
    size: 136,
    minSize: 128,
    meta: {
      exportKey: 'last_observed_at',
      exportHeader: 'Last Observed At',
      exportValue: (row) =>
        row.original.twe_relationship_fields?.last_observed_at
          ? formatDateTime(
              row.original.twe_relationship_fields.last_observed_at,
              options.get('dateTimeFormat'),
            )
          : '',
    },
    header: () => <Trans i18nKey="Last Observed At" />,
    cell: (info) => (
      <div class="flex flex-col">
        {info.getValue() ? (
          renderTableDateTime(info.getValue())
        ) : (
          <span class="text-sm-fg-muted">N/A</span>
        )}
      </div>
    ),
  }),
  columnHelper.accessor('dm_permissions.can_dm', {
    size: 88,
    minSize: 80,
    meta: { exportKey: 'can_dm', exportHeader: 'Can DM' },
    header: () => <Trans i18nKey="Can DM" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor('privacy.protected', {
    size: 104,
    minSize: 96,
    meta: { defaultVisible: true, exportKey: 'protected', exportHeader: 'Protected' },
    header: () => <Trans i18nKey="Protected" />,
    cell: (info) => <p>{info.getValue() ? 'YES' : 'NO'}</p>,
  }),
  columnHelper.accessor((row) => +parseTwitterDateTime(row.core.created_at), {
    id: 'created_at',
    size: 136,
    minSize: 136,
    maxSize: 136,
    meta: {
      exportKey: 'created_at',
      exportHeader: 'Created At',
      defaultVisible: true,
      exportValue: (row) =>
        formatDateTime(
          parseTwitterDateTime(row.original.core.created_at),
          options.get('dateTimeFormat'),
        ),
    },
    header: () => <Trans i18nKey="Created At" />,
    cell: (info) => (
      <div class="flex flex-col">
        {info.getValue() ? (
          renderTableDateTime(info.getValue())
        ) : (
          <span class="text-sm-fg-muted">N/A</span>
        )}
      </div>
    ),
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
      exportValue: (row) => getUserURL(row.original),
    },
    header: () => <Trans i18nKey="URL" />,
    cell: (info) => (
      <a href={getUserURL(info.row.original)} target="_blank">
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
