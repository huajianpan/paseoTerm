const encoder = new TextEncoder();

export function estimateTokens(text) {
  let tokens = 0;
  for (const match of String(text ?? "").matchAll(/[a-z]+|\d+|[ \t]+|\r\n|[^\x00-\x7f]+|[\s\S]/gi)) {
    const part = match[0];
    const code = part.charCodeAt(0);
    if (code > 127) tokens += encoder.encode(part).length / 3;
    else if (code >= 48 && code <= 57) tokens += Math.ceil(part.length / 3);
    else if ((code | 32) >= 97 && (code | 32) <= 122) tokens += Math.max(0.8, part.length / 4.2);
    else if (code === 32 || code === 9) tokens += part.length / 6;
    else tokens += 0.6;
  }
  return Math.ceil(tokens);
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function sessionTurnTokens(usage, promptText, resultText) {
  const input = count(usage?.prompt_tokens ?? usage?.input);
  const output = count(usage?.completion_tokens ?? usage?.output);
  return (input || estimateTokens(promptText)) + (output ?? estimateTokens(resultText));
}

function estimatePrompt(messages, tools) {
  let tokens = 3;
  for (const message of messages) {
    tokens += 4 + estimateTokens(message.role);
    if (Array.isArray(message.content)) {
      for (const part of message.content) tokens += part.type === "image_url" ? 768 : estimateTokens(part.text);
    } else {
      tokens += estimateTokens(message.content);
    }
    if (message.tool_calls) tokens += estimateTokens(JSON.stringify(message.tool_calls));
    if (message.tool_call_id) tokens += estimateTokens(message.tool_call_id);
  }
  if (tools?.length) tokens += estimateTokens(JSON.stringify(tools));
  return tokens;
}

export function measureChatUsage(usage, messages, tools, content, toolCalls) {
  const reportedInput = count(usage?.prompt_tokens) || undefined;
  const completion = count(usage?.completion_tokens);
  const reportedOutput = completion === 0 && (content || toolCalls.length) ? undefined : completion;
  const input = reportedInput ?? estimatePrompt(messages, tools);
  const output = reportedOutput ?? (estimateTokens(content) + (toolCalls.length ? estimateTokens(JSON.stringify(toolCalls)) : 0));
  const cached = Math.min(input, count(usage?.prompt_tokens_details?.cached_tokens) ?? 0);
  return { input, output, cached, estimated: reportedInput === undefined || reportedOutput === undefined };
}
