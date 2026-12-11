/**
 * Lightweight, zero-dependency English inflectional + conservative derivational
 * stemmer optimized for technical and social-media search corpora.
 *
 * Design principles:
 * - Fast ASCII-only path with early exits for short tokens, digits, underscores, and tech acronyms.
 * - Maps common English inflections & technical derivations to identical canonical stems
 *   (e.g. quantize/quantized/quantizing/quantization/quantizer -> quantiz,
 *   bookmark/bookmarks/bookmarked/bookmarking -> bookmark,
 *   scrape/scrapes/scraped/scraping/scraper -> scrap,
 *   compact/compacted/compacting/compaction -> compact).
 * - Never collapses distinct short technical acronyms/names (gpu, llm, cuda, ios, macos, redis, etc.).
 */

const STEM_PROTECTED_WORDS = new Set([
  'axios',
  'basis',
  'bias',
  'canvas',
  'chrome',
  'claude',
  'cuda',
  'cursor',
  'dbus',
  'deepseek',
  'docker',
  'drizzle',
  'focus',
  'gemini',
  'github',
  'haiku',
  'iphone',
  'karpathy',
  'less',
  'linux',
  'llama',
  'macos',
  'mistral',
  'news',
  'nextjs',
  'nvidia',
  'openai',
  'opus',
  'plus',
  'postgres',
  'prisma',
  'pytorch',
  'qwen',
  'react',
  'redis',
  'rust',
  'series',
  'solid',
  'sonnet',
  'sqlite',
  'status',
  'svelte',
  'swift',
  'tailwind',
  'this',
  'thus',
  'triton',
  'unix',
  'vite',
  'vllm',
  'vscode',
  'vuejs',
  'wasm',
]);

function isAsciiLowerAlphaOnly(word: string): boolean {
  for (let i = 0; i < word.length; i += 1) {
    const code = word.charCodeAt(i);
    if (code < 97 || code > 122) return false;
  }
  return true;
}

function isVowelCode(code: number): boolean {
  // a=97, e=101, i=105, o=111, u=117, y=121
  return (
    code === 97 || code === 101 || code === 105 || code === 111 || code === 117 || code === 121
  );
}

function containsVowel(word: string): boolean {
  for (let i = 0; i < word.length; i += 1) {
    if (isVowelCode(word.charCodeAt(i))) return true;
  }
  return false;
}

function collapseDoubledConsonant(word: string): string {
  const len = word.length;
  if (len < 4) return word;
  const last = word.charCodeAt(len - 1);
  const prev = word.charCodeAt(len - 2);
  if (last !== prev) return word;
  // Preserve -ss, -ll, -ff, -zz where base words commonly double (e.g. compress, scroll, diff, fuzz)
  // Collapse b(98), d(100), g(103), m(109), n(110), p(112), r(114), t(116)
  if (
    last === 98 ||
    last === 100 ||
    last === 103 ||
    last === 109 ||
    last === 110 ||
    last === 112 ||
    last === 114 ||
    last === 116
  ) {
    return word.slice(0, len - 1);
  }
  return word;
}

/**
 * Common single-syllable CVCe technical verbs mapped explicitly so their inflections
 * unify cleanly WITHOUT collapsing unrelated words (e.g. `scrape` stays distinct from `scraps`,
 * `code` from `cod`, `pipe` from `pip`, `note` from `not`, `site` from `sit`).
 */
