// The MCP Apps side of compare_architecture (ADR-0023): the page a host with the
// io.modelcontextprotocol/ui extension shows next to the text, and the key its data travels under.
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/server";

export const COMPARE_APP_URI = "ui://java-blueprint-mcp/compare.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";
/** In a tool result's _meta, which hosts give to the page and not to the model. views/compare.html reads it. */
export const COMPARE_APP_DATA = "java-blueprint-mcp/comparison";

/** For the tool: which page shows its result. The second key is the name older hosts know. */
export const compareAppToolMeta = { ui: { resourceUri: COMPARE_APP_URI }, "ui/resourceUri": COMPARE_APP_URI };

const file = new URL("../../views/compare.html", import.meta.url);

export function registerCompareApp(server: McpServer): void {
  server.registerResource(
    "Architecture changes",
    COMPARE_APP_URI,
    { mimeType: APP_MIME_TYPE, description: "Shows a compare_architecture result as a picture." },
    // The page asks for nothing from outside, so the host's default policy (no connections) fits it.
    async () => ({ contents: [{ uri: COMPARE_APP_URI, mimeType: APP_MIME_TYPE, text: readFileSync(file, "utf8"), _meta: { ui: { prefersBorder: true } } }] }),
  );
}
