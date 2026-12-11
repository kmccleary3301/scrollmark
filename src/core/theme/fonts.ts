import logger from '@/utils/logger';

type FontFaceDefinition = {
  family: string;
  weight: string;
  asset: string;
};

// Eager: dynamic-import chunks would make vite-plugin-monkey emit a SystemJS bundle that x.com
// cannot run. The base64 strings stay inert until a theme references the family.
const fontAssets = import.meta.glob<string>('../../assets/fonts/**/*.woff2', {
  query: '?inline',
  import: 'default',
  eager: true,
});

const FONT_FACES: readonly FontFaceDefinition[] = [
  { family: 'Inter', weight: '100 900', asset: '../../assets/fonts/ofl/inter-latin.woff2' },
  {
    family: 'IBM Plex Sans',
    weight: '400',
    asset: '../../assets/fonts/ofl/ibm-plex-sans-latin-400-normal.woff2',
  },
  {
    family: 'IBM Plex Sans',
    weight: '500',
    asset: '../../assets/fonts/ofl/ibm-plex-sans-latin-500-normal.woff2',
  },
  {
    family: 'IBM Plex Sans',
    weight: '600',
    asset: '../../assets/fonts/ofl/ibm-plex-sans-latin-600-normal.woff2',
  },
  {
    family: 'IBM Plex Sans',
    weight: '700',
    asset: '../../assets/fonts/ofl/ibm-plex-sans-latin-700-normal.woff2',
  },
  {
    family: 'Geist Mono',
    weight: '100 900',
    asset: '../../assets/fonts/ofl/geist-mono-latin.woff2',
  },
  {
    family: 'Departure Mono',
    weight: '400',
    asset: '../../assets/fonts/ofl/departure-mono-latin.woff2',
  },
  {
    family: 'JetBrains Mono',
    weight: '400 800',
    asset: '../../assets/fonts/ofl/jetbrains-mono-latin.woff2',
  },
  {
    family: 'Anthropic Sans',
    weight: '300 800',
    asset: '../../assets/fonts/private/anthropic-sans-latin.woff2',
  },
  {
    family: 'Anthropic Serif',
    weight: '300 800',
    asset: '../../assets/fonts/private/anthropic-serif-latin.woff2',
  },
  {
    family: 'Anthropic Mono',
    weight: '300 800',
    asset: '../../assets/fonts/private/anthropic-mono-latin.woff2',
  },
  {
    family: 'Berkeley Mono TX02',
    weight: '400',
    asset: '../../assets/fonts/private/berkeley-mono-tx02-regular-latin.woff2',
  },
  {
    family: 'Berkeley Mono TX02',
    weight: '500',
    asset: '../../assets/fonts/private/berkeley-mono-tx02-medium-latin.woff2',
  },
  {
    family: 'Berkeley Mono TX02',
    weight: '700',
    asset: '../../assets/fonts/private/berkeley-mono-tx02-bold-latin.woff2',
  },
  {
    family: 'Tiempos Text',
    weight: '400',
    asset: '../../assets/fonts/private/tiempos-text-regular-latin.woff2',
  },
  {
    family: 'Tiempos Text',
    weight: '700',
    asset: '../../assets/fonts/private/tiempos-text-bold-latin.woff2',
  },
  {
    family: 'Tiempos Headline',
    weight: '500',
    asset: '../../assets/fonts/private/tiempos-headline-medium-latin.woff2',
  },
];

const loadedFaces = new Map<string, Promise<void>>();
const familyNames = /(?:^|,)\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/g;

function parseStackFamilies(stack: string): Set<string> {
  const families = new Set<string>();
  familyNames.lastIndex = 0;

  for (const match of stack.matchAll(familyNames)) {
    const family = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (family) families.add(family.toLowerCase());
  }

  return families;
}

function decodeFontData(dataUrl: string): ArrayBuffer {
  const separator = dataUrl.indexOf(',');
  if (separator < 0) throw new Error('Font asset is not a data URL');

  const binary = atob(dataUrl.slice(separator + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function loadFontFace(definition: FontFaceDefinition): Promise<void> {
  const existing = loadedFaces.get(definition.asset);
  if (existing) return existing;

  const dataUrl = fontAssets[definition.asset];
  if (!dataUrl) return Promise.resolve();

  const loading = (async () => {
    try {
      const face = new FontFace(definition.family, decodeFontData(dataUrl), {
        weight: definition.weight,
        style: 'normal',
        display: 'swap',
      });
      await face.load();
      document.fonts.add(face);
    } catch (error) {
      logger.warn(
        `[Theme Fonts] Failed to load ${definition.family} (${definition.weight})`,
        error,
      );
    }
  })();

  loadedFaces.set(definition.asset, loading);
  return loading;
}

export async function ensureFontsForStacks(stacks: readonly string[]): Promise<void> {
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') return;

  const requestedFamilies = new Set<string>();
  for (const stack of stacks) {
    for (const family of parseStackFamilies(stack)) requestedFamilies.add(family);
  }

  await Promise.all(
    FONT_FACES.filter((definition) =>
      requestedFamilies.has(definition.family.trim().toLowerCase()),
    ).map(loadFontFace),
  );
}
