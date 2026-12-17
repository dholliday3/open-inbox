import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

// A scripted model: it answers an inbox comment by sending one message through the outbox.
export default defineAgent({
  model: mockModel(({ lastUserMessage, toolResults }) => {
    if (toolResults.length > 0) return `Outbox said ${JSON.stringify(toolResults[0]?.output)}`;
    if (lastUserMessage?.includes("linear.comment.created")) {
      return {
        toolCalls: [
          {
            name: "outbox__send",
            input: { destination: "lab", recipient: "C0LAB", body: "Saw the new comment on LIN-1778." },
          },
        ],
      };
    }
    return "Noted.";
  }),
});