const TECH_CVCE_STEM_MAP = new Map<string, string>([
  ['scrape', 'scrape'],
  ['scrapes', 'scrape'],
  ['scraped', 'scrape'],
  ['scraping', 'scrape'],
  ['scraper', 'scrape'],
  ['scrapers', 'scrape'],
  ['cache', 'cache'],
  ['caches', 'cache'],
  ['cached', 'cache'],
  ['caching', 'cache'],
  ['code', 'code'],
  ['codes', 'code'],
  ['coded', 'code'],
  ['coding', 'code'],
  ['coder', 'code'],
  ['coders', 'code'],
  ['parse', 'parse'],
  ['parses', 'parse'],
  ['parsed', 'parse'],
  ['parsing', 'parse'],
  ['parser', 'parse'],
  ['parsers', 'parse'],
  ['scale', 'scale'],
  ['scales', 'scale'],
  ['scaled', 'scale'],
  ['scaling', 'scale'],
  ['serve', 'serve'],
  ['serves', 'serve'],
  ['served', 'serve'],
  ['serving', 'serve'],
  ['server', 'serve'],
  ['servers', 'serve'],
  ['store', 'store'],
  ['stores', 'store'],
  ['stored', 'store'],
  ['storing', 'store'],
  ['merge', 'merge'],
  ['merges', 'merge'],
  ['merged', 'merge'],
  ['merging', 'merge'],
  ['route', 'route'],
  ['routes', 'route'],
  ['routed', 'route'],
  ['routing', 'route'],
  ['router', 'route'],
  ['routers', 'route'],
  ['write', 'write'],
  ['writes', 'write'],
  ['writing', 'write'],
  ['writer', 'write'],
  ['writers', 'write'],
  ['type', 'type'],
  ['types', 'type'],
  ['typed', 'type'],
  ['typing', 'type'],
  ['share', 'share'],
  ['shares', 'share'],
  ['shared', 'share'],
  ['sharing', 'share'],
  ['frame', 'frame'],
  ['frames', 'frame'],
  ['framed', 'frame'],
  ['framing', 'frame'],
  ['trace', 'trace'],
  ['traces', 'trace'],
  ['traced', 'trace'],
  ['tracing', 'trace'],
  ['tracer', 'trace'],
  ['tune', 'tune'],
  ['tunes', 'tune'],
  ['tuned', 'tune'],
  ['tuning', 'tune'],
  ['tuner', 'tune'],
  ['prune', 'prune'],
  ['prunes', 'prune'],
  ['pruned', 'prune'],
  ['pruning', 'prune'],
  ['clone', 'clone'],
  ['clones', 'clone'],
  ['cloned', 'clone'],
  ['cloning', 'clone'],
  ['shape', 'shape'],
  ['shapes', 'shape'],
  ['shaped', 'shape'],
  ['shaping', 'shape'],
]);

function stemMeasure(word: string): number {
  let m = 0;
  let inVowel = false;
  for (let i = 0; i < word.length; i += 1) {
    const v = isVowelCode(word.charCodeAt(i));
    if (v) {
      inVowel = true;
    } else if (inVowel) {
      m += 1;
      inVowel = false;
    }
  }
  return m;
}

