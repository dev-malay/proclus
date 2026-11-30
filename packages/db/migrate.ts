import { migrate } from "drizzle-orm/bun-sql/migrator";
import { db } from "./src";

async function main() {
  await migrate(db, { migrationsFolder: "./drizzle" });
  console.log("migrations complete");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
