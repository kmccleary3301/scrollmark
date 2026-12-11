import { colorWithAlpha, mixColors, pickContrastText } from './color-utils';
import { BUILT_IN_THEMES, findBuiltInTheme } from './presets';
import type { AppearancePreferences, ScrollmarkTheme, ThemeColorScheme } from './types';

function quoteFontFamilyName(name: string): string {
  const bare = name.trim();
  if (!bare) return '';
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(bare)) return bare;
  const unquoted =
    (bare.startsWith('"') && bare.endsWith('"')) || (bare.startsWith("'") && bare.endsWith("'"))
      ? bare.slice(1, -1)
      : bare;
  const cleaned = [...unquoted]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .trim();
  return cleaned ? `"${cleaned}"` : '';
}

export function formatFontStackOverride(input: string, fallbackStack: string): string {
  const trimmed = input.trim();
  if (!trimmed) return fallbackStack;
  const families = trimmed
    .split(',')
    .map(quoteFontFamilyName)
    .filter((part) => part.length > 0);
  if (!families.length) return fallbackStack;
  return `${families.join(', ')}, ${fallbackStack}`;
}

export function resolveEffectiveTheme(
  prefs: AppearancePreferences,
  pageScheme: ThemeColorScheme,
  customThemes: readonly ScrollmarkTheme[],
): ScrollmarkTheme {
  const targetScheme: ThemeColorScheme = prefs.mode === 'system' ? pageScheme : prefs.mode;
  const preferredId = targetScheme === 'dark' ? prefs.darkThemeId : prefs.lightThemeId;
  const base =
    customThemes.find((theme) => theme.id === preferredId) ??
    findBuiltInTheme(preferredId) ??
    findBuiltInTheme(targetScheme === 'dark' ? 'km-code-dark' : 'km-code') ??
    BUILT_IN_THEMES[0]!;

  const isDark = base.colorScheme === 'dark';
  const contrastRatioBoost = Math.max(0, Math.min(25, prefs.contrastBoost)) / 100;
  const contrastTarget = isDark ? '#ffffff' : '#000000';

  const rawColors = {
    ...base.colors,
    ...prefs.colorOverrides,
  };

  const boostedColors =
    contrastRatioBoost > 0
      ? {
          ...rawColors,
          text: mixColors(rawColors.text, contrastTarget, contrastRatioBoost * 0.7),
          textSecondary: mixColors(
            rawColors.textSecondary,
            contrastTarget,
            contrastRatioBoost * 0.8,
          ),
          textMuted: mixColors(rawColors.textMuted, contrastTarget, contrastRatioBoost * 0.9),
          border: mixColors(rawColors.border, contrastTarget, contrastRatioBoost * 0.75),
          borderStrong: mixColors(
            rawColors.borderStrong,
            contrastTarget,
            contrastRatioBoost * 0.85,
          ),
        }
      : rawColors;

  const accent = boostedColors.accent;
  const finalColors = {
    ...boostedColors,
    textInverse: prefs.colorOverrides.textInverse ?? pickContrastText(accent),
    accentSoft: prefs.colorOverrides.accentSoft ?? colorWithAlpha(accent, isDark ? 0.17 : 0.12),
    focus: prefs.colorOverrides.focus ?? accent,
    selection: prefs.colorOverrides.selection ?? colorWithAlpha(accent, isDark ? 0.24 : 0.18),
  };

  const radiusPanel = prefs.radiusOverride !== null ? prefs.radiusOverride : base.shape.radiusPanel;
  const radiusControl =
    prefs.radiusOverride !== null
      ? Math.max(0, Math.round(prefs.radiusOverride * 0.75))
      : base.shape.radiusControl;

  const densityControlHeight =
    prefs.density === 'compact'
      ? 28
      : prefs.density === 'comfortable'
        ? 36
        : base.shape.controlHeight;

  return {
    ...base,
    colors: finalColors,
    fonts: {
      ui: formatFontStackOverride(prefs.fontUi, base.fonts.ui),
      heading: formatFontStackOverride(prefs.fontHeading || prefs.fontUi, base.fonts.heading),
      mono: formatFontStackOverride(prefs.fontMono, base.fonts.mono),
      tweet: formatFontStackOverride(prefs.fontTweet, base.fonts.tweet),
    },
    shape: {
      ...base.shape,
      radiusPanel,
      radiusControl,
      controlHeight: densityControlHeight,
    },
  };
}
