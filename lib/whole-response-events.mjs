import { isRecord } from "./safety.mjs";

// Event ordering follows Magpie 0.1.5560's whole-response adapters. The
// upstream content is kept in the terminal events or complete blocks.
export function wholeResponseEvents(protocol, value) {
  if (!isRecord(value) || value.type === "error" || (value.error && protocol !== "responses")) return null;
  if (protocol === "chat" && records(value.choices) && value.choices.length &&
      value.choices.every(choice => isRecord(choice.message) &&
        (!Object.hasOwn(choice.message, "tool_calls") || choice.message.tool_calls === null || records(choice.message.tool_calls)))) {
    return chatEvents(value);
  }
  if (protocol === "anthropic" && value.type === "message" && typedRecords(value.content)) return anthropicEvents(value);
  if (protocol === "responses" && typedRecords(value.output) &&
      ["completed", "incomplete", "failed"].includes(value.status) &&
      (!Object.hasOwn(value, "object") || value.object === "response")) return responsesEvents(value);
  return null;
}

const records = value => Array.isArray(value) && value.every(isRecord);
const typedRecords = value => records(value) && value.every(item => typeof item.type === "string" && item.type.length > 0);
const event = (name, data) => ({ name, data: { ...data, type: name } });

function* chatEvents(response) {
  const { choices, usage, ...metadata } = response;
  const base = { ...metadata, object: "chat.completion.chunk" };
  yield { data: { ...base, choices: choices.map(({ index, message, finish_reason, ...rest }, position) => {
    const delta = Array.isArray(message.tool_calls)
      ? { ...message, tool_calls: message.tool_calls.map((call, i) => ({ index: i, ...call })) }
      : message;
    return { ...rest, index: index ?? position, delta, finish_reason: null };
  }) } };
  yield { data: { ...base, choices: choices.map((choice, i) => ({
    index: choice.index ?? i, delta: {}, finish_reason: choice.finish_reason ?? null,
  })) } };
  if (usage != null) yield { data: { ...base, choices: [], usage } };
  yield { raw: "[DONE]" };
}

function* anthropicBlocks(block, index) {
  const start = content_block => event("content_block_start", { index, content_block });
  const delta = value => event("content_block_delta", { index, delta: value });
  switch (block.type) {
    case "text":
      yield start({ ...block, text: "", ...(Array.isArray(block.citations) && { citations: [] }) });
      if (typeof block.text === "string") yield delta({ type: "text_delta", text: block.text });
      for (const citation of Array.isArray(block.citations) ? block.citations : []) {
        yield delta({ type: "citations_delta", citation });
      }
      break;
    case "thinking":
      yield start({ ...block, thinking: "", signature: "" });
      if (typeof block.thinking === "string") yield delta({ type: "thinking_delta", thinking: block.thinking });
      if (typeof block.signature === "string" && block.signature) yield delta({ type: "signature_delta", signature: block.signature });
      break;
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use":
      yield start({ ...block, input: {} });
      yield delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) });
      break;
    default:
      yield start(block);
  }
  yield event("content_block_stop", { index });
}

function* anthropicEvents(response) {
  const { content, stop_reason, stop_sequence, stop_details, safeguard_results, usage, ...metadata } = response;
  const message = { ...metadata, content: [], stop_reason: null, stop_sequence: null };
  if (isRecord(usage)) message.usage = { ...usage, output_tokens: 0 };
  yield event("message_start", { message });
  for (const [index, block] of content.entries()) yield* anthropicBlocks(block, index);
  const delta = { stop_reason: stop_reason ?? null, stop_sequence: stop_sequence ?? null };
  if (stop_details !== undefined) delta.stop_details = stop_details;
  if (safeguard_results !== undefined) delta.safeguard_results = safeguard_results;
  if (Object.hasOwn(metadata, "container")) delta.container = metadata.container;
  yield event("message_delta", { delta, ...(usage !== undefined && { usage }) });
  yield event("message_stop", {});
}

