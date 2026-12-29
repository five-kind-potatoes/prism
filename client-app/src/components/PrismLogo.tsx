interface PrismLogoProps {
  size?: number;
}

export function PrismLogo({ size = 20 }: PrismLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M11.5 3.2L3.2 18.8H19.8L11.5 3.2Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="M11.5 3.2L15.4 18.8"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeOpacity="0.6"
      />
      <path
        d="M2.2 13.4L7.4 11.9M15.8 11.4L21.8 9.2M16.6 13.4L22 13.4M17.3 15.4L21.6 17.6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeOpacity="0.85"
      />
    </svg>
  );
}
