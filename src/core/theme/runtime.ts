import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';

import { options } from '@/core/options';
import { detectPageTheme } from '@/core/page-theme';

import { colorWithAlpha, normalizeHexColor } from './color-utils';
import { ensureFontsForStacks } from './fonts';
import { BUILT_IN_THEMES, LEGACY_THEME_MAP, findBuiltInTheme } from './presets';
import { formatFontStackOverride, resolveEffectiveTheme } from './resolver';
import { sanitizeScopedCss } from './theme-io';
export { formatFontStackOverride, resolveEffectiveTheme };
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  type AppearancePreferences,
  type ScrollmarkTheme,
  type ThemeColorOverrides,
  type ThemeColorScheme,
  type ThemeColorTokenKey,
  type ThemeDensity,
} from './types';

const APPEARANCE_STORAGE_KEY = 'scrollmark:appearance:v1';
const CUSTOM_THEMES_STORAGE_KEY = 'scrollmark:custom-themes:v1';
const CUSTOM_STYLE_ELEMENT_ID = 'scrollmark-custom-theme-css';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function parseColorOverrides(raw: unknown): ThemeColorOverrides {
  if (!isRecord(raw)) return {};
  const result: ThemeColorOverrides = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    const hex = normalizeHexColor(value);
    if (hex) {
      result[key as ThemeColorTokenKey] = hex;
    }
  }
  return result;
}

function loadInitialPreferences(): AppearancePreferences {
  let raw: unknown = null;
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
      if (stored) raw = JSON.parse(stored);
    }
  } catch {
    raw = null;
  }

  // Migrate legacy `options.get('theme')` when no v1 appearance preferences exist yet.
  if (!isRecord(raw)) {
    const legacy = options.get('theme');
    if (legacy && legacy !== 'system') {
      const mapped = findBuiltInTheme(LEGACY_THEME_MAP[legacy] ?? legacy);
      if (mapped) {
        return {
          ...DEFAULT_APPEARANCE_PREFERENCES,
          mode: mapped.colorScheme,
          lightThemeId:
            mapped.colorScheme === 'light'
              ? mapped.id
              : DEFAULT_APPEARANCE_PREFERENCES.lightThemeId,
          darkThemeId:
            mapped.colorScheme === 'dark' ? mapped.id : DEFAULT_APPEARANCE_PREFERENCES.darkThemeId,
        };
      }
    }
    return { ...DEFAULT_APPEARANCE_PREFERENCES };
  }

  const mode =
    raw.mode === 'light' || raw.mode === 'dark' || raw.mode === 'system'
      ? raw.mode
      : DEFAULT_APPEARANCE_PREFERENCES.mode;
  const density: ThemeDensity =
    raw.density === 'compact' || raw.density === 'balanced' || raw.density === 'comfortable'
      ? raw.density
      : DEFAULT_APPEARANCE_PREFERENCES.density;

  return {
    mode,
    lightThemeId:
      typeof raw.lightThemeId === 'string' && raw.lightThemeId.trim()
        ? raw.lightThemeId
        : DEFAULT_APPEARANCE_PREFERENCES.lightThemeId,
    darkThemeId:
      typeof raw.darkThemeId === 'string' && raw.darkThemeId.trim()
        ? raw.darkThemeId
        : DEFAULT_APPEARANCE_PREFERENCES.darkThemeId,
    fontUi: typeof raw.fontUi === 'string' ? raw.fontUi : '',
    fontHeading: typeof raw.fontHeading === 'string' ? raw.fontHeading : '',
    fontMono: typeof raw.fontMono === 'string' ? raw.fontMono : '',
    fontTweet: typeof raw.fontTweet === 'string' ? raw.fontTweet : '',
    fontSizeUi: clampNumber(raw.fontSizeUi, 11, 17, DEFAULT_APPEARANCE_PREFERENCES.fontSizeUi),
    fontSizeMono: clampNumber(
      raw.fontSizeMono,
      10,
      15,
      DEFAULT_APPEARANCE_PREFERENCES.fontSizeMono,
    ),
    fontSmoothing:
      typeof raw.fontSmoothing === 'boolean'
        ? raw.fontSmoothing
        : DEFAULT_APPEARANCE_PREFERENCES.fontSmoothing,
    density,
    radiusOverride:
      raw.radiusOverride === null
        ? null
        : typeof raw.radiusOverride === 'number' && Number.isFinite(raw.radiusOverride)
          ? clampNumber(raw.radiusOverride, 0, 16, 8)
          : null,
    contrastBoost: clampNumber(
      raw.contrastBoost,
      0,
      25,
      DEFAULT_APPEARANCE_PREFERENCES.contrastBoost,
    ),
    reducedMotion:
      typeof raw.reducedMotion === 'boolean'
        ? raw.reducedMotion
        : DEFAULT_APPEARANCE_PREFERENCES.reducedMotion,
    colorOverrides: parseColorOverrides(raw.colorOverrides),
    customCss: typeof raw.customCss === 'string' ? raw.customCss : '',
  };
}

