import { ComponentChildren, JSX } from 'preact';
import { cx } from '@/utils/common';

/*
 * Scrollmark UI primitives. Each one is a thin Preact wrapper over a `sm-*` class from
 * src/styles/{controls,surfaces}.css; markup that cannot use a component (e.g. a native <select>
 * an E2E harness drives) uses the same classes directly.
 */

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'warning';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'icon-xs' | 'icon-sm' | 'icon-md';
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

const BUTTON_VARIANT_CLASS = {
  primary: 'sm-btn-primary',
  secondary: 'sm-btn-secondary',
  outline: 'sm-btn-outline',
  ghost: 'sm-btn-ghost',
  danger: 'sm-btn-danger',
  warning: 'sm-btn-warning',
} as const satisfies Record<ButtonVariant, string>;

const BUTTON_SIZE_CLASS = {
  xs: 'sm-btn-xs',
  sm: 'sm-btn-sm',
  md: 'sm-btn-md',
  'icon-xs': 'sm-btn-icon-xs',
  'icon-sm': 'sm-btn-icon-sm',
  'icon-md': 'sm-btn-icon-md',
} as const satisfies Record<ButtonSize, string>;

export type ButtonProps = Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'size' | 'class'> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
  disabled?: boolean;
  type?: 'button' | 'submit' | 'reset';
  class?: string;
  children?: ComponentChildren;
};

export function Button({
  variant = 'secondary',
  size = 'sm',
  active = false,
  disabled = false,
  type = 'button',
  class: className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled}
      data-active={active ? 'true' : undefined}
      class={cx('sm-btn', BUTTON_VARIANT_CLASS[variant], BUTTON_SIZE_CLASS[size], className)}
      {...rest}
    >
      {children}
    </button>
  );
}

export function StatePill({
  tone = 'neutral',
  dot = false,
  class: className,
  children,
  title,
}: {
  tone?: Tone;
  dot?: boolean;
  class?: string;
  children?: ComponentChildren;
  title?: string;
}) {
  return (
    <span class={cx('sm-pill', className)} data-tone={tone} title={title}>
      {dot ? <span class="sm-dot" /> : null}
      {children}
    </span>
  );
}

export function Badge({
  tone = 'neutral',
  outline = false,
  class: className,
  children,
  title,
}: {
  tone?: Tone;
  outline?: boolean;
  class?: string;
  children?: ComponentChildren;
  title?: string;
}) {
  return (
    <span
      class={cx('sm-badge', outline && 'sm-badge-outline', className)}
      data-tone={tone}
      title={title}
    >
      {children}
    </span>
  );
}

export function Spinner({
  size = 'md',
  class: className,
  label = 'Loading',
}: {
  size?: 'xs' | 'sm' | 'md' | 'lg';
  class?: string;
  label?: string;
}) {
  return (
    <span
      role="status"
      aria-label={label}
      class={cx('sm-spinner', size !== 'md' && `sm-spinner-${size}`, className)}
    />
  );
}

export function SectionLabel({
  class: className,
  children,
}: {
  class?: string;
  children?: ComponentChildren;
}) {
  return <p class={cx('sm-section-label', className)}>{children}</p>;
}

export function SurfaceCard({
  class: className,
  inset = false,
  children,
}: {
  class?: string;
  inset?: boolean;
  children?: ComponentChildren;
}) {
  return <div class={cx(inset ? 'sm-inset' : 'sm-panel', className)}>{children}</div>;
}

/**
 * Settings group in the KM Code layout: a quiet heading (theme heading font) over one bordered
 * card whose children are `SettingsRow`s, separated by hairlines. `flush` drops the card for
 * content that brings its own cards (preview pickers, grids).
 */
export function SettingsSection({
  title,
  description,
  actions,
  flush = false,
  class: className,
  children,
}: {
  title?: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
  flush?: boolean;
  class?: string;
  children: ComponentChildren;
}) {
  return (
    <section class={cx('sm-settings-section', className)}>
      {title || actions ? (
        <header class="sm-settings-section-header">
          <div class="min-w-0">
            {title ? <h3 class="sm-settings-section-title">{title}</h3> : null}
            {description ? <p class="sm-settings-section-description">{description}</p> : null}
          </div>
          {actions ? <div class="sm-settings-section-actions">{actions}</div> : null}
        </header>
      ) : null}
      {flush ? children : <div class="sm-settings-card">{children}</div>}
    </section>
  );
}

/**
 * One settings row: title and description on the left, the control right-aligned. `children`
 * render full width under the row (lists, previews, editors).
 */
export function SettingsRow({
  title,
  description,
  control,
  class: className,
  children,
}: {
  title: ComponentChildren;
  description?: ComponentChildren;
  control?: ComponentChildren;
  class?: string;
  children?: ComponentChildren;
}) {
  return (
    <div class={cx('sm-settings-row', className)}>
      <div class="sm-settings-row-main">
        <div class="min-w-0 flex-1">
          <div class="sm-settings-row-title">{title}</div>
          {description ? <div class="sm-settings-row-description">{description}</div> : null}
        </div>
        {control ? <div class="sm-settings-row-control">{control}</div> : null}
      </div>
      {children ? <div class="sm-settings-row-body">{children}</div> : null}
    </div>
  );
}

