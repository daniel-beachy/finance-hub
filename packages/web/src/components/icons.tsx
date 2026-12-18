import type { ReactNode } from "react";

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 20 20"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const HomeIcon = () => (
  <Icon>
    <path d="M3.5 9.5 10 4l6.5 5.5V16a.5.5 0 0 1-.5.5h-3.5v-4.5h-5v4.5H4a.5.5 0 0 1-.5-.5z" />
  </Icon>
);
export const ListIcon = () => (
  <Icon>
    <path d="M6.5 5.5h10M6.5 10h10M6.5 14.5h10" />
    <path d="M3.4 5.5h.2M3.4 10h.2M3.4 14.5h.2" strokeWidth="2" />
  </Icon>
);
export const InboxIcon = () => (
  <Icon>
    <path d="M3.5 11 5.6 4.9a.6.6 0 0 1 .57-.4h7.66a.6.6 0 0 1 .57.4L16.5 11v4a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5z" />
    <path d="M3.5 11h3.6l.9 1.8h4l.9-1.8h3.6" />
  </Icon>
);
export const PieIcon = () => (
  <Icon>
    <path d="M10 3.5a6.5 6.5 0 1 0 6.5 6.5H10z" />
    <path d="M12.5 3.2a6.5 6.5 0 0 1 4.3 4.3h-4.3z" />
  </Icon>
);
export const TrendIcon = () => (
  <Icon>
    <path d="m3.5 14 4-4.5 3 2.5 6-7" />
    <path d="M12.5 5h4v4" />
  </Icon>
);
export const ChartPieIcon = () => (
  <Icon>
    <path d="M10 3.5a6.5 6.5 0 1 0 6.5 6.5H10z" />
    <path d="M12.5 2.8a6.5 6.5 0 0 1 4.7 4.7h-4.7z" />
  </Icon>
);
export const BankIcon = () => (
  <Icon>
    <path d="M3.5 8 10 4l6.5 4M4.5 16.5h11M5.5 8.5v5.5M8.5 8.5v5.5M11.5 8.5v5.5M14.5 8.5v5.5" />
  </Icon>
);
export const SunIcon = () => (
  <Icon>
    <circle cx="10" cy="10" r="3" />
    <path d="M10 3.5v1.2M10 15.3v1.2M3.5 10h1.2M15.3 10h1.2M5.4 5.4l.85.85M13.75 13.75l.85.85M5.4 14.6l.85-.85M13.75 6.25l.85-.85" />
  </Icon>
);
export const MoonIcon = () => (
  <Icon>
    <path d="M15.5 11.8A6 6 0 0 1 8.2 4.5a6 6 0 1 0 7.3 7.3z" />
  </Icon>
);
export const EyeIcon = () => (
  <Icon>
    <path d="M2.5 10s2.7-5 7.5-5 7.5 5 7.5 5-2.7 5-7.5 5-7.5-5-7.5-5z" />
    <circle cx="10" cy="10" r="2.2" />
  </Icon>
);
export const EyeOffIcon = () => (
  <Icon>
    <path d="M4.6 6.3C3.2 7.6 2.5 10 2.5 10s2.7 5 7.5 5c1.3 0 2.4-.4 3.4-.9M8 5.3c.6-.2 1.3-.3 2-.3 4.8 0 7.5 5 7.5 5s-.6 1.2-1.8 2.4M3.5 3.5l13 13" />
  </Icon>
);
export const ChevronLeft = () => (
  <Icon>
    <path d="m12 5-5 5 5 5" />
  </Icon>
);
export const ChevronRight = () => (
  <Icon>
    <path d="m8 5 5 5-5 5" />
  </Icon>
);
export const FlagIcon = () => (
  <Icon>
    <path d="M5 17V4M5 4.5h9l-1.8 3 1.8 3H5" />
  </Icon>
);
export const CheckIcon = () => (
  <Icon>
    <path d="m4.5 10.5 3.5 3.5 7.5-8" />
  </Icon>
);
export const SearchIcon = () => (
  <Icon>
    <circle cx="9" cy="9" r="5" />
    <path d="m13 13 3.5 3.5" />
  </Icon>
);
export const RuleIcon = () => (
  <Icon>
    <path d="M4 5.5h7M4 10h4M4 14.5h5.5" />
    <path d="m12.5 11.5 2 2 3.5-4" />
  </Icon>
);
export const WalletIcon = () => (
  <Icon>
    <path d="M4 6.5h11.5a.5.5 0 0 1 .5.5v8.5a.5.5 0 0 1-.5.5H4.5a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h9v2" />
    <path d="M13 11.25h.2" strokeWidth="2" />
  </Icon>
);
export const RepeatIcon = () => (
  <Icon>
    <path d="M4 9V8a2.5 2.5 0 0 1 2.5-2.5h9M13 3l2.5 2.5L13 8" />
    <path d="M16 11v1a2.5 2.5 0 0 1-2.5 2.5h-9M7 17l-2.5-2.5L7 12" />
  </Icon>
);
export const CloseIcon = () => (
  <Icon>
    <path d="m5.5 5.5 9 9M14.5 5.5l-9 9" />
  </Icon>
);

export const CompassIcon = () => (
  <Icon>
    <circle cx="10" cy="10" r="6.5" />
    <path d="m12.6 7.4-1.6 3.6-3.6 1.6 1.6-3.6z" />
  </Icon>
);

export const DocumentIcon = () => (
  <Icon>
    <path d="M5.5 3.5h6l3 3v9.5a.5.5 0 0 1-.5.5h-8.5a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5z" />
    <path d="M11.5 3.5v3h3M7.5 10h5M7.5 13h3.5" />
  </Icon>
);
export const SparkIcon = () => (
  <Icon>
    <path d="M10 3.5c.4 2.9 1.6 4.1 4.5 4.5-2.9.4-4.1 1.6-4.5 4.5-.4-2.9-1.6-4.1-4.5-4.5 2.9-.4 4.1-1.6 4.5-4.5z" />
    <path d="M14.8 12.5c.2 1.3.7 1.8 2 2-1.3.2-1.8.7-2 2-.2-1.3-.7-1.8-2-2 1.3-.2 1.8-.7 2-2z" />
  </Icon>
);
