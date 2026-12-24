import { defineAgent } from "eve";
import { type MockModelRequest, mockModel } from "eve/evals";

/**
 * A scripted model, so the harness calls no model provider:
 *   an open-inbox batch                       records the turn in the app's own table (the `record` tool)
 *   save: <title> | <body> | <source uri>     writes a note
 *   propose: <note id>                        asks to share it with the company
 *   recall: <question>                        answers with the notes open-memory recalled
 *   tracker: me                               finds the connector's tool with eve__search, then calls it by the name
 *                                             found (`connect__tracker__getMe` up to eve 1.25, then `tracker__getMe`)
 * After any other tool call, it answers with the tool's output.
 */
function script(request: MockModelRequest) {
  const last = request.toolResults.at(-1);
  if (last && request.messages.at(-1)?.role === "tool") {
    const output = JSON.stringify(last.output);
    const found = last.name === "eve__search" && /"((?:connect__)?tracker__getMe)"/.exec(output)?.[1];
    if (found) return { toolCalls: [{ name: "eve__tool", input: { name: found, input: {} } }] };
    return `Result: ${output}`;
  }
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
  if (command === "tracker") return { toolCalls: [{ name: "eve__search", input: { query: "tracker" } }] };
  const recalled = request.messages.slice(0, -1).filter((m) => m.role === "user");
  return `Recalled: ${recalled.map((m) => m.text).join("\n") || "nothing"}`;
}

export default defineAgent({
  model: mockModel({ modelId: "harness-script", provider: "harness", respond: script }),
});
