const HIGHLIGHT_ATTRIBUTE = 'data-twe-highlight-v1';
const CSS_HIGHLIGHT_PREFIX = 'scrollmark-table-search-';
const DEFAULT_SKIP_SELECTOR =
  'mark,button,input,textarea,select,option,svg,code,pre,.btn,.checkbox,.label,.dropdown-content';

type CssHighlightRegistry = {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => boolean;
};

type CssHighlightConstructor = new (...ranges: Range[]) => unknown;

const cssHighlightNamesByRoot = new WeakMap<HTMLElement, string>();
let cssHighlightId = 0;

function unwrapHighlightMark(mark: HTMLElement) {
  const parent = mark.parentNode;
  if (!parent) return;
  while (mark.firstChild) {
    parent.insertBefore(mark.firstChild, mark);
  }
  parent.removeChild(mark);
  parent.normalize();
}

function getCssHighlightConstructor(): CssHighlightConstructor | null {
  const highlightCtor = (globalThis as { Highlight?: CssHighlightConstructor }).Highlight;
  return typeof highlightCtor === 'function' ? highlightCtor : null;
}

function getCssHighlightRegistry(): CssHighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: CssHighlightRegistry } }).CSS;
  const highlightCtor = getCssHighlightConstructor();
  if (!css?.highlights || !highlightCtor) return null;
  return css.highlights;
}

function ensureCssHighlightStyle(name: string) {
  if (typeof document === 'undefined') return;
  const id = `twe-css-highlight-style-${name}`;
  if (document.getElementById(id)) return;

  const style = document.createElement('style');
  style.id = id;
  style.textContent = `
::highlight(${name}) {
  background-color: rgba(250, 204, 21, 0.32);
  color: inherit;
}
`;
  document.head.appendChild(style);
}

function removeCssHighlightStyle(name: string) {
  if (typeof document === 'undefined') return;
  document.getElementById(`twe-css-highlight-style-${name}`)?.remove();
}

function getCssHighlightName(root: HTMLElement): string {
  const existing = cssHighlightNamesByRoot.get(root);
  if (existing) {
    ensureCssHighlightStyle(existing);
    return existing;
  }
  cssHighlightId += 1;
  const name = `${CSS_HIGHLIGHT_PREFIX}${cssHighlightId}`;
  cssHighlightNamesByRoot.set(root, name);
  ensureCssHighlightStyle(name);
  return name;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function clearTextHighlights(root: HTMLElement) {
  const cssHighlightName = cssHighlightNamesByRoot.get(root);
  const cssHighlights = getCssHighlightRegistry();
  if (cssHighlightName && cssHighlights) {
    cssHighlights.delete(cssHighlightName);
    removeCssHighlightStyle(cssHighlightName);
  }

  // Remove marks left by older builds. The active highlighter uses CSS Highlight
  // ranges instead of DOM mutation so Preact-owned text nodes stay stable.
  const highlighted = root.querySelectorAll(`mark[${HIGHLIGHT_ATTRIBUTE}="1"]`);
  highlighted.forEach((node) => {
    if (node instanceof HTMLElement) {
      unwrapHighlightMark(node);
    }
  });
}

export type ApplyTextHighlightsOptions = {
  extraSkipSelector?: string;
};

export function applyTextHighlights(
  root: HTMLElement,
  terms: readonly string[],
  options?: ApplyTextHighlightsOptions,
) {
  clearTextHighlights(root);
  if (!terms.length) return;

  const normalizedTerms = [...new Set(terms.map((term) => term.trim().toLowerCase()))]
    .filter((term) => term.length >= 2)
    .sort((a, b) => b.length - a.length)
    .slice(0, 24);
  if (!normalizedTerms.length) return;

  const cssHighlights = getCssHighlightRegistry();
  const HighlightCtor = getCssHighlightConstructor();
  if (!cssHighlights || !HighlightCtor) {
    return;
  }

  const skipSelector = options?.extraSkipSelector
    ? `${DEFAULT_SKIP_SELECTOR},${options.extraSkipSelector}`
    : DEFAULT_SKIP_SELECTOR;

  const pattern = new RegExp(
    `(${normalizedTerms.map((term) => escapeRegex(term)).join('|')})`,
    'ig',
  );

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node: Node) => {
      if (!node.nodeValue || !node.nodeValue.trim()) {
        return NodeFilter.FILTER_REJECT;
      }
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(skipSelector)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    textNodes.push(walker.currentNode as Text);
  }

  const ranges: Range[] = [];
  for (const node of textNodes) {
    const text = node.nodeValue || '';
    pattern.lastIndex = 0;
    if (!pattern.test(text)) continue;

    pattern.lastIndex = 0;
    text.replace(pattern, (match: string, _capture: string, index: number) => {
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + match.length);
      ranges.push(range);
      return match;
    });
  }

  if (!ranges.length) return;
  cssHighlights.set(getCssHighlightName(root), new HighlightCtor(...ranges));
}
