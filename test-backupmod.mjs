import { pbkdf2Sync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import worker, { SCHEMA } from "./worker/worker.js";
import { BACKUP_FORMAT } from "./worker/backup.js";

const fixture = {
  token: "FIXTURE_MESH_TOKEN_2789d8d6",
  master: "FIXTURE_MASTER_KEY_5430a4",
  key: "FIXTURE_AXONHUB_KEY_355318",
  header: "FIXTURE_HEADER_AUTH_c81fdd",
  pair: "FIXTURE_PAIR_LINK_6e028b",
  ssh: "FIXTURE_SSH_SECRET_d0361e",
  webhook: "FIXTURE_WEBHOOK_TOKEN_6cc44f",
};
const firstJob = "cronjob_aaaa0000-0000-4000-8000-000000000000";
const secondJob = "cronjob_bbbb0000-0000-4000-8000-000000000000";
const origin = "https://mesh.example";
const phrase = "fixture-only long backup phrase";

function memoryD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  let accesses = 0;
  const wrap = (sql, params = []) => ({
    bind: (...values) => wrap(sql, values),
    execute: () => {
      const statement = sqlite.prepare(sql);
      return sql.startsWith("SELECT") ? { results: statement.all(...params) } : { meta: statement.run(...params) };
    },
  });
  return {
    sqlite,
    accesses: () => accesses,
    prepare(sql) { accesses++; return wrap(sql); },
    batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const derive = (passphrase, salt) => pbkdf2Sync(passphrase, Buffer.from(salt, "base64"), BACKUP_FORMAT.iterations, 32, "sha256");
const additionalData = (file) => Buffer.from(JSON.stringify([
  file.format, file.version, file.kdf, file.iterations, file.cipher, file.createdAt, file.salt, file.iv,
]));
async function transform(file, key, operation, input) {
  const cipher = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [operation]);
  return Buffer.from(await crypto.subtle[operation]({ name: "AES-GCM", iv: Buffer.from(file.iv, "base64"), additionalData: additionalData(file) }, cipher, input));
}

function request(db, action, body, extraHeaders = {}) {
  return worker.fetch(new Request(`${origin}/api/backup/${action}`, {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "x-mesh-token": fixture.token, ...extraHeaders },
  }), { DB: db, MESH_TOKEN: fixture.token, SSH_MASTER_KEY: fixture.master, ROOMS: { idFromName() { throw new Error("backup used DO"); } } });
}

const read = (db, sql, ...params) => db.sqlite.prepare(sql).get(...params);
const run = (db, sql, ...params) => db.sqlite.prepare(sql).run(...params);
const spec = (command, notification, peerIds = ["srv_backup"]) => JSON.stringify({
  peerIds,
  schedule: { type: "cron", timezone: "UTC", expression: "0 9 * * *" }, timeoutSeconds: 60, retryCount: 0, retryDelaySeconds: 30,
  command, cwd: "/work", notification,
});
const insertJob = (db, jobId, config) => run(db, `INSERT INTO cron_jobs
  (id, name, peer_id, peer_name, kind, spec_json, enabled, next_at, revision, created, updated, origin)
  VALUES (?, 'Original job', 'srv_backup', 'Stack', 'command', ?, 1, 3000, 1, 10, 20, ?)`, jobId, config, origin);

