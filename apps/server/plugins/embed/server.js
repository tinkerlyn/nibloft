// "embed" plugin, server side: preview of a link (title, description, image) read from the linked page. The server reads
// it, and only reaches the local network when the administrator turned on `allowPrivateNetworks`.
export function activate(nibloft) {
  nibloft.route("GET", "/preview", ({ query }) => nibloft.net.linkPreview(query.url));
}
