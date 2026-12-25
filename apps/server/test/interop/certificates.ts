import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * A throwaway certificate authority, valid for one day, and one server certificate per host, in a new private folder:
 * `ca.crt`, `<name>.crt` and `<name>.key`. The authority's own key is deleted once it has signed them.
 */
export function makeCertificates(dir: string, hosts: Record<string, string>): void {
  fs.mkdirSync(dir, { mode: 0o700 });
  const file = (name: string) => path.join(dir, name);
  const config = file("openssl.cnf");
  fs.writeFileSync(
    config,
    [
      "[req]",
      "prompt = no",
      "distinguished_name = name",
      "[name]",
      "CN = Nibloft interoperability test",
      "[ca]",
      "basicConstraints = critical,CA:TRUE,pathlen:0",
      "keyUsage = critical,keyCertSign",
      "subjectKeyIdentifier = hash",
      ...Object.entries(hosts).flatMap(([name, host]) => [
        `[${name}]`,
        "basicConstraints = critical,CA:FALSE",
        "keyUsage = critical,digitalSignature",
        "extendedKeyUsage = serverAuth",
        "subjectKeyIdentifier = hash",
        "authorityKeyIdentifier = keyid",
        `subjectAltName = DNS:${host}`,
      ]),
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe", env: { PATH: process.env.PATH, OPENSSL_CONF: config } });
  const newKey = (name: string) => {
    // Made beforehand, so that the key is never readable by others, whatever the umask.
    fs.writeFileSync(file(name), "", { mode: 0o600 });
    openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", name);
  };
  try {
    newKey("ca.key");
    openssl("req", "-config", config, "-new", "-x509", "-sha256", "-days", "1", "-key", "ca.key", "-extensions", "ca", "-out", "ca.crt");
    for (const [name, host] of Object.entries(hosts)) {
      newKey(`${name}.key`);
      openssl("req", "-config", config, "-new", "-sha256", "-key", `${name}.key`, "-subj", `/CN=${host}`, "-out", "request.csr");
      const serial = `0x01${randomBytes(8).toString("hex")}`;
      const signing = ["-CA", "ca.crt", "-CAkey", "ca.key", "-set_serial", serial, "-days", "1", "-sha256", "-extfile", config, "-extensions", name];
      openssl("x509", "-req", "-in", "request.csr", ...signing, "-out", `${name}.crt`);
    }
  } finally {
    for (const name of ["ca.key", "request.csr", "openssl.cnf"]) fs.rmSync(file(name), { force: true });
  }
}
