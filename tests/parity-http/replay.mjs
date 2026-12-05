import { once } from 'node:events';
import { createServer, get } from 'node:http';

const loopback = '127.0.0.1';

async function withFixture(routes, run) {
  const server = createServer((request, response) => {
    const route = request.method === 'GET' ? routes.get(request.url) : undefined;
    if (!route) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"detail":"No fixture for this request"}');
      return;
    }
    const headers = { 'content-type': route.contentType };
    if (route.location) headers.location = route.location;
    response.writeHead(route.status, headers);
    response.end(route.body);
  });
  server.listen(0, loopback);
  await once(server, 'listening');
  try {
    return await run(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function readFixture(port, path) {
  const response = await new Promise((resolve, reject) => {
    get({ hostname: loopback, port, path, agent: false, signal: AbortSignal.timeout(5000) }, resolve)
      .once('error', reject);
  });
  response.setEncoding('utf8');
  let body = '';
  for await (const chunk of response) body += chunk;
  return { status: response.statusCode, contentType: response.headers['content-type'], body };
}

export async function replayFixturePair(cases, candidateRoutes) {
  const upstreamRoutes = new Map(cases.map(({ path, status, json }) => [
    path, { status, contentType: 'application/json', body: JSON.stringify(json) },
  ]));
  return withFixture(upstreamRoutes, (upstreamPort) => withFixture(candidateRoutes, async (candidatePort) => {
    for (const { name, path } of cases) {
      const upstream = await readFixture(upstreamPort, path);
      const candidate = await readFixture(candidatePort, path);
      const difference = responseDifference(upstream, candidate);
      if (difference) throw new Error(`GET ${path} [${name}]: ${difference}`);
    }
    return cases.length;
  }));
}

export function responseDifference(upstream, candidate) {
  if (upstream.status !== candidate.status) {
    return `status expected ${upstream.status}, got ${candidate.status}`;
  }
  const bodies = [];
  for (const [side, response] of [['upstream', upstream], ['candidate', candidate]]) {
    if (response.contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return `${side} content-type is not application/json`;
    }
    try {
      bodies.push(JSON.parse(response.body));
    } catch {
      return `${side} body is not valid JSON`;
    }
  }
  return jsonDifference(bodies[0], bodies[1]);
}

function jsonType(value) {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function jsonDifference(expected, actual, pointer = '') {
  if (expected === actual) return null;
  const at = `body ${pointer || '(root)'}`;
  const expectedType = jsonType(expected);
  const actualType = jsonType(actual);
  if (expectedType !== actualType) return `${at}: expected ${expectedType}, got ${actualType}`;
  if (expectedType !== 'object' && expectedType !== 'array') return `${at}: value differs`;

  const keys = Object.keys(expected);
  for (const key of keys) {
    const next = `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
    if (!Object.hasOwn(actual, key)) return `body ${next}: missing key`;
    const difference = jsonDifference(expected[key], actual[key], next);
    if (difference) return difference;
  }
  if (keys.length !== Object.keys(actual).length) return `${at}: unexpected keys or items`;
  return null;
}
