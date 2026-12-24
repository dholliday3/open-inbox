import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

// A scripted model: on a new ticket it posts to the team's channel through the outbox.
export default defineAgent({
  model: mockModel(({ lastUserMessage, toolResults }) => {
    const ticket = /linear\.issue\.created[\s\S]*?"identifier":"([A-Z]+-\d+)"/.exec(
      lastUserMessage ?? "",
    )?.[1];
    if (!ticket || toolResults.length > 0) return "Done.";
    return {
      toolCalls: [
        {
          name: "inbox__send",
          input: { destination: "slack", recipient: `C0${ticket}`, body: `Looking at ${ticket}.` },
        },
      ],
    };
  }),
});
