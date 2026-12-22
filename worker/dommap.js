export const DEFAULT_SERVICE_DOMAINS = Object.freeze(["paseoterm.dpdns.org"]);
export const DEFAULT_PLATFORM_DOMAIN = "paseoterm.example.pages.dev";
export const SVC_TICKET_TTL_MS = 60_000;
export const SVC_SESSION_MAX_AGE = 8 * 60 * 60;
export const SVC_SESSION_COOKIE = "__Host-mesh_svc_session";
export const SVC_PARENT_COOKIE = "mesh_svc";

const MAX_DOMAINS = 50;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeDomain(value) {
  const domain = String(value ?? "").trim().toLowerCase().replace(/\.+$/, "");
  if (!domain || domain === "0" || !DOMAIN_RE.test(domain)) return "";
  return domain;
}

export function normalizeDomainPool(value) {
  let items = value;
  if (typeof items === "string") {
    const text = items.trim();
    if (!text || text === "0") return [];
    if (text.startsWith("[")) {
      try { items = JSON.parse(text); } catch { return []; }
    } else {
      items = text.split(/[\s,]+/);
    }
  }
  if (!Array.isArray(items)) return [];
  const domains = [];
  for (const item of items) {
    const domain = normalizeDomain(item);
    if (domain && !domains.includes(domain)) domains.push(domain);
    if (domains.length >= MAX_DOMAINS) break;
  }
  return domains;
}

export function parseStoredDomainPool(value) {
  if (value === null || value === undefined || value === "") return [];
  try { return normalizeDomainPool(typeof value === "string" ? JSON.parse(value) : value); }
  catch { return []; }
}

export function parseAllowedDomains(value) {
  if (value === null || value === undefined || value === "") return null;
  let items = value;
  if (typeof items === "string") {
    const text = items.trim();
    if (!text) return null;
    try { items = JSON.parse(text); } catch { return []; }
  }
  if (!Array.isArray(items)) return [];
  return normalizeDomainPool(items);
}

