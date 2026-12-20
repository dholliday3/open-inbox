import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client.ts";

let prisma: PrismaClient | undefined;

/** The app's own write, through Prisma. */
export async function record(kind: string, ref: string): Promise<number> {
  prisma ??= new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  const row = await prisma.turnRecord.create({ data: { kind, ref } });
  return row.id;
}
