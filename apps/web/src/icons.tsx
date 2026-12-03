import iconUrl from '../../../assets/icon.svg';
export const paths = {
  home: 'm3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z',
  calendar: 'M5 5h14v16H5ZM8 3v4m8-4v4M5 10h14',
  message: 'M3 4h18v13H8l-5 4Z', people: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M14 3.13a4 4 0 0 1 0 7.75M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0-6v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',
  pen: 'm16 3 5 5-12 12-6 1 1-6ZM14 5l5 5M4 15l5 5', highlighter: 'm15 3 6 6-9 9-6-6Zm-9 9-3 6 3 3 6-3M2 22h11',
  eraser: 'm15 3 7 7-12 12H5l-4-4ZM8 10l9 9M10 22h12',
  shape: 'M3 3h9v9H3Zm13 9a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z', text: 'M3 4h18M12 4v17M8 21h8M3 4v4m18-4v4',
  hand: 'M8 12V5a2 2 0 0 1 4 0v7-8a2 2 0 0 1 4 0v8-6a2 2 0 0 1 4 0v9c0 5-3 7-7 7-3 0-5-2-7-5l-3-4a2 2 0 0 1 3-2l2 2',
  calculator: 'M5 2h14v20H5ZM8 5h8v4H8Zm0 8h1m3 0h1m3 0h.01M8 17h1m3 0h1m3 0h.01',
  select: 'm4 2 16 11-8 1-3 7Z', undo: 'M3 10h12a6 6 0 0 1 0 12M3 10l6-6M3 10l6 6', redo: 'M21 10H9a6 6 0 0 0 0 12m12-12-6-6m6 6-6 6',
  file: 'M14 2H4v20h16V8Zm0 0v6h6M12 12v6m-3-3h6', plus: 'M12 4v16M4 12h16', chevron: 'm9 5 7 7-7 7', back: 'm15 5-7 7 7 7',
  arrow: 'M3 12h18m-7-7 7 7-7 7', check: 'm4 12 5 5L20 6', close: 'm5 5 14 14M5 19 19 5', clock: 'M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  mic: 'M9 4a3 3 0 0 1 6 0v8a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v4m-4 0h8',
  camera: 'M2 5h13v14H2Zm13 5 7-4v12l-7-4', more: 'M5 12h.01M12 12h.01M19 12h.01', fit: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5',
  moon: 'M21 13a9 9 0 0 1-10-10 9 9 0 1 0 10 10Z', sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  lock: 'M6 10h12v12H6Zm3 0V6a3 3 0 0 1 6 0v4', unlock: 'M6 10h12v12H6Zm3 0V6a3 3 0 0 1 5.8-1',
  expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5', shrink: 'M3 8h5V3m8 0v5h5M3 16h5v5m13-5h-5v5', mail: 'M2 4h20v16H2ZM2 4l10 9L22 4', trash: 'M3 6h18M9 6V3h6v3M5 6l1 16h12l1-16M10 10v8m4-8v8',
  attachment: 'm21 11-8 8a6 6 0 0 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8',
  dock: 'M3 5h18v14H3zM15 5v14',
  float: 'M3 5h18v14H3zM12 11h6v5h-6z',
  download: 'M12 3v12m-5-5 5 5 5-5M3 16v5h18v-5',
  server: 'M3 4h18v7H3Zm0 9h18v7H3ZM7 7.5h.01M7 16.5h.01',
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>; }
/** The mark in `assets/icon.svg` (also the favicon); `full` adds the business name beside it. */
export function Logo({ className, full, name }: { className?: string; full?: boolean; name?: string }) {
  return full ? <span className={`wordmark ${className ?? ''}`}><img src={iconUrl} alt="" />{name}</span> : <img className={className} src={iconUrl} alt={name ?? ''} aria-hidden={name ? undefined : true} />;
}
