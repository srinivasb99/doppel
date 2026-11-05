#!/usr/bin/env node
// Older name for bin/doppel-mcp.mjs, kept so existing configs keep working.
// Launcher for the Doppel MCP server (stdio). Registers tsx so the TypeScript
// sources run directly, and tells the server where Hydrate is installed.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { register as registerEsm } from "tsx/esm/api";
import { register as registerCjs } from "tsx/cjs/api";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
process.env.HYDRATE_ROOT ??= root;
registerEsm();
registerCjs();
await import(join(root, "mcp", "server.ts"));
