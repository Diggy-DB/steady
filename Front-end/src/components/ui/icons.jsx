// Stroke icons (2.6px, currentColor). Decorative by default (aria-hidden); pass a label to make one an image,
// like the lock on fixed events: <Lock label="Fixed" />.

function Icon({ label, children, size, strokeWidth = 2.6, ...props }) {
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round"
      strokeLinejoin="round" width={size} height={size} focusable="false" {...a11y} {...props}>
      {children}
    </svg>
  );
}

export const Sun = (p) => (
  <Icon {...p}><circle cx="12" cy="12" r="4.2" /><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" /></Icon>
);
export const Moon = (p) => <Icon {...p}><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></Icon>;
export const Gear = (p) => (
  <Icon {...p}><circle cx="12" cy="12" r="3.2" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></Icon>
);
export const Lock = (p) => <Icon {...p}><rect x="4.5" y="10.5" width="15" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></Icon>;
export const Check = (p) => <Icon strokeWidth={3} {...p}><path d="M4.5 12.5l5 5L19.5 7" /></Icon>;
export const X = (p) => <Icon strokeWidth={3} {...p}><path d="M6 6l12 12M18 6L6 18" /></Icon>;
export const Plus = (p) => <Icon strokeWidth={3} {...p}><path d="M12 5v14M5 12h14" /></Icon>;
export const ChevronLeft = (p) => <Icon strokeWidth={3} {...p}><path d="M15 5l-7 7 7 7" /></Icon>;
export const ChevronRight = (p) => <Icon strokeWidth={3} {...p}><path d="M9 5l7 7-7 7" /></Icon>;
export const ArrowUp = (p) => <Icon strokeWidth={3} {...p}><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" /></Icon>;
export const ArrowRight = (p) => <Icon strokeWidth={3} {...p}><path d="M5 12h14M13 5.5l6.5 6.5-6.5 6.5" /></Icon>;
export const ArrowLeft = (p) => <Icon strokeWidth={3} {...p}><path d="M19 12H5M11 5.5L4.5 12l6.5 6.5" /></Icon>;
export const Sparkle = (p) => (
  <Icon {...p}><path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z" /><path d="M19 3v4M17 5h4" /></Icon>
);
export const Chat = (p) => (
  <Icon {...p}><path d="M4 5.5h13a2 2 0 0 1 2 2V15a2 2 0 0 1-2 2H9l-5 4V7.5a2 2 0 0 1 2-2z" /><path d="M21 3v3.5M19.25 4.75h3.5" /></Icon>
);
export const Eye = (p) => <Icon {...p}><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></Icon>;
export const EyeOff = (p) => (
  <Icon {...p}><path d="M3 3l18 18M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.3-1.6" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></Icon>
);
export const Trash = (p) => <Icon {...p}><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></Icon>;
export const Pencil = (p) => <Icon {...p}><path d="M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20z" /><path d="M13.5 6.5l3 3" /></Icon>;
export const Paperclip = (p) => (
  <Icon {...p}><path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7" /></Icon>
);
export const Send = (p) => <Icon {...p}><path d="M21 3L10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5 21 3z" /></Icon>;
export const Mic = (p) => (
  <Icon {...p}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" /></Icon>
);
export const Stop = (p) => <Icon {...p}><rect x="6" y="6" width="12" height="12" rx="2" /></Icon>;
export const Play = (p) => <Icon {...p}><path d="M7 4.5v15l12-7.5z" /></Icon>;
export const Users = (p) => (
  <Icon {...p}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.2A6.5 6.5 0 0 1 21.5 20" /></Icon>
);
export const Copy = (p) => (
  <Icon {...p}><rect x="8.5" y="8.5" width="12" height="12" rx="2" /><path d="M15.5 8.5V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3.5" /></Icon>
);
export const ChartBar = (p) =><Icon {...p}><path d="M4 20h16M7 16V10M12 16V5M17 16v-4" /></Icon>;
export const Speaker = (p) => (
  <Icon {...p}><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" /><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" /></Icon>
);
export const ThumbUp = (p) => (
  <Icon {...p}><path d="M7 10.5V20H4v-9.5zM7 10.5l4-7a2 2 0 0 1 3 2.2L13 9.5h5.2a2 2 0 0 1 2 2.4l-1.4 6.5a2 2 0 0 1-2 1.6H7" /></Icon>
);
export const ThumbDown = (p) => (
  <Icon {...p}><path d="M7 13.5V4H4v9.5zM7 13.5l4 7a2 2 0 0 0 3-2.2L13 14.5h5.2a2 2 0 0 0 2-2.4l-1.4-6.5a2 2 0 0 0-2-1.6H7" /></Icon>
);
export const History = (p) => (
  <Icon {...p}><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6M3.5 4v4h4" /><path d="M12 7.5V12l3 2" /></Icon>
);
export const LogOut = (p) => <Icon {...p}><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H4" /></Icon>;
export const Refresh = (p) => <Icon {...p}><path d="M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4" /></Icon>;
export const Calendar = (p) => <Icon {...p}><rect x="3.5" y="5" width="17" height="15.5" rx="2" /><path d="M3.5 10h17M8 3v4M16 3v4" /></Icon>;
export const Brain = (p) => (
  <Icon {...p}><path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3 2.5 2.5 0 0 0 3-2.4V6.4A2.5 2.5 0 0 0 9 4zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3 2.5 2.5 0 0 1-3-2.4" /></Icon>
);
export const Repeat = (p) => <Icon {...p}><path d="M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3M20 13v2a4 4 0 0 1-4 4H4" /></Icon>;
export const Target = (p) => <Icon {...p}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1.2" fill="currentColor" /></Icon>;
export const Bulb = (p) => (
  <Icon {...p}><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2v.5h5V16c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3z" /></Icon>
);

// Google's "G" in its own colors, for the Sign in with Google buttons (Google asks that it isn't recolored).
export const GoogleG = ({ size = 20, ...p }) => (
  <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" focusable="false" {...p}>
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
  </svg>
);
export const Flame = (p) => (
  <Icon {...p}>
    <path d="M12 21.5c-3.9 0-7-2.9-7-6.8 0-3 1.8-5.1 3.4-6.9.3 1.8 1.2 3 2.4 3.6.4-3.4 1.9-6.3 4.6-8 -.5 2.8.7 4.6 2.1 6.4 1.3 1.6 2.5 3.1 2.5 5.3 0 3.6-3.1 6.4-8 6.4z" />
    <path d="M12 21.5c-1.7 0-3-1.2-3-2.9 0-1.5 1-2.4 2-3.4.3 1 .9 1.6 1.6 1.9.3-1.1 1-1.9 1.8-2.5.5 1.5 1.6 2.3 1.6 4 0 1.7-1.6 2.9-4 2.9z" />
  </Icon>
);
