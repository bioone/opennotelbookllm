import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';

// Created per process, passed only over the private startup pipe, never logged or saved.
const key = randomBytes(24).toString('hex');
const scenario = process.argv[2];
const chat = {
  path: '/v1beta/models/gemini-2.5-flash:generateContent',
  request: {
    contents: [
      { role: 'user', parts: [{ text: '第一问' }] },
      { role: 'model', parts: [{ text: '第一答' }] },
      { role: 'user', parts: [{ text: '第二问？' }] },
    ],
    systemInstruction: { parts: [{ text: '仅回答合成资料。' }] },
    generationConfig: { maxOutputTokens: 128 },
  },
  response: {
    candidates: [{
      content: { role: 'model', parts: [
        { text: 'Internal fixture text', thought: true },
        { text: '合成结果。' },
        { text: '\nSecond part.' },
      ] },
      finishReason: 'STOP',
    }],
  },
};
const cases = { chat };
const selected = cases[scenario];
if (!selected) process.exit(2);

const server = createServer(async (request, response) => {
  const reject = () => response.writeHead(418).end();
  try {
    if (request.method !== 'POST' || request.url !== selected.path
        || request.headers['x-goog-api-key'] !== key || request.headers.authorization !== undefined
        || request.headers['content-type'] !== 'application/json') {
      return reject();
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (!isDeepStrictEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), selected.request)) {
      return reject();
    }
    response.writeHead(selected.status ?? 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(selected.response));
  } catch {
    reject();
  }
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port, key })}\n`);
});
process.stdin.resume();
process.stdin.once('end', () => process.exit());
setTimeout(() => process.exit(3), 20_000).unref();