function loadCustomThemes(): ScrollmarkTheme[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ScrollmarkTheme =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.label === 'string' &&
        (item.colorScheme === 'dark' || item.colorScheme === 'light') &&
        isRecord(item.colors) &&
        typeof item.colors.surface === 'string',
    );
  } catch {
    return [];
  }
}

export const appearancePreferencesSignal = signal<AppearancePreferences>(loadInitialPreferences());
export const customThemesSignal = signal<readonly ScrollmarkTheme[]>(loadCustomThemes());

function persistPreferences(next: AppearancePreferences) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage failures
  }
}

function persistCustomThemes(next: readonly ScrollmarkTheme[]) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage failures
  }
}

export function syncActiveThemeToDom(): ScrollmarkTheme {
  const prefs = appearancePreferencesSignal.value;
  const customThemes = customThemesSignal.value;
  const theme = resolveEffectiveTheme(prefs, pageSchemeState.value, customThemes);
  if (typeof document !== 'undefined') {
    const root = document.getElementById('twe-root');
    if (root) {
      applyThemeToRoot(root, theme, prefs);
    }
  }
  return theme;
}

export function updateAppearancePreferences(
  patch: Partial<AppearancePreferences>,
): AppearancePreferences {
  const next: AppearancePreferences = {
    ...appearancePreferencesSignal.value,
    ...patch,
  };
  appearancePreferencesSignal.value = next;
  persistPreferences(next);
  syncActiveThemeToDom();
  return next;
}

export function resetAppearancePreferences(): AppearancePreferences {
  const next = { ...DEFAULT_APPEARANCE_PREFERENCES };
  appearancePreferencesSignal.value = next;
  persistPreferences(next);
  syncActiveThemeToDom();
  return next;
}

export function saveCustomTheme(theme: ScrollmarkTheme): readonly ScrollmarkTheme[] {
  const normalized: ScrollmarkTheme = { ...theme, group: 'user' };
  const existing = customThemesSignal.value.filter((item) => item.id !== normalized.id);
  const next = [...existing, normalized];
  customThemesSignal.value = next;
  persistCustomThemes(next);
  syncActiveThemeToDom();
  return next;
}

export function deleteCustomTheme(themeId: string): readonly ScrollmarkTheme[] {
  const next = customThemesSignal.value.filter((item) => item.id !== themeId);
  customThemesSignal.value = next;
  persistCustomThemes(next);

  const prefs = appearancePreferencesSignal.value;
  const resetLight = prefs.lightThemeId === themeId;
  const resetDark = prefs.darkThemeId === themeId;
  if (resetLight || resetDark) {
    updateAppearancePreferences({
      ...(resetLight ? { lightThemeId: DEFAULT_APPEARANCE_PREFERENCES.lightThemeId } : {}),
      ...(resetDark ? { darkThemeId: DEFAULT_APPEARANCE_PREFERENCES.darkThemeId } : {}),
    });
  } else {
    syncActiveThemeToDom();
  }
  return next;
}

