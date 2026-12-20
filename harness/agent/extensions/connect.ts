import connect from "@dholliday3/open-connect-eve";

// The tracker's OAuth and API are the fake provider's; only its URL comes from the environment.
const provider = process.env.TRACKER_URL;

export default connect({
  databaseUrl: process.env.DATABASE_URL,
  encryptionKeys: { current: "k1", keys: { k1: process.env.OPEN_CONNECT_KEY } },
  publicUrl: process.env.AGENT_URL,
  allowBearerLinks: true,
  connections: {
    tracker: {
      provider: "linear",
      clientId: process.env.TRACKER_CLIENT_ID,
      clientSecret: process.env.TRACKER_CLIENT_SECRET,
      overrides: {
        authorization_url: `${provider}/authorize`,
        token_url: `${provider}/token`,
        authorization_params: {},
        default_scopes: [],
      },
    },
  },
  tools: {
    "tracker.read": { connection: "tracker", scopes: ["read"], token: "user", capability: "tracker.read" },
  },
  grants: { "tracker.read": ["group:support"] },
  groups: { support: ["U0ANA"] },
  eveConnections: {
    tracker: {
      tool: "tracker.read",
      spec: process.env.TRACKER_SPEC_URL,
      baseUrl: provider,
      description: "The issue tracker: who you are.",
    },
  },
});
