/** The unlisted mark: three redaction bars. */
export function Mark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" aria-hidden="true" className="mark">
      <rect x="1" y="3" width="16" height="3" rx="0.6" />
      <rect x="1" y="7.5" width="10" height="3" rx="0.6" />
      <rect x="1" y="12" width="13" height="3" rx="0.6" />
    </svg>
  );
}

export function Brand({ size = 18 }: { size?: number }) {
  return (
    <span className="brand-link inline-flex items-center gap-2">
      <Mark size={size} />
      <span className="text-[0.9375rem] font-semibold leading-none tracking-[-0.01em] text-fg">unlisted</span>
    </span>
  );
}
