import assert from 'node:assert/strict';

import { DEFAULT_APPEARANCE_PREFERENCES } from '../src/core/theme/types';
import { parseColorToRgb } from '../src/core/theme/color-utils';
import { BUILT_IN_THEMES, findBuiltInTheme } from '../src/core/theme/presets';
import { resolveEffectiveTheme } from '../src/core/theme/resolver';
import {
  parseImportedThemeJson,
  sanitizeScopedCss,
  serializeScrollmarkThemeFile,
} from '../src/core/theme/theme-io';

// 1. Built-in preset integrity & legacy DaisyUI mapping
assert.ok(BUILT_IN_THEMES.length >= 25, 'expected curated KM Code, Aperture, and Workbench themes');
assert.equal(findBuiltInTheme('cupcake')?.id, 'km-code');
assert.equal(findBuiltInTheme('dracula')?.id, 'dracula');
assert.equal(findBuiltInTheme('mint-terminal')?.colorScheme, 'dark');
assert.equal(findBuiltInTheme('paper-evidence')?.colorScheme, 'light');

// 2. Color parsing
const rgbFromOklch = parseColorToRgb('oklch(0.959309 0.010256 81.795)');
assert.ok(rgbFromOklch, 'expected OKLCH parsing to succeed');
assert.ok(rgbFromOklch[0] > 230 && rgbFromOklch[1] > 220 && rgbFromOklch[2] > 200);

// 3. Scoped CSS sanitizer boundaries (Aperture-ported security rules)
const safeCss = sanitizeScopedCss('.sm-tweet-card { border-radius: 12px; }');
assert.ok('css' in safeCss && safeCss.css.startsWith('#twe-root {'));
assert.ok('error' in sanitizeScopedCss('@import url("https://evil.test/x.css");'));
assert.ok('error' in sanitizeScopedCss('div { background: url("https://evil.test/a.png"); }'));
assert.ok('css' in sanitizeScopedCss('div { background: url("data:image/png;base64,AA=="); }'));
assert.ok('error' in sanitizeScopedCss('div { width: expression(alert(1)); }'));
assert.ok('error' in sanitizeScopedCss('div { color: red; </style><script>alert(1)</script>'));
assert.ok('error' in sanitizeScopedCss('div { color: red;'));

// 4. Theme file round-trip + Aperture + KM Code + VS Code JSON import
const kmCodeDark = findBuiltInTheme('km-code-dark')!;
const serialized = serializeScrollmarkThemeFile(kmCodeDark);
const roundTripped = parseImportedThemeJson(serialized);
assert.ok('theme' in roundTripped, 'expected Scrollmark theme round-trip');
assert.equal(roundTripped.theme.id, 'km-code-dark');
assert.equal(roundTripped.theme.colors.accent, kmCodeDark.colors.accent);

const apertureImport = parseImportedThemeJson(
  JSON.stringify({
    format: 'aperture-theme-v1',
    id: 'custom-ap',
    label: 'Custom Aperture',
    colorScheme: 'dark',
    tokens: {
      color: {
        page: '#101214',
        card: '#181b1f',
        accent: '#4cf0a9',
      },
      shape: {
        cardRadius: 4,
      },
    },
  }),
);
assert.ok('theme' in apertureImport, 'expected Aperture theme import to succeed');
assert.equal(apertureImport.theme.colors.canvas, '#101214');
assert.equal(apertureImport.theme.colors.accent, '#4cf0a9');

const vsCodeImport = parseImportedThemeJson(
  JSON.stringify({
    name: 'VS Code Midnight',
    type: 'dark',
    colors: {
      'editor.background': '#0f111a',
      'sideBar.background': '#090b10',
      'editor.foreground': '#a6accd',
      focusBorder: '#82aaff',
    },
  }),
);
assert.ok('theme' in vsCodeImport, 'expected VS Code theme import to succeed');
assert.equal(vsCodeImport.theme.colorScheme, 'dark');
assert.equal(vsCodeImport.theme.colors.surface, '#0f111a');
assert.equal(vsCodeImport.theme.colors.accent, '#82aaff');

// 5. Resolution with paired light/dark halves, overrides, and contrast boost
const resolvedDark = resolveEffectiveTheme(
  {
    ...DEFAULT_APPEARANCE_PREFERENCES,
    mode: 'system',
    darkThemeId: 'mint-terminal',
    lightThemeId: 'paper-evidence',
    contrastBoost: 15,
    radiusOverride: 12,
    colorOverrides: { accent: '#ff6a1a' },
  },
  'dark',
  [],
);
assert.equal(resolvedDark.id, 'mint-terminal');
assert.equal(resolvedDark.colors.accent, '#ff6a1a');
assert.equal(resolvedDark.shape.radiusPanel, 12);

const resolvedLight = resolveEffectiveTheme(
  {
    ...DEFAULT_APPEARANCE_PREFERENCES,
    mode: 'system',
    darkThemeId: 'mint-terminal',
    lightThemeId: 'paper-evidence',
  },
  'light',
  [],
);
assert.equal(resolvedLight.id, 'paper-evidence');

console.log('theme_system_harness: PASS');