export function getAllThemes(customThemes = customThemesSignal.value): readonly ScrollmarkTheme[] {
  return [...BUILT_IN_THEMES, ...customThemes];
}

export function findThemeById(
  id: string,
  customThemes = customThemesSignal.value,
): ScrollmarkTheme | undefined {
  return customThemes.find((theme) => theme.id === id) ?? findBuiltInTheme(id);
}

export function applyThemeToRoot(
  root: HTMLElement,
  theme: ScrollmarkTheme,
  prefs: AppearancePreferences,
): void {
  const { colors, fonts, shape } = theme;
  const isDark = theme.colorScheme === 'dark';

  root.setAttribute('data-sm-theme', theme.id);
  root.setAttribute('data-sm-scheme', theme.colorScheme);
  root.setAttribute('data-sm-density', prefs.density);

  const densityScale =
    prefs.density === 'compact' ? 0.85 : prefs.density === 'comfortable' ? 1.12 : 1;
  const panelShadow =
    theme.elevation === 'flat'
      ? isDark
        ? '0 10px 28px rgba(0, 0, 0, 0.45)'
        : '0 8px 24px rgba(15, 20, 26, 0.12)'
      : isDark
        ? '0 18px 46px rgba(0, 0, 0, 0.52), 0 2px 8px rgba(0, 0, 0, 0.28)'
        : '0 16px 40px rgba(15, 20, 26, 0.14), 0 2px 6px rgba(15, 20, 26, 0.06)';
  const modalShadow = isDark
    ? '0 24px 72px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.04)'
    : '0 24px 64px rgba(15, 20, 26, 0.22), 0 0 0 1px rgba(15, 20, 26, 0.06)';

  const vars: Record<string, string> = {
    'color-scheme': theme.colorScheme,
    '--sm-canvas': colors.canvas,
    '--sm-surface': colors.surface,
    '--sm-inset': colors.inset,
    '--sm-raised': colors.raised,
    '--sm-sunken': colors.sunken,
    '--sm-overlay': colors.overlay,
    '--sm-border': colors.border,
    '--sm-border-strong': colors.borderStrong,
    '--sm-text': colors.text,
    '--sm-text-secondary': colors.textSecondary,
    '--sm-text-muted': colors.textMuted,
    '--sm-text-faint': colors.textFaint,
    '--sm-text-inverse': colors.textInverse,
    '--sm-accent': colors.accent,
    '--sm-accent-soft': colors.accentSoft,
    '--sm-focus': colors.focus,
    '--sm-success': colors.success,
    '--sm-success-soft': colorWithAlpha(colors.success, isDark ? 0.16 : 0.12),
    '--sm-warning': colors.warning,
    '--sm-warning-soft': colorWithAlpha(colors.warning, isDark ? 0.16 : 0.13),
    '--sm-danger': colors.danger,
    '--sm-danger-soft': colorWithAlpha(colors.danger, isDark ? 0.16 : 0.12),
    '--sm-info': colors.info,
    '--sm-info-soft': colorWithAlpha(colors.info, isDark ? 0.16 : 0.12),
    '--sm-selection': colors.selection,
    '--sm-hover': isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(15, 20, 26, 0.045)',
    '--sm-hover-strong': isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 20, 26, 0.08)',
    '--sm-font-ui': fonts.ui,
    '--sm-font-heading': fonts.heading,
    '--sm-font-tweet': fonts.tweet,
    '--sm-font-mono': fonts.mono,
    '--sm-font-size-ui': `${prefs.fontSizeUi}px`,
    '--sm-font-size-mono': `${prefs.fontSizeMono}px`,
    '--sm-radius-panel': `${shape.radiusPanel}px`,
    '--sm-radius-control': `${shape.radiusControl}px`,
    '--sm-radius-pill': '9999px',
    '--sm-border-width': `${shape.borderWidth}px`,
    '--sm-control-height': `${shape.controlHeight}px`,
    '--sm-density-scale': String(densityScale),
    '--sm-shadow-panel': panelShadow,
    '--sm-shadow-modal': modalShadow,
    '--sm-focus-ring': `0 0 0 2px ${colorWithAlpha(colors.focus, 0.34)}`,
    '--sm-motion-fast': prefs.reducedMotion ? '0ms' : '110ms',
    '--sm-motion-base': prefs.reducedMotion ? '0ms' : '180ms',
    '--sm-motion-slow': prefs.reducedMotion ? '0ms' : '280ms',
    '--sm-scrollbar-thumb': isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 20, 26, 0.18)',
    '--sm-scrollbar-thumb-hover': isDark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(15, 20, 26, 0.3)',
    '--sm-highlight': isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.72)',
    '--sm-shadow-control': isDark
      ? '0 1px 2px rgba(0, 0, 0, 0.32)'
      : '0 1px 2px rgba(15, 20, 26, 0.07)',
  };

  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  void ensureFontsForStacks([fonts.ui, fonts.heading, fonts.mono, fonts.tweet]);

  if (prefs.fontSmoothing) {
    root.style.setProperty('-webkit-font-smoothing', 'antialiased');
    root.style.setProperty('-moz-osx-font-smoothing', 'grayscale');
  } else {
    root.style.removeProperty('-webkit-font-smoothing');
    root.style.removeProperty('-moz-osx-font-smoothing');
  }

  // Apply scoped custom CSS (from active user theme + preferences custom CSS).
  const combinedCss = [theme.css ?? '', prefs.customCss].filter((chunk) => chunk.trim()).join('\n');
  if (typeof document !== 'undefined') {
    const existing = document.getElementById(CUSTOM_STYLE_ELEMENT_ID);
    if (!combinedCss.trim()) {
      existing?.remove();
    } else {
      const sanitized = sanitizeScopedCss(combinedCss);
      if ('css' in sanitized && sanitized.css) {
        const styleEl = existing ?? document.createElement('style');
        styleEl.id = CUSTOM_STYLE_ELEMENT_ID;
        styleEl.textContent = sanitized.css;
        if (!existing) document.head.appendChild(styleEl);
      }
    }
  }
}

