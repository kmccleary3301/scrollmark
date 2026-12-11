import { Extension, ExtensionType } from '@/core/extensions';
import { TranslationKey } from '@/i18n';

type WidgetTone = {
  indicatorColor: string;
};

type WidgetPresentation = WidgetTone & {
  titleKey?: TranslationKey;
  rank: number;
};

const MODULE_RANKS: Record<string, number> = {
  BookmarksModule: 10,
  TweetIndexModule: 20,
  UserDetailModule: 30,
  UserTweetsModule: 40,
  UserMediaModule: 50,
  LikesModule: 60,
  QuotesModule: 70,
  TweetDetailModule: 80,
  SearchTimelineModule: 90,

  FollowersModule: 120,
  FollowingModule: 130,
  RetweetersModule: 140,

  HomeTimelineModule: 220,
  ListTimelineModule: 230,
  CommunityTimelineModule: 240,

  ListMembersModule: 320,
  ListSubscribersModule: 330,
  CommunityMembersModule: 340,
  DirectMessagesModule: 420,

  LocalSearchModule: 9000,
  InteractionEventsModule: 9010,
  RuntimeLogsModule: 9990,
};

const MODULE_TITLE_KEYS: Partial<Record<string, TranslationKey>> = {
  BookmarksModule: 'Bookmarks',
  TweetIndexModule: 'Tweets',
  UserDetailModule: 'Users',
  UserTweetsModule: 'User Tweets',
  UserMediaModule: 'User Media',
  TweetDetailModule: 'Tweet Details',
  SearchTimelineModule: 'Search Timeline',
  HomeTimelineModule: 'Home Timeline',
  ListTimelineModule: 'List Timeline',
  CommunityTimelineModule: 'Community Timeline',
  CommunityMembersModule: 'Community Members',
  ListMembersModule: 'List Members',
  ListSubscribersModule: 'List Subscribers',
  DirectMessagesModule: 'Direct Messages',
  InteractionEventsModule: 'Interaction Events',
  LocalSearchModule: 'Local Search',
  RuntimeLogsModule: 'Runtime Logs',
};

const MODULE_TONES: Partial<Record<string, WidgetTone>> = {
  BookmarksModule: { indicatorColor: 'bg-sm-warning' },
  TweetIndexModule: { indicatorColor: 'bg-sm-info' },
  UserDetailModule: { indicatorColor: 'bg-sm-success' },
  UserTweetsModule: { indicatorColor: 'bg-sm-info' },
  UserMediaModule: { indicatorColor: 'bg-sm-info' },
  TweetDetailModule: { indicatorColor: 'bg-sm-info' },
  SearchTimelineModule: { indicatorColor: 'bg-sm-info' },
  LikesModule: { indicatorColor: 'bg-sm-danger' },
  QuotesModule: { indicatorColor: 'bg-sm-danger' },
  RetweetersModule: { indicatorColor: 'bg-sm-danger' },
  FollowersModule: { indicatorColor: 'bg-sm-success' },
  FollowingModule: { indicatorColor: 'bg-sm-success' },
  HomeTimelineModule: { indicatorColor: 'bg-sm-accent' },
  ListTimelineModule: { indicatorColor: 'bg-sm-accent' },
  CommunityTimelineModule: { indicatorColor: 'bg-sm-accent' },
  ListMembersModule: { indicatorColor: 'bg-sm-success' },
  ListSubscribersModule: { indicatorColor: 'bg-sm-success' },
  CommunityMembersModule: { indicatorColor: 'bg-sm-success' },
  DirectMessagesModule: { indicatorColor: 'bg-sm-accent' },
  LocalSearchModule: { indicatorColor: 'bg-sm-fg-muted' },
  InteractionEventsModule: { indicatorColor: 'bg-sm-fg-muted' },
  RuntimeLogsModule: { indicatorColor: 'bg-sm-fg-muted' },
};

function fallbackTone(type: ExtensionType): WidgetTone {
  if (type === ExtensionType.TWEET) return { indicatorColor: 'bg-sm-info' };
  if (type === ExtensionType.USER) return { indicatorColor: 'bg-sm-success' };
  if (type === ExtensionType.CUSTOM) return { indicatorColor: 'bg-sm-accent' };
  return { indicatorColor: 'bg-sm-fg-muted' };
}

export function getWidgetPresentation(
  extension: Pick<Extension, 'name' | 'type'>,
): WidgetPresentation {
  const tone = MODULE_TONES[extension.name] ?? fallbackTone(extension.type);
  return {
    rank: MODULE_RANKS[extension.name] ?? 5000,
    titleKey: MODULE_TITLE_KEYS[extension.name],
    ...tone,
  };
}

export function compareWidgetExtensions(
  left: Pick<Extension, 'name' | 'type'>,
  right: Pick<Extension, 'name' | 'type'>,
): number {
  const leftRank = getWidgetPresentation(left).rank;
  const rightRank = getWidgetPresentation(right).rank;
  if (leftRank !== rightRank) return leftRank - rightRank;
  return left.name.localeCompare(right.name);
}

/** Rank bands become the panel's nav groups; anything past 9000 is a tool, not a capture. */
const WIDGET_GROUPS: ReadonlyArray<{ maxRank: number; label: string }> = [
  { maxRank: 99, label: 'Library' },
  { maxRank: 199, label: 'People' },
  { maxRank: 299, label: 'Timelines' },
  { maxRank: 399, label: 'Lists & communities' },
  { maxRank: 499, label: 'Messages' },
  { maxRank: 8999, label: 'Other' },
];

export const TOOLS_WIDGET_GROUP = 'Tools';

export function getWidgetGroupLabel(extension: Pick<Extension, 'name' | 'type'>): string {
  const { rank } = getWidgetPresentation(extension);
  return WIDGET_GROUPS.find((group) => rank <= group.maxRank)?.label ?? TOOLS_WIDGET_GROUP;
}
