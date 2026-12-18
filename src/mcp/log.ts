// Formats out-of-band transport errors for stderr: one line each, so a log reader can tell them apart,
// and bounded, so one huge message cannot flood the log. It never throws: it runs inside onerror.

const MAX_MESSAGE = 1000;

function describe(error: unknown): string {
  const { message, name } = (error ?? {}) as { message?: unknown; name?: unknown };
  if (typeof message === "string" && message.trim() !== "") return message;
  // An Error with an empty message still has a name worth showing.
  if (error instanceof Error) return typeof name === "string" && name !== "" ? name : "Error";
  if (message !== undefined && message !== null) return String(message);
  return String(error);
}

export function transportErrorLine(error: unknown): string {
  let text: string;
  try {
    text = describe(error).replace(/\s+/g, " ").trim();
  } catch {
    text = "(unprintable error)";
  }
  if (text.length > MAX_MESSAGE) {
    // Do not split a surrogate pair at the cut.
    const end = /[\uD800-\uDBFF]/.test(text[MAX_MESSAGE - 1]!) ? MAX_MESSAGE - 1 : MAX_MESSAGE;
    text = `${text.slice(0, end)}…(${text.length} chars)`;
  }
  return `blue-print-mcp: transport error: ${text}\n`;
}
