// Source-derived synthetic expectations, not captures from a live upstream process.
export const READ_CASES = [
  {
    name: 'filtered notebooks',
    path: '/api/notebooks?archived=false&order_by=name%20asc',
    status: 200,
    json: [
      {
        id: 'notebook:parity_alpha', name: 'Alpha fixture', description: '', archived: false,
        created: '2025-01-01T00:00:00Z', updated: '2025-01-01T00:00:00Z', source_count: 3, note_count: 2,
      },
      {
        id: 'notebook:parity_zeta', name: 'Zeta fixture', description: 'Synthetic control', archived: false,
        created: '2025-01-02T00:00:00Z', updated: '2025-01-02T00:00:00Z', source_count: 0, note_count: 0,
      },
    ],
  },
  {
    name: 'invalid notebook sort field',
    path: '/api/notebooks?order_by=archived%20asc',
    status: 400,
    json: {
      detail: "Invalid order_by: 'archived asc'. Allowed fields: created, name, updated. Allowed directions: asc, desc",
    },
  },
  {
    name: 'notes scoped to a notebook',
    path: '/api/notes?notebook_id=notebook%3Aparity_alpha',
    status: 200,
    json: [
      {
        id: 'note:parity_latest', title: null, content: null, note_type: 'ai',
        created: '2025-01-03 00:00:00+00:00', updated: '2025-01-05 00:00:00+00:00', command_id: null,
      },
      {
        id: 'note:parity_earlier', title: 'Earlier synthetic note', content: null, note_type: 'human',
        created: '2025-01-02 00:00:00+00:00', updated: '2025-01-04 00:00:00+00:00', command_id: null,
      },
    ],
  },
  {
    name: 'notes scoped to a missing notebook',
    path: '/api/notes?notebook_id=notebook%3Aparity_missing',
    status: 404,
    json: { detail: 'Notebook not found' },
  },
  {
    name: 'paginated sources scoped to a notebook',
    path: '/api/sources?notebook_id=notebook%3Aparity_alpha&limit=1&offset=1&sort_by=title&sort_order=asc',
    status: 200,
    json: [{
      id: 'source:parity_beta', title: 'beta fixture', topics: [], asset: null,
      embedded: true, embedded_chunks: 0, insights_count: 0,
      created: '2025-01-01T00:00:00Z', updated: '2025-01-01T00:00:00Z',
      file_available: null, command_id: null, status: null, processing_info: null,
    }],
  },
  {
    name: 'invalid source sort direction',
    path: '/api/sources?sort_order=up',
    status: 400,
    json: { detail: "sort_order must be 'asc' or 'desc'" },
  },
];
