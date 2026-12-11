/**
 * Curated bidirectional technical & social-media abbreviation/synonym map.
 * Kept strictly conservative (true abbreviations/aliases only) and applied at
 * low weight (0.45x) in open-ended search so exact & stemmed matches always win.
 */

const SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['js', 'javascript'],
  ['ts', 'typescript'],
  ['py', 'python'],
  ['rs', 'rust'],
  ['k8s', 'kubernetes'],
  ['db', 'database', 'databases'],
  ['pg', 'postgres', 'postgresql'],
  ['sqlite', 'sqlite3'],
  ['macos', 'osx', 'mac'],
  ['perf', 'performance'],
  ['bench', 'benchmark', 'benchmarks'],
  ['cfg', 'config', 'configuration'],
  ['env', 'environment'],
  ['repo', 'repository', 'repositories'],
  ['auth', 'authentication'],
  ['regex', 'regexp'],
  ['wasm', 'webassembly'],
  ['ui', 'interface'],
  ['cli', 'terminal'],
  ['wm', 'yabai', 'aerospace'],
  ['kv', 'kvcache'],
  ['attn', 'attention'],
  ['quant', 'quantization', 'quantized'],
  ['spec', 'speculative'],
  ['llm', 'llms'],
  ['vlm', 'vlms'],
  ['rag', 'retrieval'],
  ['rl', 'rlhf'],
  ['hf', 'huggingface'],
  ['oai', 'openai'],
  ['pt', 'pytorch'],
  ['tf', 'tensorflow'],
  ['ext', 'extension'],
  ['bm', 'bookmark', 'bookmarks'],
  ['doc', 'docs', 'documentation'],
  ['img', 'image', 'images'],
  ['vid', 'video', 'videos'],
  ['css', 'stylesheet'],
  ['async', 'asynchronous'],
  ['sync', 'synchronous'],
  ['alloc', 'allocator', 'allocation'],
  ['mem', 'memory'],
  ['bw', 'bandwidth'],
  ['tok', 'token', 'tokens'],
  ['ctx', 'context'],
  ['comp', 'compaction'],
  ['inf', 'inference'],
  ['eval', 'evals', 'evaluation'],
  ['gen', 'generation'],
  ['arch', 'architecture'],
  ['impl', 'implementation'],
  ['lib', 'library'],
  ['pkg', 'package'],
  ['deps', 'dependencies'],
  ['os', 'operating'],
  ['gpu', 'gpus'],
  ['cpu', 'cpus'],
  ['tpu', 'tpus'],
];

const SYNONYM_LOOKUP = new Map<string, readonly string[]>();

for (let g = 0; g < SYNONYM_GROUPS.length; g += 1) {
  const group = SYNONYM_GROUPS[g]!;
  for (let i = 0; i < group.length; i += 1) {
    const term = group[i]!;
    const peers = group.filter((other) => other !== term);
    const existing = SYNONYM_LOOKUP.get(term);
    if (existing) {
      const merged = [...new Set([...existing, ...peers])];
      SYNONYM_LOOKUP.set(term, merged);
    } else {
      SYNONYM_LOOKUP.set(term, peers);
    }
  }
}

const EMPTY_SYNONYMS: readonly string[] = [];

export function getCuratedSynonyms(term: string): readonly string[] {
  if (!term || term.length < 2) return EMPTY_SYNONYMS;
  return SYNONYM_LOOKUP.get(term) || EMPTY_SYNONYMS;
}