export function useScrollmarkTheme(): {
  readonly theme: ScrollmarkTheme;
  readonly preferences: AppearancePreferences;
  readonly pageScheme: ThemeColorScheme;
} {
  const preferences = appearancePreferencesSignal.value;
  const customThemes = customThemesSignal.value;
  const pageSchemeSignal = pageSchemeState;
  const pageScheme = pageSchemeSignal.value;

  useEffect(() => {
    const refresh = () => {
      const detected = detectPageTheme();
      if (pageSchemeSignal.value !== detected) {
        pageSchemeSignal.value = detected;
      }
    };
    refresh();

    if (preferences.mode !== 'system') return;

    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    media?.addEventListener?.('change', refresh);

    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(refresh) : null;
    if (observer && typeof document !== 'undefined') {
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode', 'color-mode'],
      });
      if (document.body) {
        observer.observe(document.body, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode', 'color-mode'],
        });
      }
    }

    return () => {
      media?.removeEventListener?.('change', refresh);
      observer?.disconnect();
    };
  }, [preferences.mode, pageSchemeSignal]);

  const theme = resolveEffectiveTheme(preferences, pageScheme, customThemes);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.getElementById('twe-root');
    if (root) {
      applyThemeToRoot(root, theme, preferences);
    }
  }, [theme, preferences]);

  return { theme, preferences, pageScheme };
}

const pageSchemeState = signal<ThemeColorScheme>(detectPageTheme());
