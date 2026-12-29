import { MeshRoom, createMemoryDB } from "./worker/worker.js";

const PEER = "srv_termrestore_fake";
const SID = "ts_termrestore_fake";
const encoder = new TextEncoder();
let pass = 0;
let fail = 0;

function check(name, condition, detail) {
  if (condition) {
    pass++;
    console.log("  ok -", name);
  } else {
    fail++;
    console.log("  FAIL -", name, detail === undefined ? "" : JSON.stringify(detail));
  }
}

function endpoint() {
  const messages = [];
  return {
    messages,
    ws: { send(raw) { messages.push(JSON.parse(raw)); } },
  };
}

const room = new MeshRoom({ waitUntil(promise) { promise?.catch?.(() => {}); } }, { DB: createMemoryDB() });
let nextSnapshot = "";
let terminalData;
let terminalExit;

let createCalls = 0;
let createGate = null;
const fakeClient = {
  async createTerminal() {
    createCalls++;
    if (createGate) await createGate;
    return { terminalId: "term_termrestore_fake" };
  },
  async subscribeTerminal(_id, onData, onExit) {
    terminalData = onData;
    terminalExit = onExit;
    if (nextSnapshot) {
      const snapshot = nextSnapshot;
      nextSnapshot = "";
      onData(encoder.encode(snapshot));
    }
  },
  terminalInput() {},
  async killTerminal() {},
  async listTerminals() { return [{ id: "term_termrestore_fake", name: "", cwd: "/home/fake" }]; },
};

room.paseoPeerConfig = async () => ({ id: PEER, cwd: "/home/fake", home: "/home/fake", sep: "/" });
room.ensurePaseoClient = async () => fakeClient;
room.resolvePaseoShell = async () => null;

console.log("== TERMRESTORE: snapshot replacement and incremental replay ==");

const first = endpoint();
await room.onBrowserTerm(first.ws, { type: "term_open", sessionId: SID, peerId: PEER, cols: 80, rows: 24 });
check("initial open starts a real paseo terminal session",
  first.messages.some((message) => message.type === "term_opened" && message.sessionId === SID));

terminalData(encoder.encode("OLD-SCROLLBACK\r\nold prompt $ "));
room.onBrowserGone(first.ws);
terminalExit("connection closed");
nextSnapshot = "\x1b[H\x1b[2JFRESH-SNAPSHOT$ ";

const reconnect = endpoint();
await room.onBrowserTerm(reconnect.ws, { type: "term_attach", sessionId: SID, sinceSeq: 99 });
const resetAt = reconnect.messages.findIndex((message) => message.type === "term_reset" && message.sessionId === SID);
const snapshotAt = reconnect.messages.findIndex((message) => message.type === "term_output" && String(message.data).includes("FRESH-SNAPSHOT"));
const openedAt = reconnect.messages.findIndex((message) => message.type === "term_opened" && message.sessionId === SID);
check("full-snapshot reattach resets before snapshot bytes and term_opened",
  resetAt >= 0 && snapshotAt > resetAt && openedAt > snapshotAt,
  reconnect.messages);

const snapshotSeq = reconnect.messages.find((message) => message.type === "term_output" && String(message.data).includes("FRESH-SNAPSHOT"))?.seq;
room.onBrowserGone(reconnect.ws);
terminalData(encoder.encode("MISSED-INCREMENTAL\r\n"));

const incremental = endpoint();
await room.onBrowserTerm(incremental.ws, { type: "term_attach", sessionId: SID, sinceSeq: snapshotSeq });
check("an incremental reconnect keeps the old screen and replays only missed bytes",
  !incremental.messages.some((message) => message.type === "term_reset")
    && incremental.messages.some((message) => message.type === "term_output" && String(message.data).includes("MISSED-INCREMENTAL"))
    && incremental.messages.some((message) => message.type === "term_opened" && message.sessionId === SID),
  incremental.messages);

room.onBrowserGone(incremental.ws);
const freshPage = endpoint();
await room.onBrowserTerm(freshPage.ws, { type: "term_attach", sessionId: SID, sinceSeq: 0 });
const freshResetAt = freshPage.messages.findIndex((message) => message.type === "term_reset" && message.sessionId === SID);
const freshReplayAt = freshPage.messages.findIndex((message) => message.type === "term_output" && message.sessionId === SID);
check("a fresh page resets before the room's full replay",
  freshResetAt >= 0 && freshReplayAt > freshResetAt,
  freshPage.messages);

// Duplicate term_open for an existing session attaches instead of
// erroring "duplicate sessionId" (reconnect resending open).
const dup = endpoint();
const createsBeforeDup = createCalls;
await room.onBrowserTerm(dup.ws, { type: "term_open", sessionId: SID, peerId: PEER, cols: 80, rows: 24 });
check("duplicate term_open attaches without error or a second terminal",
  !dup.messages.some((message) => message.type === "term_error")
    && dup.messages.some((message) => message.type === "term_opened" && message.sessionId === SID)
    && createCalls === createsBeforeDup,
  dup.messages);

// Concurrent duplicate open while creation is still in flight queues
// behind it and attaches; only one terminal is created.
let releaseCreate;
createGate = new Promise((resolve) => { releaseCreate = resolve; });
const SID2 = "ts_termrestore_concurrent";
const concA = endpoint();
const concB = endpoint();
const createsBeforeConc = createCalls;
const openA = room.onBrowserTerm(concA.ws, { type: "term_open", sessionId: SID2, peerId: PEER, cols: 80, rows: 24 });
await new Promise((resolve) => setTimeout(resolve, 20));
const openB = room.onBrowserTerm(concB.ws, { type: "term_open", sessionId: SID2, peerId: PEER, cols: 80, rows: 24 });
releaseCreate();
createGate = null;
await Promise.all([openA, openB]);
check("concurrent duplicate term_open creates one terminal and both pages open",
  createCalls === createsBeforeConc + 1
    && concA.messages.some((message) => message.type === "term_opened" && message.sessionId === SID2)
    && concB.messages.some((message) => message.type === "term_opened" && message.sessionId === SID2)
    && !concB.messages.some((message) => message.type === "term_error"),
  { a: concA.messages, b: concB.messages });

// Attach for a session the room no longer holds reopens in place
// under the same sessionId when the page supplies the peer.
const SID3 = "ts_termrestore_attach_open";
const attachOpen = endpoint();
await room.onBrowserTerm(attachOpen.ws, { type: "term_attach", sessionId: SID3, peerId: PEER, sinceSeq: 0 });
check("attach with peerId for an unknown session reopens in place",
  attachOpen.messages.some((message) => message.type === "term_opened" && message.sessionId === SID3)
    && !attachOpen.messages.some((message) => message.type === "term_error"),
  attachOpen.messages);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
