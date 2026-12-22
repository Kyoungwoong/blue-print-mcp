// Formats errors that have no reply to go into (transport errors, a cache that cannot be written)
// for stderr: one line each, so a log reader can tell them apart, and bounded, so one huge message
// cannot flood the log. It never throws: it runs inside onerror.

const MAX_MESSAGE = 1000;

function describe(error: unknown): string {
  const message = ((error ?? {}) as { message?: unknown }).message;
  if (typeof message === "string" && message.trim() !== "") return message;
  // An Error with an empty message still has a name worth showing; it is read only here, so a
  // name that cannot be read never hides a readable message.
  if (error instanceof Error) {
    const name: unknown = error.name;
    return typeof name === "string" && name !== "" ? name : "Error";
  }
  if (message !== undefined && message !== null && typeof message !== "string") return String(message);
  return typeof message === "string" ? "" : String(error);
}

export function transportErrorLine(error: unknown): string {
  return errorLine("transport error", error);
}

/** "blue-print-mcp: <what>: <the error's message>", one bounded line. */
export function errorLine(what: string, error: unknown): string {
  let text: string;
  try {
    text = describe(error).replace(/\s+/g, " ").trim() || "(empty error)";
  } catch {
    text = "(unprintable error)";
  }
  if (text.length > MAX_MESSAGE) {
    // Do not split a surrogate pair at the cut.
    const end = /[\uD800-\uDBFF]/.test(text[MAX_MESSAGE - 1]!) ? MAX_MESSAGE - 1 : MAX_MESSAGE;
    text = `${text.slice(0, end)}…(${text.length} chars)`;
  }
  return `blue-print-mcp: ${what}: ${text}\n`;
}
