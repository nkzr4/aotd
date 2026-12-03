import React, { useEffect, useRef } from 'react';

const TOPO_PATH_D =
  'M734.567 34.372c-28.692 61.724-23.266 100.422 16.275 116.094 ' +
  '59.313 23.508 200.347 32.911 259.299 83.906 58.95 50.994 238.697 ' +
  '11.572 269.438-75.95C1310.32 70.9 1365.669-64 1073.808-64c-194.576 ' +
  '0-307.654 32.79-339.24 98.372h-.001z';

const TOPO_LAYERS: Array<[string, number, number, number, number]> = [
  ['rgb(105, 16, 87)', -1800, 60, 2.8, 30.0],
  ['rgb(101, 32, 96)', -1650, 55, 2.65, 27.5],
  ['rgb(96, 47, 106)', -1500, 50, 2.5, 25.0],
  ['rgb(92, 63, 115)', -1350, 45, 2.35, 22.5],
  ['rgb(87, 79, 124)', -1200, 40, 2.2, 20.0],
  ['rgb(83, 94, 133)', -1050, 35, 2.05, 17.5],
  ['rgb(79, 110, 143)', -900, 30, 1.9, 15.0],
  ['rgb(74, 126, 152)', -750, 25, 1.75, 12.5],
  ['rgb(70, 141, 161)', -600, 20, 1.6, 10.0],
  ['rgb(65, 157, 170)', -450, 15, 1.45, 7.5],
  ['rgb(61, 173, 180)', -300, 10, 1.3, 5.0],
  ['rgb(56, 188, 189)', -150, 5, 1.15, 2.5],
];

export const TopographyBackdrop: React.FC<{ showReadProgress?: boolean }> = ({
  showReadProgress = true,
}) => {
  const progressRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showReadProgress) return;
    const updateProgress = () => {
      const el = progressRef.current;
      if (!el) return;
      const doc = document.documentElement;
      const maxScroll = Math.max(1, doc.scrollHeight - window.innerHeight);
      const ratio = doc.scrollHeight <= window.innerHeight ? 0 : Math.min(1, Math.max(0, window.scrollY / maxScroll));
      el.style.transform = `scaleX(${ratio.toFixed(4)})`;
    };
    updateProgress();
    window.addEventListener('scroll', updateProgress, { passive: true });
    window.addEventListener('resize', updateProgress);
    return () => {
      window.removeEventListener('scroll', updateProgress);
      window.removeEventListener('resize', updateProgress);
    };
  }, [showReadProgress]);

  return (
    <>
      <svg className="svg-defs" width="0" height="0" aria-hidden="true">
        <defs>
          <linearGradient id="nebula-ring-grad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" className="ring-stop-1" stopColor="#38bcbd" />
            <stop offset="100%" className="ring-stop-2" stopColor="#FFFA72" />
          </linearGradient>
        </defs>
      </svg>

      {showReadProgress && <div id="read-progress" ref={progressRef} aria-hidden="true" />}

      <div className="bg-topo" aria-hidden="true">
        <svg
          className="topo-svg"
          viewBox="0 0 1920 1080"
          preserveAspectRatio="xMidYMid slice"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <path d={TOPO_PATH_D} fill="#FFFA72" fillRule="nonzero" />
          {TOPO_LAYERS.map(([color, tx, ty, scale, skew], idx) => (
            <path
              key={idx}
              d={TOPO_PATH_D}
              fill={color}
              fillRule="nonzero"
              transform={`translate(${tx}, ${ty}) scale(${scale}, ${scale}) skewX(${skew})`}
            />
          ))}
        </svg>
      </div>
      <div className="bg-scrim" aria-hidden="true" />
    </>
  );
};
