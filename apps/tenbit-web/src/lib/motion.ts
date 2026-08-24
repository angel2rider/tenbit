import type { Variants } from 'framer-motion';

/**
 * The single cinematic easing used across the app — matches the
 * cubic-bezier(0.16, 1, 0.3, 1) of the theme-toggle crossfade so every
 * transition shares the same luxurious, slow-out feel.
 */
export const CINEMATIC_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];
export const SPRING_SMOOTH = { type: 'spring', damping: 28, stiffness: 350 };
export const SPRING_BOUNCE = { type: 'spring', damping: 20, stiffness: 300 };

/**
 * Full page enter/exit: a soft rise + settle with a hint of scale.
 */
export const pageVariants: Variants = {
  initial: { opacity: 0, y: 16, scale: 0.99 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.5, ease: CINEMATIC_EASE },
  },
  exit: {
    opacity: 0,
    y: -8,
    scale: 0.995,
    transition: { duration: 0.25, ease: CINEMATIC_EASE },
  },
};

/**
 * Opacity-only page enter/exit — safe around position:fixed children.
 */
export const fadePageVariants: Variants = {
  initial: { opacity: 0 },
  animate: {
    opacity: 1,
    transition: { duration: 0.45, ease: CINEMATIC_EASE },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.25, ease: CINEMATIC_EASE },
  },
};

/** Standard rise-into-place reveal for individual blocks. */
export const fadeUp: Variants = {
  initial: { opacity: 0, y: 20 },
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.55, ease: CINEMATIC_EASE },
  },
};

/** Scale and fade-in for dialogs and modals. */
export const modalVariants: Variants = {
  initial: { opacity: 0, scale: 0.95, y: 12 },
  animate: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { type: 'spring', damping: 26, stiffness: 320 },
  },
  exit: {
    opacity: 0,
    scale: 0.97,
    y: 8,
    transition: { duration: 0.2, ease: CINEMATIC_EASE },
  },
};

/** Parent variant that staggers children (use with variants={fadeUp} on children). */
export const staggerContainer = (staggerChildren = 0.04, delayChildren = 0.05): Variants => ({
  animate: {
    transition: { staggerChildren, delayChildren },
  },
});

