import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { createAccuracyDataset } from './accuracy-fixtures.mjs';
import { DISPLAY_LIMIT, SEARCH_LIMIT, CANDIDATE_LIMIT, LABEL_CANDIDATE_LIMIT, KEYWORD_PAIR_LIMIT, KEYWORD_PAIR_COUNT, BROAD_CANDIDATE_LIMIT, SEARCH_PAGE_SIZE, isHistoricalIncident, plainText, rankHistory } from '../src/domain.ts';

// Match the extensionless imports used by the Forge TypeScript service.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/src/service.ts') && specifier === './domain') {
      return nextResolve('./domain.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { loadIncident } = await import('../src/service.ts');
hooks.deregister();

const pageSize = SEARCH_PAGE_SIZE;
const reportsDirectory = join(dirname(fileURLToPath(import.meta.url)), 'accuracy-reports');

function tokens(text) {
  return new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

// Simulate only the JQL subset emitted by the actual readCandidates() function.
// Jira's stemming, search index, authorization, and network are not reproduced.
function mockJira(tickets, current) {
  const eligible = tickets.filter(ticket => isHistoricalIncident(current, ticket))
    .sort((a, b) => Date.parse(b.fields.created) - Date.parse(a.fields.created) || a.key.localeCompare(b.key));
  const searchLog = [];
  const jira = {
    issue: async id => {
      if (id !== current.id) throw new Error('Unexpected issue read: ' + id);
      return current;
    },
    issueTypes: async () => [
      { id: '10002', name: '[System] Incident' },
      { id: '20002', name: '[System] Incident' },
    ],
    fields: async () => [],
    baseUrl: async () => 'https://synthetic.example.invalid',
    search: async (jql, fields, nextPageToken) => {
      const labelsClause = jql.match(/labels IN \(([^)]*)\)/);
      let matches;
      if (labelsClause) {
        const labels = JSON.parse('[' + labelsClause[1] + ']');
        matches = eligible.filter(ticket => ticket.fields.labels.some(label => labels.includes(label)));
      } else {
        const terms = [...jql.matchAll(/summary ~ ("(?:[^"\\]|\\.)*")/g)].map(match => JSON.parse(match[1]));
        if (!terms.length) throw new Error('Unsupported JQL: ' + jql);
        const requireBoth = /\) AND \(summary ~ /.test(jql);
        matches = eligible.filter(ticket => {
          const indexed = tokens(ticket.fields.summary + ' ' + plainText(ticket.fields.description));
          return requireBoth ? terms.every(term => indexed.has(term)) : terms.some(term => indexed.has(term));
        });
      }
      const start = Number(nextPageToken ?? 0);
      const issues = matches.slice(start, start + pageSize);
      searchLog.push({ jql, page: start / pageSize + 1, returnedKeys: issues.map(ticket => ticket.key) });
      return {
        issues,
        nextPageToken: start + pageSize < matches.length ? String(start + pageSize) : undefined,
      };
    },
  };
  return { jira, searchLog };
}

function metrics(expectedKeys, rankedKeys, candidateKeys) {
  const expected = new Set(expectedKeys);
  const top = rankedKeys.slice(0, DISPLAY_LIMIT);
  const hits = top.filter(key => expected.has(key));
  const firstRelevant = top.findIndex(key => expected.has(key));
  // Binary relevance: each independently judged relevant incident has gain 1.
  const dcg = top.reduce((sum, key, index) =>
    sum + (expected.has(key) ? 1 / Math.log2(index + 2) : 0), 0);
  const idealDcg = Array.from({ length: Math.min(expected.size, DISPLAY_LIMIT) },
    (_, index) => 1 / Math.log2(index + 2)).reduce((sum, gain) => sum + gain, 0);
  return {
    candidateCount: candidateKeys.length,
    candidateRecall: expected.size ? candidateKeys.filter(key => expected.has(key)).length / expected.size : null,
    ndcgAt5: idealDcg ? dcg / idealDcg : null,
    hitAt5: expected.size ? Number(hits.length > 0) : null,
    displayed: top.length,
    relevantDisplayed: hits.length,
    falsePositiveKeys: top.filter(key => !expected.has(key)),
    missedRelevantKeys: expectedKeys.filter(key => !top.includes(key)),
    precisionAt5: hits.length / DISPLAY_LIMIT,
    precisionReturned: top.length ? hits.length / top.length : null,
    recallAt5: expected.size ? hits.length / expected.size : null,
    recallAt20: expected.size ? rankedKeys.slice(0, SEARCH_LIMIT).filter(key => expected.has(key)).length / expected.size : null,
    reciprocalRankAt5: firstRelevant >= 0 ? 1 / (firstRelevant + 1) : 0,
    correctEmpty: expected.size === 0 ? top.length === 0 : null,
  };
}

function average(values) {
  const available = values.filter(value => value !== null);
  return available.length ? available.reduce((sum, value) => sum + value, 0) / available.length : null;
}

function aggregate(results, method) {
  const withMatches = results.filter(result => result.expectedKeys.length);
  const noMatches = results.filter(result => !result.expectedKeys.length);
  const rows = withMatches.map(result => result[method].metrics);
  const relevant = results.reduce((sum, result) => sum + result[method].metrics.relevantDisplayed, 0);
  const displayed = results.reduce((sum, result) => sum + result[method].metrics.displayed, 0);
  return {
    candidateRecall: average(rows.map(row => row.candidateRecall)),
    meanCandidateCount: average(results.map(result => result[method].metrics.candidateCount)),
    ndcgAt5: average(rows.map(row => row.ndcgAt5)),
    hitRateAt5: average(rows.map(row => row.hitAt5)),
    precisionAt5: average(rows.map(row => row.precisionAt5)),
    recallAt5: average(rows.map(row => row.recallAt5)),
    recallAt20: average(rows.map(row => row.recallAt20)),
    meanReciprocalRankAt5: average(rows.map(row => row.reciprocalRankAt5)),
    precisionReturned: displayed ? relevant / displayed : null,
    noMatchCorrect: noMatches.filter(result => result[method].metrics.correctEmpty).length,
    noMatchTotal: noMatches.length,
    noMatchFalsePositiveRate: noMatches.length ? noMatches.filter(result => !result[method].metrics.correctEmpty).length / noMatches.length : null,
    falsePositives: displayed - relevant,
  };
}

function percent(value) {
  return value === null ? 'N/A' : (value * 100).toFixed(1) + '%';
}

function metricRow(summary) {
  return {
    'Candidate recall': percent(summary.candidateRecall ?? null),
    'Mean candidates': summary.meanCandidateCount?.toFixed(1) ?? 'N/A',
    'nDCG@5': summary.ndcgAt5?.toFixed(3) ?? 'N/A',
    'Hit Rate@5': percent(summary.hitRateAt5 ?? null),
    'Precision@5': percent(summary.precisionAt5),
    'Recall@5': percent(summary.recallAt5),
    'Recall@20': percent(summary.recallAt20),
    'Returned precision': percent(summary.precisionReturned),
    'MRR@5': summary.meanReciprocalRankAt5?.toFixed(3) ?? 'N/A',
    'Correct empty': summary.noMatchCorrect + '/' + summary.noMatchTotal,
    'False positives': summary.falsePositives,
    'No-match false positive rate': percent(summary.noMatchFalsePositiveRate ?? null),
  };
}

const { values } = parseArgs({
  options: {
    chronology: { type: 'string', default: 'mixed' },
    iterations: { type: 'string', default: '10' },
    tickets: { type: 'string', default: '1000' },
    labels: { type: 'string', default: '100' },
    queries: { type: 'string', default: '32' },
    'other-tickets': { type: 'string', default: '0' },
    history: { type: 'boolean', default: false },
  },
});
async function showHistory() {
  const entries = await readdir(reportsDirectory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const reports = [];
  for (const entry of entries.filter(item => item.isDirectory())) {
    const data = await readFile(join(reportsDirectory, entry.name, 'report.json'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (data) reports.push(JSON.parse(data));
  }
  reports.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  console.table(reports.map(report => ({
    UTC: report.timestamp,
    Chronology: report.chronology,
    Dataset: report.dataset?.version ?? 'legacy',
    Tickets: report.datasetTickets,
    Labels: report.dataset?.labels ?? 'N/A',
    Queries: report.queries,
    'Candidate budget': report.candidateBudget?.total ?? 80,
    'Strategy': report.candidateBudget?.strategy ?? 'original',
    'Full P@5': percent(report.full.precisionAt5),
    'Hybrid P@5': percent(report.hybrid.precisionAt5),
    'Full nDCG@5': report.full.ndcgAt5?.toFixed(3) ?? 'N/A',
    'Hybrid nDCG@5': report.hybrid.ndcgAt5?.toFixed(3) ?? 'N/A',
    'Hybrid candidate recall': percent(report.hybrid.candidateRecall ?? null),
    'Mock panel P95 ms': report.hybrid.timing?.p95Ms.toFixed(2) ?? 'N/A',
  })));
  console.log('Completed accuracy runs:', reports.length);
}

if (values.history) {
  await showHistory();
  process.exit(0);
}

function latency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((sum, sample) => sum + sample, 0);
  const percentile = fraction => sorted[Math.ceil(sorted.length * fraction) - 1];
  return {
    samples: samples.length,
    meanMs: total / samples.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    sequentialOperationsPerSecond: 1000 * samples.length / total,
  };
}

const iterations = Number(values.iterations);
if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) {
  throw new Error('Use --iterations with an integer from 1 to 100.');
}
const chronology = values.chronology;
if (!['mixed', 'older-relevant'].includes(chronology)) {
  throw new Error('Use --chronology=mixed or --chronology=older-relevant.');
}
const ticketCount = Number(values.tickets);
const labelCount = Number(values.labels);
const queryCount = Number(values.queries);
const otherTicketCount = Number(values['other-tickets']);
for (const [name, number, min, max] of [
  ['tickets', ticketCount, 200, 100000],
  ['labels', labelCount, 1, 1000],
  ['queries', queryCount, 1, 125],
  ['other-tickets', otherTicketCount, 0, 100000],
]) {
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error('Use --' + name + ' with an integer from ' + min + ' to ' + max + '.');
  }
}
const { tickets, queries, dataset } = createAccuracyDataset(chronology, {
  ticketCount, labelCount, queryCount, otherTicketCount,
});
console.log('Dataset: ' + dataset.incidents + ' incidents, ' + dataset.otherTickets + ' other tickets, '
  + dataset.labels + ' labels, ' + dataset.incidentFamilies + ' failure families, ' + queries.length + ' queries.');
const results = [];
for (const [queryIndex, query] of queries.entries()) {
  console.log("Evaluating query " + (queryIndex + 1) + "/" + queries.length + ": " + query.id);
  const fullCandidates = tickets.filter(ticket => isHistoricalIncident(query.current, ticket));
  const fullSamples = [];
  const hybridSamples = [];
  let fullRanked;
  let hybridRanked;
  let searchLog;
  function runFull() {
    const start = performance.now();
    fullRanked = rankHistory(query.current, tickets).map(match => match.issue.key);
    return performance.now() - start;
  }
  async function runHybrid() {
    const mock = mockJira(tickets, query.current);
    const start = performance.now();
    const panel = await loadIncident(mock.jira, query.current.id);
    const elapsed = performance.now() - start;
    if (panel.partialHistory) throw new Error('Partial simulated search for query ' + query.id);
    hybridRanked = panel.candidates.map(candidate => candidate.key);
    searchLog = mock.searchLog;
    return elapsed;
  }
  // Warm up once per query; alternate order for timed repetitions.
  runFull();
  await runHybrid();
  for (let index = 0; index < iterations; index++) {
    if (index % 2 === 0) {
      fullSamples.push(runFull());
      hybridSamples.push(await runHybrid());
    } else {
      hybridSamples.push(await runHybrid());
      fullSamples.push(runFull());
    }
  }
  const retrievedKeys = [...new Set(searchLog.flatMap(entry => entry.returnedKeys))];
  if (retrievedKeys.length > CANDIDATE_LIMIT) {
    throw new Error('Simulated candidate count exceeds production budget.');
  }
  results.push({
    query: query.id,
    summary: query.current.fields.summary,
    expectedKeys: query.expectedKeys,
    full: { rankedKeys: fullRanked, metrics: metrics(query.expectedKeys, fullRanked, fullCandidates.map(ticket => ticket.key)), rankingMs: latency(fullSamples).meanMs, samplesMs: fullSamples, inputTickets: tickets.length },
    hybrid: {
      rankedKeys: hybridRanked,
      metrics: metrics(query.expectedKeys, hybridRanked, retrievedKeys),
      samplesMs: hybridSamples,
      retrievedKeys,
      jqlRequests: searchLog.length,
      searchLog,
    },
  });
}
const full = aggregate(results, 'full');
const hybrid = aggregate(results, 'hybrid');
full.timing = latency(results.flatMap(result => result.full.samplesMs));
hybrid.timing = latency(results.flatMap(result => result.hybrid.samplesMs));
const timestamp = new Date().toISOString();
const runId = timestamp.replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
const report = {
  runId, timestamp, schemaVersion: 5, candidateBudget: { strategy: 'keyword-pairs', labels: LABEL_CANDIDATE_LIMIT, pair: KEYWORD_PAIR_LIMIT, pairs: KEYWORD_PAIR_COUNT, broad: BROAD_CANDIDATE_LIMIT, total: CANDIDATE_LIMIT }, dataset, iterationsPerQuery: iterations, chronology, datasetTickets: tickets.length, queries: queries.length,
  evaluation: 'Synthetic incident scenarios with predefined relevance labels. Both methods use the same production rankHistory scorer (weighted text similarity and labels). Hybrid executes the production loadIncident JQL and pagination against an in-memory mock. This is not a live Jira accuracy measurement.',
  metrics: 'Precision@5 is relevant results divided by five; Recall@5 and Recall@20 use all eligible ground-truth matches. Macro averages exclude queries with no relevant history; those are evaluated separately. Returned precision is micro-averaged over all displayed results. nDCG@5 uses binary relevance, Hit Rate@5 measures queries with at least one correct result, and candidate recall measures all relevant tickets retained before ranking (full eligible corpus vs up to ' + CANDIDATE_LIMIT + ' unique JQL candidates).',
  timingScope: 'Full timing measures rankHistory only. Hybrid timing measures the complete loadIncident panel flow against the in-memory mock, including candidate retrieval, scoring and response assembly. Mock setup, Jira network, Forge cold starts and Rovo are excluded. These timings have different scopes and are not a live end-to-end speedup.',
  full, hybrid, results,
};
const directory = join(reportsDirectory, runId);
await mkdir(directory, { recursive: true });
const header = '| Query | Ground truth | Full P@5 | Hybrid P@5 | Full R@20 | Hybrid R@20 | Full nDCG@5 | Hybrid nDCG@5 | Hybrid candidate recall |';
const lines = [
  '# Incident Assistant retrieval evaluation',
  '',
  'Dataset: ' + tickets.length + ' synthetic tickets; ' + queries.length + ' queries; chronology: ' + chronology + '.',
  '',
  'Candidate budget: ' + LABEL_CANDIDATE_LIMIT + ' labels, ' + KEYWORD_PAIR_COUNT + ' pairs × ' + KEYWORD_PAIR_LIMIT + ', ' + BROAD_CANDIDATE_LIMIT + ' broad; ' + CANDIDATE_LIMIT + ' total before deduplication.',
  '',
  'Corpus: ' + dataset.incidents + ' incidents, ' + dataset.otherTickets + ' other work items, ' + dataset.labels + ' distinct labels, ' + dataset.incidentFamilies + ' incident families.',
  '',
  'Spaces: ' + dataset.spaces.join(', ') + '; work types: ' + dataset.workTypes.join(', ') + '; statuses: ' + dataset.statuses.join(', ') + '. Dataset version: ' + dataset.version + '; seed: ' + dataset.seed + '.', 
  '',
  report.evaluation,
  '',
  report.metrics,
  '',
  '| Metric | Full TF-IDF-style ranking | JQL + TF-IDF-style ranking |',
  '|---|---:|---:|',
  ...Object.keys(metricRow(full)).map(key => '| ' + key + ' | ' + metricRow(full)[key] + ' | ' + metricRow(hybrid)[key] + ' |'),
  '',
  '## Local latency',
  '',
  report.timingScope,
  '',
  '| Metric | Full ranking only | Simulated hybrid panel |',
  '|---|---:|---:|',
  ...Object.keys(full.timing).map(key => '| ' + key + ' | ' + full.timing[key].toFixed(2) + ' | ' + hybrid.timing[key].toFixed(2) + ' |'),
  '',
  header,
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...results.map(result => '| ' + result.query + ' | ' + result.expectedKeys.length + ' | '
    + percent(result.full.metrics.precisionAt5) + ' | ' + percent(result.hybrid.metrics.precisionAt5) + ' | '
    + percent(result.full.metrics.recallAt20) + ' | ' + percent(result.hybrid.metrics.recallAt20) + ' | '
    + (result.full.metrics.ndcgAt5?.toFixed(3) ?? 'N/A') + ' | '
    + (result.hybrid.metrics.ndcgAt5?.toFixed(3) ?? 'N/A') + ' | '
    + percent(result.hybrid.metrics.candidateRecall) + ' |'),
  '',
  'See report.json for ground-truth ticket IDs, ranked IDs, false positives, missing matches and actual generated JQL queries.',
];
await writeFile(join(directory, 'report.md'), lines.join('\n') + '\n', { flag: 'wx' });
await writeFile(join(directory, 'report.json.tmp'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
await rename(join(directory, 'report.json.tmp'), join(directory, 'report.json'));
console.log('Incident Assistant retrieval accuracy — ' + tickets.length + ' synthetic tickets, ' + queries.length + ' queries, chronology: ' + chronology);
console.table({
  'Full TF-IDF-style ranking': metricRow(full),
  'Simulated JQL + ranking': metricRow(hybrid),
});
console.table(results.map(result => ({
  Query: result.query,
  Relevant: result.expectedKeys.length,
  'Full P@5': percent(result.full.metrics.precisionAt5),
  'Hybrid P@5': percent(result.hybrid.metrics.precisionAt5),
  'Full R@20': percent(result.full.metrics.recallAt20),
  'Hybrid R@20': percent(result.hybrid.metrics.recallAt20),
  'JQL candidates': result.hybrid.retrievedKeys.length,
  'Candidate recall': percent(result.hybrid.metrics.candidateRecall),
  'Full nDCG@5': result.full.metrics.ndcgAt5?.toFixed(3) ?? 'N/A',
  'Hybrid nDCG@5': result.hybrid.metrics.ndcgAt5?.toFixed(3) ?? 'N/A',
})));
console.log(report.timingScope);
console.table({ 'Full ranking only': full.timing, 'Simulated hybrid panel': hybrid.timing });
console.log('Synthetic fixture and simulated Jira search; not a live Jira accuracy measurement.');
console.log('Reports saved to:', relative(process.cwd(), directory));
