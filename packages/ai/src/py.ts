/* Small helpers that reproduce Python's string and number behaviour, so prompts and
 * marks come out byte-for-byte the same as the skip_marker prototype's (the golden
 * tests compare them). */

const SURROGATE = /[\uD800-\uDFFF]/;

/** len(s) in code points. */
export function pyLen(s: string): number {
  if (!SURROGATE.test(s)) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xdc00 || c > 0xdfff) n++;
  }
  return n;
}

/** s[a:b] in code points (negative indices count from the end, like Python). */
export function pySlice(s: string, a?: number, b?: number): string {
  if (!SURROGATE.test(s)) return s.slice(a, b);
  return Array.from(s).slice(a, b).join('');
}

/** s.strip(chars) / lstrip / rstrip with an explicit character set. */
export function strip(s: string, chars: string, side: 'both' | 'left' | 'right' = 'both'): string {
  let i = 0, j = s.length;
  if (side !== 'right') while (i < j && chars.includes(s[i])) i++;
  if (side !== 'left') while (j > i && chars.includes(s[j - 1])) j--;
  return s.slice(i, j);
}

/** str.split() with no argument: whitespace runs, no empty strings. */
export function splitWs(s: string): string[] {
  const t = s.trim();
  return t ? t.split(/\s+/) : [];
}

/** Python's round-half-to-even for values whose scaled form is an exact tie. */
function tieEven(x: number, f: number): number | null {
  const scaled = x * 10 ** f;
  if (!Number.isInteger(scaled * 2) || Number.isInteger(scaled)) return null;
  const lo = Math.floor(scaled);
  return (lo % 2 === 0 ? lo : lo + 1) / 10 ** f;
}

/** f"{x:.{f}f}". */
export function pyFixed(x: number, f: number): string {
  const t = tieEven(x, f);
  return (t ?? x).toFixed(f);
}

/** round(x, f). */
export function pyRound(x: number, f: number): number {
  const t = tieEven(x, f);
  return t ?? Math.round(x * 10 ** f) / 10 ** f;
}

/** json.dumps(x) (default separators ", " and ": ", ensure_ascii). */
export function pyJson(x: unknown): string {
  const s = JSON.stringify(x, null, 0);
  return s.replace(/"(?:[^"\\]|\\.)*"|[,:]/g, (m) => (m === ',' ? ', ' : m === ':' ? ': ' : m))
    .replace(/[\u0080-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** Python's repr() of a string, enough for error messages. */
export function pyRepr(v: unknown): string {
  if (typeof v === 'string') return v.includes("'") && !v.includes('"') ? `"${v}"` : `'${v.replace(/'/g, "\\'")}'`;
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  return String(v);
}
