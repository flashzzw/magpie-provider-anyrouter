const citation = { type: "url_citation", url: "https://example.test/source", title: "Fixture source", start_index: 0, end_index: 5 };

export const wholeReplies = {
  gemini: {
    candidates: [{ index: 0, content: { role: "model", parts: [
      { text: "fixture answer" },
      { functionCall: { name: "lookup", args: { query: "fixture" } }, thoughtSignature: "Zml4dHVyZQ==" },
    ] }, finishReason: "STOP", groundingMetadata: { groundingChunks: [{ web: { uri: citation.url, title: citation.title } }] } }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 9, totalTokenCount: 14 },
  },
  anthropic: {
    id: "msg_fixture", type: "message", role: "assistant", model: "claude-opus-4-6",
    content: [
      { type: "thinking", thinking: "fixture thought", signature: "Zml4dHVyZQ==" },
      { type: "text", text: "fixture answer", citations: [{ type: "web_search_result_location", url: citation.url, title: citation.title, cited_text: "fixture", encrypted_index: "fixture-index" }] },
      { type: "tool_use", id: "toolu_fixture", name: "lookup", input: { query: "fixture" } },
    ],
    stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 9 },
  },
  responses: {
    id: "resp_fixture", object: "response", model: "gpt-6.1-sol", status: "completed",
    output: [
      { id: "rs_fixture", type: "reasoning", encrypted_content: "fixture-encrypted", summary: [{ type: "summary_text", text: "fixture thought" }] },
      { id: "msg_fixture", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "fixture answer", annotations: [citation] }] },
      { id: "fc_fixture", type: "function_call", status: "completed", call_id: "call_fixture", name: "lookup", arguments: '{"query":"fixture"}' },
    ],
    usage: { input_tokens: 5, output_tokens: 9, total_tokens: 14 },
  },
  chat: {
    id: "chatcmpl-fixture", object: "chat.completion", created: 1, model: "fixture-chat",
    choices: [{ index: 0, message: { role: "assistant", content: "fixture answer", annotations: [citation],
      reasoning_content: "fixture thought", tool_calls: [{ id: "call_fixture", type: "function", function: { name: "lookup", arguments: '{"query":"fixture"}' } }],
    }, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
  },
};
