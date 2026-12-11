import {
  colorWithAlpha,
  mixColors,
  normalizeHexColor,
  pickContrastText,
  relativeLuminance,
  parseColorToRgb,
} from './color-utils';
import { BUILT_IN_THEMES, FONT_STACKS, findBuiltInTheme } from './presets';
import type {
  ScrollmarkTheme,
  ScrollmarkThemeFile,
  ThemeColorScheme,
  ThemeColorTokenKey,
  ThemeColorTokens,
} from './types';

export type SanitizeCssResult = { readonly css: string } | { readonly error: string };
export type ParseThemeResult =
  | { readonly theme: ScrollmarkTheme; readonly css?: string }
  | { readonly error: string };

const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CSS_BYTES = 100_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeCssEscapes(value: string): string {
  return value.replace(
    /\\([\da-f]{1,6})(?:\s)?|\\([^\r\n\f])/gi,
    (_match, hex: string | undefined, literal: string | undefined) => {
      if (hex !== undefined) {
        const point = Number.parseInt(hex, 16);
        return point === 0 || point > 0x10ffff ? '\ufffd' : String.fromCodePoint(point);
      }
      return literal ?? '';
    },
  );
}

function tokenizeCss(
  css: string,
): { readonly code: string; readonly strings: readonly string[] } | { readonly error: string } {
  let code = '';
  const strings: string[] = [];
  for (let index = 0; index < css.length; index += 1) {
    const ch = css[index]!;
    if (ch === '/' && css[index + 1] === '*') {
      const end = css.indexOf('*/', index + 2);
      if (end === -1) return { error: 'CSS contains an unterminated comment.' };
      code += ' ';
      index = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let value = '';
      let closed = false;
      for (index += 1; index < css.length; index += 1) {
        const next = css[index]!;
        if (next === '\\') {
          const escaped = css[index + 1];
          if (escaped === undefined) return { error: 'CSS contains an unterminated escape.' };
          value += next + escaped;
          index += 1;
        } else if (next === ch) {
          closed = true;
          break;
        } else {
          value += next;
        }
      }
      if (!closed) return { error: 'CSS contains an unterminated string.' };
      const tokenIndex = strings.length;
      strings.push(decodeCssEscapes(value));
      code += ` __sm_css_string_${tokenIndex}__ `;
      continue;
    }
    code += ch;
  }
  return { code, strings };
}

/**
 * Validates and scopes user CSS snippets under `#twe-root` using Aperture's
 * security boundaries (no @import, no expression/behavior/-moz-binding, no
 * remote url(), balanced delimiters, only @media/@supports/@container at-rules).
 */
export function sanitizeScopedCss(rawCss: string): SanitizeCssResult {
  const trimmed = rawCss.trim();
  if (!trimmed) return { css: '' };
  if (trimmed.length > MAX_CSS_BYTES) {
    return { error: 'Custom CSS exceeds the 100 KB limit.' };
  }
  if (/<\s*\/\s*style\b/i.test(trimmed)) {
    return { error: 'Custom CSS cannot contain a closing </style> tag.' };
  }

  const tokenized = tokenizeCss(trimmed);
  if ('error' in tokenized) return tokenized;

  const normalized = decodeCssEscapes(tokenized.code);
  if (/@import\b/i.test(normalized)) return { error: 'CSS @import is not allowed.' };
  if (/\bexpression\s*\(/i.test(normalized)) return { error: 'CSS expression() is not allowed.' };
  if (/\bbehavior\s*:/i.test(normalized)) return { error: 'CSS behavior: is not allowed.' };
  if (/-moz-binding\b/i.test(normalized)) return { error: 'CSS -moz-binding is not allowed.' };

  for (const match of normalized.matchAll(/\burl\s*\(/gi)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    for (; end < normalized.length && depth > 0; end += 1) {
      if (normalized[end] === '(') depth += 1;
      else if (normalized[end] === ')') depth -= 1;
    }
    if (depth !== 0) return { error: 'CSS contains an unterminated url().' };
    const argument = normalized.slice(start, end - 1).trim();
    const stringRef = /^__sm_css_string_(\d+)__$/i.exec(argument);
    const resolved = stringRef ? tokenized.strings[Number(stringRef[1])] : argument;
    if (!resolved || !/^data:/i.test(resolved.trim())) {
      return { error: 'CSS url() may only reference data: URLs.' };
    }
  }

  if (/@(?!media\b|supports\b|container\b)[\w-]+/i.test(normalized)) {
    return { error: 'Only @media, @supports, and @container rules are allowed in custom CSS.' };
  }

  const stack: string[] = [];
  const pairs: Readonly<Record<string, string>> = { '{': '}', '(': ')', '[': ']' };
  for (const ch of tokenized.code) {
    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push(pairs[ch]!);
    } else if (ch === '}' || ch === ')' || ch === ']') {
      if (stack.pop() !== ch) return { error: 'CSS contains unbalanced delimiters.' };
    }
  }
  if (stack.length > 0) return { error: 'CSS contains unbalanced delimiters.' };

  return { css: `#twe-root {\n${trimmed}\n}` };
}

export function slugifyThemeId(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  return slug || 'custom-theme';
}

export function serializeScrollmarkThemeFile(theme: ScrollmarkTheme): string {
  const file: ScrollmarkThemeFile = {
    format: 'scrollmark-theme-v1',
    id: theme.id,
    label: theme.label,
    family: theme.family,
    colorScheme: theme.colorScheme,
    colors: theme.colors,
    fonts: theme.fonts,
    shape: theme.shape,
    elevation: theme.elevation,
    ...(theme.css ? { css: theme.css } : {}),
  };
  return JSON.stringify(file, null, 2);
}

function readColorString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      const normalized = normalizeHexColor(value);
      if (normalized) return normalized;
    }
  }
  return null;
}

