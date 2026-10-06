import React from 'react';
import { Link } from 'react-router-dom';

export interface GoldButtonProps {
  as?: 'button' | 'link' | 'a';
  to?: string;
  href?: string;
  onClick?: (e: React.MouseEvent<any>) => void;
  onMouseMove?: (e: React.MouseEvent<any>) => void;
  onMouseEnter?: (e: React.MouseEvent<any>) => void;
  onMouseLeave?: (e: React.MouseEvent<any>) => void;
  className?: string;
  children: React.ReactNode;
  disabled?: boolean;
  type?: 'button' | 'submit' | 'reset';
  title?: string;
  style?: React.CSSProperties;
}

/**
 * Static 24K Real Metallic Gold Button with dynamic mouse-reactive specular reflection.
 *
 * The button body uses authentic physical 24K bullion gold (amber-bronze lowlights,
 * warm honey-gold midtones, zero cheap yellow). As the cursor moves over the button,
 * a specular spotlight and perimeter bevel glint react dynamically in real time
 * to cursor movement.
 */
export function GoldButton({
  as = 'button',
  to,
  href,
  onClick,
  onMouseMove,
  onMouseEnter,
  onMouseLeave,
  className = '',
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
    className: `btn-gold-interactive group ${className}`,
    onMouseMove: handleMouseMove,
    onMouseEnter: handleMouseEnter,
    onMouseLeave: handleMouseLeave,
    title,
    style,
  };

  const innerContent = (
    <>
      <span className="gold-specular-surface" aria-hidden="true" />
      <span className="gold-specular-border" aria-hidden="true" />
      {children}
    </>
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
