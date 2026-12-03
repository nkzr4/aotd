import React, { useEffect, useState } from 'react';

interface ScoreRingProps {
  value: number;
  max: number;
  variant?: 'hero' | 'mini';
  animateKey?: string | number;
}

export const ScoreRing: React.FC<ScoreRingProps> = ({
  value,
  max,
  variant = max === 100 ? 'hero' : 'mini',
  animateKey = 0,
}) => {
  const isHero = variant === 'hero';
  const size = isHero ? 72 : 64;
  const cx = size / 2;
  const radius = isHero ? 29 : 26;
  const circumference = 2 * Math.PI * radius;
  const clamped = max > 0 ? Math.max(0, Math.min(max, value)) : 0;
  const targetOffset = max > 0 ? circumference * (1 - clamped / max) : circumference;

  const [displayNum, setDisplayNum] = useState<number>(Math.round(clamped));
  const [dashOffset, setDashOffset] = useState<number>(targetOffset);

  useEffect(() => {
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      setDisplayNum(Math.round(clamped));
      setDashOffset(targetOffset);
      return;
    }

    let raf = 0;
    const start = performance.now();
    const duration = 900;
    setDisplayNum(0);
    setDashOffset(circumference);

    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplayNum(Math.round(clamped * eased));
      setDashOffset(circumference + (targetOffset - circumference) * eased);
      if (t < 1) {
        raf = requestAnimationFrame(step);
      }
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [clamped, circumference, targetOffset, animateKey]);

  const wrapClass = isHero ? 'score-ring-wrap' : 'mini-ring-wrap';
  const svgClass = isHero ? 'score-ring' : 'mini-ring';
  const trackClass = isHero ? 'score-ring-track' : 'mini-ring-track';
  const progressClass = isHero ? 'score-ring-progress' : 'mini-ring-progress';
  const textClass = isHero ? 'score-ring-text' : 'mini-ring-text';
  const numClass = isHero ? 'score-num' : 'mini-num';
  const denomClass = isHero ? 'score-denom' : 'mini-denom';

  return (
    <div
      className={wrapClass}
      aria-label={isHero ? `Pontuação final ${value} de ${max}` : `${value} de ${max}`}
    >
      <svg className={svgClass} viewBox={`0 0 ${size} ${size}`} width={size} height={size}>
        <circle className={trackClass} cx={cx} cy={cx} r={radius} />
        <circle
          className={progressClass}
          cx={cx}
          cy={cx}
          r={radius}
          strokeDasharray={circumference.toFixed(2)}
          strokeDashoffset={dashOffset.toFixed(2)}
        />
      </svg>
      <div className={textClass}>
        <span className={numClass}>{displayNum}</span>
        <span className={denomClass}>/{max}</span>
      </div>
    </div>
  );
};
