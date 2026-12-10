import { loadConfig } from "./config.js";
import { createPool } from "./db.js";
import { migrate } from "./migrate.js";

const db = createPool(loadConfig().DATABASE_URL);
await migrate(db);
await db.end();
