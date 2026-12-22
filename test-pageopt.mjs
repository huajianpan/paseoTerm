import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import worker, { _resetInit, ensureInit } from "./worker/worker.js";
import { memoryD1 } from "./test-heartbeat.mjs";

export async function runPageoptPins(check) {
  console.log("== PAGEOPT: paginated lists and bounded queries ==");
  const DB = memoryD1();
  const prepare = DB.prepare;
  DB.prepare = (sql) => {
    const statement = prepare(sql);
    return { ...statement.bind(), bind: statement.bind };
  };
  DB.batch = async (statements) => {
    DB.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      DB.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      DB.sqlite.exec("ROLLBACK");
      throw error;
    }
  };
  const frames = [];
  const env = {
    DB,
    MESH_TOKEN: crypto.randomUUID(),
    WORKER_ORIGIN: "https://platform.pageopt.test",
    ROOMS: {
      idFromName: (key) => key,
      get: () => ({ fetch: async (url, init) => {
        if (new URL(url).pathname === "/internal/broadcast") frames.push(JSON.parse(init.body));
        return Response.json({ ok: true });
      } }),
    },
  };
  const call = (path, token = env.MESH_TOKEN) => worker.fetch(new Request(`${env.WORKER_ORIGIN}${path}`, {
    headers: { "x-mesh-token": token },
  }), env, { waitUntil: (promise) => promise?.catch?.(() => {}) });
  const json = async (path, token) => (await call(path, token)).json();
  const base = Date.now() - 60 * 86_400_000;
  try {
    _resetInit();
    await ensureInit(env);
    const insertConversation = DB.sqlite.prepare(`INSERT INTO conversations
      (id, title, pinned, archived, created_at, last_user_msg_at, last_at, context_summary_cursor, device_scope)
      VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL)`);
    const addConversation = (id, title, pinned, archived, offset) => insertConversation.run(
      id, title, pinned, archived, base + offset, base + offset, base + offset);
    addConversation("pin-old", "置顶旧会话", 1, 0, 10);
    addConversation("new-one", "较新一", 0, 0, 30);
    addConversation("new-two", "较新二", 0, 0, 20);
    addConversation("new-three", "较新三", 0, 0, 15);
    addConversation("old-one", "较旧", 0, 0, 5);
    addConversation("archive-pin", "归档置顶", 1, 1, 40);
    addConversation("archive-old", "归档旧", 0, 1, 25);
    DB.sqlite.prepare("UPDATE conversations SET last_at = ? WHERE id = 'main'").run(base + 1);
    DB.sqlite.prepare(`INSERT INTO agent_runs (id, peer_id, conversation_id, status, created, updated)
      VALUES ('pageopt-running', 'peer', 'new-one', 'running', ?, ?)`).run(base + 31, base + 31);

    const first = await json("/api/conversations?limit=2");
    const second = await json(`/api/conversations?limit=2&before_archived=${first.next.archived}&before_pinned=${first.next.pinned}`
      + `&before_last_at=${first.next.lastAt}&before_created_at=${first.next.createdAt}&before_id=${encodeURIComponent(first.next.id)}`);
    const seen = [...first.conversations, ...second.conversations].map((row) => row.id);
    check("PAGEOPT conversations: cursor pages use the recent index order and do not duplicate rows",
      first.conversations.map((row) => row.id).join(",") === "pin-old,new-one" && first.next?.id === "new-one"
      && second.conversations[0]?.id === "new-two" && new Set(seen).size === seen.length
      && first.conversations.find((row) => row.id === "new-one")?.runningCount === 1);
    const current = await json("/api/conversations/main");
    check("PAGEOPT conversations: an unloaded/current conversation remains fetchable as a one-row fallback",
      current.conversation?.id === "main" && current.conversation.runningCount === 0);
    const archived = await json("/api/conversations?archived=only&limit=2");
    check("PAGEOPT conversations: the archived list uses the same cursor contract and pinned order",
      archived.conversations.map((row) => row.id).join(",") === "archive-pin,archive-old" && archived.next === null);
    const badCursor = await call("/api/conversations?limit=2&before_archived=9&before_pinned=0&before_last_at=1&before_created_at=1&before_id=main");
    check("PAGEOPT conversations: malformed cursors are rejected", badCursor.status === 400);

    const insertMessage = DB.sqlite.prepare(`INSERT INTO messages
      (id, ts, sender, text, mentions, batch_id, hop, kind, client_id, conversation_id, quote_json)
      VALUES (?, ?, 'user', ?, '[]', NULL, 0, 'chat', NULL, ?, NULL)`);
    insertMessage.run("favorite-old", base + 100, "收藏消息", "main");
    insertMessage.run("favorite-new", base + 101, "普通消息", "main");
    DB.sqlite.prepare("INSERT INTO message_favorites (message_id, saved_at) VALUES ('favorite-old', ?)").run(base + 100);
    const messagePage = await json("/api/messages?conversation=main&limit=10");
    const favoriteOld = messagePage.messages.find((message) => message.id === "favorite-old");
    const favoriteNew = messagePage.messages.find((message) => message.id === "favorite-new");
    check("PAGEOPT favorites: message pages carry favorited for the loaded rows without exhausting favorites",
      favoriteOld?.favorited === true && favoriteNew?.favorited === false);

    DB.sqlite.exec("BEGIN");
    const insertBulk = DB.sqlite.prepare(`INSERT INTO messages
      (id, ts, sender, text, mentions, batch_id, hop, kind, client_id, conversation_id, quote_json)
      VALUES (?, ?, 'user', ?, '[]', NULL, 0, 'chat', NULL, 'search-conv', NULL)`);
    for (let index = 0; index < 20_050; index++) {
      const text = index === 0 ? "NEEDLEOLD outside window"
        : [20010, 20020, 20030].includes(index) ? `NEEDLENEW recent ${index}` : `bulk ${index}`;
      insertBulk.run(`search-${String(index).padStart(5, "0")}`, base + 1_000 + index, text);
    }
    DB.sqlite.exec("COMMIT");
    const searchFirst = await json("/api/messages/search?q=NEEDLENEW&conversation=search-conv&limit=2");
    const searchSecond = await json(`/api/messages/search?q=NEEDLENEW&conversation=search-conv&limit=2`
      + `&before_ts=${searchFirst.next.ts}&before_id=${searchFirst.next.id}`);
    const searchOld = await json("/api/messages/search?q=NEEDLEOLD&conversation=search-conv&limit=2");
    const searchAll = await json("/api/messages/search?q=NEEDLENEW&limit=5");
    const searchAllOld = await json("/api/messages/search?q=NEEDLEOLD&limit=5");
    check("PAGEOPT search: pagination follows ts/id and the fixed recent window excludes older matches",
      searchFirst.scanLimit === 20_000 && searchFirst.results.length === 2 && searchFirst.next
      && searchSecond.results.length === 1 && searchSecond.next === null && searchOld.results.length === 0
      && new Set([...searchFirst.results, ...searchSecond.results].map((row) => row.id)).size === 3);
    check("PAGEOPT search: the all-conversation scope shares the same bounded window and index path",
      searchAll.scanLimit === 20_000 && searchAll.results.length === 3 && searchAllOld.results.length === 0);
    const badSearchCursor = await call("/api/messages/search?q=x&before_ts=bad&before_id=x");
    check("PAGEOPT search: malformed cursors are rejected", badSearchCursor.status === 400);

    const pendingJson = JSON.stringify({ approvalId: "approval-pending", tool: "run_on_peers", args: { command: "hostname" }, createdAt: base + 200 });
    const decidedJson = JSON.stringify({ approvalId: "approval-decided", tool: "write_file", args: {}, createdAt: base + 201,
      decision: "approved", decidedAt: base + 202 });
    const addRun = DB.sqlite.prepare(`INSERT INTO agent_runs
      (id, peer_id, conversation_id, status, pending_approval_json, created, updated)
      VALUES (?, 'peer', 'main', ?, ?, ?, ?)`);
    addRun.run("pageopt-pending", "awaiting_approval", pendingJson, base + 200, base + 200);
    addRun.run("pageopt-decided", "done", decidedJson, base + 201, base + 202);
    const pendingOnly = await json("/api/agent-approvals?recent=0&conversation=main");
    const withRecent = await json("/api/agent-approvals?recent=1&conversation=main");
    check("PAGEOPT approvals: hot refreshes return pending only and recent decisions load on demand",
      pendingOnly.pending.length === 1 && pendingOnly.recent === undefined
      && withRecent.pending.length === 1 && withRecent.recent?.some((item) => item.runId === "pageopt-decided"));
    const unauthorized = await call("/api/conversations", "invalid-token");
    check("PAGEOPT: authenticated routes keep their token boundary", unauthorized.status === 401);
  } finally {
    DB.sqlite.close();
    _resetInit();
  }
}

async function main() {
  let pass = 0;
  let fail = 0;
  const check = (name, ok, detail) => {
    if (ok) { pass++; console.log("  ok", name); }
    else { fail++; console.log("  FAIL", name, detail === undefined ? "" : JSON.stringify(detail)); }
  };
  await runPageoptPins(check);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
