// The `rkito` executable: builds the real context and runs the command.
import { realpathSync } from "node:fs";
import pkg from "../package.json";
import { main } from "./cli";
import { makeCtx } from "./ctx";

const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-url");
const mcpUrl = at >= 0 ? argv[at + 1] : argv.find((a) => a.startsWith("--mcp-url="))?.slice("--mcp-url=".length);
let script = process.argv[1] ?? "";
try {
  script = realpathSync(script);
} catch {
  // Keep it as given.
}

main(argv, makeCtx({ version: pkg.version, mcpUrl, self: { node: process.execPath, script } })).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`rkito: ${e?.message ?? e}\n`);
    process.exitCode = 2;
  },
);
