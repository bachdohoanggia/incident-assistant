import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Forge resolves extensionless TypeScript imports. Match that behavior for Node tests.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/src/service.ts') && specifier === './domain') {
      return nextResolve('./domain.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { LABEL_CANDIDATE_LIMIT, KEYWORD_PAIR_LIMIT, BROAD_CANDIDATE_LIMIT, SEARCH_PAGE_SIZE, notesDocument, rankHistory, readNotes } = await import('../src/domain.ts');
const { applyLabels, loadIncident, recommendationContext, saveIncident } = await import('../src/service.ts');
hooks.deregister();

const field = 'customfield_10090';
const notes = {
  action: 'Restore the previous configuration.\nRecord the deploy ID.',
  verification: 'Timeout rate returned to baseline.',
  responder: 'Linh',
  evidence: 'https://example.com/runbook',
};

function issue(number, labels, day, options = {}) {
  return {
    id: String(number),
    key: 'OPS-' + number,
    fields: {
      summary: 'Incident ' + number,
      labels,
      created: '2026-11-' + day + 'T12:00:00.000Z',
      project: { id: '10001' },
      issuetype: { id: '10002', name: 'Incident' },
      status: { name: 'Resolved', statusCategory: { key: 'done' } },
      ...options,
    },
  };
}

const current = issue(4, ['svc-streaming', 'err-timeout', 'symptom-playback'], '24', {
  status: { name: 'Investigating', statusCategory: { key: 'indeterminate' } },
});
const followUpLink = {
  type: { name: 'Relates', inward: 'relates to', outward: 'relates to' },
  outwardIssue: { key: 'OPS-6' },
};
const exact = issue(1, ['svc-streaming', 'err-timeout'], '19', {
  issuelinks: [followUpLink],
  [field]: notesDocument(notes),
});
const symptom = issue(2, ['svc-streaming', 'symptom-playback'], '21', {
  issuelinks: [followUpLink],
});
const unrelated = issue(3, ['payments', 'gateway-error'], '22');
const followUp = issue(6, ['incident-follow-up'], '23', {
  assignee: { displayName: 'Minh' },
  status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
});

function fakeJira() {
  let stored;
  let status = current.fields.status;
  let writes = 0;
  const jira = {
    issue: async id => {
      if (id === followUp.key) return followUp;
      return { ...current, fields: { ...current.fields, [field]: stored, status } };
    },
    search: async (jql, fields, token) => {
      assert.ok(jql.includes('labels IN (' + current.fields.labels.map(label => JSON.stringify(label)).join(', ') + ')'));
      assert.ok(fields.includes(field));
      return token ? { issues: [exact, unrelated] } : { issues: [symptom], nextPageToken: 'next' };
    },
    issueTypes: async () => [current.fields.issuetype],
    fields: async () => [{
      id: field,
      name: 'Incident Assistant Resolution Notes',
      schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' },
    }],
    baseUrl: async () => 'https://demo.atlassian.net',
    editNotes: async (id, fieldId, document) => {
      assert.equal(id, current.id);
      assert.equal(fieldId, field);
      stored = document;
      writes++;
    },
    transitions: async () => [{ id: '31', to: { name: 'Resolved', statusCategory: { key: 'done' } } }],
    transition: async () => { status = exact.fields.status; },
    writes: () => writes,
  };
  return jira;
}

test('uses corroborating labels for sparse tickets and excludes a single service label', () => {
  const later = issue(8, ['svc-streaming', 'err-timeout'], '25');
  const serviceOnly = issue(9, ['svc-streaming'], '23');
  assert.deepEqual(rankHistory(current, [current, later, symptom, unrelated, exact, serviceOnly])
    .map(({ issue, sharedLabels }) => [issue.key, sharedLabels]), [
    [symptom.key, ['svc-streaming', 'symptom-playback']],
    [exact.key, ['svc-streaming', 'err-timeout']],
  ]);
});

test('round-trips Jira resolution notes including multiple lines', () => {
  assert.deepEqual(readNotes(notesDocument(notes)), notes);
});

test('panel paginates, deduplicates follow-ups and gives Rovo linked sources', async () => {
  const panel = await loadIncident(fakeJira(), current.id);
  assert.deepEqual(panel.history.map(item => item.key), [symptom.key, exact.key]);
  assert.equal(panel.history[1].notes.responder, 'Linh');
  assert.equal(panel.followUps.length, 1);
  assert.equal(panel.followUps[0].assignee, 'Minh');
  assert.equal(panel.followUps[0].open, true);
  assert.deepEqual(panel.followUps[0].sources.map(item => item.key), [symptom.key, exact.key]);
  assert.equal(recommendationContext(panel).history[1].url, 'https://demo.atlassian.net/browse/OPS-1');
});

test('finds older resolved incidents across spaces without a minimum creation date', async () => {
  const jira = fakeJira();
  const otherIncidentType = { id: '20002', name: '[System] Incident' };
  const taskType = { id: '20003', name: 'Task' };
  jira.issueTypes = async () => [current.fields.issuetype, otherIncidentType, taskType];
  const read = jira.issue;
  jira.issue = async id => {
    const item = await read(id);
    return { ...item, fields: { ...item.fields, summary: 'Streaming upstream timeout after deploy', labels: ['upstream-timeout'] } };
  };
  jira.search = async jql => {
    if (jql.includes('labels IN')) assert.ok(jql.includes('labels IN ("upstream-timeout")'));
    assert.ok(jql.includes('workType IN (10002, 20002)'));
    assert.doesNotMatch(jql, /\bproject\s*=/i);
    assert.doesNotMatch(jql, /\bcreated\s*>/i);
    return { issues: [
      issue(1, ['upstream-timeout'], '19', { summary: 'Streaming upstream timeout after deploy' }),
      issue(3, ['unrelated'], '20'),
      { ...issue(5, ['upstream-timeout'], '21', {
        summary: 'Streaming upstream timeout after deploy',
        project: { id: '20001', key: 'ITS', name: 'IT Support' },
        issuetype: otherIncidentType,
        created: '2025-12-12T21:07:00.000Z',
        status: { name: 'Completed', statusCategory: { key: 'done' } },
      }), key: 'ITS-5' },
      issue(7, ['upstream-timeout'], '22', { issuetype: taskType }),
      issue(8, ['upstream-timeout'], '23', {
        status: { name: 'Open', statusCategory: { key: 'new' } },
      }),
      issue(9, ['upstream-timeout'], '25'),
    ] };
  };
  const panel = await loadIncident(jira, current.id);
  assert.equal(panel.history[1].space, 'IT Support');
  assert.deepEqual(panel.history.map(({ key, sharedLabels }) => ({ key, sharedLabels })), [
    { key: 'OPS-1', sharedLabels: ['upstream-timeout'] },
    { key: 'ITS-5', sharedLabels: ['upstream-timeout'] },
  ]);
});

test('skips search when the incident has neither labels nor meaningful text', async () => {
  const jira = fakeJira();
  const read = jira.issue;
  jira.issue = async id => {
    const item = await read(id);
    return { ...item, fields: { ...item.fields, labels: [] } };
  };
  jira.search = async () => assert.fail('Search should be skipped without labels');
  const panel = await loadIncident(jira, current.id);
  assert.deepEqual(panel.labelSuggestions, []);
  assert.deepEqual(panel.history, []);
});

test('retains incident history when a linked task is inaccessible', async () => {
  const jira = fakeJira();
  const read = jira.issue;
  jira.issue = async id => {
    if (id === followUp.key) throw new Error('Forbidden');
    return read(id);
  };
  const panel = await loadIncident(jira, current.id);
  assert.equal(panel.history.length, 2);
  assert.deepEqual(panel.followUps, []);
  assert.equal(panel.partialFollowUps, true);
});

test('saves notes once and retries only the failed status transition', async () => {
  const jira = fakeJira();
  const change = jira.transition;
  jira.transition = async () => { throw new Error('Workflow rejected'); };
  const first = await saveIncident(jira, current.id, { notes, noteVersion: '', resolve: true });
  assert.equal(first.outcome, 'transition-failed');
  assert.equal(jira.writes(), 1);
  jira.transition = change;
  const retry = await saveIncident(jira, current.id, {
    noteVersion: first.noteVersion, resolve: true, retryTransition: true,
  });
  assert.equal(retry.outcome, 'resolved');
  assert.equal(jira.writes(), 1);
  const panel = await loadIncident(jira, current.id);
  assert.equal(panel.current.resolved, true);
  assert.deepEqual(panel.notes, notes);
});

test('blocks incomplete recovery and stale note edits before writing', async () => {
  const jira = fakeJira();
  await assert.rejects(saveIncident(jira, current.id, {
    notes: { action: 'Restore config' }, noteVersion: '', resolve: true,
  }), /verified recovery/);
  await assert.rejects(saveIncident(jira, current.id, {
    notes, noteVersion: 'stale', resolve: false,
  }), /notes changed/);
  assert.equal(jira.writes(), 0);
});


test('loads and resolves the built-in [System] Incident work type', async () => {
  const jira = fakeJira();
  const read = jira.issue;
  jira.issue = async id => {
    const item = await read(id);
    if (id === followUp.key) return item;
    return { ...item, fields: {
      ...item.fields,
      issuetype: { ...item.fields.issuetype, name: '[System] Incident' },
    } };
  };
  const panel = await loadIncident(jira, current.id);
  assert.equal(panel.history[0].key, symptom.key);
  const result = await saveIncident(jira, current.id, {
    notes, noteVersion: panel.noteVersion, resolve: true,
  });
  assert.equal(result.outcome, 'resolved');
});

test('hybrid text search finds a real match without a shared label and filters noise', async () => {
  const jira = fakeJira();
  const query = issue(40, ['VIP'], '24', { summary: 'Streaming playback upstream timeout after deploy' });
  const relevant = issue(41, ['streaming', 'upstream-timeout'], '15', {
    summary: 'Streaming playback upstream timeout after deploy',
    created: '2025-12-12T21:07:00.000Z',
    project: { id: '20001', name: 'IT Support' },
  });
  const unrelated = issue(42, ['VIP'], '23', { summary: 'Travel policy and expense reimbursement' });
  const wrongService = issue(43, ['VIP'], '22', { summary: 'Payments timeout after deploy' });
  const queries = [];
  const noisyLabelMatches = Array.from({ length: 20 }, (_, index) =>
    issue(100 + index, ['VIP'], '23', { summary: 'Travel reimbursement policy' }));
  jira.issue = async () => query;
  jira.search = async jql => {
    queries.push(jql);
    return { issues: jql.includes('labels IN') ? noisyLabelMatches : [relevant, wrongService, unrelated] };
  };
  const result = await loadIncident(jira, query.id);
  assert.ok(queries.some(jql => jql.includes('labels IN')));
  assert.ok(queries.some(jql => jql.includes('summary ~')));
  assert.deepEqual(result.history.map(item => item.key), [relevant.key]);
  assert.deepEqual(result.history[0].sharedLabels, []);
  assert.ok(result.history[0].reasons.some(reason => reason.includes('upstream')));
  assert.deepEqual(new Set(result.labelSuggestions.map(item => item.label)), new Set(['streaming', 'upstream-timeout']));
  assert.equal(recommendationContext(result).candidates[0].key, relevant.key);
  // Removing the generic label must not prevent content search.
  query.fields.labels = [];
  queries.length = 0;
  const unlabeled = await loadIncident(jira, query.id);
  assert.deepEqual(unlabeled.history.map(item => item.key), [relevant.key]);
  assert.ok(queries.every(jql => !jql.includes('labels IN')));
});

test('returns no matches for a shared generic label and unrelated text', () => {
  const query = issue(10, ['VIP'], '24', { summary: 'Streaming playback timeout' });
  const unrelated = issue(11, ['VIP'], '23', { summary: 'Travel policy reimbursement' });
  assert.deepEqual(rankHistory(query, [unrelated]), []);
});

test('returns at most five panel matches and deduplicates candidates across streams', async () => {
  const jira = fakeJira();
  const query = issue(50, ['streaming'], '24', { summary: 'Streaming playback timeout' });
  const candidates = Array.from({ length: 8 }, (_, index) =>
    issue(60 + index, ['streaming'], '15', { summary: 'Streaming playback timeout' }));
  jira.issue = async () => query;
  jira.search = async () => ({ issues: candidates });
  const result = await loadIncident(jira, query.id);
  assert.equal(result.history.length, 5);
  assert.equal(result.candidates.length, 8);
  assert.equal(new Set(result.candidates.map(candidate => candidate.key)).size, 8);
});

test('retrieves independently budgeted keyword pairs, labels and broad matches', async () => {
  const jira = fakeJira();
  const query = issue(50, ['streaming'], '24', {
    summary: 'Streaming playback timeout ECONNRESET',
    description: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Gateway upstream connection reset video buffering' },
    ] }] },
  });
  const streams = new Map();
  jira.issue = async () => query;
  jira.search = async (jql, fields, token) => {
    if (!streams.has(jql)) {
      const stream = streams.size;
      const limit = jql.includes('labels IN') ? LABEL_CANDIDATE_LIMIT
        : /\) AND \(summary ~ /.test(jql) ? KEYWORD_PAIR_LIMIT : BROAD_CANDIDATE_LIMIT;
      const candidates = Array.from({ length: limit + SEARCH_PAGE_SIZE }, (_, index) =>
        issue(1000 + stream * 1000 + index, [], '15', {
          summary: index >= limit - 1
            ? 'Streaming playback timeout ECONNRESET' : 'Office badge replacement',
        }));
      streams.set(jql, { candidates, pages: 0, limit });
    }
    const state = streams.get(jql);
    state.pages++;
    const start = Number(token ?? 0);
    return {
      issues: state.candidates.slice(start, start + SEARCH_PAGE_SIZE),
      nextPageToken: start + SEARCH_PAGE_SIZE < state.candidates.length
        ? String(start + SEARCH_PAGE_SIZE) : undefined,
    };
  };
  const result = await loadIncident(jira, query.id);
  assert.equal(streams.size, 7);
  assert.ok([...streams.values()].every(stream => stream.pages === Math.ceil(stream.limit / SEARCH_PAGE_SIZE)));
  assert.equal(result.candidates.length, streams.size);
  assert.deepEqual(new Set(result.candidates.map(candidate => candidate.key)), new Set(
    [...streams.values()].map(stream => stream.candidates[stream.limit - 1].key),
  ));
});