function inferColorScheme(canvasHex: string, explicit?: unknown): ThemeColorScheme {
  if (explicit === 'dark' || explicit === 'light') return explicit;
  const rgb = parseColorToRgb(canvasHex);
  if (!rgb) return 'dark';
  return relativeLuminance(rgb) < 0.35 ? 'dark' : 'light';
}

function mergeColorTokens(
  base: ThemeColorTokens,
  overrides: Partial<Record<ThemeColorTokenKey, string>>,
  colorScheme: ThemeColorScheme,
): ThemeColorTokens {
  const isDark = colorScheme === 'dark';
  const canvas = overrides.canvas ?? base.canvas;
  const surface = overrides.surface ?? base.surface;
  const inset = overrides.inset ?? base.inset;
  const raised = overrides.raised ?? base.raised;
  const sunken =
    overrides.sunken ?? mixColors(canvas, isDark ? '#000000' : surface, isDark ? 0.2 : 0.12);
  const accent = overrides.accent ?? base.accent;
  const border = overrides.border ?? base.border;
  const borderStrong = overrides.borderStrong ?? base.borderStrong;
  const text = overrides.text ?? base.text;
  const textSecondary = overrides.textSecondary ?? mixColors(text, surface, 0.2);
  const textMuted = overrides.textMuted ?? mixColors(text, surface, 0.42);
  const textFaint = overrides.textFaint ?? mixColors(textMuted, surface, 0.25);

  return {
    canvas,
    surface,
    inset,
    raised,
    sunken,
    overlay: overrides.overlay ?? (isDark ? 'rgba(5, 6, 8, 0.68)' : 'rgba(15, 20, 26, 0.34)'),
    border,
    borderStrong,
    text,
    textSecondary,
    textMuted,
    textFaint,
    textInverse: overrides.textInverse ?? pickContrastText(accent),
    accent,
    accentSoft: overrides.accentSoft ?? colorWithAlpha(accent, isDark ? 0.16 : 0.12),
    focus: overrides.focus ?? accent,
    success: overrides.success ?? base.success,
    warning: overrides.warning ?? base.warning,
    danger: overrides.danger ?? base.danger,
    info: overrides.info ?? base.info,
    selection: overrides.selection ?? colorWithAlpha(accent, isDark ? 0.24 : 0.18),
  };
}

function parseColorMap(raw: Record<string, unknown>): Partial<Record<ThemeColorTokenKey, string>> {
  const out: Partial<Record<ThemeColorTokenKey, string>> = {};
  const mapEntries: ReadonlyArray<readonly [ThemeColorTokenKey, readonly string[]]> = [
    ['canvas', ['canvas', 'page', 'chrome']],
    ['surface', ['surface', 'card', 'toolbar']],
    ['inset', ['inset', 'sidebar', 'codeBackground']],
    ['raised', ['raised', 'surfaceRaised', 'toolbarControl']],
    ['sunken', ['sunken', 'terminalBackground']],
    ['border', ['border', 'toolbarBorder', 'sidebarBorder']],
    ['borderStrong', ['borderStrong', 'input']],
    ['text', ['text', 'toolbarForeground', 'sidebarForeground']],
    ['textSecondary', ['textSecondary', 'secondaryForeground']],
    ['textMuted', ['textMuted', 'mutedForeground', 'sidebarMutedForeground']],
    ['textFaint', ['textFaint', 'placeholder']],
    ['textInverse', ['textInverse', 'accentForeground']],
    ['accent', ['accent', 'focus']],
    ['focus', ['focus', 'accent']],
    ['success', ['success', 'positive']],
    ['warning', ['warning']],
    ['danger', ['danger', 'error', 'failure']],
    ['info', ['info', 'update']],
  ];

  for (const [targetKey, sourceKeys] of mapEntries) {
    const color = readColorString(raw, sourceKeys);
    if (color) out[targetKey] = color;
  }
  return out;
}

