import { useMemo, useRef, useState } from 'preact/hooks';
import {
  IconAdjustments,
  IconCheck,
  IconPalette,
  IconCopy,
  IconDownload,
  IconRefresh,
  IconTrash,
  IconUpload,
} from '@tabler/icons-preact';

import {
  Button,
  SegmentedControl,
  SettingsRow,
  SettingsSection,
  Slider,
  Switch,
} from '@/components/ui';
import {
  BUILT_IN_THEMES,
  EDITABLE_COLOR_TOKEN_KEYS,
  MONO_FONT_PRESETS,
  TWEET_FONT_PRESETS,
  UI_FONT_PRESETS,
  appearancePreferencesSignal,
  customThemesSignal,
  deleteCustomTheme,
  parseImportedThemeJson,
  resetAppearancePreferences,
  sanitizeScopedCss,
  saveCustomTheme,
  serializeScrollmarkThemeFile,
  slugifyThemeId,
  updateAppearancePreferences,
  useScrollmarkTheme,
  type EditableColorTokenKey,
  type ScrollmarkTheme,
  type ThemeAppearanceMode,
  type ThemeDensity,
  type ThemeGroup,
} from '@/core/theme';

type FontPreset = {
  readonly id: string;
  readonly label: string;
  readonly stack: string;
};

type ThemeChoice =
  | {
      readonly kind: 'family';
      readonly label: string;
      readonly light: ScrollmarkTheme;
      readonly dark: ScrollmarkTheme;
    }
  | {
      readonly kind: 'single';
      readonly theme: ScrollmarkTheme;
    };

const COLOR_LABELS: Readonly<Record<EditableColorTokenKey, string>> = {
  canvas: 'Canvas',
  surface: 'Surface',
  inset: 'Inset',
  raised: 'Raised',
  border: 'Border',
  borderStrong: 'Strong border',
  text: 'Primary text',
  textSecondary: 'Secondary text',
  textMuted: 'Muted text',
  accent: 'Accent',
  success: 'Success',
  warning: 'Warning',
  danger: 'Danger',
  info: 'Info',
};

const RADIUS_OPTIONS = [
  { value: 'theme', label: 'Theme' },
  { value: '0', label: '0px' },
  { value: '4', label: '4px' },
  { value: '8', label: '8px' },
  { value: '12', label: '12px' },
] as const;

const THEME_GROUPS: readonly { readonly id: ThemeGroup; readonly label: string }[] = [
  { id: 'kmcode', label: 'KM Code' },
  { id: 'aperture', label: 'Aperture' },
  { id: 'workbench', label: 'Workbench' },
  { id: 'user', label: 'Custom' },
];

