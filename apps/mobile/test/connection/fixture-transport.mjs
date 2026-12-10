import { request } from "node:https";

export function httpsTransport(ca) {
  return ({ url, method, headers, body, timeoutMs = 8_000, signal }) =>
    new Promise((resolve, reject) => {
      const req = request(url, { method, headers, ca, signal, agent: false }, (res) => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", (part) => {
          text += part;
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
        res.on("error", reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error("Local HTTPS fixture timed out")));
      req.on("error", reject);
      req.end(body);
    });
}