function parseVsCodeTheme(
  parsed: Record<string, unknown>,
  fallbackName?: string,
): ParseThemeResult {
  const colorsObj = isRecord(parsed.colors) ? parsed.colors : null;
  if (!colorsObj) {
    return { error: 'VS Code theme JSON must contain a "colors" object.' };
  }

  const label =
    (typeof parsed.displayName === 'string' && parsed.displayName.trim()) ||
    (typeof parsed.name === 'string' && parsed.name.trim()) ||
    fallbackName ||
    'Imported VS Code Theme';

  const canvas =
    readColorString(colorsObj, [
      'sideBar.background',
      'activityBar.background',
      'editorGroupHeader.tabsBackground',
      'editor.background',
    ]) ?? '#181a20';
  const surface =
    readColorString(colorsObj, ['editor.background', 'panel.background', 'sideBar.background']) ??
    canvas;
  const scheme = inferColorScheme(
    surface,
    parsed.type === 'light' || parsed.type === 'hcLight'
      ? 'light'
      : parsed.type === 'dark' || parsed.type === 'hcDark'
        ? 'dark'
        : undefined,
  );
  const base =
    findBuiltInTheme(scheme === 'dark' ? 'km-code-dark' : 'km-code') ?? BUILT_IN_THEMES[0]!;
  const isDark = scheme === 'dark';

  const text =
    readColorString(colorsObj, ['editor.foreground', 'foreground', 'sideBar.foreground']) ??
    base.colors.text;
  const textMuted =
    readColorString(colorsObj, [
      'descriptionForeground',
      'tab.inactiveForeground',
      'editorLineNumber.foreground',
    ]) ?? mixColors(text, surface, 0.42);
  const border =
    readColorString(colorsObj, [
      'panel.border',
      'sideBar.border',
      'editorGroup.border',
      'widget.border',
    ]) ?? mixColors(surface, text, isDark ? 0.14 : 0.16);
  const accent =
    readColorString(colorsObj, [
      'focusBorder',
      'button.background',
      'textLink.foreground',
      'activityBarBadge.background',
    ]) ?? base.colors.accent;
  const raised =
    readColorString(colorsObj, [
      'input.background',
      'dropdown.background',
      'editorWidget.background',
    ]) ?? mixColors(surface, isDark ? '#ffffff' : '#ffffff', isDark ? 0.06 : 0.5);
  const inset = readColorString(colorsObj, ['editor.background', 'terminal.background']) ?? surface;
  const warning =
    readColorString(colorsObj, ['editorWarning.foreground', 'list.warningForeground']) ??
    base.colors.warning;
  const danger =
    readColorString(colorsObj, ['editorError.foreground', 'errorForeground']) ?? base.colors.danger;
  const success =
    readColorString(colorsObj, ['gitDecoration.addedResourceForeground', 'terminal.ansiGreen']) ??
    base.colors.success;
  const info =
    readColorString(colorsObj, ['editorInfo.foreground', 'textLink.foreground']) ??
    base.colors.info;

  const colors = mergeColorTokens(
    base.colors,
    {
      canvas,
      surface,
      inset,
      raised,
      border,
      borderStrong: mixColors(border, text, 0.25),
      text,
      textSecondary: mixColors(text, surface, 0.18),
      textMuted,
      accent,
      warning,
      danger,
      success,
      info,
    },
    scheme,
  );

  return {
    theme: {
      id: slugifyThemeId(label),
      label: label.slice(0, 64),
      family: 'imported',
      group: 'user',
      colorScheme: scheme,
      colors,
      fonts: {
        ui: FONT_STACKS.inter,
        heading: FONT_STACKS.inter,
        mono: FONT_STACKS.geistMono,
        tweet: base.fonts.tweet,
      },
      shape: { ...base.shape },
      elevation: 'soft',
    },
  };
}

/**
 * Parses Scrollmark (`scrollmark-theme-v1`), Aperture (`aperture-theme-v1`),
 * KM Code (`version: 1`), or VS Code color theme JSON into a validated `ScrollmarkTheme`.
 */
