import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.js";
import { createEnrollmentRoute, createRelayHttpServer } from "../src/http.js";
import { createEnrolledRelay } from "../src/index.js";
import { whenFree } from "./enrollment-contention.js";

const config = loadConfig(process.argv[2]);
let wall = Number(process.argv[3]);
let elapsed = 0;
const relay = await whenFree(() => createEnrolledRelay(config, { role: "admission", now: () => wall, monotonic: () => elapsed }));
const listener = createRelayHttpServer(relay.delivery, createEnrollmentRoute(relay.service, relay.delivery), config.ingress);
listener.listen(0, "127.0.0.1", () => {
  process.send?.({ origin: `http://127.0.0.1:${(listener.address() as AddressInfo).port}` });
});
process.on("message", (seconds) => {
  if (typeof seconds !== "number") return;
  wall += seconds * 1000;
  elapsed += seconds * 1000;
  process.send?.("advanced");
});
process.on("disconnect", () => {
  listener.close(() => {
    void relay.delivery.stop().then(() => relay.store.close());
  });
});
