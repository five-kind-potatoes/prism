interface CompanyLogoProps {
  size?: number;
}

export function CompanyLogo({ size = 20 }: CompanyLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <text x="12" y="19" textAnchor="middle" fontSize="20" fontWeight="800" fill="currentColor">
        정
      </text>
    </svg>
  );
}