export function parseImportedThemeJson(rawText: string, fallbackName?: string): ParseThemeResult {
  let parsed: unknown;
  try {
    // Strip JSONC single-line comments and trailing commas commonly found in VS Code themes.
    const cleaned = rawText
      .replace(/^\uFEFF/, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,\s*([}\]])/g, '$1');
    parsed = JSON.parse(cleaned);
  } catch (error) {
    return {
      error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isRecord(parsed)) {
    return { error: 'Theme JSON must be an object.' };
  }

  // Detect VS Code theme format by dot-delimited editor/workbench keys inside `colors`.
  if (isRecord(parsed.colors) && Object.keys(parsed.colors).some((key) => key.includes('.'))) {
    return parseVsCodeTheme(parsed, fallbackName);
  }

  const rawCss = typeof parsed.css === 'string' ? parsed.css : '';
  const cssCheck = sanitizeScopedCss(rawCss);
  if ('error' in cssCheck) return cssCheck;

  // Aperture (`aperture-theme-v1`) stores color tokens under `tokens.color`.
  const apertureTokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  const rawColorRecord = isRecord(parsed.colors)
    ? parsed.colors
    : apertureTokens && isRecord(apertureTokens.color)
      ? apertureTokens.color
      : null;

  if (!rawColorRecord) {
    return {
      error:
        'Unrecognized theme file. Expected Scrollmark, Aperture, KM Code, or VS Code theme JSON.',
    };
  }

  const colorOverrides = parseColorMap(rawColorRecord);
  const schemeHint = parsed.colorScheme ?? parsed.appearance ?? apertureTokens?.colorScheme;
  const scheme = inferColorScheme(
    colorOverrides.surface ?? colorOverrides.canvas ?? '#181818',
    schemeHint,
  );
  const extendsId = typeof parsed.extends === 'string' ? parsed.extends : undefined;
  const base =
    (extendsId ? findBuiltInTheme(extendsId) : undefined) ??
    findBuiltInTheme(scheme === 'dark' ? 'km-code-dark' : 'km-code') ??
    BUILT_IN_THEMES[0]!;

  const label =
    (typeof parsed.label === 'string' && parsed.label.trim()) ||
    (typeof parsed.name === 'string' && parsed.name.trim()) ||
    fallbackName ||
    'Imported Theme';
  const rawId =
    typeof parsed.id === 'string' && THEME_ID_RE.test(parsed.id)
      ? parsed.id
      : slugifyThemeId(label);

  const fontRecord = isRecord(parsed.fonts)
    ? parsed.fonts
    : apertureTokens && isRecord(apertureTokens.font)
      ? apertureTokens.font
      : null;
  const shapeRecord = isRecord(parsed.shape)
    ? parsed.shape
    : apertureTokens && isRecord(apertureTokens.shape)
      ? apertureTokens.shape
      : null;

  const readNumber = (
    rec: Record<string, unknown> | null,
    key: string,
    fallback: number,
    min: number,
    max: number,
  ) => {
    const val = rec?.[key];
    return typeof val === 'number' && Number.isFinite(val)
      ? Math.min(max, Math.max(min, val))
      : fallback;
  };

  const theme: ScrollmarkTheme = {
    id: rawId,
    label: label.slice(0, 64),
    family:
      typeof parsed.family === 'string' && parsed.family.trim() ? parsed.family.trim() : 'user',
    group: 'user',
    colorScheme: scheme,
    colors: mergeColorTokens(base.colors, colorOverrides, scheme),
    fonts: {
      ui:
        typeof fontRecord?.ui === 'string' && fontRecord.ui.trim() ? fontRecord.ui : base.fonts.ui,
      heading:
        typeof fontRecord?.heading === 'string' && fontRecord.heading.trim()
          ? fontRecord.heading
          : typeof fontRecord?.title === 'string' && fontRecord.title.trim()
            ? fontRecord.title
            : base.fonts.heading,
      mono:
        typeof fontRecord?.mono === 'string' && fontRecord.mono.trim()
          ? fontRecord.mono
          : base.fonts.mono,
      tweet:
        typeof fontRecord?.tweet === 'string' && fontRecord.tweet.trim()
          ? fontRecord.tweet
          : base.fonts.tweet,
    },
    shape: {
      radiusPanel: readNumber(
        shapeRecord,
        'radiusPanel',
        readNumber(shapeRecord, 'cardRadius', base.shape.radiusPanel, 0, 20),
        0,
        20,
      ),
      radiusControl: readNumber(
        shapeRecord,
        'radiusControl',
        readNumber(shapeRecord, 'controlRadius', base.shape.radiusControl, 0, 16),
        0,
        16,
      ),
      borderWidth: readNumber(shapeRecord, 'borderWidth', base.shape.borderWidth, 0.5, 2),
      controlHeight: readNumber(shapeRecord, 'controlHeight', base.shape.controlHeight, 26, 40),
    },
    elevation: parsed.elevation === 'flat' ? 'flat' : 'soft',
    ...(rawCss.trim() ? { css: rawCss.trim() } : {}),
  };

  return { theme, ...(cssCheck.css ? { css: cssCheck.css } : {}) };
}