test('applies only explicitly confirmed label deltas against latest Jira values', async () => {
  const jira = fakeJira();
  const existing = issue(10, ['keep', 'remove', 'already-added', 'concurrent'], '24');
  jira.issue = async () => existing;
  const calls = [];
  jira.editLabels = async (id, add, remove) => calls.push({ id, add, remove });
  const result = await applyLabels(jira, existing.id, {
    add: ['new-label', 'already-added', 'new-label'], remove: ['remove', 'already-gone'],
  });
  assert.deepEqual(result, { added: 1, removed: 1 });
  assert.deepEqual(calls, [{ id: existing.id, add: ['new-label'], remove: ['remove'] }]);
  await assert.rejects(applyLabels(jira, existing.id, { add: ['invalid label'], remove: [] }), /without spaces/);
  await assert.rejects(applyLabels(jira, existing.id, { add: ['same'], remove: ['same'] }), /added and removed/);
  assert.equal(calls.length, 1);
});

test('keeps text matches when only the label search fails', async () => {
  const jira = fakeJira();
  const query = issue(50, ['streaming'], '24', { summary: 'Streaming playback timeout' });
  const match = issue(51, [], '23', { summary: 'Streaming playback timeout' });
  jira.issue = async () => query;
  jira.search = async jql => {
    if (jql.includes('labels IN')) throw new Error('Jira search unavailable');
    return { issues: [match] };
  };
  const result = await loadIncident(jira, query.id);
  assert.equal(result.partialHistory, true);
  assert.deepEqual(result.history.map(item => item.key), [match.key]);
});

