import { defineAgent } from "eve";
import { type MockModelRequest, mockModel } from "eve/evals";

/**
 * A scripted model, so the harness calls no model provider:
 *   an open-inbox batch                       records the turn in the app's own table (the `record` tool)
 *   save: <title> | <body> | <source uri>     writes a note
 *   propose: <note id>                        asks to share it with the company
 *   recall: <question>                        answers with the notes open-memory recalled
 *   tracker: me                               calls the connector's tool (connection tools go through eve__tool)
 * After a tool call, it answers with the tool's output.
 */
function script(request: MockModelRequest) {
  const last = request.toolResults.at(-1);
  if (last && request.messages.at(-1)?.role === "tool") return `Result: ${JSON.stringify(last.output)}`;
  const text = request.lastUserMessage?.trim() ?? "";
  const inbox = /from open-inbox on route (\S+?)\.$/m.exec(text);
  if (inbox) return { toolCalls: [{ name: "record", input: { kind: "inbox", ref: inbox[1] } }] };
  const colon = text.indexOf(":");
  const command = colon > 0 ? text.slice(0, colon) : text;
  const [a, b, c] = (colon > 0 ? text.slice(colon + 1) : "").split("|").map((p) => p.trim());
  if (command === "save")
    return { toolCalls: [{ name: "notes__write", input: { title: a, body: b, sources: [{ uri: c }] } }] };
  if (command === "propose")
    return { toolCalls: [{ name: "notes__propose", input: { noteId: a, scope: "company" } }] };
  if (command === "tracker")
    return { toolCalls: [{ name: "eve__tool", input: { name: "connect__tracker__getMe", input: {} } }] };
  const recalled = request.messages.slice(0, -1).filter((m) => m.role === "user");
  return `Recalled: ${recalled.map((m) => m.text).join("\n") || "nothing"}`;
}

export default defineAgent({
  model: mockModel({ modelId: "harness-script", provider: "harness", respond: script }),
});
