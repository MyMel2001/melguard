'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { splitText, parseVerdict, Safeguard } = require('../src/safeguard');
const { buildStreamEvents, reviewableText } = require('../src/output');

test('safeguard honors configured timeout without Undici header timeout', async (t) => {
  const server = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"choices":[{"message":{"content":"{\\"verdict\\":\\"ALLOW\\"}"}}]}');
    }, 100);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const guard = new Safeguard({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'test', policy: 'allow', maxTokens: 64, maxChunkChars: 500,
    timeoutMs: 1000, reasoningEffort: null, apiKey: '',
  }, { child: () => ({}) });
  assert.equal((await guard.classify('hello')).verdict, 'ALLOW');
});

test('splitText returns a single chunk when text fits', () => {
  assert.deepEqual(splitText('hello', 100), ['hello']);
});

test('splitText respects the size limit and covers the whole input', () => {
  const text = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
  const chunks = splitText(text, 1000);

  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 1000, `chunk too long: ${c.length}`);
  assert.equal(chunks[0].slice(0, 10), text.slice(0, 10));
  assert.equal(chunks.at(-1).slice(-10), text.slice(-10));
});

test('splitText overlaps chunks so boundary content is not lost', () => {
  const text = 'a'.repeat(2500);
  const chunks = splitText(text, 1000);
  // Overlap means the summed chunk lengths exceed the original length.
  assert.ok(chunks.reduce((n, c) => n + c.length, 0) > text.length);
});

test('parseVerdict reads a clean ALLOW', () => {
  const v = parseVerdict('{"verdict": "ALLOW", "category": null, "rationale": "benign"}');
  assert.equal(v.verdict, 'ALLOW');
});

test('parseVerdict uses the last verdict when reasoning precedes the answer', () => {
  const raw = 'Considering {"maybe": true} the text. {"verdict": "BLOCK", "category": "weapons", "rationale": "steps"}';
  const v = parseVerdict(raw);
  assert.equal(v.verdict, 'BLOCK');
  assert.equal(v.category, 'weapons');
});

test('parseVerdict normalises case and whitespace', () => {
  assert.equal(parseVerdict('{"verdict": " block "}').verdict, 'BLOCK');
});

test('parseVerdict fails closed on empty or unparseable output', () => {
  assert.throws(() => parseVerdict(''), /empty/);
  assert.throws(() => parseVerdict(undefined), /empty/);
  assert.throws(() => parseVerdict('I think this is fine.'), /no valid verdict/);
  assert.throws(() => parseVerdict('{"verdict": "MAYBE"}'), /no valid verdict/);
});

test('reviewableText includes tool call payloads', () => {
  const text = reviewableText({
    text: 'Calling tool',
    toolCalls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{"cmd":"ls"}' } }],
  });
  assert.match(text, /run/);
  assert.match(text, /\{"cmd":"ls"\}/);
});

test('buildStreamEvents emits role, content, finish and usage chunks', () => {
  const events = buildStreamEvents({
    kind: 'chat',
    id: 'chatcmpl-1',
    created: 1,
    model: 'm-safer',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    includeUsage: true,
  });
  assert.equal(events[0].choices[0].delta.role, 'assistant');
  assert.equal(events[1].choices[0].delta.content, 'hi');
  assert.equal(events.at(-2).choices[0].finish_reason, 'stop');
  assert.deepEqual(events.at(-1).choices, []);
});
