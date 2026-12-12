/** The unlisted mark: three redaction bars, the way a line of text looks once it has been struck from the record. */
export function Mark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" aria-hidden="true" className="mark">
      <rect x="1" y="3" width="16" height="3" rx="0.6" />
      <rect x="1" y="7.5" width="10" height="3" rx="0.6" />
      <rect x="1" y="12" width="13" height="3" rx="0.6" />
    </svg>
  );
}

/** Mark + "unlisted" wordmark. The brand is "unlisted"; the domain stays unlistd.xyz. */
export function Brand({ size = 18, className = "" }: { size?: number; className?: string }) {
  return (
    <span className={`brand-link inline-flex items-center gap-2 ${className}`}>
      <Mark size={size} />
      <span className="text-[0.9375rem] font-semibold leading-none tracking-[-0.01em] text-fg">unlisted</span>
    </span>
  );
}
