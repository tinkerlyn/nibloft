import { openDb } from "../src/db/index.js";

// Opened with migrations that never finish, so that the test can kill this process in the middle of them.
openDb(process.argv[2]!).$client.close();
