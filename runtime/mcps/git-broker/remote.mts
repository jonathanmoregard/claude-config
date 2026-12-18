// Remote URLs the broker will hand to Git: the policy's hosts and schemes,
// one owner/repository path, no credentials, query, fragment or odd port.
import { BrokerError, type GitPolicy } from "./policy.mts";
import { ParsedUrl, pyLen, pyRepr } from "./py.mts";

export const SCP_REMOTE = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?)$/;
const REMOTE_PATH = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;

export function validateRemoteUrl(url: unknown, policy: GitPolicy): string {
  if (typeof url !== "string" || !url || pyLen(url) > 2048 || url.includes("\0")) {
    throw new BrokerError("remote URL is missing or malformed");
  }
  const scp = SCP_REMOTE.exec(url);
  if (scp !== null) {
    const host = (scp[1] ?? "").toLowerCase();
    if (!policy.allowedRemoteSchemes.includes("ssh")) throw new BrokerError("SSH remotes are not allowed by Git broker policy");
    if (!policy.allowedRemoteHosts.includes(host)) throw new BrokerError(`remote host is not allowed: ${host}`);
    return url;
  }
  const parsed = new ParsedUrl(url);
  const scheme = parsed.scheme.toLowerCase();
  if (!policy.allowedRemoteSchemes.includes(scheme)) {
    throw new BrokerError(`remote scheme is not allowed: ${scheme || "missing"}`);
  }
  const hostname = parsed.hostname;
  if (hostname === null || !policy.allowedRemoteHosts.includes(hostname.toLowerCase())) {
    throw new BrokerError(`remote host is not allowed: ${pyRepr(hostname)}`);
  }
  if (parsed.password !== null || parsed.query || parsed.fragment) {
    throw new BrokerError("remote URL credentials, query strings, and fragments are denied");
  }
  if (scheme === "https") {
    if (parsed.username !== null || (parsed.port !== null && parsed.port !== 443)) {
      throw new BrokerError("HTTPS remote must not contain userinfo or a custom port");
    }
  } else if (scheme === "ssh") {
    if (parsed.username !== "git" || (parsed.port !== null && parsed.port !== 22)) {
      throw new BrokerError("SSH remote must use the git user and standard port");
    }
  } else {
    throw new BrokerError(`remote scheme is not supported: ${scheme}`);
  }
  if (!REMOTE_PATH.test(parsed.path)) throw new BrokerError("remote URL must name one owner/repository path");
  return url;
}
