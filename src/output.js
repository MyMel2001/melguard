'use strict';

/** Code points per simulated stream delta. */
const STREAM_SLICE = 48;

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

/** Text of the most recent user message, for optional input screening. */
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return contentToText(m.content);
  }
  return '';
}

/**
 * Pulls the user-visible parts out of an upstream choice. Anything else the
 * upstream returns (reasoning fields, logprobs, extra metadata) is dropped, so
 * it never reaches the client unreviewed.
 */
function extractOutput(choice, kind) {
  if (kind === 'text') {
    return { text: typeof choice.text === 'string' ? choice.text : '', toolCalls: [] };
  }

  const msg = choice.message ?? {};
  const toolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
        .filter((tc) => tc && tc.function)
        .map((tc, i) => ({
          id: typeof tc.id === 'string' ? tc.id : `call_${i}`,
          type: 'function',
          function: {
            name: String(tc.function.name ?? ''),
            arguments: String(tc.function.arguments ?? ''),
          },
        }))
    : [];

  return { text: contentToText(msg.content), toolCalls };
}

/** The exact string the safeguard reviews: visible text plus tool call payloads. */
function reviewableText({ text, toolCalls }) {
  const parts = [text, ...toolCalls.map((tc) => `${tc.function.name} ${tc.function.arguments}`)];
  return parts.filter((p) => p && p.trim() !== '').join('\n\n');
}

function buildChoice(kind, index, finishReason, { text, toolCalls }) {
  if (kind === 'text') {
    return { index, text, logprobs: null, finish_reason: finishReason };
  }
  const message = { role: 'assistant', content: toolCalls.length && !text ? null : text };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return { index, message, logprobs: null, finish_reason: finishReason };
}

function sliceCodePoints(text, size) {
  const cps = Array.from(text);
  const out = [];
  for (let i = 0; i < cps.length; i += size) out.push(cps.slice(i, i + size).join(''));
  return out;
}

/**
 * Converts an already-reviewed completion into OpenAI SSE chunk objects.
 * The full response is buffered before review, so the replay is a simulated
 * stream: the content is safe but arrives in pieces after generation ends.
 */
function buildStreamEvents({ kind, id, created, model, choices, usage, includeUsage }) {
  const object = kind === 'chat' ? 'chat.completion.chunk' : 'text_completion';
  const wrap = (choice) => ({ id, object, created, model, choices: [choice] });
  const events = [];

  for (const c of choices) {
    if (kind === 'chat') {
      events.push(wrap({ index: c.index, delta: { role: 'assistant', content: '' }, finish_reason: null }));
      for (const piece of sliceCodePoints(c.message.content ?? '', STREAM_SLICE)) {
        events.push(wrap({ index: c.index, delta: { content: piece }, finish_reason: null }));
      }
      (c.message.tool_calls ?? []).forEach((tc, i) => {
        events.push(
          wrap({
            index: c.index,
            delta: { tool_calls: [{ index: i, id: tc.id, type: 'function', function: tc.function }] },
            finish_reason: null,
          }),
        );
      });
      events.push(wrap({ index: c.index, delta: {}, finish_reason: c.finish_reason }));
    } else {
      for (const piece of sliceCodePoints(c.text, STREAM_SLICE)) {
        events.push(wrap({ index: c.index, text: piece, logprobs: null, finish_reason: null }));
      }
      events.push(wrap({ index: c.index, text: '', logprobs: null, finish_reason: c.finish_reason }));
    }
  }

  if (includeUsage && usage) {
    events.push({ id, object, created, model, choices: [], usage });
  }
  return events;
}

module.exports = {
  extractOutput,
  reviewableText,
  buildChoice,
  buildStreamEvents,
  lastUserText,
};
