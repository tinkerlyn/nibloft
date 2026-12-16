/** Only attachment routes recognized by the account's asset manifest. Never alias another host's file to a local ID. */
export function documentAttachmentId(value: unknown, issuer?: string) {
  if (typeof value !== "string") return;
  const local = issuer && value.startsWith(issuer + "/") ? value.slice(issuer.length) : value;
  return /^\/(?:api\/attachments|file)\/([A-Za-z0-9-]{1,64})(?:[?#].*)?$/.exec(local)?.[1];
}
