// Length helpers for the output layer (ADR-0007). Lengths are JavaScript string lengths (UTF-16 units).

export const ELLIPSIS = "…";

/** Index safe to cut at: never between the two halves of a surrogate pair. */
const safeEnd = (text: string, end: number): number => {
  if (end <= 0) return 0;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
};
const safeStart = (text: string, start: number): number => {
  if (start >= text.length) return text.length;
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff ? start + 1 : start;
};

/** Cut the end so the result is at most `max` long, marking the cut with an ellipsis. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  return text.slice(0, safeEnd(text, max - 1)) + ELLIPSIS;
}

/** Cut the middle so both ends stay readable (names: package prefix and simple name). */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const keep = max - 1;
  const front = Math.ceil(keep / 2);
  const back = keep - front;
  return text.slice(0, safeEnd(text, front)) + ELLIPSIS + text.slice(safeStart(text, text.length - back));
}
