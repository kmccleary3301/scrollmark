export type ThemeColorScheme = 'dark' | 'light';
export type ThemeAppearanceMode = 'system' | 'light' | 'dark';
export type ThemeDensity = 'compact' | 'balanced' | 'comfortable';
export type ThemeElevation = 'flat' | 'soft';
export type ThemeGroup = 'aperture' | 'kmcode' | 'workbench' | 'user';

export interface ThemeColorTokens {
  readonly canvas: string;
  readonly surface: string;
  readonly inset: string;
  readonly raised: string;
  readonly sunken: string;
  readonly overlay: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly text: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly textFaint: string;
  readonly textInverse: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly focus: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly info: string;
  readonly selection: string;
}

export type ThemeColorTokenKey = keyof ThemeColorTokens;

export const EDITABLE_COLOR_TOKEN_KEYS = [
  'canvas',
  'surface',
  'inset',
  'raised',
  'border',
  'borderStrong',
  'text',
  'textSecondary',
  'textMuted',
  'accent',
  'success',
  'warning',
  'danger',
  'info',
] as const satisfies readonly ThemeColorTokenKey[];

export type EditableColorTokenKey = (typeof EDITABLE_COLOR_TOKEN_KEYS)[number];

export interface ThemeFontTokens {
  readonly ui: string;
  readonly heading: string;
  readonly mono: string;
  readonly tweet: string;
}

export interface ThemeShapeTokens {
  readonly radiusPanel: number;
  readonly radiusControl: number;
  readonly borderWidth: number;
  readonly controlHeight: number;
}

export interface ScrollmarkTheme {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  readonly group: ThemeGroup;
  readonly colorScheme: ThemeColorScheme;
  readonly colors: ThemeColorTokens;
  readonly fonts: ThemeFontTokens;
  readonly shape: ThemeShapeTokens;
  readonly elevation: ThemeElevation;
  readonly css?: string;
}

export type ThemeColorOverrides = Partial<Record<ThemeColorTokenKey, string>>;

export interface AppearancePreferences {
  readonly mode: ThemeAppearanceMode;
  readonly lightThemeId: string;
  readonly darkThemeId: string;
  readonly fontUi: string;
  readonly fontHeading: string;
  readonly fontMono: string;
  readonly fontTweet: string;
  readonly fontSizeUi: number;
  readonly fontSizeMono: number;
  readonly fontSmoothing: boolean;
  readonly density: ThemeDensity;
  readonly radiusOverride: number | null;
  readonly contrastBoost: number;
  readonly reducedMotion: boolean;
  readonly colorOverrides: ThemeColorOverrides;
  readonly customCss: string;
}

export interface ScrollmarkThemeFile {
  readonly format: 'scrollmark-theme-v1';
  readonly id: string;
  readonly label: string;
  readonly family?: string;
  readonly colorScheme: ThemeColorScheme;
  readonly colors: Partial<ThemeColorTokens>;
  readonly fonts?: Partial<ThemeFontTokens>;
  readonly shape?: Partial<ThemeShapeTokens>;
  readonly elevation?: ThemeElevation;
  readonly css?: string;
}

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = {
  mode: 'system',
  lightThemeId: 'km-code',
  darkThemeId: 'km-code-dark',
  fontUi: '',
  fontHeading: '',
  fontMono: '',
  fontTweet: '',
  fontSizeUi: 15,
  fontSizeMono: 13,
  fontSmoothing: true,
  density: 'balanced',
  radiusOverride: null,
  contrastBoost: 0,
  reducedMotion: false,
  colorOverrides: {},
  customCss: '',
};