export function Callout({
  tone = 'neutral',
  icon,
  class: className,
  children,
}: {
  tone?: Tone;
  icon?: ComponentChildren;
  class?: string;
  children?: ComponentChildren;
}) {
  return (
    <div class={cx('sm-callout', className)} data-tone={tone}>
      {icon ? <span class="mt-px shrink-0">{icon}</span> : null}
      <div class="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function Kbd({
  children,
  class: className,
}: {
  children: ComponentChildren;
  class?: string;
}) {
  return <kbd class={cx('sm-kbd', className)}>{children}</kbd>;
}

export function Field({
  label,
  hint,
  class: className,
  children,
}: {
  label: ComponentChildren;
  hint?: ComponentChildren;
  class?: string;
  children?: ComponentChildren;
}) {
  return (
    <label class={cx('sm-field', className)}>
      <span class="sm-label">{label}</span>
      {children}
      {hint ? <span class="sm-hint">{hint}</span> : null}
    </label>
  );
}

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: ComponentChildren;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  class: className,
  ariaLabel,
}: {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
  class?: string;
  ariaLabel?: string;
}) {
  return (
    <div class={cx('sm-segmented', className)} role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const isActive = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            class="sm-segmented-btn"
            data-active={isActive ? 'true' : undefined}
            aria-pressed={isActive}
            aria-label={opt.ariaLabel}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

type InputChangeProps = {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  class?: string;
  title?: string;
  ariaLabel?: string;
};

export function Checkbox({
  checked,
  indeterminate = false,
  onChange,
  disabled,
  size = 'md',
  class: className,
  title,
  ariaLabel,
}: InputChangeProps & { indeterminate?: boolean; size?: 'sm' | 'md' }) {
  return (
    <input
      type="checkbox"
      class={cx('sm-checkbox', size === 'sm' && 'sm-checkbox-sm', className)}
      checked={checked}
      indeterminate={indeterminate}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      onChange={(event) => onChange((event.target as HTMLInputElement).checked)}
    />
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  size = 'md',
  class: className,
  title,
  ariaLabel,
}: InputChangeProps & { size?: 'sm' | 'md' }) {
  return (
    <input
      type="checkbox"
      role="switch"
      class={cx('sm-switch', size === 'sm' && 'sm-switch-sm', className)}
      checked={checked}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      aria-checked={checked}
      onChange={(event) => onChange((event.target as HTMLInputElement).checked)}
    />
  );
}

export function SwitchRow({
  label,
  description,
  checked,
  onChange,
  disabled = false,
  class: className,
}: {
  label: ComponentChildren;
  description?: ComponentChildren;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  class?: string;
}) {
  return (
    <label
      class={cx(
        'flex items-center justify-between gap-4 py-2 select-none',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        className,
      )}
    >
      <span class="min-w-0 flex-1">
        <span class="block text-ui-sm font-medium leading-snug text-sm-fg">{label}</span>
        {description ? (
          <span class="mt-0.5 block text-ui-xs leading-snug text-sm-fg-muted">{description}</span>
        ) : null}
      </span>
      <Switch checked={checked} onChange={onChange} disabled={disabled} />
    </label>
  );
}

/** Range input with a filled track (`--sm-range-fill`) and an optional formatted value readout. */
export function Slider({
  value,
  min,
  max,
  step = 1,
  onInput,
  label,
  format = String,
  class: className,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onInput: (value: number) => void;
  label?: ComponentChildren;
  format?: (value: number) => string;
  class?: string;
}) {
  const fill = max > min ? ((value - min) / (max - min)) * 100 : 0;
  return (
    <label class={cx('sm-field', className)}>
      {label ? (
        <span class="flex items-center justify-between gap-3">
          <span class="sm-label">{label}</span>
          <span class="font-sm-mono text-mono-xs tabular-nums text-sm-fg-secondary">
            {format(value)}
          </span>
        </span>
      ) : null}
      <input
        type="range"
        class="sm-range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ '--sm-range-fill': `${fill}%` }}
        onInput={(event) => onInput(Number((event.target as HTMLInputElement).value))}
      />
    </label>
  );
}

export function TabBar<T extends string>({
  tabs,
  activeTab,
  onChange,
  class: className,
}: {
  tabs: readonly {
    readonly id: T;
    readonly label: ComponentChildren;
    readonly icon?: ComponentChildren;
  }[];
  activeTab: T;
  onChange: (id: T) => void;
  class?: string;
}) {
  return (
    <div role="tablist" class={cx('sm-tabs overflow-x-auto no-scrollbar', className)}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          role="tab"
          type="button"
          class="sm-tab"
          aria-selected={tab.id === activeTab}
          onClick={() => onChange(tab.id)}
        >
          {tab.icon}
          <span>{tab.label}</span>
        </button>
      ))}
    </div>
  );
}
