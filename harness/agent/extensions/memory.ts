import memory from "@dholliday3/open-memory-eve";
import { people } from "../lib/people.ts";

export default memory({
  tier: "team",
  databaseUrl: process.env.DATABASE_URL,
  people,
  grants: { "notes.edit:company": ["admins"] },
  slack: {
    token: process.env.SLACK_BOT_TOKEN,
    teamId: process.env.SLACK_TEAM_ID,
    apiUrl: process.env.SLACK_API_URL,
  },
  quarry: {
    url: process.env.QUARRY_URL,
    token: process.env.QUARRY_SERVICE_TOKEN,
    memoryToken: process.env.QUARRY_MEMORY_TOKEN,
    memorySourceId: process.env.QUARRY_MEMORY_SOURCE_ID,
    companyDomains: ["acme.example"],
  },
});
