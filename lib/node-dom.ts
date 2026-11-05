import { JSDOM, VirtualConsole } from "jsdom";
import type { HtmlParser } from "./converter";

/**
 * Spec-compliant HTML parser for Node (MCP server, tests).
 * The virtual console is deliberately silent: jsdom reports CSS parse errors
 * through it, and anything on stdout would corrupt the MCP stdio transport.
 */
export const parseHtmlWithJsdom: HtmlParser = (html) =>
  new JSDOM(html, { virtualConsole: new VirtualConsole(), contentType: "text/html" }).window.document;
