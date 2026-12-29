// The MCP protocol spec v0.4 (test/spec/v0.4, a copy of mcp/spec/protocol/v0.4, the source of truth for every tool call
// and answer). The fake rkito refuses a call the spec does not allow, as mcp does, so a tool that was removed or an
// argument that changed fails the tests. Update the copy with the spec: `cp ../mcp/spec/protocol/v0.4/*.json test/spec/v0.4/`.
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (name: string) => JSON.parse(readFileSync(join(__dirname, "spec", "v0.4", name), "utf8"));
const TOOLS: { tools: { name: string; input: object; data: object }[] } = read("tools.json");
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(read("shapes.schema.json"));

const compiled = new Map<string, ReturnType<typeof ajv.compile>>();
function errors(name: string, part: "input" | "data", value: unknown): string[] {
  const key = `${part}:${name}`;
  if (!compiled.has(key)) compiled.set(key, ajv.compile(TOOLS.tools.find((t) => t.name === name)![part]));
  const v = compiled.get(key)!;
  return v(value) ? [] : (v.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message} ${JSON.stringify(e.params)}`);
}

export const isTool = (name: string) => TOOLS.tools.some((t) => t.name === name);
/** What is wrong with a call's arguments, or with a tool's data; empty when the spec allows them. */
export const inputErrors = (name: string, args: unknown) => errors(name, "input", args);
export const dataErrors = (name: string, data: unknown) => errors(name, "data", data);