test('ignores common template words and shared deployment timing across unrelated services', () => {
  const description = text => ({ type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text }] },
  ] });
  const query = issue(100, ['VIP'], '24', {
    summary: 'DEMO Streaming playback upstream timeout after deploy',
    description: description('Streaming playback requests fail with upstream timeout after the latest deploy. Error ECONNRESET on the streaming gateway.'),
  });
  const match = issue(101, ['streaming', 'upstream-timeout'], '20', {
    summary: 'DEMO Streaming playback upstream timeout after deploy',
    description: description('Streaming playback requests fail with upstream timeout after a deploy. Error ECONNRESET on the streaming gateway.'),
  });
  const unrelated = issue(102, ['VIP', 'payments'], '22', {
    summary: 'DEMO Payments timeout after deploy',
    description: description('Payments checkout timeout after latest deploy. Card authorization fails.'),
  });
  assert.deepEqual(rankHistory(query, [unrelated, match]).map(item => item.issue.key), [match.key]);
});

test('loads cross-space history even when Jira omits the custom notes field for the current incident', async () => {
  const jira = fakeJira();
  const read = jira.issue;
  jira.issue = async (id, fields) => {
    const item = await read(id);
    if (fields === 'summary,' + field) return { id: item.id, key: item.key };
    return item;
  };
  const panel = await loadIncident(jira, current.id);
  assert.match(panel.setupMessage, /Resolution notes are unavailable/);
  assert.deepEqual(panel.history.map(item => item.key), [symptom.key, exact.key]);
  assert.equal(panel.history[1].notes.action, notes.action);
  assert.deepEqual(panel.notes, { action: '', verification: '', responder: '', evidence: '' });
});

test('does not write notes when the custom field is missing from the current space', async () => {
  const jira = fakeJira();
  const read = jira.issue;
  jira.issue = async (id, fields) => {
    const item = await read(id);
    if (fields === 'issuetype,status,' + field) {
      const { [field]: ignored, ...rest } = item.fields;
      return { ...item, fields: rest };
    }
    return item;
  };
  await assert.rejects(saveIncident(jira, current.id, {
    notes, noteVersion: '', resolve: false,
  }), /resolution notes field is unavailable/);
  assert.equal(jira.writes(), 0);
});
