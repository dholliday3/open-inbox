import type { Pool, PoolClient } from "pg";

/**
 * Runs `work` in one transaction on its own connection. pg stops listening for a client's errors while it's checked
 * out, so without the listener here a dropped connection (a restart, a failover) would end the whole process. A
 * client that lost its connection, or couldn't roll back, is destroyed instead of going back to the pool.
 */
export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let lost: Error | undefined;
  const onError = (error: Error) => {
    lost ??= error;
  };
  client.on("error", onError);
  try {
    await client.query("begin");
    const result = await work(client);
    // An aborted transaction answers `commit` with ROLLBACK and no error.
    const done = await client.query("commit");
    if (done.command !== "COMMIT") throw new Error("open-inbox's transaction rolled back");
    return result;
  } catch (error) {
    await client.query("rollback").catch(onError);
    throw error;
  } finally {
    client.off("error", onError);
    client.release(lost ?? false);
  }
}