export async function runBackupPins(check) {
  const source = memoryD1();
  const destination = memoryD1();
  try {
    run(source, `INSERT INTO peers (server_id, name, at_name, provider, providers, kind, agent_model, note, agent_mode, session_limit) VALUES
      ('srv_backup', 'Stack', 'stack', 'pi', '["pi"]', 'paseo', 'model-one', ?, 'plan', 111),
      ('srv_other', 'Other', 'other', '', '[]', 'ssh', '', '', '', 0),
      ('srv_create', 'New peer', 'new-peer', '', '[]', 'paseo', '', '', '', 0),
      ('srv_alias', 'Busy alias', 'taken', '', '[]', 'paseo', '', '', '', 0)`, fixture.token);
    run(source, `INSERT INTO peer_services (peer_id, name, port, path, allowed_domains, created) VALUES
      ('srv_backup', 'Local UI', 9123, '/app', '["svc.example.com"]', 12), ('srv_other', 'Should skip', 9110, '/', NULL, 12)`);
    run(source, "INSERT INTO paseo_cloud_peers (id, cwd, home, files_dir, offer_enc, offer_iv) VALUES ('srv_backup','/work','/home','/shared',?,'pair-iv')", fixture.pair);
    run(source, "INSERT INTO ssh_cloud_peers (id, name, at_name, host, user, agent_cmd, work_dir, label, sandbox_dir, key_enc) VALUES ('srv_other','Other','other','example.test','fixture','pi -p','/work','pi','/files',?)", fixture.ssh);
    run(source, `INSERT INTO llm_endpoints (id, name, base_url, api_key_enc, api_key_iv, models_json, custom_headers_json, is_default)
      VALUES ('ep_keep', 'Original endpoint', 'https://models.example/v1', ?, 'key-iv', '[{"name":"model-one"}]', ?, 1),
      ('ep_conflict', 'Other endpoint', 'https://original.example/v1', '', '', '[]', '{}', 0)`, fixture.key, JSON.stringify({ authorization: fixture.header }));
    run(source, `INSERT INTO llm_settings (id, active_model, exec_timeout_s, fm_edit_max_mb, fm_preview_max_mb, fm_hex_max_mb,
      agent_read_max_kb, agent_result_cap_chars, agent_exec_tool_timeout_max_s, handover_summary_max_chars, upload_pace_mib_s)
      VALUES ('global', 'model-one', 37, 12, 6, 3, 2048, 90000, 3600, 40000, 0)`);
    run(source, "INSERT INTO cron_settings VALUES ('global', '{\"retentionDays\":31}')");
    run(source, "UPDATE peers SET svc_forward = 'on', svc_public = 'public' WHERE server_id = 'srv_backup'");
    run(source, "UPDATE peer_services SET visibility = 'public' WHERE peer_id = 'srv_backup' AND name = 'Local UI'");
    run(source, `INSERT INTO svc_settings (id, auto_forward, auto_public, service_domains, platform_domain)
      VALUES (1, 1, 0, '["svc.example.com","example.com"]', 'paseoterm.example.com')`);
    run(source, "INSERT INTO snippets (id, title, lang, tags, content, created_at, updated_at) VALUES ('snip_1', 'Deploy', 'sh', 'ops', 'echo deploy', 10, 11)");
    run(source, "INSERT INTO cloud_skills (id, name, description, body, enabled, created_at, updated_at) VALUES ('skill_1', 'ops-skill', 'Ops skill', 'do ops', 1, 10, 11)");
    run(source, "INSERT INTO mcp_servers (id, name, url, headers, enabled, created_at, updated_at) VALUES ('mcp_1', 'tools', 'https://mcp.example/rpc', '{\"x\":\"y\"}', 1, 10, 11)");
    run(source, "INSERT INTO agent_notes (key, value, updated_at) VALUES ('fact-1', 'remember this', 11)");
    run(source, "INSERT INTO monitor_config (id, json, updated) VALUES (1, '{\"enabled\":true,\"intervalMin\":5}', 11)");
    const notice = { type: "webhook", urlSecret: { keyEnc: fixture.webhook }, headerSecret: { keyEnc: fixture.header } };
    insertJob(source, firstJob, spec("echo backupmod", notice, ["srv_backup", "srv_other"]));
    insertJob(source, secondJob, spec("echo second-backupmod", notice));
    run(source, "INSERT INTO peer_sessions (peer_id, agent_id, tokens_used) VALUES ('srv_backup','source-agent',520)");
    run(source, "INSERT INTO messages (id, ts, sender, text) VALUES ('msg_source',1,'fixture','history marker')");

    const salt = Buffer.alloc(16, 23).toString("base64");
    const key = derive(phrase, salt);
    const result = await request(source, "export", { key: key.toString("base64"), salt });
    check("BACKUPMOD export: authenticated no-store versioned attachment", result.status === 200
      && result.headers.get("cache-control") === "no-store" && /^attachment; filename="paseo-mesh-config-.*Z\.json"$/.test(result.headers.get("content-disposition")));
    const raw = await result.text();
    const file = JSON.parse(raw);
    const plaintext = (await transform(file, key, "decrypt", Buffer.from(file.ciphertext, "base64"))).toString("utf8");
    const config = JSON.parse(plaintext);
    check("BACKUPMOD export: manifest and explicit config projections", file.version === 1 && file.cipher === "AES-256-GCM"
      && config.peers.length === 4 && config.peer_services.length === 2 && config.paseo_cloud_peers[0].cwd === "/work"
      && config.ssh_cloud_peers[0].sandbox_dir === "/files" && config.llm_settings.exec_timeout_s === 37 && config.cron_settings.retentionDays === 31
      && config.llm_endpoints.length === 2 && config.default_endpoint === "ep_keep" && config.cron_jobs.length === 2);
    check("BACKUPMOD export: service layers, snippets, skills, MCP, notes and monitor config are projected",
      config.svc_settings.auto_forward === 1 && config.svc_settings.auto_public === 0
        && JSON.stringify(config.svc_settings.service_domains) === JSON.stringify(["svc.example.com", "example.com"])
        && config.svc_settings.platform_domain === "paseoterm.example.com"
        && config.peers.find((row) => row.server_id === "srv_backup").svc_forward === "on"
        && config.peers.find((row) => row.server_id === "srv_backup").svc_public === "public"
        && config.peer_services.find((row) => row.name === "Local UI").visibility === "public"
        && JSON.stringify(config.peer_services.find((row) => row.name === "Local UI").allowed_domains) === JSON.stringify(["svc.example.com"])
        && config.snippets[0]?.content === "echo deploy" && config.cloud_skills[0]?.name === "ops-skill"
        && config.mcp_servers[0]?.url === "https://mcp.example/rpc" && config.agent_notes[0]?.value === "remember this"
        && config.monitor_config?.json.enabled === true);
    check("BACKUPMOD export: all DECAP settings are projected", config.llm_settings.fm_edit_max_mb === 12
      && config.llm_settings.fm_preview_max_mb === 6 && config.llm_settings.fm_hex_max_mb === 3
      && config.llm_settings.agent_read_max_kb === 2048 && config.llm_settings.agent_result_cap_chars === 90000
      && config.llm_settings.agent_exec_tool_timeout_max_s === 3600 && config.llm_settings.handover_summary_max_chars === 40000
      && config.llm_settings.upload_pace_mib_s === 0);
    check("BACKUPMOD export: multi-peer cron targets survive the encrypted projection",
      JSON.stringify(config.cron_jobs.find((row) => row.id === firstJob)?.spec_json.peerIds) === JSON.stringify(["srv_backup", "srv_other"]));
    check("BACKUPMOD export: auxiliary provider and SSH agent fields are omitted", !Object.hasOwn(config.peers[0], "provider")
      && !Object.hasOwn(config.peers[0], "providers") && !Object.hasOwn(config.ssh_cloud_peers[0], "agent_cmd")
      && !Object.hasOwn(config.ssh_cloud_peers[0], "work_dir") && !Object.hasOwn(config.ssh_cloud_peers[0], "label"));
    check("BACKUPMOD export: excludes credential columns and runtime data, encrypts free text", !Object.values(fixture).some((secret) => raw.includes(secret))
      && ![fixture.key, fixture.header, fixture.pair, fixture.ssh, fixture.webhook, "history marker", "source-agent"].some((secret) => plaintext.includes(secret))
      && !/(api_key_enc|offer_enc|key_enc|custom_headers_json|notification|peer_sessions|messages)/.test(plaintext)
      && config.peers.find((row) => row.server_id === "srv_backup").note === fixture.token);

    run(destination, `INSERT INTO peers (server_id,name,at_name,kind,provider,providers,online,last_seen) VALUES
      ('srv_backup','Modified','stack','paseo','destination-sub','["destination"]',1,99), ('srv_other','Wrong type','other','paseo', '', '[]',0,0), ('srv_live','Existing','taken','paseo','','[]',0,0)`);
    run(destination, "INSERT INTO peer_services (peer_id, name, port, path, created) VALUES ('srv_backup','Extra',1234,'/',20)");
    run(destination, "INSERT INTO paseo_cloud_peers (id, cwd, offer_enc) VALUES ('srv_backup','/modified',?)", fixture.pair);
    run(destination, "INSERT INTO ssh_cloud_peers (id, name, at_name, host, user, agent_cmd, work_dir, label, sandbox_dir, key_enc) VALUES ('srv_other','Other','other','example.test','fixture','keep-command','/keep-work','keep-label','/old-files',?)", fixture.ssh);
    run(destination, "INSERT INTO llm_endpoints (id,name,base_url,api_key_enc,custom_headers_json) VALUES ('ep_keep','Modified','https://models.example/v1',?,?), ('ep_conflict','Destination','https://keep.example/v1',?,'{}')",
      fixture.key, JSON.stringify({ authorization: fixture.header }), fixture.key);
    run(destination, "INSERT INTO llm_settings (id, exec_timeout_s) VALUES ('global', 99)");
    run(destination, "INSERT INTO peer_sessions (peer_id,agent_id,tokens_used) VALUES ('srv_backup','keep-agent',420)");
    insertJob(destination, secondJob, spec("echo leave active", notice));
    destination.sqlite.exec(`INSERT INTO cron_runs (id, job_id, job_name, kind, origin, revision, trigger, planned_at, attempt, status, notification_status)
      VALUES ('active', '${secondJob}', 'Active', 'command', '', 1, 'manual', 1, 1, 'running', 'not_requested')`);

    const payload = { file, key: key.toString("base64"), confirmed: true };
    const legacyConfig = structuredClone(config);
    const legacyPeer = legacyConfig.peers.find((row) => row.server_id === "srv_backup");
    legacyPeer.provider = "legacy-sub";
    legacyPeer.providers = ["pi"];
    legacyConfig.ssh_cloud_peers[0].agent_cmd = "pi -p";
    legacyConfig.ssh_cloud_peers[0].work_dir = "/old-work";
    legacyConfig.ssh_cloud_peers[0].label = "pi";
    for (const key of ["fm_edit_max_mb", "fm_preview_max_mb", "fm_hex_max_mb", "agent_read_max_kb", "agent_result_cap_chars",
      "agent_exec_tool_timeout_max_s", "handover_summary_max_chars", "upload_pace_mib_s",
      "web_search_provider", "web_search_api_key"]) delete legacyConfig.llm_settings[key];
    for (const key of ["snippets", "cloud_skills", "mcp_servers", "agent_notes", "svc_settings", "monitor_config"]) delete legacyConfig[key];
    for (const row of legacyConfig.peers) { delete row.svc_forward; delete row.svc_public; }
    for (const row of legacyConfig.peer_services) { delete row.visibility; delete row.allowed_domains; }
    const legacyFile = { ...file, ciphertext: (await transform(file, key, "encrypt", Buffer.from(JSON.stringify(legacyConfig)))).toString("base64") };
    const legacyPayload = { ...payload, file: legacyFile };
    const attempts = destination.accesses();
    const preview = await (await request(destination, "preview", payload)).json();
    check("BACKUPMOD preview: reports only scope and performs zero D1 accesses", preview.counts?.cron_jobs === 2 && preview.counts.peers === 4
      && !Object.values(fixture).some((secret) => JSON.stringify(preview).includes(secret)) && destination.accesses() === attempts);
    const broken = { ...file, ciphertext: (file.ciphertext[0] === "A" ? "B" : "A") + file.ciphertext.slice(1) };
    const wrong = derive("the wrong fixture phrase", salt).toString("base64");
    const compromised = { ...config, peer_services: [...config.peer_services, config.peer_services[0]] };
    const altered = { ...file, ciphertext: (await transform(file, key, "encrypt", Buffer.from(JSON.stringify(compromised)))).toString("base64") };
    const duplicateTargets = { ...config, cron_jobs: config.cron_jobs.map((row) => row.id === firstJob
      ? { ...row, spec_json: { ...row.spec_json, peerIds: ["srv_backup", "srv_backup"] } } : row) };
    const malformedTargets = { ...file, ciphertext: (await transform(file, key, "encrypt", Buffer.from(JSON.stringify(duplicateTargets)))).toString("base64") };
    const reject = async (body, code, status = 400, headers) => {
      const response = await request(destination, "import", body, headers);
      const data = await response.json();
      return response.status === status && data.error === code && destination.accesses() === attempts
        && read(destination, "SELECT exec_timeout_s FROM llm_settings WHERE id = 'global'").exec_timeout_s === 99;
    };
    check("BACKUPMOD import: rejects damaged, unsupported, and malformed envelopes with zero D1 accesses",
      await reject({ ...payload, file: broken }, "integrity_failed")
      && await reject({ ...payload, file: { ...file, version: 2 } }, "unsupported_version")
      && await reject({ ...payload, file: [] }, "invalid_backup"));
    check("BACKUPMOD import: wrong passphrase, modified metadata and authenticated invalid content fail before touching D1",
      await reject({ ...payload, key: wrong }, "integrity_failed")
      && await reject({ ...payload, file: { ...file, createdAt: "2026-01-01T00:00:00.000Z" } }, "integrity_failed")
      && await reject({ ...payload, file: altered }, "invalid_content")
      && await reject({ ...payload, file: malformedTargets }, "invalid_content"));
    check("BACKUPMOD import: explicit confirmation, same origin and mesh authentication before writes",
      await reject({ ...payload, confirmed: false }, "confirmation_required")
      && await reject(payload, "origin_mismatch", 403, { origin: "https://elsewhere.example" })
      && await reject(payload, "unauthorized", 401, { "x-mesh-token": "" }));

    destination.sqlite.exec(`CREATE TRIGGER reject_backup BEFORE INSERT ON cron_jobs BEGIN SELECT RAISE(ABORT, '${fixture.webhook}'); END`);
    const rejected = await request(destination, "import", payload);
    const rollback = await rejected.json();
    check("BACKUPMOD import: SQL failure rolls back earlier groups and reports sanitized counts", rejected.status === 500
      && rollback.failed === 21 && rollback.success === 0 && !JSON.stringify(rollback).includes(fixture.webhook)
      && read(destination, "SELECT exec_timeout_s FROM llm_settings WHERE id = 'global'").exec_timeout_s === 99
      && !read(destination, "SELECT 1 FROM peers WHERE server_id = 'srv_create'"));
    destination.sqlite.exec("DROP TRIGGER reject_backup");

    const applied = await request(destination, "import", payload);
    const report = await applied.json();
    const restored = read(destination, "SELECT name, provider, providers, online, last_seen, session_limit FROM peers WHERE server_id = 'srv_backup'");
    check("BACKUPMOD merge: restore matching/new peer, skip alias and type conflicts, preserve live state", applied.status === 200
      && report.details?.peers.success === 2 && report.details.peers.skipped === 2 && restored.name === "Stack"
      && restored.provider === "destination-sub" && restored.providers === '["destination"]'
      && restored.online === 1 && restored.last_seen === 99 && restored.session_limit === 111 && read(destination, "SELECT 1 FROM peers WHERE server_id = 'srv_live'"));
    const cloud = read(destination, "SELECT cwd, home, offer_enc FROM paseo_cloud_peers WHERE id = 'srv_backup'");
    const endpoint = read(destination, "SELECT name, api_key_enc, custom_headers_json, is_default FROM llm_endpoints WHERE id = 'ep_keep'");
    const restoredLimits = read(destination, "SELECT fm_edit_max_mb, fm_preview_max_mb, fm_hex_max_mb, agent_read_max_kb, agent_result_cap_chars, agent_exec_tool_timeout_max_s, handover_summary_max_chars, upload_pace_mib_s FROM llm_settings WHERE id = 'global'");
    check("BACKUPMOD merge: preserve connection secrets and target-only data, skip changed endpoint address and missing connections",
      cloud.cwd === "/work" && cloud.home === "/home" && cloud.offer_enc === fixture.pair
      && endpoint.name === "Original endpoint" && endpoint.api_key_enc === fixture.key && endpoint.custom_headers_json.includes(fixture.header) && endpoint.is_default === 1
      && read(destination, "SELECT name FROM llm_endpoints WHERE id = 'ep_conflict'").name === "Destination"
      && (() => { const ssh = read(destination, "SELECT sandbox_dir, agent_cmd, work_dir, label FROM ssh_cloud_peers WHERE id = 'srv_other'"); return ssh.sandbox_dir === "/old-files" && ssh.agent_cmd === "keep-command" && ssh.work_dir === "/keep-work" && ssh.label === "keep-label"; })()
      && read(destination, "SELECT count(*) AS count FROM peer_services WHERE peer_id='srv_backup'").count === 2
      && !read(destination, "SELECT 1 FROM peer_services WHERE peer_id='srv_other'")
      && read(destination, "SELECT tokens_used FROM peer_sessions WHERE peer_id = 'srv_backup'").tokens_used === 420);
    check("BACKUPMOD merge: restore all DECAP settings", restoredLimits.fm_edit_max_mb === 12
      && restoredLimits.fm_preview_max_mb === 6 && restoredLimits.fm_hex_max_mb === 3
      && restoredLimits.agent_read_max_kb === 2048 && restoredLimits.agent_result_cap_chars === 90000
      && restoredLimits.agent_exec_tool_timeout_max_s === 3600 && restoredLimits.handover_summary_max_chars === 40000
      && restoredLimits.upload_pace_mib_s === 0);
    check("BACKUPMOD merge: service layers, snippets, skills, MCP, notes and monitor config are restored",
      read(destination, "SELECT auto_forward FROM svc_settings WHERE id = 1").auto_forward === 1
        && JSON.stringify(JSON.parse(read(destination, "SELECT service_domains FROM svc_settings WHERE id = 1").service_domains)) === JSON.stringify(["svc.example.com", "example.com"])
        && read(destination, "SELECT platform_domain FROM svc_settings WHERE id = 1").platform_domain === "paseoterm.example.com"
        && read(destination, "SELECT svc_forward, svc_public FROM peers WHERE server_id = 'srv_backup'").svc_forward === "on"
        && read(destination, "SELECT visibility, is_public, allowed_domains FROM peer_services WHERE peer_id = 'srv_backup' AND name = 'Local UI'").visibility === "public"
        && read(destination, "SELECT visibility, is_public, allowed_domains FROM peer_services WHERE peer_id = 'srv_backup' AND name = 'Local UI'").is_public === 1
        && JSON.stringify(JSON.parse(read(destination, "SELECT allowed_domains FROM peer_services WHERE peer_id = 'srv_backup' AND name = 'Local UI'").allowed_domains)) === JSON.stringify(["svc.example.com"])
        && read(destination, "SELECT content FROM snippets WHERE id = 'snip_1'").content === "echo deploy"
        && read(destination, "SELECT body FROM cloud_skills WHERE name = 'ops-skill'").body === "do ops"
        && read(destination, "SELECT url FROM mcp_servers WHERE name = 'tools'").url === "https://mcp.example/rpc"
        && read(destination, "SELECT value FROM agent_notes WHERE key = 'fact-1'").value === "remember this"
        && JSON.parse(read(destination, "SELECT json FROM monitor_config WHERE id = 1").json).enabled === true);
    const legacyImported = await request(destination, "import", legacyPayload);
    const legacyReport = await legacyImported.json();
    const idlePeerFields = read(destination, "SELECT provider, providers FROM peers WHERE server_id = 'srv_backup'");
    const idleSshFields = read(destination, "SELECT agent_cmd, work_dir, label FROM ssh_cloud_peers WHERE id = 'srv_other'");
    const legacySettings = read(destination, "SELECT fm_edit_max_mb, fm_preview_max_mb, fm_hex_max_mb, agent_read_max_kb, agent_result_cap_chars, agent_exec_tool_timeout_max_s, handover_summary_max_chars, upload_pace_mib_s FROM llm_settings WHERE id = 'global'");
    check("BACKUPMOD import: older auxiliary fields are ignored and existing D1 values stay untouched", legacyImported.status === 200
      && legacyReport.failed === 0 && idlePeerFields.provider === "destination-sub" && idlePeerFields.providers === '["destination"]'
      && idleSshFields.agent_cmd === "keep-command" && idleSshFields.work_dir === "/keep-work" && idleSshFields.label === "keep-label"
      && legacySettings.fm_edit_max_mb === 8 && legacySettings.fm_preview_max_mb === 4 && legacySettings.fm_hex_max_mb === 2
      && legacySettings.agent_read_max_kb === 1024 && legacySettings.agent_result_cap_chars === 64000
      && legacySettings.agent_exec_tool_timeout_max_s === 1800 && legacySettings.handover_summary_max_chars === 24000
      && legacySettings.upload_pace_mib_s === 2);
    const job = read(destination, "SELECT spec_json, enabled, next_at FROM cron_jobs WHERE id = ?", firstJob);
    check("BACKUPMOD merge: restore global settings and recreate cron paused without webhook, preserve active job", report.failed === 0
      && job.enabled === 0 && job.next_at === null && JSON.parse(job.spec_json).notification === null
      && JSON.parse(job.spec_json).command === "echo backupmod"
      && JSON.stringify(JSON.parse(job.spec_json).peerIds) === JSON.stringify(["srv_backup", "srv_other"])
      && JSON.parse(read(destination, "SELECT spec_json FROM cron_jobs WHERE id = ?", secondJob).spec_json).command === "echo leave active"
      && read(destination, "SELECT exec_timeout_s FROM llm_settings WHERE id = 'global'").exec_timeout_s === 37
      && JSON.parse(read(destination, "SELECT spec_json FROM cron_settings WHERE id = 'global'").spec_json).retentionDays === 31);

    run(destination, "UPDATE cron_runs SET status='success' WHERE id='active'");
    const updated = await (await request(destination, "import", payload)).json();
    const restoredJob = read(destination, "SELECT spec_json, revision, enabled FROM cron_jobs WHERE id = ?", secondJob);
    check("BACKUPMOD merge: changed idle jobs pause, keep local webhook and increment revision", updated.details?.cron_jobs.success === 1
      && restoredJob.enabled === 0 && restoredJob.revision === 2 && JSON.parse(restoredJob.spec_json).notification.urlSecret.keyEnc === fixture.webhook);
    const repeated = await (await request(destination, "import", payload)).json();
    check("BACKUPMOD merge: repeat import skips unchanged rows and never touches history", repeated.success === 0 && repeated.skipped === 21
      && repeated.failed === 0 && read(destination, "SELECT count(*) AS count FROM cron_runs").count === 1);
  } finally {
    source.sqlite.close();
    destination.sqlite.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let passed = 0, failed = 0;
  await runBackupPins((label, ok) => {
    if (ok) passed++; else failed++;
    console.log((ok ? "ok - " : "FAIL - ") + label);
  });
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = Number(failed > 0);
}
