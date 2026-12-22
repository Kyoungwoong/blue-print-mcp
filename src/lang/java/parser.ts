// web-tree-sitter wrapper (ADR-0004). Trees never leave this module: parseJava() extracts
// plain facts and deletes the tree, so WASM memory is released in exactly one place.
import { readFileSync } from "node:fs";
import { Language, Parser } from "web-tree-sitter";
import { extractFacts, type JavaFileFacts } from "./extract.ts";

// src/lang/java/ and dist/lang/java/ are both three levels below the package root.
const GRAMMAR = new URL("../../../grammars/tree-sitter-java.wasm", import.meta.url);

/** This module's own file: part of the analysis cache's fingerprint (ADR-0017). */
export const PARSER_MODULE = import.meta.url;

let grammar: Uint8Array | undefined;

/**
 * The grammar's bytes, read once per process. The analysis cache hashes the very buffer the
 * parser loads (ADR-0017), so a grammar replaced while a server runs cannot get a new fingerprint
 * on facts the old grammar produced.
 */
export function grammarBytes(): Uint8Array {
  grammar ??= readFileSync(GRAMMAR);
  return grammar;
}

let language: Promise<Language> | undefined;

function loadLanguage(): Promise<Language> {
  language ??= Parser.init()
    .then(() => Language.load(grammarBytes()))
    .catch((error: unknown) => {
      language = undefined; // let the next call try again instead of caching the failure
      throw error;
    });
  return language;
}

export interface JavaParser {
  parse(source: string): JavaFileFacts;
  delete(): void;
}

export async function createJavaParser(): Promise<JavaParser> {
  const java = await loadLanguage(); // runs Parser.init(), which must finish before `new Parser()`
  const parser = new Parser();
  parser.setLanguage(java);
  return {
    parse(source) {
      const tree = parser.parse(source);
      if (!tree) throw new Error("tree-sitter returned no tree");
      try {
        return extractFacts(tree.rootNode);
      } finally {
        tree.delete();
      }
    },
    delete: () => parser.delete(),
  };
}
