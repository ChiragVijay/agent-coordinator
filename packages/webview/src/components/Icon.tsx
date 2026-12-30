/** Small stroke icons on VS Code's 16px grid. */
const PATHS = {
  book: <path d="M2.5 3.5h4a1.5 1.5 0 011.5 1.5v8a1.2 1.2 0 00-1.2-1.2H2.5zM13.5 3.5h-4A1.5 1.5 0 008 5v8a1.2 1.2 0 011.2-1.2h4.3z" />,
  branch: (
    <>
      <circle cx="4.5" cy="3.8" r="1.5" />
      <circle cx="4.5" cy="12.2" r="1.5" />
      <circle cx="11.5" cy="5.3" r="1.5" />
      <path d="M4.5 5.3v5.4M11.5 6.8c0 2.4-7 1-7 3.9" />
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
  /** Opens a file next to the sidebar, in the editor. */
  open: <path d="M9 3h4v4M13 3L7.8 8.2M6.5 3.5h-2A1.5 1.5 0 003 5v6.5A1.5 1.5 0 004.5 13H11a1.5 1.5 0 001.5-1.5v-2" />,
  terminal: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M4.5 6.5L6.5 8l-2 1.5M8 10h3" />
    </>
  ),
  down: <path d="M8 3v9.5M4 8.8l4 3.7 4-3.7" />,
  send: <path d="M8 13V3.5M4 7.2l4-3.7 4 3.7" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1" fill="currentColor" />,
  pause: <path d="M6 4.5v7M10 4.5v7" />,
  archive: (
    <>
      <rect x="2" y="3" width="12" height="3" rx=".8" />
      <path d="M3 6v6.5a1 1 0 001 1h8a1 1 0 001-1V6M6.5 9h3" />
    </>
  ),
  trash: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />,
  edit: <path d="M10.5 3l2.5 2.5L6 12.5H3.5V10z" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V4A1.5 1.5 0 009 2.5H4A1.5 1.5 0 002.5 4v5A1.5 1.5 0 004 10.5h1.5" />
    </>
  ),
  undo: <path d="M6 3L3 6l3 3M3 6h6.2a3.6 3.6 0 010 7.2H7" />,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  minus: <path d="M3.5 8h9" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  file: <path d="M4 2.5h5l3 3v8H4zM9 2.5v3h3" />,
  tool: <path d="M13 4.6a3.2 3.2 0 01-4.3 4L4.9 12.9a1.3 1.3 0 01-1.8-1.8l4.3-3.8a3.2 3.2 0 014-4.3L9.5 4.9l1.6 1.6z" />,
  alert: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.5M8 10.8v.1" />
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

export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className={name === "chevron" ? "icon chevron" : "icon"}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}
