import { useLayoutEffect } from 'react';
import { motion } from 'framer-motion';
import { Link } from 'react-router-dom';
import SpeedTestEngine from '../components/SpeedTestEngine';
import { pageVariants } from '../lib/motion';
import { resetTheme } from '../lib/theme-colors';

export default function SpeedTest() {
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
    resetTheme();
  }, []);

  return (
    <motion.div
      variants={pageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      className="min-h-screen pt-24 sm:pt-32 pb-20 px-4 sm:px-6 lg:px-8 max-w-5xl mx-auto text-[#f0ede8]"
    >
      {/* Breadcrumb back to Library */}
      <div className="mb-6">
        <Link
          to="/"
          className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-mono font-medium transition-all duration-300 hover:scale-105"
          style={{
            backgroundColor: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.08)',
            color: 'rgba(255,255,255,0.7)',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.color = '#d4af37';
            e.currentTarget.style.borderColor = 'rgba(212, 175, 55, 0.4)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = 'rgba(255,255,255,0.7)';
            e.currentTarget.style.borderColor = 'rgba(255,255,255,0.08)';
          }}
        >
          <span>←</span>
          <span>Back to Library</span>
        </Link>
      </div>

      <SpeedTestEngine isModal={false} />
    </motion.div>
  );
}
