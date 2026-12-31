import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { USAGE } from "../src/cli";
import { DEFAULT_MCP_URL } from "../src/ctx";

const root = join(__dirname, "..");
const addresses = (text: string) => [...new Set(text.match(/https:\/\/mcp[a-z-]*\.rkito\.com/g) ?? [])];

describe("the address of rkito's hosted service", () => {
  it("is written once in the source, and the help and the README show the same one", () => {
    const naming = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && addresses(readFileSync(join(root, "src", f), "utf8")).length);
    expect(naming).toEqual(["ctx.ts"]);
    expect(addresses(USAGE)).toEqual([DEFAULT_MCP_URL]);
    const readme = readFileSync(join(root, "README.md"), "utf8");
    expect(addresses(readme)).toEqual([DEFAULT_MCP_URL]);
    expect(readme).toContain("rkito's hosted service");
  });
});