export function normalizeSlug(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function forwardedHost(headers) {
  return String(headers.get("x-forwarded-host") || headers.get("host") || "")
    .split(",", 1)[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
}

export function parseServiceHost(host, domainPool) {
  const domains = normalizeDomainPool(domainPool).sort((left, right) => right.length - left.length);
  const normalized = String(host || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return null;
  for (const domain of domains) {
    const suffix = "." + domain;
    if (!normalized.endsWith(suffix)) continue;
    const prefix = normalized.slice(0, -suffix.length);
    const match = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-([1-9][0-9]{0,4})$/.exec(prefix);
    if (!match) continue;
    const port = Number(match[2]);
    const slug = normalizeSlug(match[1]);
    if (slug && port >= 1 && port <= 65535) return { host: normalized, domain, slug, port };
  }
  return null;
}

export function serviceHostname(peerName, port, domain) {
  const slug = normalizeSlug(peerName);
  const normalized = normalizeDomain(domain);
  return slug && Number.isInteger(port) && port >= 1 && port <= 65535 && normalized
    ? `${slug}-${port}.${normalized}` : "";
}

export function serviceParentCookieDomain(platformDomain, domainPool) {
  const platform = normalizeDomain(platformDomain);
  if (!platform) return "";
  return normalizeDomainPool(domainPool)
    .filter((domain) => platform === domain || platform.endsWith(`.${domain}`))
    .sort((left, right) => left.length - right.length)[0] || "";
}

export function dommapEnabled(settings) {
  return normalizeDomainPool(settings?.serviceDomains).length > 0
    && !!normalizeDomain(settings?.platformDomain);
}

export function hostUsesDomainPool(host, domainPool) {
  const normalized = String(host || "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
  if (!normalized) return false;
  return normalizeDomainPool(domainPool).some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

export function serviceAllowsDomain(service, domain) {
  const allowed = service?.allowedDomains ?? service?.allowed_domains;
  if (allowed === null || allowed === undefined || allowed === "") return true;
  const parsed = Array.isArray(allowed) ? normalizeDomainPool(allowed) : parseAllowedDomains(allowed);
  return parsed === null || parsed.includes(normalizeDomain(domain));
}

export function allowedServiceDomains(service, domainPool) {
  const pool = normalizeDomainPool(domainPool);
  const allowed = service?.allowedDomains ?? service?.allowed_domains;
  if (allowed === null || allowed === undefined || allowed === "") return pool;
  const parsed = Array.isArray(allowed) ? normalizeDomainPool(allowed) : parseAllowedDomains(allowed);
  if (parsed === null) return pool;
  return pool.filter((domain) => parsed.includes(domain));
}

function candidate(peer, port) {
  return { peerId: peer.serverId || peer.server_id, peerName: peer.name || peer.atName || peer.peerName || "", port };
}

function uniqueCandidates(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.peerId}|${item.port}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveServiceHost(peers, services, parsed) {
  if (!parsed) return { status: 404 };
  const peerRows = Array.isArray(peers) ? peers : [];
  const serviceRows = Array.isArray(services) ? services : [];
  const direct = peerRows.filter((peer) => normalizeSlug(peer.name || peer.atName) === parsed.slug);
  if (direct.length > 1) {
    return { status: 409, candidates: uniqueCandidates(direct.map((peer) => candidate(peer, parsed.port))) };
  }
  if (direct.length === 1) {
    const peer = direct[0];
    const peerId = peer.serverId || peer.server_id;
    const marks = serviceRows.filter((service) => (service.peerId || service.peer_id) === peerId
      && Number(service.port) === parsed.port);
    if (marks.length && !marks.some((service) => serviceAllowsDomain(service, parsed.domain))) {
      return { status: 404 };
    }
    return { status: 200, peer, peerId, port: parsed.port, service: null };
  }
  const matches = serviceRows.filter((service) => Number(service.port) === parsed.port
    && normalizeSlug(service.name) === parsed.slug && serviceAllowsDomain(service, parsed.domain));
  const unique = uniqueCandidates(matches.map((service) => {
    const peerId = service.peerId || service.peer_id;
    const peer = peerRows.find((row) => (row.serverId || row.server_id) === peerId) || { serverId: peerId, name: service.peerName || service.peer_name || peerId };
    return { ...candidate(peer, parsed.port), peerId, service };
  }));
  if (!unique.length) return { status: 404 };
  if (unique.length > 1) return { status: 409, candidates: unique.map(({ peerId, peerName, port }) => ({ peerId, peerName, port })) };
  const hit = unique[0];
  const peer = peerRows.find((row) => (row.serverId || row.server_id) === hit.peerId);
  if (!peer) return { status: 404 };
  return { status: 200, peer, peerId: hit.peerId, port: parsed.port, service: hit.service };
}

export function normalizeServiceEntry(path) {
  let entry = String(path || "/").trim() || "/";
  try {
    const target = new URL(entry, "https://mesh.invalid");
    const socketPath = target.searchParams.get("path") || "";
    const parts = socketPath.split("/");
    if (target.pathname === "/vnc.html" && parts.length === 4 && parts[0] === "svc" && parts[3] === "websockify") {
      let peerId = parts[1];
      try { peerId = decodeURIComponent(peerId); } catch {}
      if (peerId && /^\d{1,5}$/.test(parts[2])) {
        target.searchParams.set("path", "websockify");
        entry = target.pathname + target.search + target.hash;
      }
    }
  } catch {}
  return entry.startsWith("/") ? entry : "/" + entry;
}

export function serviceSubdomainLinks(service, domainPool, peerName) {
  const slug = normalizeSlug(peerName);
  const port = Number(service?.port);
  if (!slug || !Number.isInteger(port) || port < 1 || port > 65535) return [];
  const entry = normalizeServiceEntry(service.path);
  return allowedServiceDomains(service, domainPool)
    .map((domain) => `https://${slug}-${port}.${domain}${entry}`);
}

export function safeNextPath(value) {
  const next = String(value ?? "").trim() || "/";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /[\x00-\x1f\x7f]/.test(next)) return "/";
  try {
    const target = new URL(next, "https://mesh.invalid");
    if (target.origin !== "https://mesh.invalid") return "/";
    return target.pathname + target.search + target.hash;
  } catch { return "/"; }
}