export function stemToken(token: string): string {
  const len = token.length;
  if (len < 4) return token;
  if (!isAsciiLowerAlphaOnly(token)) return token;
  const explicit = TECH_CVCE_STEM_MAP.get(token);
  if (explicit !== undefined) return explicit;
  if (STEM_PROTECTED_WORDS.has(token)) return token;

  let w = token;

  // Step 1: Plurals & 3rd-person singular -s / -es / -ies
  if (w.endsWith('sses') && w.length >= 6) {
    w = w.slice(0, -2);
  } else if (w.endsWith('ies') && w.length >= 5) {
    w = `${w.slice(0, -3)}y`;
  } else if (
    w.length >= 5 &&
    (w.endsWith('ches') || w.endsWith('shes') || w.endsWith('xes') || w.endsWith('zes'))
  ) {
    w = w.slice(0, -2);
  } else if (w.endsWith('s') && w.length >= 4) {
    const prev = w.charCodeAt(w.length - 2);
    // Preserve -ss, -us, -is, -os (class, focus, analysis, macos, redis)
    if (prev !== 115 && prev !== 117 && prev !== 105 && prev !== 111) {
      w = w.slice(0, -1);
    }
  }

  if (STEM_PROTECTED_WORDS.has(w) || w.length < 4) {
    return w;
  }

  // Step 2: Common technical derivational suffixes (single pass, longest-first)
  if (w.endsWith('ization') && w.length >= 10) {
    const base = w.slice(0, -5); // -> ...iz
    if (base.length >= 4 && containsVowel(base)) return base;
  } else if (w.endsWith('isation') && w.length >= 10) {
    const base = `${w.slice(0, -7)}iz`;
    if (base.length >= 4 && containsVowel(base)) return base;
  } else if (w.endsWith('ilation') && w.length >= 10) {
    const base = w.slice(0, -5); // compilation -> compil
    if (base.length >= 4 && containsVowel(base)) return base;
  } else if (w.endsWith('ation') && w.length >= 8) {
    const base = w.slice(0, -3); // generation -> generat, allocation -> allocat
    if (base.length >= 4 && containsVowel(base)) return base;
  } else if ((w.endsWith('ction') || w.endsWith('ssion')) && w.length >= 7) {
    const base = w.slice(0, -3); // compaction -> compact, compression -> compress
    if (base.length >= 4 && containsVowel(base)) return base;
  } else if (w.endsWith('ment') && w.length >= 8) {
    const base = w.slice(0, -4);
    if (base.length >= 4 && containsVowel(base)) {
      w = base;
    }
  } else if (w.endsWith('ness') && w.length >= 7) {
    const base = w.slice(0, -4);
    if (base.length >= 3 && containsVowel(base)) {
      w = base;
    }
  } else if (w.endsWith('ally') && w.length >= 7) {
    const base = w.slice(0, -4);
    if (base.length >= 3 && containsVowel(base)) {
      w = base;
    }
  } else if (w.endsWith('ly') && w.length >= 6 && !w.endsWith('ely')) {
    const base = w.slice(0, -2);
    if (base.length >= 4 && containsVowel(base)) {
      w = base;
    }
  }

  // Step 3: Inflectional verb & agent suffixes (-ing, -ed, -ied, -izer, -er)
  if (w.endsWith('ing') && w.length >= 6) {
    const base = w.slice(0, -3);
    if (base.length >= 3 && containsVowel(base)) {
      w = collapseDoubledConsonant(base);
    }
  } else if (w.endsWith('ied') && w.length >= 5) {
    const base = `${w.slice(0, -3)}y`;
    if (base.length >= 3) {
      w = base;
    }
  } else if (w.endsWith('ed') && w.length >= 5) {
    const base = w.slice(0, -2);
    if (base.length >= 3 && containsVowel(base)) {
      w = collapseDoubledConsonant(base);
    }
  } else if (w.endsWith('izer') && w.length >= 7) {
    const base = w.slice(0, -2); // tokenizer -> tokeniz, optimizer -> optimiz
    if (base.length >= 4 && containsVowel(base)) {
      return base;
    }
  } else if (w.endsWith('iser') && w.length >= 7) {
    const base = `${w.slice(0, -4)}iz`;
    if (base.length >= 4 && containsVowel(base)) {
      return base;
    }
  } else if (w.endsWith('er') && w.length >= 6) {
    const base = w.slice(0, -2);
    if (base.length >= 4 && containsVowel(base)) {
      w = collapseDoubledConsonant(base);
    }
  }

  // Normalize British -ise -> -iz for verbs like optimise/tokenise (len >= 7)
  if (w.endsWith('ise') && w.length >= 7 && !w.endsWith('cise') && !w.endsWith('mise')) {
    w = `${w.slice(0, -3)}iz`;
    return w;
  }

  // Step 4: Silent trailing -e unification ONLY for multi-syllable stems (Porter measure m >= 2),
  // e.g. quantize -> quantiz, compile -> compil, manage -> manag, generate -> generat.
  // Single-syllable words (note, site, pipe, hope, rate, file) keep their -e so they never collide.
  if (w.length >= 5 && w.endsWith('e') && !STEM_PROTECTED_WORDS.has(w)) {
    const prev = w.charCodeAt(w.length - 2);
    if (!isVowelCode(prev)) {
      const base = w.slice(0, -1);
      if (base.length >= 4 && stemMeasure(base) >= 2) {
        w = base;
      }
    }
  }

  return w;
}
