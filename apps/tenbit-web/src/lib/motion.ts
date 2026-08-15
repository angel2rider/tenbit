import type { Variants } from 'framer-motion';

/**
 * The single cinematic easing used across the app — matches the
 * cubic-bezier(0.16, 1, 0.3, 1) of the theme-toggle crossfade so every
 * transition shares the same luxurious, slow-out feel.
 */
export const CINEMATIC_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

/**
 * Full page enter/exit: a soft rise + settle with a hint of scale.
 * Safe for pages without position:fixed descendants (transform creates a
 * containing block, so don't use this around fixed backgrounds).
 */
export const pageVariants: Variants = {
  initial: { opacity: 0, y: 20, scale: 0.985 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.85, ease: CINEMATIC_EASE },
  },
  exit: {
    opacity: 0,
    y: -14,
    scale: 0.99,
    transition: { duration: 0.4, ease: CINEMATIC_EASE },
  },
};

/**
 * Opacity-only page enter/exit — safe around position:fixed children
 * (e.g. the fixed trailer background on the movie detail page), because
 * opacity does not create a containing block the way transform/filter do.
 */
export const fadePageVariants: Variants = {
  initial: { opacity: 0 },
  animate: {
    opacity: 1,
    transition: { duration: 0.8, ease: CINEMATIC_EASE },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.35, ease: CINEMATIC_EASE },
  },
};

/** Standard rise-into-place reveal for individual blocks. */
export const fadeUp: Variants = {
  initial: { opacity: 0, y: 24 },
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.7, ease: CINEMATIC_EASE },
  },
};

/** Parent variant that staggers children (use with variants={fadeUp} on children). */
export const staggerContainer = (staggerChildren = 0.06, delayChildren = 0.1): Variants => ({
  animate: {
    transition: { staggerChildren, delayChildren },
  },
});
