// Throwaway fake OpenAI-compatible endpoint for the cloud-agent E2E
// (CLOUD-AGENT-MVP verification only; delete after the round).
// Stateless script driven by the conversation it receives:
//   - no tools in the request        -> plain summary text
//   - instruction has MESH_TEST_BLOCK -> first tool call is the
//     hard-block probe `rm -rf /`; once its (blocked) result comes
//     back, wrap up in text.
//   - instruction has MESH_TEST_DENY  -> first tool call is a
//     touch command the user is expected to deny; after any tool
//     result, wrap up in text.
//   - otherwise (default flow):
//       round 0: run_command "df -h / | tail -1"
//       round 1: write_file mesh-agent-e2e.txt with a conclusion
//       round 2+: final text
// Usage is fixed at 100/20 so gate arithmetic is predictable.
function toolCall(id, name, args) {
  return {
    id, type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}
function reply(message) {
  return Response.json({
    choices: [{ message }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/models")) {
      return Response.json({ data: [{ id: "fake-model-1" }, { id: "fake-model-2" }] });
    }
    if (!url.pathname.endsWith("/chat/completions")) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    const body = await request.json().catch(() => ({}));
    const messages = body.messages || [];
    if (!body.tools || !body.tools.length) {
      return reply({ role: "assistant", content: "（假端点）无工具总结：任务已按脚本收尾。" });
    }
    const sys = messages.map((m) => String(m.content || "")).join("\n");
    const toolResults = messages.filter((m) => m.role === "tool");
    const n = toolResults.length;
    if (sys.includes("MESH_TEST_BLOCK")) {
      if (n === 0) {
        return reply({ role: "assistant", content: null, tool_calls: [toolCall("call_block", "run_command", { command: "rm -rf /" })] });
      }
      return reply({ role: "assistant", content: "（假端点）硬拦截探针已被引擎拒绝，任务按预期结束。" });
    }
    if (sys.includes("MESH_TEST_DENY")) {
      if (n === 0) {
        return reply({ role: "assistant", content: null, tool_calls: [toolCall("call_deny", "run_command", { command: "touch /tmp/mesh-agent-deny-probe" })] });
      }
      return reply({ role: "assistant", content: "（假端点）已知悉拒绝，该操作未执行，任务结束。" });
    }
    if (sys.includes("MESH_TEST_LOOP")) {
      return reply({ role: "assistant", content: null, tool_calls: [toolCall("call_loop_" + n, "list_dir", { path: "~" })] });
    }
    if (n === 0) {
      return reply({ role: "assistant", content: null, tool_calls: [toolCall("call_df", "run_command", { command: "df -h / | tail -1" })] });
    }
    if (n === 1) {
      let dfLine = "";
      try { dfLine = String(JSON.parse(toolResults[0].content).stdout || "").trim(); } catch { /* keep empty */ }
      return reply({
        role: "assistant", content: null,
        tool_calls: [toolCall("call_write", "write_file", {
          path: "mesh-agent-e2e.txt",
          content: "云端 Agent E2E 结论\n根分区用量（df -h / 最后一行）：\n" + dfLine + "\n",
        })],
      });
    }
    return reply({ role: "assistant", content: "（假端点）已查看根分区用量并把结论写入 ~/mesh-agent-e2e.txt，任务完成。" });
  },
};
