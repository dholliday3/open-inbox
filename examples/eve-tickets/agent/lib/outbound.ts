/** Stands in for the one function in your app that every Slack message goes through. */
export async function postToSlack(input: { channel: string; text: string; signal: AbortSignal }) {
  const response = await fetch(`${process.env.SLACK_API_URL}/chat.postMessage`, {
    method: "POST",
    signal: input.signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    body: JSON.stringify({ channel: input.channel, text: `${input.text}\n_Sent by the agent_` }),
  });
  return (await response.json()) as { ok: boolean; error?: string; ts?: string };
}