function downloadJsonFile(filename: string, contents: string) {
  const blob = new Blob([contents], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

function createUniqueThemeId(baseId: string, themes: readonly ScrollmarkTheme[]) {
  const existingIds = new Set(themes.map((theme) => theme.id));
  let id = baseId;
  let suffix = 2;
  while (existingIds.has(id)) {
    id = `${baseId}-${suffix++}`;
  }
  return id;
}

function buildThemeChoices(themes: readonly ScrollmarkTheme[]): ThemeChoice[] {
  const families = new Map<string, ScrollmarkTheme[]>();
  for (const theme of themes) {
    // User themes use `family: "user"` as a legacy default; do not collapse unrelated copies.
    const familyKey =
      theme.group === 'user' ? `user:${theme.id}` : `${theme.group}:${theme.family}`;
    const familyThemes = families.get(familyKey);
    if (familyThemes) {
      familyThemes.push(theme);
    } else {
      families.set(familyKey, [theme]);
    }
  }

  const choices: ThemeChoice[] = [];
  for (const familyThemes of families.values()) {
    const light = familyThemes.find((theme) => theme.colorScheme === 'light');
    const dark = familyThemes.find((theme) => theme.colorScheme === 'dark');
    if (light && dark) {
      choices.push({
        kind: 'family',
        label: getFamilyLabel(light, dark),
        light,
        dark,
      });
      const pairedIds = new Set([light.id, dark.id]);
      for (const theme of familyThemes) {
        if (!pairedIds.has(theme.id)) choices.push({ kind: 'single', theme });
      }
    } else {
      for (const theme of familyThemes) choices.push({ kind: 'single', theme });
    }
  }
  return choices;
}

function getFamilyLabel(light: ScrollmarkTheme, dark: ScrollmarkTheme) {
  const lightBase = light.label.replace(/\s+(?:light|day|dawn)$/i, '');
  const darkBase = dark.label.replace(/\s+(?:dark|night|mirage)$/i, '');
  if (lightBase === darkBase) return lightBase;

  return light.family.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function FontPreferenceControl({
  label,
  value,
  presets,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  presets: readonly FontPreset[];
  placeholder: string;
  onChange: (value: string) => void;
}) {
  const isPreset = presets.some((preset) => preset.stack === value);
  return (
    <div class="sm-appearance-font-control">
      <select
        class="sm-select sm-input-sm"
        aria-label={label}
        value={isPreset ? value : '__custom__'}
        onChange={(event) => {
          const next = (event.target as HTMLSelectElement).value;
          if (next !== '__custom__') onChange(next);
        }}
      >
        {presets.map((preset) => (
          <option key={preset.id} value={preset.stack}>
            {preset.label}
          </option>
        ))}
        {!isPreset ? <option value="__custom__">Custom ({value})</option> : null}
      </select>
      <input
        type="text"
        class="sm-input sm-input-sm"
        aria-label={`Custom ${label.toLowerCase()} stack`}
        placeholder={placeholder}
        value={value}
        onInput={(event) => onChange((event.target as HTMLInputElement).value)}
      />
    </div>
  );
}

function SchemePreviewCard({
  mode,
  selected,
  lightTheme,
  darkTheme,
  pageScheme,
  onSelect,
}: {
  mode: ThemeAppearanceMode;
  selected: boolean;
  lightTheme: ScrollmarkTheme;
  darkTheme: ScrollmarkTheme;
  pageScheme: 'light' | 'dark';
  onSelect: (mode: ThemeAppearanceMode) => void;
}) {
  const label = mode === 'system' ? 'System' : mode === 'light' ? 'Light' : 'Dark';
  const previewThemes =
    mode === 'system' ? [lightTheme, darkTheme] : [mode === 'light' ? lightTheme : darkTheme];
  const title =
    mode === 'system'
      ? `Follow the current X.com or system scheme. Currently ${pageScheme}.`
      : `Always use ${label.toLowerCase()} mode.`;

  return (
    <button
      type="button"
      class="sm-appearance-scheme-card"
      aria-pressed={selected}
      title={title}
      onClick={() => onSelect(mode)}
    >
      <span class="sm-appearance-scheme-preview" aria-hidden="true">
        {previewThemes.map((theme, index) => (
          <span
            key={theme.id}
            class="sm-appearance-scheme-half"
            data-scheme={theme.colorScheme}
            style={{
              '--preview-canvas': theme.colors.canvas,
              '--preview-surface': theme.colors.surface,
              '--preview-sidebar': theme.colors.sunken,
              '--preview-border': theme.colors.border,
              '--preview-text': theme.colors.text,
              '--preview-muted': theme.colors.textMuted,
              '--preview-accent': theme.colors.accent,
            }}
            data-half={index}
          >
            <span class="sm-appearance-preview-sidebar">
              <span class="sm-appearance-preview-brand" />
              <span class="sm-appearance-preview-sidebar-lines">
                <span />
                <span />
              </span>
            </span>
            <span class="sm-appearance-preview-main">
              <span class="sm-appearance-preview-toolbar">
                <span />
                <span />
              </span>
              <span class="sm-appearance-preview-content">
                <span />
                <span />
              </span>
              <span class="sm-appearance-preview-composer">
                <span />
                <i />
              </span>
            </span>
          </span>
        ))}
      </span>
      <span class="sm-appearance-scheme-label">{label}</span>
    </button>
  );
}

function ThemeOrb({ theme }: { theme: ScrollmarkTheme }) {
  const { accent, canvas, surface, sunken, text } = theme.colors;
  return (
    <span
      class="sm-appearance-theme-orb"
      aria-hidden="true"
      style={{
        backgroundImage: `radial-gradient(ellipse at 28% 22%, rgb(255 255 255 / 0.7) 0%, rgb(255 255 255 / 0) 43%), radial-gradient(ellipse at 77% 82%, rgb(0 0 0 / 0.4) 0%, rgb(0 0 0 / 0) 47%), radial-gradient(circle at 34% 31%, color-mix(in srgb, ${text} 32%, ${accent}) 0%, ${accent} 23%, ${surface} 53%, ${canvas} 78%, ${sunken} 100%)`,
      }}
    />
  );
}

function ThemeCard({
  choice,
  lightThemeId,
  darkThemeId,
  displayedThemeId,
  onSelect,
  onSelectFamily,
  onDuplicate,
  onDelete,
}: {
  choice: ThemeChoice;
  lightThemeId: string;
  darkThemeId: string;
  displayedThemeId: string;
  onSelect: (theme: ScrollmarkTheme) => void;
  onSelectFamily: (light: ScrollmarkTheme, dark: ScrollmarkTheme) => void;
  onDuplicate: (theme: ScrollmarkTheme) => void;
  onDelete: (theme: ScrollmarkTheme) => void;
}) {
  const isFamily = choice.kind === 'family';
  const themes = isFamily ? ([choice.light, choice.dark] as const) : ([choice.theme] as const);
  const activeMembers = themes.filter((theme) =>
    theme.colorScheme === 'light' ? theme.id === lightThemeId : theme.id === darkThemeId,
  );
  const isActive = activeMembers.length > 0;
  const isFullyActive = isFamily && activeMembers.length === 2;
  const isCurrent = themes.some((theme) => theme.id === displayedThemeId);
  const duplicateSource = themes.find((theme) => theme.id === displayedThemeId) ?? themes[0];
  const selectCard = () => {
    if (choice.kind === 'family') {
      onSelectFamily(choice.light, choice.dark);
    } else {
      onSelect(choice.theme);
    }
  };

  return (
    <article
      class="sm-appearance-theme-card"
      data-active={isActive ? 'true' : undefined}
      data-current={isCurrent ? 'true' : undefined}
    >
      <button
        type="button"
        class="sm-appearance-theme-card-preview"
        aria-label={
          isFamily
            ? `Apply ${choice.label} light and dark themes`
            : `Apply ${choice.theme.label} theme`
        }
        aria-pressed={isFullyActive || (!isFamily && isActive)}
        onClick={selectCard}
      >
        <span class="sm-appearance-theme-orbs">
          {themes.map((theme) => (
            <ThemeOrb key={theme.id} theme={theme} />
          ))}
        </span>
      </button>
      <div class="sm-appearance-theme-card-footer">
        <div class="sm-appearance-theme-labels">
          {choice.kind === 'family' ? (
            <>
              <button type="button" class="sm-appearance-theme-family-label" onClick={selectCard}>
                {choice.label}
              </button>
              <span class="sm-appearance-theme-members">
                {[choice.light, choice.dark]
                  .filter((theme) => theme.label !== choice.label)
                  .map((theme) => (
                    <button
                      key={theme.id}
                      type="button"
                      class="sm-appearance-theme-member"
                      onClick={() => onSelect(theme)}
                    >
                      {theme.label}
                    </button>
                  ))}
              </span>
            </>
          ) : (
            <button
              type="button"
              class="sm-appearance-theme-single-label"
              onClick={() => onSelect(choice.theme)}
            >
              {choice.theme.label}
            </button>
          )}
        </div>
        <div class="sm-appearance-theme-actions">
          {isActive ? (
            <span
              class="sm-appearance-theme-check"
              title={isFullyActive ? 'Both color schemes assigned' : 'Assigned to a color scheme'}
              aria-hidden="true"
            >
              <IconCheck size={13} />
            </span>
          ) : null}
          <Button
            size="icon-sm"
            variant="ghost"
            class="sm-appearance-icon-button"
            title={`Duplicate ${duplicateSource.label} as a custom theme`}
            aria-label={`Duplicate ${duplicateSource.label} theme`}
            onClick={() => onDuplicate(duplicateSource)}
          >
            <IconCopy size={16} />
          </Button>
          {themes.every((theme) => theme.group === 'user') ? (
            <Button
              size="icon-sm"
              variant="ghost"
              class="sm-appearance-icon-button"
              title={`Delete ${themes[0].label}`}
              aria-label={`Delete ${themes[0].label} theme`}
              onClick={() => onDelete(themes[0])}
            >
              <IconTrash size={15} />
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function AppearanceStudio() {
  const { theme: activeTheme, pageScheme } = useScrollmarkTheme();
  const prefs = appearancePreferencesSignal.value;
  const customThemes = customThemesSignal.value;

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [importText, setImportText] = useState('');
  const [saveThemeName, setSaveThemeName] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const allThemes = useMemo(() => [...BUILT_IN_THEMES, ...customThemes], [customThemes]);
  const themeGroups = useMemo(
    () =>
      THEME_GROUPS.map((group) => ({
        ...group,
        choices: buildThemeChoices(allThemes.filter((theme) => theme.group === group.id)),
      })).filter((group) => group.choices.length > 0),
    [allThemes],
  );
  const cssValidation = useMemo(() => sanitizeScopedCss(prefs.customCss), [prefs.customCss]);
  const cssError = 'error' in cssValidation ? cssValidation.error : '';
  const lightTheme =
    allThemes.find((theme) => theme.id === prefs.lightThemeId) ??
    BUILT_IN_THEMES.find((theme) => theme.colorScheme === 'light')!;
  const darkTheme =
    allThemes.find((theme) => theme.id === prefs.darkThemeId) ??
    BUILT_IN_THEMES.find((theme) => theme.colorScheme === 'dark')!;
  const radiusValue = prefs.radiusOverride === null ? 'theme' : String(prefs.radiusOverride);
  const overrideCount = Object.keys(prefs.colorOverrides).length;

  const selectTheme = (selected: ScrollmarkTheme) => {
    const patch =
      selected.colorScheme === 'dark'
        ? {
            darkThemeId: selected.id,
            mode: prefs.mode === 'light' ? ('dark' as const) : prefs.mode,
          }
        : {
            lightThemeId: selected.id,
            mode: prefs.mode === 'dark' ? ('light' as const) : prefs.mode,
          };
    updateAppearancePreferences(patch);
  };

  const selectThemeFamily = (light: ScrollmarkTheme, dark: ScrollmarkTheme) => {
    updateAppearancePreferences({ lightThemeId: light.id, darkThemeId: dark.id });
  };

  const handleImportJson = (raw: string, fallbackName?: string) => {
    const parsed = parseImportedThemeJson(raw, fallbackName);
    if ('error' in parsed) {
      setStatusMessage(parsed.error);
      return;
    }
    const id = createUniqueThemeId(parsed.theme.id, allThemes);
    const themeToSave: ScrollmarkTheme = { ...parsed.theme, id };
    saveCustomTheme(themeToSave);
    selectTheme(themeToSave);
    setImportText('');
    setStatusMessage(`Imported "${themeToSave.label}" (${themeToSave.colorScheme}).`);
  };

  const handleSaveCurrentAsCustom = () => {
    const label = saveThemeName.trim() || `${activeTheme.label} Custom`;
    const id = createUniqueThemeId(slugifyThemeId(label), allThemes);
    const customTheme: ScrollmarkTheme = {
      ...activeTheme,
      id,
      label,
      family: `custom-${id}`,
      group: 'user',
      ...(prefs.customCss.trim() ? { css: prefs.customCss.trim() } : {}),
    };
    saveCustomTheme(customTheme);
    selectTheme(customTheme);
    updateAppearancePreferences({ colorOverrides: {}, customCss: '' });
    setSaveThemeName('');
    setStatusMessage(`Saved custom theme "${customTheme.label}".`);
  };

  const handleDuplicateTheme = (source: ScrollmarkTheme) => {
    const label = `${source.label} Copy`;
    const id = createUniqueThemeId(slugifyThemeId(label), allThemes);
    const customTheme: ScrollmarkTheme = {
      ...source,
      id,
      label,
      family: `custom-${id}`,
      group: 'user',
    };
    saveCustomTheme(customTheme);
    selectTheme(customTheme);
    setStatusMessage(`Created custom theme "${customTheme.label}".`);
  };

  return (
    <div class="sm-appearance-studio">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        class="sm-appearance-file-input"
        aria-label="Import theme file"
        onChange={async (event) => {
          const file = (event.target as HTMLInputElement).files?.[0];
          if (!file) return;
          const text = await file.text();
          handleImportJson(text, file.name.replace(/\.json$/i, ''));
          (event.target as HTMLInputElement).value = '';
        }}
      />

      <SettingsSection
        title="Color scheme"
        description="Choose how Scrollmark follows your system and X.com appearance."
        flush
      >
        <div class="sm-appearance-scheme-grid">
          {(['system', 'light', 'dark'] as const).map((mode) => (
            <SchemePreviewCard
              key={mode}
              mode={mode}
              selected={prefs.mode === mode}
              lightTheme={lightTheme}
              darkTheme={darkTheme}
              pageScheme={pageScheme}
              onSelect={(nextMode) => updateAppearancePreferences({ mode: nextMode })}
            />
          ))}
        </div>
      </SettingsSection>

      <SettingsSection
        title="Themes"
        description="Choose a built-in palette or save a variation of your own."
        actions={
          <>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setSaveThemeName((name) => name || `${activeTheme.label} Custom`);
                setShowAdvanced(true);
              }}
            >
              <IconPalette size={14} />
              Create theme
            </Button>
            <Button size="xs" variant="outline" onClick={() => fileInputRef.current?.click()}>
              <IconUpload size={14} />
              Import theme
            </Button>
          </>
        }
        flush
      >
        <div class="sm-appearance-theme-groups">
          {themeGroups.map((group) => (
            <section key={group.id} class="sm-appearance-theme-group">
              <h4 class="sm-appearance-theme-group-title">{group.label}</h4>
              <div class="sm-appearance-theme-grid">
                {group.choices.map((choice) => (
                  <ThemeCard
                    key={
                      choice.kind === 'family'
                        ? `${choice.light.id}+${choice.dark.id}`
                        : choice.theme.id
                    }
                    choice={choice}
                    lightThemeId={prefs.lightThemeId}
                    darkThemeId={prefs.darkThemeId}
                    displayedThemeId={activeTheme.id}
                    onSelect={selectTheme}
                    onSelectFamily={selectThemeFamily}
                    onDuplicate={handleDuplicateTheme}
                    onDelete={(theme) => {
                      deleteCustomTheme(theme.id);
                      setStatusMessage(`Deleted custom theme "${theme.label}".`);
                    }}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection
        title="Typography"
        description="Tune the interface and reading text to your preference."
      >
        <SettingsRow
          title="Interface font"
          description="Used by buttons, labels, and settings."
          control={
            <FontPreferenceControl
              label="Interface font"
              value={prefs.fontUi}
              presets={UI_FONT_PRESETS}
              placeholder="Custom interface stack"
              onChange={(fontUi) => updateAppearancePreferences({ fontUi })}
            />
          }
        />
        <SettingsRow
          title="Heading font"
          description="An optional separate face for section and card titles."
          control={
            <FontPreferenceControl
              label="Heading font"
              value={prefs.fontHeading}
              presets={UI_FONT_PRESETS}
              placeholder="Custom heading stack"
              onChange={(fontHeading) => updateAppearancePreferences({ fontHeading })}
            />
          }
        />
        <SettingsRow
          title="Reading font"
          description="Used for saved posts and long-form text."
          control={
            <FontPreferenceControl
              label="Reading font"
              value={prefs.fontTweet ?? ''}
              presets={TWEET_FONT_PRESETS}
              placeholder="Custom reading stack"
              onChange={(fontTweet) => updateAppearancePreferences({ fontTweet })}
            />
          }
        />
        <SettingsRow
          title="Monospace / data font"
          description="Used for identifiers, metadata, and code-like values."
          control={
            <FontPreferenceControl
              label="Monospace / data font"
              value={prefs.fontMono}
              presets={MONO_FONT_PRESETS}
              placeholder="Custom monospace stack"
              onChange={(fontMono) => updateAppearancePreferences({ fontMono })}
            />
          }
        />
        <SettingsRow
          title="Interface size"
          description="Adjust the size of interface text."
          control={
            <div class="sm-appearance-range-control">
              <Slider
                value={prefs.fontSizeUi}
                min={11}
                max={17}
                format={(value) => `${value}px`}
                label={<span class="sr-only">Interface size</span>}
                onInput={(fontSizeUi) => updateAppearancePreferences({ fontSizeUi })}
              />
            </div>
          }
        />
        <SettingsRow
          title="Monospace size"
          description="Adjust metadata and code-like text."
          control={
            <div class="sm-appearance-range-control">
              <Slider
                value={prefs.fontSizeMono}
                min={10}
                max={15}
                format={(value) => `${value}px`}
                label={<span class="sr-only">Monospace size</span>}
                onInput={(fontSizeMono) => updateAppearancePreferences({ fontSizeMono })}
              />
            </div>
          }
        />
        <SettingsRow
          title="Subpixel font smoothing"
          description="Use lighter grayscale antialiasing on high-density displays."
          control={
            <Switch
              checked={prefs.fontSmoothing}
              ariaLabel="Subpixel font smoothing"
              onChange={(fontSmoothing) => updateAppearancePreferences({ fontSmoothing })}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Layout" description="Adjust spacing, shape, and visual comfort.">
        <SettingsRow
          title="Density"
          description="Choose how tightly controls and content are spaced."
          control={
            <SegmentedControl<ThemeDensity>
              ariaLabel="UI density"
              value={prefs.density}
              onChange={(density) => updateAppearancePreferences({ density })}
              options={[
                { value: 'compact', label: 'Compact' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'comfortable', label: 'Comfortable' },
              ]}
            />
          }
        />
        <SettingsRow
          title="Corner radius"
          description="Use the selected theme's corners or choose a fixed radius."
          control={
            <SegmentedControl
              ariaLabel="Corner radius override"
              value={radiusValue}
              onChange={(value) =>
                updateAppearancePreferences({
                  radiusOverride: value === 'theme' ? null : Number(value),
                })
              }
              options={RADIUS_OPTIONS}
            />
          }
        />
        <SettingsRow
          title="Text and border contrast"
          description="Boost text and border contrast without changing the palette."
          control={
            <div class="sm-appearance-range-control">
              <Slider
                value={prefs.contrastBoost}
                min={0}
                max={25}
                step={5}
                format={(value) => `+${value}%`}
                label={<span class="sr-only">Text and border contrast</span>}
                onInput={(contrastBoost) => updateAppearancePreferences({ contrastBoost })}
              />
            </div>
          }
        />
        <SettingsRow
          title="Reduced motion"
          description="Reduce panel transitions and interactive motion."
          control={
            <Switch
              checked={prefs.reducedMotion}
              ariaLabel="Reduced motion"
              onChange={(reducedMotion) => updateAppearancePreferences({ reducedMotion })}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Advanced"
        description="Customize palette tokens, CSS, and theme files."
      >
        <SettingsRow
          title="Theme studio"
          description="Edit color tokens, save a custom theme, or import and export JSON."
          control={
            <Button
              size="xs"
              variant="outline"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((open) => !open)}
            >
              <IconAdjustments size={14} />
              {showAdvanced ? 'Hide' : 'Open'}
              {overrideCount > 0 ? ` · ${overrideCount} overrides` : ''}
            </Button>
          }
        >
          {showAdvanced ? (
            <div class="sm-appearance-advanced">
              <SettingsRow
                title="Color token overrides"
                description="Override individual colors for the active theme."
                control={
                  overrideCount > 0 ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => updateAppearancePreferences({ colorOverrides: {} })}
                    >
                      Clear overrides
                    </Button>
                  ) : null
                }
              >
                <div class="sm-appearance-token-grid">
                  {EDITABLE_COLOR_TOKEN_KEYS.map((key) => {
                    const value = prefs.colorOverrides[key] ?? activeTheme.colors[key];
                    const pickerHex = /^#[0-9a-f]{6}$/i.test(value) ? value : '#000000';
                    return (
                      <label key={key} class="sm-appearance-token-control">
                        <input
                          type="color"
                          value={pickerHex}
                          aria-label={`${COLOR_LABELS[key]} color`}
                          onInput={(event) => {
                            const next = (event.target as HTMLInputElement).value;
                            updateAppearancePreferences({
                              colorOverrides: { ...prefs.colorOverrides, [key]: next },
                            });
                          }}
                        />
                        <span>{COLOR_LABELS[key]}</span>
                      </label>
                    );
                  })}
                </div>
              </SettingsRow>

              <SettingsRow
                title="Scoped custom CSS"
                description="Rules are scoped to the Scrollmark panel."
                control={
                  prefs.customCss ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => updateAppearancePreferences({ customCss: '' })}
                    >
                      Clear CSS
                    </Button>
                  ) : null
                }
              >
                <div class="sm-appearance-css-editor">
                  <textarea
                    rows={5}
                    spellcheck={false}
                    class="sm-textarea w-full font-mono text-mono-xs"
                    placeholder=".sm-tweet-card { border-radius: 12px; }"
                    value={prefs.customCss}
                    onInput={(event) =>
                      updateAppearancePreferences({
                        customCss: (event.target as HTMLTextAreaElement).value,
                      })
                    }
                  />
                  {cssError ? <div class="sm-appearance-css-error">{cssError}</div> : null}
                </div>
              </SettingsRow>

              <SettingsRow
                title="Save current theme"
                description="Create a custom copy of the active palette and settings."
              >
                <div class="sm-appearance-save-controls">
                  <input
                    type="text"
                    class="sm-input sm-input-sm"
                    aria-label="Custom theme name"
                    placeholder="Name your theme"
                    value={saveThemeName}
                    onInput={(event) => setSaveThemeName((event.target as HTMLInputElement).value)}
                  />
                  <Button size="sm" variant="primary" onClick={handleSaveCurrentAsCustom}>
                    Save theme
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      downloadJsonFile(
                        `${activeTheme.id}.scrollmark-theme.json`,
                        serializeScrollmarkThemeFile(activeTheme),
                      );
                      setStatusMessage(`Exported ${activeTheme.id}.scrollmark-theme.json`);
                    }}
                  >
                    <IconDownload size={14} />
                    Export JSON
                  </Button>
                </div>
              </SettingsRow>

              <SettingsRow
                title="Import theme JSON"
                description="Paste Scrollmark, Aperture, KM Code, or VS Code theme JSON."
                control={
                  <Button size="xs" variant="outline" onClick={() => fileInputRef.current?.click()}>
                    <IconUpload size={13} />
                    Load file
                  </Button>
                }
              >
                <div class="sm-appearance-import-controls">
                  <textarea
                    rows={3}
                    spellcheck={false}
                    class="sm-textarea w-full font-mono text-mono-xs"
                    aria-label="Theme JSON"
                    placeholder="Paste theme JSON here…"
                    value={importText}
                    onInput={(event) => setImportText((event.target as HTMLTextAreaElement).value)}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!importText.trim()}
                    onClick={() => handleImportJson(importText)}
                  >
                    Import
                  </Button>
                </div>
              </SettingsRow>
            </div>
          ) : null}
        </SettingsRow>
        <SettingsRow
          title="Reset appearance"
          description="Restore theme, typography, layout, and custom overrides to defaults."
          control={
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                resetAppearancePreferences();
                setStatusMessage('Appearance reset to defaults.');
              }}
            >
              <IconRefresh size={14} />
              Reset all
            </Button>
          }
        />
      </SettingsSection>

      {statusMessage ? (
        <div class="sm-appearance-status" role="status" aria-live="polite">
          {statusMessage}
        </div>
      ) : null}
    </div>
  );
}
