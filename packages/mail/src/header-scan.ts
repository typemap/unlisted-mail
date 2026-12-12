// The gateway's own scanner for the raw header block of a STORED message, as a second line of defence against header injection. It is deliberately simple and
// independent of Stalwart's parser: whatever a lenient parser reads, this counts From/Sender lines the way a strict one would,
// splitting on every kind of line break. Pure: bytes in, verdict out.

/** Largest header block the gateway will examine; a longer one is treated as malformed. */
export const MAX_HEADER_BLOCK_BYTES = 256 * 1024;

export interface HeaderScan {
  /** Bare CR, bare LF, NUL/C0 control (other than TAB), DEL, a continuation line with nothing to continue, or a line without a field name. */
  malformed: boolean;
  /** Lines named `From` (case-insensitive, optional whitespace before the colon). */
  fromCount: number;
  /** Lines named `Sender`. */
  senderCount: number;
}

export interface HeaderScanValues extends HeaderScan {
  /** Unfolded value (after the colon) of each From line, in order. */
  fromValues: string[];
  /** Unfolded value of each Sender line, in order. */
  senderValues: string[];
}

const CR = 0x0d;
const LF = 0x0a;
const TAB = 0x09;
const SP = 0x20;

/** Index of the end of the header block (the first empty line) in `bytes`, or -1 when there is none. Understands CRLF only; bare breaks are caught by `scanHeaderBlock`. */
export function findHeaderEnd(bytes: Uint8Array): number {
  if (bytes.length >= 2 && bytes[0] === CR && bytes[1] === LF) return 0;
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === CR && bytes[i + 1] === LF && bytes[i + 2] === CR && bytes[i + 3] === LF) return i + 2;
  }
  return -1;
}

/** Scans the header block of a message: everything before the first CRLF CRLF (or the whole input when there is no body). */
export function scanHeaderBlock(message: Uint8Array): HeaderScan {
  const { malformed, fromCount, senderCount } = scanHeaderBlockValues(message);
  return { malformed, fromCount, senderCount };
}

/** As `scanHeaderBlock`, plus the unfolded values of the From and Sender lines. */
export function scanHeaderBlockValues(message: Uint8Array): HeaderScanValues {
  const end = findHeaderEnd(message);
  const block = end === -1 ? message : message.subarray(0, end);
  let malformed = block.length > MAX_HEADER_BLOCK_BYTES;

  // Byte rules.
  for (let i = 0; i < block.length; i++) {
    const b = block[i] as number;
    if (b === CR) {
      if (block[i + 1] !== LF) malformed = true; // bare CR
    } else if (b === LF) {
      if (i === 0 || block[i - 1] !== CR) malformed = true; // bare LF
    } else if ((b < 0x20 && b !== TAB) || b === 0x7f) {
      malformed = true; // NUL and the other C0 controls, DEL
    }
  }

  // Line rules, splitting on every kind of break so that smuggled lines are counted even in a malformed block.
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(block);
  let fromCount = 0;
  let senderCount = 0;
  let previous = false; // a field started and can be continued
  let current: string[] | null = null; // value list of the From/Sender field being continued
  const fromValues: string[] = [];
  const senderValues: string[] = [];
  // NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR: line breaks for splitlines()-style receivers.
  if (/[\u0085\u2028\u2029]/.test(text)) malformed = true;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") continue;
    const first = line.charCodeAt(0);
    if (first === SP || first === TAB) {
      if (!previous) malformed = true;
      else if (current && current.length > 0) current[current.length - 1] += line;
      continue;
    }
    const m = /^([^\s:]+)[ \t]*:/.exec(line);
    if (!m) {
      malformed = true;
      previous = false;
      current = null;
      continue;
    }
    previous = true;
    const name = (m[1] as string).toLowerCase();
    const value = line.slice(line.indexOf(":") + 1);
    current = null;
    if (name === "from") {
      fromCount++;
      fromValues.push(value);
      current = fromValues;
    } else if (name === "sender") {
      senderCount++;
      senderValues.push(value);
      current = senderValues;
    }
  }
  return { malformed, fromCount, senderCount, fromValues, senderValues };
}

/** From/Sender rule: exactly one From, at most one Sender. */
export const headerFromSenderOk = (scan: HeaderScan): boolean => scan.fromCount === 1 && scan.senderCount <= 1;
