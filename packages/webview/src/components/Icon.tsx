/** Small stroke icons drawn on a 16px grid, matching the sidebar design. */
const PATHS = {
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  chat: <path d="M2.5 3h11v7.5H7.5L4.5 13v-2.5h-2z" />,
  list: (
    <>
      <path d="M5.5 4.5h8M5.5 8h8M5.5 11.5h8" />
      <circle cx="2.8" cy="4.5" r=".6" fill="currentColor" />
      <circle cx="2.8" cy="8" r=".6" fill="currentColor" />
      <circle cx="2.8" cy="11.5" r=".6" fill="currentColor" />
    </>
  ),
  book: <path d="M2.5 3.5h4a1.5 1.5 0 011.5 1.5v8a1.2 1.2 0 00-1.2-1.2H2.5zM13.5 3.5h-4A1.5 1.5 0 008 5v8a1.2 1.2 0 011.2-1.2h4.3z" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <path d="M10 10l3 3" />
    </>
  ),
  back: <path d="M10 3.5L5.5 8l4.5 4.5" />,
  chevron: <path d="M6 3.5L10.5 8 6 12.5" />,
  window: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M2 6h12" />
    </>
  ),
  terminal: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M4.5 6.5L6.5 8l-2 1.5M8 10h3" />
    </>
  ),
  down: <path d="M8 3v9.5M4 8.8l4 3.7 4-3.7" />,
  send: <path d="M8 13V3.5M4 7.2l4-3.7 4 3.7" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1" fill="currentColor" />,
  archive: (
    <>
      <rect x="2" y="3" width="12" height="3" rx=".8" />
      <path d="M3 6v6.5a1 1 0 001 1h8a1 1 0 001-1V6M6.5 9h3" />
    </>
  ),
  trash: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />,
  edit: <path d="M10.5 3l2.5 2.5L6 12.5H3.5V10z" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  file: <path d="M4 2.5h5l3 3v8H4zM9 2.5v3h3" />,
  sparkle: <path d="M8 2.5l1.3 3.2 3.2 1.3-3.2 1.3L8 11.5 6.7 8.3 3.5 7l3.2-1.3zM12.5 11l.5 1.3 1.3.5-1.3.5-.5 1.2-.5-1.2-1.3-.5 1.3-.5z" />,
  info: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.5v3.5M8 5.2v.1" />
    </>
  ),
  more: (
    <>
      <circle cx="3.5" cy="8" r=".9" fill="currentColor" />
      <circle cx="8" cy="8" r=".9" fill="currentColor" />
      <circle cx="12.5" cy="8" r=".9" fill="currentColor" />
    </>
  ),
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}
