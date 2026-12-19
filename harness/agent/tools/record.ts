import { defineTool } from "eve/tools";

// The app's own tool: writes a row through the app's ORM.
export default defineTool({
  description: "Record that a turn handled something.",
  inputSchema: {
    type: "object",
    properties: { kind: { type: "string" }, ref: { type: "string" } },
    required: ["kind", "ref"],
    additionalProperties: false,
  },
  async execute(input) {
    const { record } = await import("../lib/db.ts");
    return { recorded: true, id: await record(String(input.kind), String(input.ref)) };
  },
});
