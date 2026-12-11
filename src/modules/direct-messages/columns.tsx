import dayjs from 'dayjs';

import { MediaDisplayColumn } from '@/components/common';
import { Button } from '@/components/ui';
import { options } from '@/core/options';
import { Trans } from '@/i18n';
import { formatTwitterImage, getMediaOriginalUrl } from '@/utils/api';
import { formatDateTime, strEntitiesToHTML } from '@/utils/common';
import { createColumnHelper } from '@tanstack/table-core';

import { conversationsCollection, usersCollection } from './api';
import { Message } from './types';

function getUserScreeNameFromId(id: string | undefined) {
  const user = id ? usersCollection.get(id) : null;
  return user ? user.screen_name : '';
}

function getConversationTypeFromId(id: string | undefined) {
  const conversation = id ? conversationsCollection.get(id) : null;
  return conversation ? conversation.type : '';
}

function extractMessageMedia(message: Message) {
  return [
    message.message_data.attachment?.photo,
    message.message_data.attachment?.video,
    message.message_data.attachment?.animated_gif,
  ].filter((m) => !!m);
}

const columnHelper = createColumnHelper<Message>();

/**
 * Table columns definition for direct messages.
 */
export const columns = [
  columnHelper.display({
    id: 'select',
    size: 48,
    minSize: 48,
    maxSize: 48,
    meta: { exportable: false },
    header: ({ table }) => (
      <input
        type="checkbox"
        class="sm-checkbox sm-checkbox-sm align-middle"
        checked={table.getIsAllRowsSelected()}
        indeterminate={table.getIsSomeRowsSelected()}
        onChange={table.getToggleAllRowsSelectedHandler()}
      />
    ),
    cell: ({ row }) => (
      <input
        type="checkbox"
        class="sm-checkbox sm-checkbox-sm"
        checked={row.getIsSelected()}
        disabled={!row.getCanSelect()}
        indeterminate={row.getIsSomeSelected()}
        onChange={row.getToggleSelectedHandler()}
      />
    ),
  }),
  columnHelper.accessor('id', {
    size: 104,
    minSize: 96,
    meta: { exportKey: 'id', exportHeader: 'ID' },
    header: () => <Trans i18nKey="ID" />,
    cell: (info) => <p class="w-20 break-all font-sm-mono text-mono-xs">{info.getValue()}</p>,
  }),
  columnHelper.accessor('time', {
    size: 136,
    minSize: 128,
    meta: {
      exportKey: 'time',
      exportHeader: 'Date',
      exportValue: (row) =>
        formatDateTime(dayjs(+row.original.time), options.get('dateTimeFormat')),
    },
    header: () => <Trans i18nKey="Date" />,
    cell: (info) => (
      <p class="w-24 tabular-nums text-ui-xs">
        {formatDateTime(+info.getValue(), options.get('dateTimeFormat'))}
      </p>
    ),
  }),
  columnHelper.accessor('message_data.text', {
    size: 360,
    minSize: 280,
    maxSize: 520,
    meta: {
      exportKey: 'text',
      exportHeader: 'Content',
    },
    header: () => <Trans i18nKey="Content" />,
    cell: (info) => (
      <div>
        <p
          class="max-w-[32rem] whitespace-pre-wrap break-words text-ui-sm"
          dangerouslySetInnerHTML={{
            __html: strEntitiesToHTML(
              info.row.original.message_data.text,
              info.row.original.message_data.entities?.urls,
            ),
          }}
        />
      </div>
    ),
  }),
  columnHelper.accessor((row) => extractMessageMedia(row), {
    id: 'media',
    size: 160,
    minSize: 128,
    meta: {
      exportKey: 'media',
      exportHeader: 'Media',
      exportValue: (row) =>
        extractMessageMedia(row.original).map((media) => ({
          type: media.type,
          url: media.url,
          thumbnail: formatTwitterImage(media.media_url_https, 'thumb'),
          original: getMediaOriginalUrl(media),
          ext_alt_text: media.ext_alt_text,
        })),
    },
    header: () => <Trans i18nKey="Media" />,
    cell: (info) => (
      <MediaDisplayColumn
        data={info.getValue().filter((m) => !!m)}
        onClick={(media) => info.table.options.meta?.setMediaPreview(getMediaOriginalUrl(media))}
      />
    ),
  }),
  columnHelper.accessor((row) => getUserScreeNameFromId(row.message_data.sender_id), {
    id: 'sender',
    size: 144,
    minSize: 120,
    meta: { exportKey: 'sender', exportHeader: 'Sender' },
    header: () => <Trans i18nKey="Sender" />,
    cell: (info) => (
      <p class="whitespace-pre">
        <a
          class="sm-link"
          target="_blank"
          rel="noreferrer noopener"
          href={`https://twitter.com/${info.getValue()}`}
        >
          @{info.getValue()}
        </a>
      </p>
    ),
  }),
  columnHelper.accessor((row) => getUserScreeNameFromId(row.message_data.recipient_id), {
    id: 'recipient',
    size: 144,
    minSize: 120,
    meta: { exportKey: 'recipient', exportHeader: 'Recipient' },
    header: () => <Trans i18nKey="Recipient" />,
    cell: (info) => (
      <p class="whitespace-pre">
        {info.getValue() ? (
          <a
            class="sm-link"
            target="_blank"
            rel="noreferrer noopener"
            href={`https://twitter.com/${info.getValue()}`}
          >
            @{info.getValue()}
          </a>
        ) : (
          'N/A'
        )}
      </p>
    ),
  }),
  columnHelper.accessor('conversation_id', {
    size: 144,
    minSize: 128,
    meta: { exportKey: 'conversation_id', exportHeader: 'Conversation ID' },
    header: () => <Trans i18nKey="Conversation ID" />,
    cell: (info) => <p class="w-20 break-all font-sm-mono text-mono-xs">{info.getValue()}</p>,
  }),
  columnHelper.accessor((row) => getConversationTypeFromId(row.conversation_id), {
    id: 'conversation_type',
    size: 160,
    minSize: 136,
    meta: { exportKey: 'conversation_type', exportHeader: 'Conversation Type' },
    header: () => <Trans i18nKey="Conversation Type" />,
    cell: (info) => <p class="whitespace-pre text-ui-sm">{info.getValue()}</p>,
  }),
  columnHelper.display({
    id: 'actions',
    size: 112,
    minSize: 104,
    meta: { exportable: false },
    header: () => <Trans i18nKey="Actions" />,
    cell: (info) => (
      <div class="flex flex-row items-start space-x-1">
        <Button
          size="xs"
          variant="outline"
          class="whitespace-nowrap"
          onClick={() => info.table.options.meta?.setRawDataPreview(info.row.original)}
        >
          <Trans i18nKey="Details" />
        </Button>
      </div>
    ),
  }),
];
