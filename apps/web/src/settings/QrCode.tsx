import { useMemo } from "react";
import { encode } from "uqr";

const QUIET = 4; // modules of white border required by the QR spec

/**
 * Renders text as an inline SVG QR code. Generated locally: the otpauth URI contains the TOTP secret
 * and must never be sent to a QR web service. Light/dark are fixed (not themed) so scanners always
 * get dark modules on a light field.
 */
export function QrCode({ text, label, size = 168 }: { text: string; label: string; size?: number }) {
  const { path, dim } = useMemo(() => {
    const { data } = encode(text, { ecc: "M", border: 0 });
    let d = "";
    // One rect per horizontal run of dark modules keeps the path short.
    data.forEach((row, y) => {
      let x = 0;
      while (x < row.length) {
        if (!row[x]) {
          x++;
          continue;
        }
        const start = x;
        while (x < row.length && row[x]) x++;
        d += `M${start + QUIET} ${y + QUIET}h${x - start}v1h${start - x}z`;
      }
    });
    return { path: d, dim: data.length + QUIET * 2 };
  }, [text]);

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${dim} ${dim}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className="shrink-0 rounded-md"
    >
      <rect width={dim} height={dim} fill="#ffffff" />
      <path d={path} fill="#0b0b0d" />
    </svg>
  );
}
