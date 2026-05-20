import { drizzle, NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

let cachedPool: Pool | undefined;
let cachedDb: NodePgDatabase<typeof schema> | undefined;

function buildPool(): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set");
  }
  // Heroku Postgres requires SSL but uses a self-signed CA chain in some plans.
  // Match the standard Heroku pattern: enable SSL, accept the server cert.
  const ssl = url.includes("localhost") || url.includes("127.0.0.1")
    ? undefined
    : { rejectUnauthorized: false };
  return new Pool({ connectionString: url, ssl });
}

export function getDb(): NodePgDatabase<typeof schema> {
  if (!cachedDb) {
    cachedPool = buildPool();
    cachedDb = drizzle(cachedPool, { schema });
  }
  return cachedDb;
}

export { schema };
export type Db = NodePgDatabase<typeof schema>;
