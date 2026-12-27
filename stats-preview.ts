import { backfillSnapshots } from "./stats-store";
import { startStatsServer } from "./stats-server";

const dbPath = process.argv[2];
if (!dbPath) throw new Error("Specify a copy of the database to preview.");
backfillSnapshots(dbPath).then(() => startStatsServer(dbPath, 3000));