function* responseContent(item, ids, send) {
  if (!Array.isArray(item.content)) return;
  for (const [content_index, part] of item.content.entries()) {
    const at = { ...ids, content_index };
    if (part?.type === "output_text" && typeof part.text === "string") {
      yield send("response.content_part.added", { ...at, part: { ...part, text: "", annotations: [] } });
      const logprobs = part.logprobs ?? [];
      yield send("response.output_text.delta", { ...at, delta: part.text, logprobs });
      if (Array.isArray(part.annotations)) {
        for (const [annotation_index, annotation] of part.annotations.entries()) {
          yield send("response.output_text.annotation.added", { ...at, annotation_index, annotation });
        }
      }
      yield send("response.output_text.done", { ...at, text: part.text, logprobs });
    } else if (part?.type === "refusal" && typeof part.refusal === "string") {
      yield send("response.content_part.added", { ...at, part: { ...part, refusal: "" } });
      yield send("response.refusal.delta", { ...at, delta: part.refusal });
      yield send("response.refusal.done", { ...at, refusal: part.refusal });
    } else {
      yield send("response.content_part.added", { ...at, part });
    }
    yield send("response.content_part.done", { ...at, part });
  }
}

function* responseReasoning(item, ids, send) {
  if (!Array.isArray(item.summary)) return;
  for (const [summary_index, part] of item.summary.entries()) {
    const at = { ...ids, summary_index };
    if (part?.type === "summary_text" && typeof part.text === "string") {
      yield send("response.reasoning_summary_part.added", { ...at, part: { ...part, text: "" } });
      yield send("response.reasoning_summary_text.delta", { ...at, delta: part.text });
      yield send("response.reasoning_summary_text.done", { ...at, text: part.text });
    } else {
      yield send("response.reasoning_summary_part.added", { ...at, part });
    }
    yield send("response.reasoning_summary_part.done", { ...at, part });
  }
}

function* responseItem(item, output_index, send) {
  const ids = { item_id: item.id, output_index };
  const added = { ...item };
  if (Object.hasOwn(added, "status")) added.status = "in_progress";
  if (item.type === "message" && Array.isArray(item.content)) {
    yield send("response.output_item.added", { output_index, item: { ...added, content: [] } });
    yield* responseContent(item, ids, send);
  } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
    yield send("response.output_item.added", { output_index, item: { ...added, summary: [] } });
    yield* responseReasoning(item, ids, send);
  } else if (item.type === "function_call" && typeof item.id === "string" && item.id && typeof item.arguments === "string") {
    yield send("response.output_item.added", { output_index, item: { ...added, arguments: "" } });
    yield send("response.function_call_arguments.delta", { ...ids, delta: item.arguments });
    yield send("response.function_call_arguments.done", { ...ids, arguments: item.arguments });
  } else if (item.type === "custom_tool_call" && typeof item.id === "string" && item.id && typeof item.input === "string") {
    yield send("response.output_item.added", { output_index, item: { ...added, input: "" } });
    yield send("response.custom_tool_call_input.delta", { ...ids, delta: item.input });
    yield send("response.custom_tool_call_input.done", { ...ids, input: item.input });
  } else {
    yield send("response.output_item.added", { output_index, item });
  }
  yield send("response.output_item.done", { output_index, item });
}

function* responsesEvents(response) {
  let sequence_number = 0;
  const send = (name, data) => event(name, { ...data, sequence_number: sequence_number++ });
  const { output, status, ...metadata } = response;
  const started = { ...metadata, output: [], status: "in_progress" };
  for (const key of ["usage", "error", "incomplete_details", "completed_at"]) delete started[key];
  yield send("response.created", { response: started });
  yield send("response.in_progress", { response: started });
  for (const [index, item] of output.entries()) yield* responseItem(item, index, send);
  yield send(`response.${status}`, { response });
}
