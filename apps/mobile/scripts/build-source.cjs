const repository = "https://github.com/tinkerlyn/nibloft";

function httpUrl(value, field) {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(`${field} must be a public HTTP(S) URL`);
  }
  return url;
}

function buildSource(env) {
  const repositoryUrl = httpUrl(env.NIBLOFT_APP_SOURCE_URL ?? repository, "NIBLOFT_APP_SOURCE_URL");
  const commit = env.NIBLOFT_APP_SOURCE_SHA ?? null;
  if (commit !== null && !/^[a-f0-9]{40}$/i.test(commit)) {
    throw new Error("NIBLOFT_APP_SOURCE_SHA must be a full Git commit SHA");
  }
  if (env.NIBLOFT_APP_SOURCE_ARCHIVE_URL) {
    const archive = httpUrl(env.NIBLOFT_APP_SOURCE_ARCHIVE_URL, "NIBLOFT_APP_SOURCE_ARCHIVE_URL");
    if (!commit) throw new Error("NIBLOFT_APP_SOURCE_ARCHIVE_URL requires NIBLOFT_APP_SOURCE_SHA");
    return { url: archive.href, commit };
  }
  if (commit) {
    if (repositoryUrl.search || repositoryUrl.hash || repositoryUrl.hostname !== "github.com" || !/^\/[^/]+\/[^/]+\/?$/.test(repositoryUrl.pathname)) {
      throw new Error("Provide NIBLOFT_APP_SOURCE_ARCHIVE_URL for a versioned source outside a GitHub repository");
    }
    const base = repositoryUrl.pathname.replace(/\/$/, "").replace(/\.git$/, "");
    repositoryUrl.pathname = `${base}/tree/${commit}`;
  }
  return { url: repositoryUrl.href, commit };
}

module.exports = { buildSource };
