/** One stroke icon set for the whole app, drawn on a 24px grid. */
const paths = {
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4",
  moon: "M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z",
  min: "M6 12h12",
  max: "M6 6h12v12H6z",
  close: "M6 6l12 12M18 6 6 18",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16.2 16.2 20.5 20.5",
  download: "M12 4v11M7.5 11 12 15.5 16.5 11M5 20h14",
  bell: "M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15L6 16.5ZM10 21h4",
  plus: "M12 5v14M5 12h14",
  down: "M6 9.5 12 15.5 18 9.5",
  right: "M9.5 6 15.5 12 9.5 18",
  left: "M14.5 6 8.5 12 14.5 18",
  check: "M5 12.5 10 17.5 19.5 7",
  more: "M5.5 12h.01M12 12h.01M18.5 12h.01",
  copy: "M9 9h11v11H9zM15 9V4H4v11h5",
  trash: "M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10.5 11v5M13.5 11v5",
  folder: "M3.5 6.5h6l2 2.5h9v10.5h-17z",
  file: "M6 3.5h8l4 4v13H6zM14 3.5v4h4",
  clip: "M19 11.5 12 18.5a4.2 4.2 0 0 1-6-6l7.5-7.5a2.8 2.8 0 0 1 4 4L10 16.5a1.4 1.4 0 0 1-2-2l6.5-6.5",
  tool: "M4 7h9M18 7h2M4 17h2M11 17h9M15.5 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM8.5 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z",
  up: "M12 19V5.5M6 11.5l6-6 6 6",
  stop: "M8 8h8v8H8z",
  refresh: "M20 11.5A8 8 0 1 0 18 17.5M20 5v6.5h-6.5",
  edit: "M4.5 19.5l1-4.5L16 4.5l3.5 3.5L9 18.5l-4.5 1ZM13.5 7l3.5 3.5",
  branch: "M7 4v16M7 14c0-5 10-2 10-8M14 8.5 17 5.5l3 3",
  external: "M14 4.5h5.5V10M19.5 4.5 11 13M17.5 14v5.5h-13v-13H10",
  globe: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM3.5 12h17M12 3.5c5 5 5 12 0 17M12 3.5c-5 5-5 12 0 17",
  terminal: "M5 7l5 5-5 5M12.5 17H19",
  pin: "M9 4h6l-1 6 3.5 3.5h-11L10 10 9 4ZM12 13.5V20",
  eye: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 9.3a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4Z",
  warn: "M12 4 21 19.5H3L12 4ZM12 10v4.5M12 17h.01",
  info: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 11v5.5M12 7.7h.01",
  error: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.5V13M12 16.3h.01",
  ok: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM8 12.3l2.8 2.8L16 9.5",
  menu: "M4 7h16M4 12h16M4 17h16",
  undo: "M8.5 5 4.5 9l4 4M4.5 9H14a5.5 5.5 0 0 1 0 11h-4",
  book: "M5 4.5h11.5a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2v-13ZM5 17.5a2 2 0 0 1 2-2h11.5",
  pause: "M9 6v12M15 6v12",
  play: "M8 5.5v13l10.5-6.5L8 5.5Z",
  eject: "M12 5.5 18.5 13h-13ZM5.5 18h13",
  key: "M8.5 11a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM11.7 12.3 20 4M16.5 7.5l3 3",
  plug: "M9 3.5V8M15 3.5V8M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0V8ZM12 17v4",
  wave: "M4 10v4M8 7v10M12 4v16M16 8v8M20 10.5v3",
  panel: "M3.5 5h17v14h-17zM15 5v14",
  monitor: "M4 4.5h16v11H4zM8.5 19.5h7M12 15.5v4",
  chat: "M4 5h16v11.5H9.5L5.5 20v-3.5H4z",
  model: "M12 3.5 20 8v8l-8 4.5L4 16V8zM4 8l8 4.5L20 8M12 12.5v8",
  engine: "M4 4.5h16v6H4zM4 13.5h16v6H4zM7.5 7.5h.01M7.5 16.5h.01M11 7.5h5.5M11 16.5h5.5",
  chart: "M4 19.5h16M6.5 16V11M12 16V5M17.5 16V8.5",
  bookmark: "M7 4h10v16l-5-4-5 4z",
  code: "M8.5 7 3.5 12l5 5M15.5 7l5 5-5 5",
  wrench: "M19.5 7.5l-3 3-3-3 3-3a5 5 0 0 0-6.3 6.3l-5.7 5.7a2.1 2.1 0 0 0 3 3l5.7-5.7a5 5 0 0 0 6.3-6.3Z",
  gauge: "M5.5 18.5a8.5 8.5 0 1 1 13 0M12 14l3.5-4.5",
  history: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.5V12l3 2",
  share: "M12 15V4M8 8l4-4 4 4M5 13v6.5h14V13",
  window: "M3.5 5h17v14h-17zM3.5 9.5h17",
  contrast: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 3.5v17M12 8h6.5M12 12h8.5M12 16h6.5",
  user: "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM4.5 20c.8-3.6 3.8-5.5 7.5-5.5s6.7 1.9 7.5 5.5",
  power: "M12 3.5V12M7.5 6.5a7.5 7.5 0 1 0 9 0",
  bulb: "M9.5 18h5M10.5 21h3M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2h5c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3Z",
  archive: "M3.5 5h17v4.5h-17zM5 9.5V19.5h14V9.5M10 13.5h4",
  lower: "M12 5v13.5M6 12.5l6 6 6-6",
  /** What the status panel measures. */
  gpu: "M3.5 4v16.5M3.5 7h17v9.5h-17M7.5 16.5V19h7v-2.5M14.5 9a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5M7.5 10v3.5",
  vram: "M12 3.5 20.5 8 12 12.5 3.5 8zM3.5 12l8.5 4.5 8.5-4.5M3.5 16l8.5 4.5 8.5-4.5",
  cpu: "M7 7h10v10H7zM10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5",
  ram: "M3 7h18v9H3zM6.5 16v2.5M10 16v2.5M14 16v2.5M17.5 16v2.5M7 10v3M12 10v3M17 10v3",
} as const;

export type IconName = keyof typeof paths;

export default function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className ? `app-icon ${className}` : "app-icon"}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "more" ? 3 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
