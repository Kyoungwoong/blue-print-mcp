// Formats out-of-band transport errors for stderr: one line each, so a log reader can tell them apart,
// and bounded, so one huge message cannot flood the log.

const MAX_MESSAGE = 1000;

export function transportErrorLine(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  const text = (typeof message === "string" ? message : String(error)).replace(/\s+/g, " ").trim();
  const shown = text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…(${text.length} chars)` : text;
  return `blue-print-mcp: transport error: ${shown}\n`;
}
