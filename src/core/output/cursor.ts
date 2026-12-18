// Stateless page cursor (ADR-0007): position, narrowing parameters and a fingerprint of the
// narrowed result set, packed as bytes and base64url-encoded.
import { Buffer } from "node:buffer";

const VERSION = 1;
/** Version (1) + position (4) + fingerprint (16). Well under the 100-byte share ADR-0007 allows. */
const HEADER_BYTES = 21;
export const FINGERPRINT_BYTES = 16;
/** Narrowing parameters, serialized as stored in the cursor, may not exceed this (UTF-8 bytes). */
export const MAX_PARAMS_BYTES = 500;

export interface CursorState {
  /** Ordinal of the next item in the ordered, narrowed result set. */
  position: number;
  /** Hex of the 16-byte fingerprint. */
  fingerprint: string;
  /** Canonical serialization of the effective narrowing parameters. */
  params: string;
}

export type ParamValue = string | number | boolean | readonly string[];

/** Deterministic serialization of effective parameters: keys sorted, lists sorted and deduplicated. */
export function canonicalParams(params: Readonly<Record<string, ParamValue>>): string {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key]!;
    out[key] = Array.isArray(value) ? [...new Set(value as readonly string[])].sort() : value;
  }
  return JSON.stringify(out);
}

export const paramsBytes = (params: string): number => Buffer.byteLength(params, "utf8");

export function encodeCursor(state: CursorState): string {
  const params = Buffer.from(state.params, "utf8");
  const bytes = Buffer.alloc(HEADER_BYTES + params.length);
  bytes.writeUInt8(VERSION, 0);
  bytes.writeUInt32BE(state.position, 1);
  Buffer.from(state.fingerprint, "hex").copy(bytes, 5, 0, FINGERPRINT_BYTES);
  params.copy(bytes, HEADER_BYTES);
  return bytes.toString("base64url");
}

/** undefined when the text is not a cursor this version wrote. */
export function decodeCursor(text: string): CursorState | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length < HEADER_BYTES || bytes.readUInt8(0) !== VERSION) return undefined;
  let params: string;
  try {
    params = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(HEADER_BYTES));
  } catch {
    return undefined;
  }
  if (paramsBytes(params) > MAX_PARAMS_BYTES) return undefined;
  return {
    position: bytes.readUInt32BE(1),
    fingerprint: bytes.subarray(5, HEADER_BYTES).toString("hex"),
    params,
  };
}
