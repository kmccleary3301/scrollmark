import { ComponentChildren, Fragment, JSX } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconArrowUpRight, IconSearch, IconSelector, IconX } from '@tabler/icons-preact';

import { Media } from '@/types';
import { formatTwitterImage, handleTwitterImageError } from '@/utils/api';
import { cx, formatVideoDuration } from '@/utils/common';

import { ErrorBoundary } from './error-boundary';

// #region ExtensionPanel

type ExtensionPanelProps = {
  title: string;
  /** Full status sentence ("Captured: 120"); kept in the DOM for search and shown as tooltip. */
  description: string;
  /** Shown right-aligned and locale-formatted; omit for rows without a count. */
  count?: number;
  active?: boolean;
  onClick?: () => void;
  children?: JSX.Element | JSX.Element[];
  indicatorColor?: string;
};

/**
 * One module row in the control panel, styled like a KM Code sidebar item: status dot, name,
 * a quiet right-aligned count, and the explorer's open button at the far right. The whole row
 * is clickable (pointer convenience); the button is the single focusable control, so keyboard
 * activation bubbles to the same handler. `.module-panel` and its one <button> are E2E hooks.
 */
export function ExtensionPanel({
  title,
  description,
  count,
  children,
  onClick,
  active,
  indicatorColor = 'bg-sm-accent',
}: ExtensionPanelProps) {
  // Each rise in the count restarts the dot's radar ping by remounting it under a new key.
  // Counts start at 0 until the first database read lands, so the first change away from a
  // mounted 0 is that read, not a capture.
  const previousCountRef = useRef(count);
  const awaitingFirstReadRef = useRef(count === 0);
  const [pingKey, setPingKey] = useState(0);
  useEffect(() => {
    const previous = previousCountRef.current;
    if (count === previous) return;
    previousCountRef.current = count;
    if (awaitingFirstReadRef.current) {
      awaitingFirstReadRef.current = false;
      return;
    }
    if (count !== undefined && previous !== undefined && count > previous) {
      setPingKey((key) => key + 1);
    }
  }, [count]);

  return (
    <section class="module-panel">
      <div
        class="sm-nav-item"
        data-active={active ? 'true' : undefined}
        onClick={onClick}
        title={description}
      >
        <span
          class={cx('sm-nav-dot', active ? indicatorColor : 'sm-nav-dot-idle')}
          aria-hidden="true"
        >
          {pingKey ? (
            <Fragment key={pingKey}>
              <span class="sm-nav-ping" />
              <span class="sm-nav-ping sm-nav-ping-late" />
            </Fragment>
          ) : null}
        </span>
        <span class="sm-nav-title">{title}</span>
        <span class="sr-only">{description}</span>
        {count === undefined ? null : (
          <span class="sm-nav-count" aria-hidden="true">
            {count.toLocaleString()}
          </span>
        )}
        <button type="button" class="sm-nav-open" title={`Open ${title}`} aria-label={title}>
          <IconArrowUpRight size={14} stroke={2} />
        </button>
      </div>
      {children}
    </section>
  );
}

// #region Modal

type ModalProps = {
  show?: boolean;
  onClose?: () => void;
  children?: ComponentChildren;
  title?: ComponentChildren;
  /** Extra controls rendered in the header, left of the close button. */
  actions?: ComponentChildren;
  /** Sticky footer action bar. */
  footer?: ComponentChildren;
  /** Classes for the `.modal-box` (size constraints). */
  class?: string;
  /** Remove body padding and let children own scrolling (data viewers). */
  flush?: boolean;
  /** Render the content without the standard title bar; children provide any needed close control. */
  hideHeader?: boolean;
  fullscreen?: boolean;
};

/**
 * Modal dialog portaled into #twe-root so theme tokens apply uniformly.
 * `dialog.modal-open` and `.modal-box` are E2E hooks.
 */
