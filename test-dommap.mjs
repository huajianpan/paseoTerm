import { DatabaseSync } from "node:sqlite";
import worker, { SCHEMA, _resetInit, ensureInit, _dommapForTests } from "./worker/worker.js";
import {
  DEFAULT_PLATFORM_DOMAIN, DEFAULT_SERVICE_DOMAINS, SVC_SESSION_COOKIE, allowedServiceDomains, dommapEnabled, forwardedHost, hostUsesDomainPool,
  normalizeDomainPool, normalizeServiceEntry, normalizeSlug, parseServiceHost, resolveServiceHost, safeNextPath,
  serviceAllowsDomain, serviceParentCookieDomain, serviceSubdomainLinks,
} from "./worker/dommap.js";
import { adaptSvcRoute, parseSvcRoute } from "./worker/svc-proxy.js";
import { assertScopedHttpUrl, DeviceScopeError } from "./worker/device-scope.js";

const PLATFORM = "https://paseoterm.example.com";
const TOKEN = "dommap-fixture-token-not-a-secret";
const POOL = ["example.com", "svc.example.com"];
const WEB_UI_SESSION_COOKIE = "__Host-" + "mesh_v2_session";

function memoryD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const wrap = (sql, params = []) => ({
    bind: (...values) => wrap(sql, values),
    async run() { return { meta: sqlite.prepare(sql).run(...params) }; },
    async all() { return { results: sqlite.prepare(sql).all(...params) }; },
    async first() { return sqlite.prepare(sql).get(...params) ?? null; },
  });
  return {
    sqlite,
    prepare: (sql) => wrap(sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function setCookies(response) {
  if (typeof response.headers.getSetCookie === "function") return response.headers.getSetCookie();
  const raw = response.headers.get("set-cookie");
  return raw ? [raw] : [];
}

function cookiePair(setCookie) {
  return String(setCookie || "").split(";", 1)[0];
}

function responseCookie(response, name) {
  return setCookies(response).find((value) => value.startsWith(name + "=")) || "";
}

export async function runDommapPins(check) {
  console.log("== DOMMAP: service host mapping ==");
  check("DOMMAP slug normalization folds punctuation and unicode",
    normalizeSlug("  Alpha  Box / 01  ") === "alpha-box-01" && normalizeSlug("Café Node") === "cafe-node");
  check("DOMMAP settings default to the dual-domain pool and platform domain",
    JSON.stringify(DEFAULT_SERVICE_DOMAINS) === JSON.stringify(["svc.example.com"]) && DEFAULT_PLATFORM_DOMAIN === "paseoterm.svc.example.com");
  check("DOMMAP forwarded host prefers x-forwarded-host and strips ports",
    forwardedHost(new Headers({ host: "ignored.test", "x-forwarded-host": "Alpha-3000.example.com.BEST:443" })) === "alpha-3000.example.com"
      && forwardedHost(new Headers({ host: "fallback.test:8443" })) === "fallback.test");

  const parsed = parseServiceHost("Alpha-Box-4000.example.com.", POOL);
  check("DOMMAP service hosts parse only the configured pool and port shape",
    parsed?.host === "alpha-box-4000.example.com" && parsed.slug === "alpha-box" && parsed.port === 4000
      && parseServiceHost("alpha-0.example.com", POOL) === null
      && parseServiceHost("alpha-99999.example.com", POOL) === null
      && parseServiceHost("alpha.example.test", POOL) === null
      && parseServiceHost("alpha-4000.example.com", []) === null);
  check("DOMMAP allowed domains default to all, intersect in pool order, and fail closed for []",
    serviceAllowsDomain({ allowedDomains: null }, "example.com")
      && serviceAllowsDomain({ allowedDomains: null }, "svc.example.com")
      && serviceAllowsDomain({ allowedDomains: ["svc.example.com"] }, "svc.example.com")
      && !serviceAllowsDomain({ allowedDomains: ["svc.example.com"] }, "example.com")
      && !serviceAllowsDomain({ allowedDomains: [] }, "example.com")
      && JSON.stringify(allowedServiceDomains({ allowedDomains: ["example.com"] }, POOL)) === JSON.stringify(["example.com"]));
  check("DOMMAP links preserve pool priority, intersect allowed domains, and carry entry paths",
    JSON.stringify(serviceSubdomainLinks({ port: 6080, path: "/app?x=1", allowedDomains: null }, POOL, "Alpha Box"))
      === JSON.stringify(["https://alpha-box-6080.example.com/app?x=1", "https://alpha-box-6080.svc.example.com/app?x=1"])
      && JSON.stringify(serviceSubdomainLinks({ port: 6080, path: "/", allowedDomains: ["svc.example.com"] }, POOL, "Alpha Box"))
        === JSON.stringify(["https://alpha-box-6080.svc.example.com/"])
      && serviceSubdomainLinks({ port: 6080, path: "/", allowedDomains: [] }, POOL, "Alpha Box").length === 0
      && serviceSubdomainLinks({ port: 6080, path: "/", allowedDomains: null }, [], "Alpha Box").length === 0);
  const vncPath = "/vnc.html?path=svc%2Fsrv_alpha%2F6080%2Fwebsockify&autoconnect=true";
  check("DOMMAP noVNC entry paths drop the /svc prefix segments",
    normalizeServiceEntry(vncPath) === "/vnc.html?path=websockify&autoconnect=true"
      && serviceSubdomainLinks({ port: 6080, path: vncPath, allowedDomains: null }, ["example.com"], "Alpha Box")[0]
        === "https://alpha-box-6080.example.com/vnc.html?path=websockify&autoconnect=true");
  check("DOMMAP parent-cookie domain and enablement follow current settings",
    serviceParentCookieDomain("paseoterm.example.com", POOL) === "example.com"
      && serviceParentCookieDomain("paseoterm.svc.example.com", POOL) === "svc.example.com"
      && serviceParentCookieDomain("paseoterm.example.test", POOL) === ""
      && dommapEnabled({ platformDomain: DEFAULT_PLATFORM_DOMAIN, serviceDomains: POOL })
      && !dommapEnabled({ platformDomain: "", serviceDomains: POOL })
      && !dommapEnabled({ platformDomain: DEFAULT_PLATFORM_DOMAIN, serviceDomains: [] })
      && hostUsesDomainPool("deep.evil.example.com", POOL)
      && !hostUsesDomainPool("example.com.evil.test", POOL));
  check("DOMMAP next paths stay relative and reject protocol-relative escapes",
    safeNextPath("/dash?q=1#x") === "/dash?q=1#x"
      && safeNextPath("//evil.test/") === "/"
      && safeNextPath("/\\evil.test/") === "/"
      && safeNextPath("https://evil.test/") === "/");

  const peerRows = [
    { server_id: "srv_alpha", name: "Alpha Box", kind: "paseo" },
    { server_id: "srv_beta", name: "Beta Box", kind: "paseo" },
    { server_id: "srv_twin_a", name: "Twin Node", kind: "paseo" },
    { server_id: "srv_twin_b", name: "Twin Node", kind: "paseo" },
    { server_id: "srv_ssh", name: "SSH Box", kind: "ssh" },
  ];
  const serviceRows = [
    { peer_id: "srv_alpha", name: "Grafana", port: 3000, allowed_domains: null },
    { peer_id: "srv_beta", name: "Grafana", port: 3000, allowed_domains: '["svc.example.com"]' },
    { peer_id: "srv_alpha", name: "Only Qzz", port: 9090, allowed_domains: '["svc.example.com"]' },
    { peer_id: "srv_alpha", name: "Closed", port: 7070, allowed_domains: "[]" },
    { peer_id: "srv_alpha", name: "TwinSvc", port: 6000, allowed_domains: null },
    { peer_id: "srv_beta", name: "TwinSvc", port: 6000, allowed_domains: null },
  ];
  const resolve = (host) => resolveServiceHost(peerRows, serviceRows, parseServiceHost(host, POOL));
  check("DOMMAP resolution prefers a device slug for arbitrary ports",
    resolve("alpha-box-4321.example.com").status === 200 && resolve("alpha-box-4321.example.com").peerId === "srv_alpha");
  check("DOMMAP device-slug matches still honor a port mark's domain allowlist",
    resolve("alpha-box-7070.example.com").status === 404);
  check("DOMMAP service-name fallback is unique after domain filtering",
    resolve("grafana-3000.example.com").status === 200 && resolve("grafana-3000.example.com").peerId === "srv_alpha"
      && resolve("grafana-3000.svc.example.com").status === 409 && resolve("grafana-3000.svc.example.com").candidates.length === 2);
  check("DOMMAP allowed-domain mismatches become 404 and [] disables every domain",
    resolve("only-qzz-9090.example.com").status === 404
      && resolve("only-qzz-9090.svc.example.com").status === 200
      && resolve("closed-7070.example.com").status === 404
      && resolve("closed-7070.svc.example.com").status === 404);
  check("DOMMAP ambiguous service names return candidates and misses return 404",
    resolve("twinsvc-6000.example.com").status === 409 && resolve("missing-1234.example.com").status === 404);
  check("DOMMAP ambiguous device names return 409 while SSH devices resolve for an explicit error",
    resolve("twin-node-6000.example.com").status === 409 && resolve("ssh-box-22.example.com").status === 200
      && resolve("ssh-box-22.example.com").peer.kind === "ssh");

  const DB = memoryD1();
  const pending = [];
  const ctx = { waitUntil: (promise) => pending.push(Promise.resolve(promise)) };
  const roomCalls = [];
  const ROOMS = {
    idFromName: (name) => name,
    get: () => ({
      async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (!url.pathname.startsWith("/svc/")) return Response.json({ ok: true });
        const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
        roomCalls.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body });
        return new Response("room-proxy", { status: 200, headers: { "content-type": "text/plain" } });
      },
    }),
  };
  const env = { DB, MESH_TOKEN: TOKEN, WORKER_ORIGIN: PLATFORM, ROOMS };
  const call = async (url, { method = "GET", headers = {}, body, xfh } = {}) => {
    const outgoing = new Headers(headers);
    if (xfh) outgoing.set("x-forwarded-host", xfh);
    const init = { method, headers: outgoing };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    const response = await worker.fetch(new Request(url, init), env, ctx);
    await Promise.allSettled(pending.splice(0));
    return response;
  };
  const api = (path, options = {}) => call(PLATFORM + path, options);
  const service = (host, path, options = {}) => call("https://mesh.fixture" + path, { ...options, xfh: host });
  const auth = { authorization: "Bearer " + TOKEN };
  const svcCalls = () => roomCalls.filter((entry) => new URL(entry.url).pathname.startsWith("/svc/"));

  try {
    _resetInit();
    await ensureInit(env);
    const created = Date.now();
    const addPeer = DB.sqlite.prepare("INSERT INTO peers (server_id, name, at_name, kind) VALUES (?, ?, ?, ?)");
    addPeer.run("srv_alpha", "Alpha Box", "alpha", "paseo");
    addPeer.run("srv_beta", "Beta Box", "beta", "paseo");
    addPeer.run("srv_twin_a", "Twin Node", "twin-a", "paseo");
    addPeer.run("srv_twin_b", "Twin Node", "twin-b", "paseo");
    addPeer.run("srv_ssh", "SSH Box", "ssh-box", "ssh");
    addPeer.run("srv_outside", "Outside Box", "outside", "paseo");
    const addService = DB.sqlite.prepare(`INSERT INTO peer_services
      (peer_id, name, port, path, is_public, visibility, allowed_domains, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    addService.run("srv_alpha", "Grafana", 3000, "/dash?tab=1", 0, "private", null, created);
    addService.run("srv_beta", "Grafana", 3000, "/other", 0, "private", '["svc.example.com"]', created);
    addService.run("srv_alpha", "Only Qzz", 9090, "/dash", 0, "private", '["svc.example.com"]', created);
    addService.run("srv_alpha", "Closed", 7070, "/", 0, "private", "[]", created);
    addService.run("srv_alpha", "TwinSvc", 6000, "/", 0, "private", null, created);
    addService.run("srv_beta", "TwinSvc", 6000, "/", 0, "private", null, created);
    addService.run("srv_alpha", "Public UI", 4000, "/", 1, "public", null, created);
    addService.run("srv_ssh", "Admin", 22, "/", 0, "private", null, created);
    DB.sqlite.prepare(`INSERT INTO svc_candidates
      (peer_id, port, proto, process, kind, detail, first_seen, last_seen) VALUES ('srv_alpha', 6060, 'tcp', 'web', 'http', '200', ?, ?)`)
      .run(created, created);

    const defaults = await (await api("/api/services/settings", { headers: auth })).json();
    check("DOMMAP API settings expose qzz defaults",
      JSON.stringify(defaults.settings?.serviceDomains) === JSON.stringify(DEFAULT_SERVICE_DOMAINS)
        && defaults.settings?.platformDomain === DEFAULT_PLATFORM_DOMAIN);
    let settingsResponse = await api("/api/services/settings", {
      method: "PUT", headers: { ...auth, "content-type": "application/json" },
      body: { autoForward: false, autoPublic: false, serviceDomains: POOL, platformDomain: "paseoterm.example.com" },
    });
    check("DOMMAP API settings persist the pool and platform domain", settingsResponse.status === 200);

    const addQzz = await api("/api/peers/srv_alpha/services", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: { name: "Qzz Only", port: 5050, path: "/x?y=1", allowedDomains: ["svc.example.com"] },
    });
    const addQzzBody = await addQzz.json();
    check("DOMMAP service API stores an explicit allowlist and returns intersect links",
      addQzz.status === 201
        && JSON.stringify(addQzzBody.service?.allowedDomains) === JSON.stringify(["svc.example.com"])
        && JSON.stringify(addQzzBody.service?.subdomainLinks) === JSON.stringify(["https://alpha-box-5050.svc.example.com/x?y=1"]));
    const patchClosed = await api("/api/peers/srv_alpha/services?name=Qzz%20Only", {
      method: "PATCH", headers: { ...auth, "content-type": "application/json" },
      body: { name: "Qzz Only", port: 5050, path: "/x?y=1", allowedDomains: [] },
    });
    const patchClosedBody = await patchClosed.json();
    check("DOMMAP PATCH can disable subdomains with [] and round-trips that value",
      patchClosed.status === 200 && JSON.stringify(patchClosedBody.service?.allowedDomains) === "[]"
        && patchClosedBody.service?.subdomainLinks?.length === 0
        && DB.sqlite.prepare("SELECT allowed_domains FROM peer_services WHERE peer_id='srv_alpha' AND name='Qzz Only'").get().allowed_domains === "[]");
    const addAll = await (await api("/api/peers/srv_alpha/services", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: { name: "All Domains", port: 5051, path: "/" },
    })).json();
    check("DOMMAP omitted allowedDomains defaults to all pool domains",
      addAll.service?.allowedDomains === null && addAll.service?.subdomainLinks?.length === 2);
    const internalInput = _dommapForTests.peerServiceInput({ name: "Tool Omitted", port: 5052, path: "/", allowedDomains: undefined });
    check("DOMMAP platform_service omit semantics survive an undefined object property",
      internalInput?.allowedDomains === null && internalInput?.allowedDomainsProvided === false);
    check("DOMMAP domain-pool 0 entries are empty items",
      JSON.stringify(_dommapForTests.svcDomainPoolInput("example.com\n0\nsvc.example.com")) === JSON.stringify(POOL)
        && JSON.stringify(_dommapForTests.svcDomainPoolInput(["0"])) === "[]");

    const listBody = await (await api("/api/peers/srv_alpha/services", { headers: auth })).json();
    const publicView = listBody.services.find((item) => item.name === "Public UI");
    const candidateView = listBody.candidates.find((item) => item.port === 6060);
    check("DOMMAP service list returns pool links for marks and unregistered candidates",
      publicView?.subdomainLinks?.length === 2 && candidateView?.subdomainLinks?.[0] === "https://alpha-box-6060.example.com/");
    check("DOMMAP service views hide links when platform exchange is disabled",
      _dommapForTests.serviceView({ name: "x", port: 1, path: "/", allowedDomains: null }, { name: "Alpha Box", kind: "paseo" },
        { platformDomain: "", serviceDomains: POOL }).subdomainLinks.length === 0);

    const publicPost = await service("public-ui-4000.example.com", "/submit?x=1", {
      method: "POST", headers: { "content-type": "text/plain" }, body: "payload",
    });
    const publicCall = svcCalls().at(-1);
    check("DOMMAP public service proxies method, path, query and body without auth",
      publicPost.status === 200 && publicCall?.method === "POST" && publicCall?.body === "payload"
        && new URL(publicCall.url).pathname === "/svc/srv_alpha/4000/submit"
        && new URL(publicCall.url).search === "?x=1" && publicCall.headers["x-mesh-dommap"] === "1");
    const upgrade = await service("public-ui-4000.example.com", "/ws?room=1", {
      headers: { upgrade: "websocket", connection: "upgrade" },
    });
    const upgradeCall = svcCalls().at(-1);
    check("DOMMAP service host preserves WebSocket upgrade and query mapping",
      upgrade.status === 200 && upgradeCall?.headers.upgrade === "websocket"
        && new URL(upgradeCall.url).pathname === "/svc/srv_alpha/4000/ws" && new URL(upgradeCall.url).search === "?room=1");
    const directRoute = parseSvcRoute("/svc/srv_alpha/4000/foo");
    const adapted = adaptSvcRoute(new Request("https://mesh-room/svc/srv_alpha/4000/foo?x=1", {
      headers: { "x-mesh-dommap": "1" },
    }), directRoute);
    check("DOMMAP inner svc route rewrites the prefix to root while keeping the service path",
      adapted.path === "/foo" && adapted.prefix === "/" && adaptSvcRoute(new Request("https://mesh-room/svc/srv_alpha/4000/foo"), directRoute).prefix === "/svc/srv_alpha/4000/");
    const directCall = await api("/svc/srv_alpha/4000/direct", {
      headers: { ...auth, "x-mesh-dommap": "1" },
    });
    check("DOMMAP direct /svc strips the internal root-rewrite marker",
      directCall.status === 200 && svcCalls().at(-1)?.headers["x-mesh-dommap"] === undefined);

    const unauthorized = await service("grafana-3000.example.com", "/dash");
    check("DOMMAP private service without auth returns JSON 401 for non-HTML clients",
      unauthorized.status === 401 && unauthorized.headers.get("www-authenticate") === "Bearer"
        && (await unauthorized.json()).error === "unauthorized");
    const wrongBearer = await service("grafana-3000.example.com", "/dash", {
      headers: { authorization: "Bearer wrong", accept: "application/json" },
    });
    check("DOMMAP private service rejects a wrong Bearer", wrongBearer.status === 401);
    const bearerCall = await service("grafana-3000.example.com", "/dash?tab=1", { headers: auth });
    check("DOMMAP private service accepts the platform Bearer directly",
      bearerCall.status === 200 && new URL(svcCalls().at(-1).url).pathname === "/svc/srv_alpha/3000/dash");
    const browserChallenge = await service("grafana-3000.example.com", "/dash?tab=1", { headers: { accept: "text/html" } });
    const challenge = new URL(browserChallenge.headers.get("location") || "https://invalid.test/");
    check("DOMMAP browser challenge returns to the configured platform ticket endpoint with host and next",
      browserChallenge.status === 302 && challenge.origin === "https://paseoterm.example.com"
        && challenge.pathname === "/api/dommap/ticket" && challenge.searchParams.get("host") === "grafana-3000.example.com"
        && challenge.searchParams.get("next") === "/dash?tab=1");

    const closedQzz = await service("closed-7070.example.com", "/", { headers: { ...auth, accept: "application/json" } });
    check("DOMMAP service allowlist rejects a configured domain with 404 before auth",
      closedQzz.status === 404 && (await closedQzz.json()).error === "service_not_found");
    const onlyQzzWrong = await service("only-qzz-9090.example.com", "/", { headers: { ...auth, accept: "application/json" } });
    const onlyQzzRight = await service("only-qzz-9090.svc.example.com", "/", { headers: auth });
    check("DOMMAP allowlist is evaluated per hostname", onlyQzzWrong.status === 404 && onlyQzzRight.status === 200);
    const ambiguous = await service("grafana-3000.svc.example.com", "/", { headers: { ...auth, accept: "application/json" } });
    check("DOMMAP ambiguous service-name hosts return 409 with candidates",
      ambiguous.status === 409 && (await ambiguous.json()).error === "service_ambiguous");
    const sshJson = await service("ssh-box-22.example.com", "/", { headers: { ...auth, accept: "application/json" } });
    check("DOMMAP SSH peer subdomains return an explicit unsupported error",
      sshJson.status === 400 && (await sshJson.json()).error === "ssh_service_unsupported");

    const ticketHost = "only-qzz-9090.svc.example.com";
    const unauthGate = await service(ticketHost, "/dash?mode=1", { headers: { accept: "text/html" } });
    const gateLocation = new URL(unauthGate.headers.get("location") || "https://invalid.test/");
    const jsonTicket = await api(`/api/dommap/ticket?${new URLSearchParams({ host: ticketHost, next: "/dash?mode=1" })}`, {
      headers: { ...auth, accept: "application/json" },
    });
    const issued = await jsonTicket.json();
    check("DOMMAP JSON ticket exchange uses Bearer auth and returns host/expiry metadata",
      jsonTicket.status === 200 && issued.host === ticketHost && issued.ticket?.startsWith("v1.")
        && Number.isInteger(issued.expires) && issued.expires > Math.floor(Date.now() / 1000));
    const jsonUnauthorized = await api(`/api/dommap/ticket?${new URLSearchParams({ host: ticketHost })}`, { headers: { accept: "application/json" } });
    check("DOMMAP JSON ticket endpoint fails closed without auth and without an HTML redirect",
      jsonUnauthorized.status === 401 && (await jsonUnauthorized.json()).error === "unauthorized");
    const htmlTicket = await api(`/api/dommap/ticket?${new URLSearchParams({ host: ticketHost, next: "/dash?mode=1" })}`, {
      headers: { ...auth, accept: "text/html" },
    });
    const ticketAuth = new URL(htmlTicket.headers.get("location") || "https://invalid.test/");
    check("DOMMAP browser ticket redirect targets the exact service host",
      htmlTicket.status === 302 && ticketAuth.origin === "https://" + ticketHost && ticketAuth.pathname === "/.mesh-auth"
        && ticketAuth.searchParams.get("next") === "/dash?mode=1" && !!ticketAuth.searchParams.get("ticket")
        && gateLocation.searchParams.get("host") === ticketHost);
    const exchange = await service(ticketHost, ticketAuth.pathname + ticketAuth.search, { headers: { accept: "text/html" } });
    const serviceCookie = responseCookie(exchange, SVC_SESSION_COOKIE);
    check("DOMMAP ticket callback sets a host-only service cookie and redirects to next",
      exchange.status === 302 && exchange.headers.get("location") === `https://${ticketHost}/dash?mode=1`
        && /HttpOnly/i.test(serviceCookie) && /Secure/i.test(serviceCookie) && /SameSite=Lax/i.test(serviceCookie)
        && !/Domain=/i.test(serviceCookie));
    const replay = await service(ticketHost, ticketAuth.pathname + ticketAuth.search, { headers: { accept: "text/html" } });
    check("DOMMAP tickets are one-time", replay.status === 403);
    const cookieCall = await service(ticketHost, "/dash?mode=1", { headers: { cookie: cookiePair(serviceCookie) } });
    check("DOMMAP host-only service cookie authenticates the private service", cookieCall.status === 200);
    const wrongPeerTicket = await _dommapForTests.issueDommapTicket(env, { host: ticketHost, peerId: "srv_beta", port: 3000 });
    const wrongPeerExchange = await service(ticketHost, `/.mesh-auth?${new URLSearchParams({ ticket: wrongPeerTicket.ticket, next: "/" })}`, {
      headers: { accept: "text/html" },
    });
    check("DOMMAP ticket peer/port binding is enforced at the callback", wrongPeerExchange.status === 403);
    const at = Date.now();
    const expiring = await _dommapForTests.issueDommapTicket(env, { host: ticketHost, peerId: "srv_alpha", port: 9090, at });
    check("DOMMAP tickets expire within 60 seconds and cannot cross hostnames",
      (await _dommapForTests.verifyDommapTicket(env, expiring.ticket, ticketHost, at + 59_000))?.p === "srv_alpha"
        && (await _dommapForTests.verifyDommapTicket(env, expiring.ticket, ticketHost, at + 61_000)) === null
        && (await _dommapForTests.verifyDommapTicket(env, expiring.ticket, "grafana-3000.example.com", at)) === null);
    const claimPayload = await _dommapForTests.verifyDommapTicket(env, expiring.ticket, ticketHost, at);
    check("DOMMAP ticket claims are single-use at the storage layer",
      await _dommapForTests.claimDommapTicket(env, claimPayload, at) && !(await _dommapForTests.claimDommapTicket(env, claimPayload, at)));

    const parentCookie = await _dommapForTests.issueDommapParentCookie(env, { serviceDomains: POOL, platformDomain: "paseoterm.example.com" });
    check("DOMMAP login-time parent cookie is scoped to the platform registrable domain",
      /mesh_svc=/.test(parentCookie) && /Domain=\.example.com\.best/i.test(parentCookie) && /Path=\//i.test(parentCookie)
        && /HttpOnly/i.test(parentCookie) && /Secure/i.test(parentCookie) && /SameSite=Lax/i.test(parentCookie));
    const parentCall = await service("grafana-3000.example.com", "/dash", { headers: { cookie: cookiePair(parentCookie) } });
    const qzzParent = await service("only-qzz-9090.svc.example.com", "/dash", {
      headers: { cookie: cookiePair(parentCookie), accept: "text/html" },
    });
    check("DOMMAP mesh_svc auto-auth works on example.com and does not apply to qzz",
      parentCall.status === 200 && qzzParent.status === 302);
    const platformWithParent = await api("/api/peers", { headers: { cookie: cookiePair(parentCookie) } });
    check("DOMMAP mesh_svc never authenticates the platform API", platformWithParent.status === 401);
    const svcPathWithParent = await api("/svc/srv_alpha/3000/dash", { headers: { cookie: cookiePair(parentCookie) } });
    check("DOMMAP mesh_svc remains valid for the /svc path form", svcPathWithParent.status === 200);

    const v2Login = await api("/api/session", {
      method: "POST", headers: { origin: PLATFORM, "content-type": "application/json" }, body: { token: TOKEN },
    });
    const loginParent = responseCookie(v2Login, "mesh_svc");
    check("DOMMAP V2 login sets mesh_svc alongside the host-only platform session",
      v2Login.status === 200 && !!loginParent && /Domain=\.example.com\.best/i.test(loginParent)
        && setCookies(v2Login).some((value) => value.startsWith(WEB_UI_SESSION_COOKIE) && !/Domain=/i.test(value)));
    const v2Logout = await api("/api/session", { method: "DELETE", headers: { origin: PLATFORM } });
    const clearedParent = responseCookie(v2Logout, "mesh_svc");
    check("DOMMAP V2 logout clears mesh_svc on the same parent domain", v2Logout.status === 204
      && /Max-Age=0/i.test(clearedParent) && /Domain=\.example.com\.best/i.test(clearedParent));
    const classicLogin = await api("/api/login", {
      method: "POST", headers: { "content-type": "application/json" }, body: { token: TOKEN },
    });
    check("DOMMAP legacy login also seeds mesh_svc", classicLogin.status === 200
      && /Domain=\.example.com\.best/i.test(responseCookie(classicLogin, "mesh_svc")));

    const beforeDisabled = svcCalls().length;
    const disablePool = await api("/api/services/settings", {
      method: "PUT", headers: { ...auth, "content-type": "application/json" },
      body: { serviceDomains: [], platformDomain: DEFAULT_PLATFORM_DOMAIN },
    });
    const poolDisabledCall = await service("public-ui-4000.example.com", "/", { headers: { accept: "text/html" } });
    check("DOMMAP clearing the domain pool disables service-host routing",
      disablePool.status === 200 && poolDisabledCall.status === 503
        && svcCalls().length === beforeDisabled);
    const zeroPool = await (await api("/api/services/settings", {
      method: "PUT", headers: { ...auth, "content-type": "application/json" },
      body: { serviceDomains: ["0"], platformDomain: DEFAULT_PLATFORM_DOMAIN },
    })).json();
    check("DOMMAP settings accept 0 as an empty domain-pool item", JSON.stringify(zeroPool.settings?.serviceDomains) === "[]");
    const invalidDomain = await api("/api/services/settings", {
      method: "PUT", headers: { ...auth, "content-type": "application/json" },
      body: { serviceDomains: ["bad domain"], platformDomain: DEFAULT_PLATFORM_DOMAIN },
    });
    check("DOMMAP settings reject malformed domains", invalidDomain.status === 400);
    const disablePlatform = await api("/api/services/settings", {
      method: "PUT", headers: { ...auth, "content-type": "application/json" },
      body: { serviceDomains: POOL, platformDomain: "" },
    });
    const platformDisabledList = await (await api("/api/peers/srv_alpha/services", { headers: auth })).json();
    const platformDisabledTicket = await api(`/api/dommap/ticket?${new URLSearchParams({ host: "grafana-3000.example.com" })}`, {
      headers: { ...auth, accept: "application/json" },
    });
    check("DOMMAP clearing the platform domain disables links and JSON ticket issuance",
      disablePlatform.status === 200 && platformDisabledList.services.every((item) => item.subdomainLinks.length === 0)
        && platformDisabledList.candidates.every((item) => item.subdomainLinks.length === 0) && platformDisabledTicket.status === 503);
    await api("/api/services/settings", {
      method: "PUT", headers: { ...auth, "content-type": "application/json" },
      body: { serviceDomains: POOL, platformDomain: DEFAULT_PLATFORM_DOMAIN },
    });

    const scope = new Set(["srv_alpha"]);
    const scopeSettings = (await (await api("/api/services/settings", { headers: auth })).json()).settings;
    const scopeAllows = async (url) => {
      try { await assertScopedHttpUrl(env, scope, new URL(url), new Headers(), PLATFORM, scopeSettings); return true; }
      catch (error) { return error instanceof DeviceScopeError ? false : Promise.reject(error); }
    };
    check("DOMMAP SCOPE allows an in-scope service subdomain",
      await scopeAllows("https://public-ui-4000.example.com/file"));
    check("DOMMAP SCOPE blocks out-of-scope, unknown, disallowed, malformed-pool and platform hosts",
      !(await scopeAllows("https://beta-box-4321.example.com/"))
        && !(await scopeAllows("https://missing-1234.example.com/"))
        && !(await scopeAllows("https://only-qzz-9090.example.com/"))
        && !(await scopeAllows("https://deep.evil.example.com/"))
        && !(await scopeAllows(PLATFORM + "/api/peers")));
    check("DOMMAP SCOPE still allows ordinary public HTTP and blocks out-of-scope /svc paths",
      await scopeAllows("https://public.example.test/") && !(await scopeAllows("https://mirror.example.test/svc/srv_beta/3000/")));
  } finally {
    DB.sqlite.close();
    _resetInit();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let passed = 0, failed = 0;
  await runDommapPins((label, ok, extra) => {
    if (ok) passed++;
    else failed++;
    console.log((ok ? "ok - " : "FAIL - ") + label, extra === undefined ? "" : JSON.stringify(extra));
  });
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = Number(failed > 0);
}
