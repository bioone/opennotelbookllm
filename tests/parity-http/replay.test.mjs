import assert from 'node:assert/strict';
import { test } from 'node:test';
import { READ_CASES } from './read-cases.mjs';
import { replayFixturePair } from './replay.mjs';

function jsonResponse(status, json) {
  return { status, contentType: 'Application/JSON; charset=utf-8', body: JSON.stringify(json, null, 2) };
}

const notebooksPath = '/api/notebooks?archived=false&order_by=name%20asc';
const notebookPage = [
  {
    name: 'Alpha fixture', id: 'notebook:parity_alpha', archived: false, description: '',
    source_count: 3, note_count: 2, updated: '2025-01-01T00:00:00Z', created: '2025-01-01T00:00:00Z',
  },
  {
    name: 'Zeta fixture', id: 'notebook:parity_zeta', archived: false, description: 'Synthetic control',
    source_count: 0, note_count: 0, updated: '2025-01-02T00:00:00Z', created: '2025-01-02T00:00:00Z',
  },
];

function casesAt(target = notebooksPath) {
  const cases = READ_CASES.filter(({ path }) => path === target);
  assert.equal(cases.length, 1, `one pinned case must exist for GET ${target}`);
  return cases;
}

test('replays the notebook list across two HTTP fixtures despite different JSON formatting', async () => {
  assert.equal(await replayFixturePair(casesAt(), new Map([
    [notebooksPath, jsonResponse(200, notebookPage)],
  ])), 1);
});

test('rejects a redirect even when the response body and redirect destination would match', async () => {
  const routes = new Map([
    [notebooksPath, { ...jsonResponse(302, notebookPage), location: '/fixture-target' }],
    ['/fixture-target', jsonResponse(200, notebookPage)],
  ]);
  await assert.rejects(replayFixturePair(casesAt(), routes), {
    message: `GET ${notebooksPath} [filtered notebooks]: status expected 200, got 302`,
  });
});

test('reports the path of a missing required notebook field without dumping body values', async () => {
  const changed = structuredClone(notebookPage);
  delete changed[1].source_count;
  const routes = new Map([[notebooksPath, jsonResponse(200, changed)]]);
  await assert.rejects(replayFixturePair(casesAt(), routes), {
    message: `GET ${notebooksPath} [filtered notebooks]: body /1/source_count: missing key`,
  });
});

test('rejects a reversed notebook array even when all rows are present', async () => {
  const routes = new Map([[notebooksPath, jsonResponse(200, [...notebookPage].reverse())]]);
  await assert.rejects(replayFixturePair(casesAt(), routes), {
    message: `GET ${notebooksPath} [filtered notebooks]: body /0/id: value differs`,
  });
});

test('rejects matching JSON served with a non-JSON media type', async () => {
  const routes = new Map([
    [notebooksPath, { ...jsonResponse(200, notebookPage), contentType: 'text/plain' }],
  ]);
  await assert.rejects(replayFixturePair(casesAt(), routes), {
    message: `GET ${notebooksPath} [filtered notebooks]: candidate content-type is not application/json`,
  });
});

test('rejects malformed candidate JSON without reflecting the response body', async () => {
  const routes = new Map([
    [notebooksPath, { ...jsonResponse(200, notebookPage), body: 'synthetic malformed body' }],
  ]);
  await assert.rejects(replayFixturePair(casesAt(), routes), (error) => {
    assert.equal(error.message, `GET ${notebooksPath} [filtered notebooks]: candidate body is not valid JSON`);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('replays the 400 detail for an unsupported notebook sort field', async () => {
  const path = '/api/notebooks?order_by=archived%20asc';
  assert.equal(await replayFixturePair(casesAt(path), new Map([
    [path, jsonResponse(400, {
      detail: "Invalid order_by: 'archived asc'. Allowed fields: created, name, updated. Allowed directions: asc, desc",
    })],
  ])), 1);
});

test('replays scoped notes in updated order without exposing stored content', async () => {
  const path = '/api/notes?notebook_id=notebook%3Aparity_alpha';
  assert.equal(await replayFixturePair(casesAt(path), new Map([
    [path, jsonResponse(200, [
      {
        title: null, id: 'note:parity_latest', note_type: 'ai', content: null, command_id: null,
        updated: '2025-01-05 00:00:00+00:00', created: '2025-01-03 00:00:00+00:00',
      },
      {
        title: 'Earlier synthetic note', id: 'note:parity_earlier', note_type: 'human', content: null, command_id: null,
        updated: '2025-01-04 00:00:00+00:00', created: '2025-01-02 00:00:00+00:00',
      },
    ])],
  ])), 1);
});

test('replays the 404 detail for notes in a nonexistent notebook', async () => {
  const path = '/api/notes?notebook_id=notebook%3Aparity_missing';
  assert.equal(await replayFixturePair(casesAt(path), new Map([
    [path, jsonResponse(404, { detail: 'Notebook not found' })],
  ])), 1);
});

test('rejects the native error envelope even when the note lookup status matches', async () => {
  const path = '/api/notes?notebook_id=notebook%3Aparity_missing';
  const routes = new Map([[path, jsonResponse(404, { error: 'not found', code: 'not_found' })]]);
  await assert.rejects(replayFixturePair(casesAt(path), routes), {
    message: `GET ${path} [notes scoped to a missing notebook]: body /detail: missing key`,
  });
});

test('replays a notebook-scoped source page sorted by title', async () => {
  const path = '/api/sources?notebook_id=notebook%3Aparity_alpha&limit=1&offset=1&sort_by=title&sort_order=asc';
  assert.equal(await replayFixturePair(casesAt(path), new Map([
    [path, jsonResponse(200, [{
      title: 'beta fixture', id: 'source:parity_beta', topics: [], asset: null,
      created: '2025-01-01T00:00:00Z', updated: '2025-01-01T00:00:00Z',
      insights_count: 0, embedded_chunks: 0, embedded: true,
      file_available: null, command_id: null, status: null, processing_info: null,
    }])],
  ])), 1);
});

test('replays the 400 detail for an unsupported source sort direction', async () => {
  const path = '/api/sources?sort_order=up';
  assert.equal(await replayFixturePair(casesAt(path), new Map([
    [path, jsonResponse(400, { detail: "sort_order must be 'asc' or 'desc'" })],
  ])), 1);
});
