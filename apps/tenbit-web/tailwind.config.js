/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: {
          50: '#1a1815',
          100: '#14120f',
          200: '#100e0b',
          300: '#0d0b09',
          400: '#0a0806',
          500: '#080705',
          600: '#050403',
        },
        accent: {
          DEFAULT: '#d4af37', // Pure 24K Metallic Bullion Gold
          light: '#fff3b0',   // Specular Sheen Highlight
          dark: '#8c6414',    // Deep Molten Bronze Shadow
          muted: '#d4af3725',
        },
        gold: {
          DEFAULT: '#d4af37',
          light: '#fff3b0',
          mid: '#e6c86e',
          dark: '#8c6414',
          bronze: '#664606',
        },
        warm: {
          DEFAULT: '#f5f3ef',
          muted: '#f5f3ef80',
          subtle: '#f5f3ef40',
          faint: '#f5f3ef15',
        },
        // Foreground that follows the theme (white on obsidian, charcoal on
        // ivory). See --ink in index.css.
        ink: 'rgb(var(--ink) / <alpha-value>)',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'sans-serif'],
        serif: ['Playfair Display', 'Georgia', 'serif'],
        display: ['Playfair Display', 'Georgia', 'serif'],
        mono: ['SF Mono', 'Fira Code', 'Consolas', 'monospace'],
      },
      letterSpacing: {
        wide: '0.05em',
        wider: '0.1em',
        widest: '0.2em',
      },
      animation: {
        'fade-in': 'fadeIn 0.7s ease-out',
        'slide-up': 'slideUp 0.7s ease-out',
        'slide-down': 'slideDown 0.4s ease-out',
        'scale-in': 'scaleIn 0.5s ease-out',
        shimmer: 'shimmer 2.5s infinite',
        float: 'float 6s ease-in-out infinite',
        'slow-pulse': 'slowPulse 4s ease-in-out infinite',
        'gentle-glow': 'gentleGlow 3s ease-in-out infinite alternate',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(30px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideDown: {
          '0%': { opacity: '0', transform: 'translateY(-16px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        scaleIn: {
          '0%': { opacity: '0', transform: 'scale(0.95)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-200% 0' },
          '100%': { backgroundPosition: '200% 0' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-6px)' },
        },
        slowPulse: {
          '0%, 100%': { opacity: '0.4' },
          '50%': { opacity: '0.8' },
        },
        gentleGlow: {
          '0%': { boxShadow: '0 0 20px rgba(212, 175, 55, 0.08)' },
          '100%': { boxShadow: '0 0 40px rgba(212, 175, 55, 0.22)' },
        },
      },
      backgroundImage: {
        'gradient-radial': 'radial-gradient(var(--tw-gradient-stops))',
        'gradient-conic': 'conic-gradient(from 180deg at 50% 50%, var(--tw-gradient-stops))',
      },
      borderRadius: {
        '4xl': '2rem',
        '5xl': '2.5rem',
      },
    },
  },
  plugins: [],
};
