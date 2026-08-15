/**
 * Theme management.
 *
 * Tenbit uses a single gold-on-charcoal "archive" theme everywhere. The
 * palettes live in index.css — `:root` for dark, `[data-theme="light"]` to
 * override. resetTheme() clears any inline custom-property overrides so the
 * CSS cascade (including the light/dark toggle) always takes effect.
 */

const THEME_VARS = [
  '--theme-bg',
  '--theme-surface',
  '--theme-accent',
  '--theme-accent-light',
  '--theme-text',
] as const;

/**
 * Reset to the palette defined in CSS. Removes inline custom-property
 * overrides so `[data-theme="light"]` applies correctly when toggled.
 */
export function resetTheme(): void {
  const root = document.documentElement;
  for (const name of THEME_VARS) {
    root.style.removeProperty(name);
  }
}