export function Modal({
  show,
  onClose,
  title,
  actions,
  footer,
  children,
  class: className,
  flush,
  hideHeader,
  fullscreen,
}: ModalProps) {
  const [portalHost, setPortalHost] = useState<Element | null>(null);

  useEffect(() => {
    if (!show || typeof document === 'undefined') return;
    setPortalHost(document.getElementById('twe-root') ?? document.body);
  }, [show]);

  if (!show) {
    return <dialog class="modal" />;
  }

  const modal = (
    <dialog
      class="modal modal-open outline-none"
      open
      tabIndex={-1}
      data-fullscreen={fullscreen ? 'true' : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && onClose) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div class={cx('modal-box', className)}>
        {!hideHeader ? (
          <header class="sm-modal-header">
            <h2 class="sm-modal-title">{title}</h2>
            {actions ? <div class="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              title="Close"
              class="sm-btn sm-btn-ghost sm-btn-icon-sm shrink-0"
            >
              <IconX size={17} stroke={1.75} />
            </button>
          </header>
        ) : null}
        <div class="sm-modal-body" data-flush={flush || fullscreen ? 'true' : undefined}>
          <ErrorBoundary>{children}</ErrorBoundary>
        </div>
        {footer ? <footer class="sm-modal-footer">{footer}</footer> : null}
      </div>
      <div class="modal-backdrop" onClick={onClose} />
    </dialog>
  );

  return portalHost ? createPortal(modal, portalHost) : modal;
}

// #region MultiSelect

type MultiSelectProps<T> = {
  class?: string;
  options: { label: string; value: T }[];
  selected: T[];
  onChange: (value: T[]) => void;
  placeholder?: string;
  selectedSummary?: (count: number) => string;
  /** Command-style search field above the list (shadcn Combobox). Default: on. */
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
};

/** Rendering cap so a huge folder list never builds thousands of rows; search narrows it. */
const MULTI_SELECT_RENDER_LIMIT = 250;
let multiSelectIdSeed = 0;

/**
 * Multi-select combobox modelled on shadcn's Combobox (Popover + Command): a trigger button,
 * then a search field, a keyboard-navigable list of checkbox items, and an empty state.
 * ArrowUp/ArrowDown/Home/End move the highlight, Enter toggles it, Escape closes.
 * `.dropdown` (root), its checkboxes and its `input[type="search"]` are E2E hooks.
 */
export function MultiSelect<T extends string>(props: MultiSelectProps<T>) {
  const { options, selected, onChange, searchable = true } = props;
  const [open, setOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [highlighted, setHighlighted] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const listId = useMemo(() => `sm-multiselect-${++multiSelectIdSeed}`, []);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedCount = options.reduce(
    (count, option) => count + (selectedSet.has(option.value) ? 1 : 0),
    0,
  );
  const filteredOptions = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    const matches = query
      ? options.filter(
          (option) =>
            option.label.toLowerCase().includes(query) ||
            String(option.value).toLowerCase().includes(query),
        )
      : options;
    return matches.slice(0, MULTI_SELECT_RENDER_LIMIT);
  }, [filterText, options]);
  const activeIndex = Math.min(highlighted, filteredOptions.length - 1);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setFilterText('');
    setHighlighted(0);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  const toggle = (value: T) => {
    onChange(
      selectedSet.has(value)
        ? selected.filter((item) => item !== value)
        : [...new Set([...selected, value])],
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) {
      // Closed trigger: arrows open the list (Enter/Space fall through to the button click).
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    const last = filteredOptions.length - 1;
    switch (event.key) {
      case 'ArrowDown':
        setHighlighted(activeIndex >= last ? 0 : activeIndex + 1);
        break;
      case 'ArrowUp':
        setHighlighted(activeIndex <= 0 ? last : activeIndex - 1);
        break;
      case 'Home':
        setHighlighted(0);
        break;
      case 'End':
        setHighlighted(last);
        break;
      case 'Enter': {
        const option = filteredOptions[activeIndex];
        if (option) toggle(option.value);
        break;
      }
      case 'Escape':
        event.stopPropagation();
        close(true);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div ref={rootRef} class={cx('dropdown relative', props.class)} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => (open ? close(false) : setOpen(true))}
        class={cx(
          'sm-input flex w-full cursor-pointer items-center justify-between gap-2 text-left',
          open && 'border-sm-border-strong',
        )}
      >
        {selectedCount ? (
          <span class="min-w-0 truncate font-medium text-sm-fg">
            {props.selectedSummary
              ? props.selectedSummary(selectedCount)
              : `${selectedCount} selected`}
          </span>
        ) : (
          <span class="min-w-0 truncate text-sm-fg-faint">{props.placeholder || 'Select...'}</span>
        )}
        <span class="flex shrink-0 items-center gap-1.5">
          {selectedCount ? (
            <span class="sm-badge" data-tone="accent">
              {selectedCount}
            </span>
          ) : null}
          <IconSelector size={14} class="text-sm-fg-muted" />
        </span>
      </button>
      {open ? (
        <div class="sm-popover sm-command absolute left-0 top-full mt-1 w-full min-w-[260px] max-w-[min(420px,90vw)]">
          {searchable ? (
            <div class="sm-command-input">
              <IconSearch size={14} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                role="searchbox"
                aria-controls={listId}
                aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
                autoComplete="off"
                spellcheck={false}
                value={filterText}
                placeholder={props.searchPlaceholder || 'Search…'}
                onInput={(event) => {
                  setFilterText((event.target as HTMLInputElement).value);
                  setHighlighted(0);
                }}
              />
            </div>
          ) : null}
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-multiselectable="true"
            class="sm-command-list"
          >
            {filteredOptions.map((option, index) => (
              <li
                key={option.value}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={selectedSet.has(option.value)}
                data-index={index}
              >
                <label
                  class="sm-command-item"
                  data-highlighted={index === activeIndex ? 'true' : undefined}
                  onPointerMove={() => {
                    if (index !== activeIndex) setHighlighted(index);
                  }}
                >
                  <input
                    type="checkbox"
                    tabIndex={-1}
                    class="sm-checkbox sm-checkbox-sm"
                    value={option.value}
                    checked={selectedSet.has(option.value)}
                    onChange={() => toggle(option.value)}
                  />
                  <span class="min-w-0 flex-1 truncate">{option.label}</span>
                </label>
              </li>
            ))}
          </ul>
          {filteredOptions.length === 0 ? (
            <p class="sm-command-empty">{props.emptyText || 'No results found.'}</p>
          ) : null}
          {selectedCount ? (
            <div class="sm-command-footer">
              <span>{selectedCount} selected</span>
              <button
                type="button"
                class="sm-btn sm-btn-ghost sm-btn-xs"
                onClick={() => onChange([])}
              >
                Clear
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// #region Columns

type MediaDisplayColumnProps = {
  data: Media[];
  onClick: (media: Media, index: number, total: number) => void;
};

export function MediaDisplayColumn({ data, onClick }: MediaDisplayColumnProps) {
  return (
    <div class="flex max-w-full flex-row flex-wrap items-start gap-1.5">
      {data.map((media, index) => (
        <button
          type="button"
          key={media.media_key ?? media.id_str}
          class="relative block h-12 w-12 flex-shrink-0 cursor-pointer overflow-hidden rounded-sm-control border border-sm-border bg-sm-inset p-0 transition-[border-color,transform] duration-150 hover:border-sm-border-strong active:scale-[0.97]"
          onClick={() => onClick(media, index, data.length)}
          aria-label={
            media.ext_alt_text ||
            `Open ${media.type === 'photo' ? 'image' : media.type === 'animated_gif' ? 'GIF' : 'video'}`
          }
          title={media.ext_alt_text || undefined}
        >
          <img
            class="h-full w-full object-cover"
            src={formatTwitterImage(media.media_url_https, 'thumb')}
            alt={media.ext_alt_text || ''}
            loading="lazy"
            decoding="async"
            onError={(event) => {
              const img = event.currentTarget as HTMLImageElement;
              handleTwitterImageError(img, media.media_url_https, {
                onExhausted: () => {
                  img.style.opacity = '0';
                },
              });
            }}
          />
          {media.type !== 'photo' || media.ext_alt_text ? (
            <span class="absolute bottom-0.5 left-0.5 rounded-[3px] bg-black/75 px-1 font-sm-mono text-[9.5px] leading-[14px] text-white">
              {media.type === 'video'
                ? formatVideoDuration(media.video_info?.duration_millis)
                : media.type === 'animated_gif'
                  ? 'GIF'
                  : 'ALT'}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
