export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <polygon points="5.5,7 18.5,7 22,17 2,17" />
      <polygon
        points="7.4,9.8 16.6,9.8 17.9,13.9 6.1,13.9"
        fill="currentColor"
        fillOpacity="0.14"
        strokeWidth="1.25"
      />
      <path
        d="M5.5 7l1.9 2.8M18.5 7l-1.9 2.8M2 17l4.1-3.1M22 17l-4.1-3.1"
        strokeWidth="1.2"
      />
    </svg>
  );
}
