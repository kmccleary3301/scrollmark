/**
 * Scrollmark semantic color token. Theme values live in `--sm-*` CSS variables on `#twe-root`
 * (any CSS color syntax, including rgba). `color-mix` makes Tailwind opacity modifiers such as
 * `bg-sm-surface/95` work for every token without parallel RGB channel variables.
 */
const token = (name) =>
  `color-mix(in srgb, var(--sm-${name}) calc(<alpha-value> * 100%), transparent)`;

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        sm: {
          canvas: token('canvas'),
          surface: token('surface'),
          inset: token('inset'),
          raised: token('raised'),
          sunken: token('sunken'),
          border: token('border'),
          'border-strong': token('border-strong'),
          fg: token('text'),
          'fg-secondary': token('text-secondary'),
          'fg-muted': token('text-muted'),
          'fg-faint': token('text-faint'),
          'fg-inverse': token('text-inverse'),
          accent: token('accent'),
          'accent-soft': token('accent-soft'),
          focus: token('focus'),
          success: token('success'),
          'success-soft': token('success-soft'),
          warning: token('warning'),
          'warning-soft': token('warning-soft'),
          danger: token('danger'),
          'danger-soft': token('danger-soft'),
          info: token('info'),
          'info-soft': token('info-soft'),
          hover: token('hover'),
          'hover-strong': token('hover-strong'),
        },
      },
      fontSize: {
        'ui-3xs': 'var(--sm-text-3xs)',
        'ui-2xs': 'var(--sm-text-2xs)',
        'ui-xs': 'var(--sm-text-xs)',
        'ui-sm': 'var(--sm-text-sm)',
        'ui-base': 'var(--sm-text-base)',
        'ui-lg': 'var(--sm-text-lg)',
        'ui-xl': 'var(--sm-text-xl)',
        'ui-2xl': 'var(--sm-text-2xl)',
        'mono-2xs': 'var(--sm-mono-2xs)',
        'mono-xs': 'var(--sm-mono-xs)',
        'mono-sm': 'var(--sm-mono-sm)',
      },
      fontFamily: {
        // Preflight sets #twe-root's font from these after tokens.css; keep them on the theme fonts.
        sans: ['var(--sm-font-ui)'],
        mono: ['var(--sm-font-mono)'],
        'sm-ui': ['var(--sm-font-ui)'],
        'sm-heading': ['var(--sm-font-heading)'],
        'sm-mono': ['var(--sm-font-mono)'],
        'sm-tweet': ['var(--sm-font-tweet)'],
      },
      borderRadius: {
        'sm-panel': 'var(--sm-radius-panel)',
        'sm-control': 'var(--sm-radius-control)',
      },
      boxShadow: {
        'sm-panel': 'var(--sm-shadow-panel)',
        'sm-modal': 'var(--sm-shadow-modal)',
        'sm-focus': 'var(--sm-focus-ring)',
      },
      transitionTimingFunction: {
        'sm-out': 'cubic-bezier(0.23, 1, 0.32, 1)',
        'sm-drawer': 'cubic-bezier(0.32, 0.72, 0, 1)',
      },
    },
  },
  plugins: [],
};
