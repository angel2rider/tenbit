import React from 'react';
import { Link } from 'react-router-dom';

export interface GoldButtonProps {
  as?: 'button' | 'link' | 'a';
  to?: string;
  href?: string;
  size?: 'sm' | 'md' | 'lg';
  onClick?: (e: React.MouseEvent<any>) => void;
  onMouseMove?: (e: React.MouseEvent<any>) => void;
  onMouseEnter?: (e: React.MouseEvent<any>) => void;
  onMouseLeave?: (e: React.MouseEvent<any>) => void;
  className?: string;
  innerClassName?: string;
  children: React.ReactNode;
  disabled?: boolean;
  type?: 'button' | 'submit' | 'reset';
  title?: string;
  style?: React.CSSProperties;
}

const defaultPaddingBySize: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'px-3.5 py-1.5 text-xs',
  md: 'px-6 sm:px-8 py-3.5 sm:py-4 text-xs sm:text-sm',
  lg: 'px-8 sm:px-10 py-4 sm:py-4.5 text-sm sm:text-base',
};

/**
 * Premium Luxury Action Button:
 * - Rounded Metallic Rim: 24K polished real gold with specular glint tracking cursor
 * - Glassy Black Inner Face: Deep piano-black obsidian glass with optical sheen
 * - Reactive Specular Reflection: Both rim and glass face react dynamically to mouse position
 */
export function GoldButton({
  as = 'button',
  to,
  href,
  size = 'md',
  onClick,
  onMouseMove,
  onMouseEnter,
  onMouseLeave,
  className = '',
  innerClassName = '',
  children,
  disabled = false,
  type = 'button',
  title,
  style,
}: GoldButtonProps) {
  const handleMouseMove = (e: React.MouseEvent<HTMLElement>) => {
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    el.style.setProperty('--mouse-x', `${x}px`);
    el.style.setProperty('--mouse-y', `${y}px`);
    el.style.setProperty('--mouse-opacity', '1');
    onMouseMove?.(e);
  };

  const handleMouseEnter = (e: React.MouseEvent<HTMLElement>) => {
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    el.style.setProperty('--mouse-x', `${x}px`);
    el.style.setProperty('--mouse-y', `${y}px`);
    el.style.setProperty('--mouse-opacity', '1');
    onMouseEnter?.(e);
  };

  const handleMouseLeave = (e: React.MouseEvent<HTMLElement>) => {
    e.currentTarget.style.setProperty('--mouse-opacity', '0');
    onMouseLeave?.(e);
  };

  const sharedProps = {
    className: `btn-gold-luxury group ${className}`,
    onMouseMove: handleMouseMove,
    onMouseEnter: handleMouseEnter,
    onMouseLeave: handleMouseLeave,
    title,
    style,
  };

  const paddingClass = innerClassName.includes('p-') || innerClassName.includes('px-') || innerClassName.includes('py-')
    ? ''
    : defaultPaddingBySize[size];

  const innerContent = (
    <span className={`luxury-inner ${paddingClass} ${innerClassName}`.trim()}>
      {children}
    </span>
  );

  if (as === 'link' && to) {
    return (
      <Link to={to} onClick={onClick} {...sharedProps}>
        {innerContent}
      </Link>
    );
  }

  if (as === 'a' && href) {
    return (
      <a href={href} onClick={onClick} {...sharedProps}>
        {innerContent}
      </a>
    );
  }

  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      {...sharedProps}
    >
      {innerContent}
    </button>
  );
}

export default GoldButton;
