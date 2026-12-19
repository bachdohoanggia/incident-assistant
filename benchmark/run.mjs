import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { arch, platform } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { rankHistory, CANDIDATE_LIMIT, SEARCH_PAGE_SIZE } from '../src/domain.ts';
import { createAccuracyDataset } from './accuracy-fixtures.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const reportsDirectory = join(directory, 'reports');
const defaultTicketCount = 1000;
// Match the total production candidate budget across the independent search streams.
const candidateLimit = CANDIDATE_LIMIT;
const defaultWarmups = 5;
const charsPerToken = 4;
const pageSize = SEARCH_PAGE_SIZE;

const scenarios = [
  {
    summary: 'Streaming playback upstream timeout after deploy',
    description: 'Streaming playback requests fail with upstream timeout after deployment. Error ECONNRESET on the streaming gateway. Check retry configuration, gateway latency and the previous deployment. ',
    labels: ['streaming', 'upstream-timeout', 'playback'],
  },
  {
    summary: 'Payments checkout timeout after deploy',
    description: 'Payments checkout requests fail after deployment. Card authorization times out. Review transaction logs and payment provider availability. ',
    labels: ['payments', 'VIP'],
  },
  {
    summary: 'VPN authentication failure',
    description: 'Employees cannot access the corporate VPN. Authentication fails because their password has expired. Check account status and authentication logs. ',
    labels: ['vpn', 'access', 'VIP'],
  },
  {
    summary: 'Email delivery queue backlog',
    description: 'Outgoing messages remain queued and delivery is delayed. Inspect mail relay connectivity, queue depth and message delivery policies. ',
    labels: ['email', 'delivery'],
  },
  {
    summary: 'Database storage capacity alert',
    description: 'Database replicas report low disk capacity. Inspect storage utilization and table growth. Verify that maintenance jobs and retention run normally. ',
    labels: ['database', 'storage'],
  },
];

function ticket(index, scenario) {
  return {
    id: String(index),
    key: 'BENCH-' + index,
    fields: {
      summary: scenario.summary,
      description: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [{ type: 'text', text: scenario.description.repeat(5).trim() }],
        }],
      },
      labels: [...scenario.labels],
      created: index === 0 ? '2026-12-18T00:00:00Z' : '2025-12-12T00:00:00Z',
      project: { id: String(index % 3 + 1) },
      issuetype: { id: '1', name: 'Incident' },
      status: { name: index === 0 ? 'Open' : 'Completed', statusCategory: { key: index === 0 ? 'new' : 'done' } },
    },
  };
}

function percentile(sorted, fraction) {
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function median(sorted) {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    medianMs: median(sorted),
    meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    minMs: sorted[0],
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    operationsPerSecond: 1000 * samples.length / samples.reduce((sum, value) => sum + value, 0),
    maxMs: sorted.at(-1),
  };
}

function estimatedDescriptionTokens(tickets) {
  const chars = tickets.reduce((sum, item) =>
    sum + item.fields.description.content[0].content[0].text.length, 0);
  return Math.ceil(chars / charsPerToken);
}

function measure(current, candidates) {
  const heapBefore = process.memoryUsage().heapUsed;
  const start = performance.now();
  const ranked = rankHistory(current, candidates);
  const elapsed = performance.now() - start;
  return { elapsed, matches: ranked.length, heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore };
}

function rounded(value) {
  return Number(value.toFixed(2));
}

function displayRow(result) {
  return {
    'Tickets': result.candidates,
    'Median ms': rounded(result.timing.medianMs),
    'P95 ms': rounded(result.timing.p95Ms),
    'P99 ms': rounded(result.timing.p99Ms),
    'Rankings/s': rounded(result.timing.operationsPerSecond),
    'Median heap delta KiB': rounded(result.heap.medianDeltaBytes / 1024),
    'AI tokens': 0,
    'Est. desc tokens': result.estimatedTokens,
    'Est. pages': result.estimatedPages,
  };
}

async function showHistory() {
  let entries;
  try {
    entries = await readdir(reportsDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.log('No benchmark reports yet. Run npm run benchmark first.');
      return;
    }
    throw error;
  }
  const reports = [];
  for (const entry of entries.filter(item => item.isDirectory())) {
    try {
      const report = JSON.parse(await readFile(join(reportsDirectory, entry.name, 'report.json'), 'utf8'));
      reports.push(report);
    } catch (error) {
      // A concurrent run may still be writing its report.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  reports.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  console.table(reports.map(report => ({
    'Run': report.runId.slice(-8),
    'UTC': report.timestamp,
    'Dataset': report.datasetDetails?.version ?? 'legacy',
    'Labels': report.datasetDetails?.labels ?? 'N/A',
    'Full tickets': report.full.candidates,
    'Bounded tickets': report.hybrid.candidates,
    'Samples': report.iterations,
    'Full median (ms)': rounded(report.full.timing.medianMs),
    'Bounded median (ms)': rounded(report.hybrid.timing.medianMs),
    'Full P95 (ms)': rounded(report.full.timing.p95Ms),
    'Bounded P95 (ms)': rounded(report.hybrid.timing.p95Ms),
    'Full P99 (ms)': report.full.timing.p99Ms === undefined ? 'N/A' : rounded(report.full.timing.p99Ms),
    'Bounded P99 (ms)': report.hybrid.timing.p99Ms === undefined ? 'N/A' : rounded(report.hybrid.timing.p99Ms),
    'Speedup (x)': rounded(report.speedup),
    'Hypothetical tokens saved': report.estimatedTokensSaved,
  })));
  console.log('Completed runs:', reports.length);
  const groups = new Map();
  for (const report of reports) {
    const version = report.datasetDetails?.version ?? 'legacy';
    const key = version + '/' + (version === 'legacy' ? '' : report.datasetDetails.labels) + '/' + report.full.candidates + '/' + report.hybrid.candidates;
    const group = groups.get(key) ?? [];
    group.push(report);
    groups.set(key, group);
  }
  if (groups.size) {
    console.log('Summary by dataset size (median of run medians)');
    console.table([...groups.values()]
      .sort((a, b) => a[0].full.candidates - b[0].full.candidates)
      .map(group => ({
        'Dataset': group[0].datasetDetails?.version ?? 'legacy',
        'Labels': group[0].datasetDetails?.labels ?? 'N/A',
        'Full tickets': group[0].full.candidates,
        'Bounded tickets': group[0].hybrid.candidates,
        'Runs': group.length,
        'Full median (ms)': rounded(summarize(group.map(report => report.full.timing.medianMs)).medianMs),
        'Bounded median (ms)': rounded(summarize(group.map(report => report.hybrid.timing.medianMs)).medianMs),
        'Speedup (x)': rounded(summarize(group.map(report => report.speedup)).medianMs),
        'Hypothetical tokens saved': group[0].estimatedTokensSaved,
      })));
  }
}

async function run(totalTickets, iterations, warmups, labelCount) {
  const expanded = labelCount === undefined ? null : createAccuracyDataset('mixed', {
    ticketCount: totalTickets, labelCount, queryCount: 1,
  });
  const current = expanded?.queries[0].current ?? ticket(0, scenarios[0]);
  const allTickets = expanded?.tickets ?? Array.from({ length: totalTickets }, (_, index) =>
    ticket(index + 1, scenarios[index % scenarios.length]));
  // A deterministic representative subset of the same dataset models the maximum
  // production candidate budget; this benchmark does not execute live Jira JQL.
  const shortlist = expanded
    ? Array.from({ length: Math.min(allTickets.length, candidateLimit) }, (_, index) =>
      allTickets[Math.floor(index * allTickets.length / Math.min(allTickets.length, candidateLimit))])
    : allTickets.slice(0, candidateLimit);
  const fullSamples = [];
  const hybridSamples = [];
  const fullHeapDeltas = [];
  const hybridHeapDeltas = [];

  for (let index = 0; index < warmups; index++) {
    measure(current, allTickets);
    measure(current, shortlist);
  }

  let fullMatches = 0;
  let hybridMatches = 0;
  for (let index = 0; index < iterations; index++) {
    // Alternate order to reduce warm-cache and runtime scheduling bias.
    let full;
    let hybrid;
    if (index % 2 === 0) {
      full = measure(current, allTickets);
      hybrid = measure(current, shortlist);
    } else {
      hybrid = measure(current, shortlist);
      full = measure(current, allTickets);
    }
    fullHeapDeltas.push(full.heapDeltaBytes);
    hybridHeapDeltas.push(hybrid.heapDeltaBytes);
    fullSamples.push(full.elapsed);
    hybridSamples.push(hybrid.elapsed);
    fullMatches = full.matches;
    hybridMatches = hybrid.matches;
  }

  const full = {
    candidates: allTickets.length,
    timing: summarize(fullSamples),
    samplesMs: fullSamples,
    heap: { medianDeltaBytes: median([...fullHeapDeltas].sort((a, b) => a - b)), samplesDeltaBytes: fullHeapDeltas },
    relevantMatchesReturned: fullMatches,
    actualAiTokens: 0,
    estimatedTokens: estimatedDescriptionTokens(allTickets),
    estimatedPages: Math.ceil(allTickets.length / pageSize),
  };
  const hybrid = {
    candidates: shortlist.length,
    timing: summarize(hybridSamples),
    samplesMs: hybridSamples,
    heap: { medianDeltaBytes: median([...hybridHeapDeltas].sort((a, b) => a - b)), samplesDeltaBytes: hybridHeapDeltas },
    relevantMatchesReturned: hybridMatches,
    actualAiTokens: 0,
    estimatedTokens: estimatedDescriptionTokens(shortlist),
    estimatedPages: Math.ceil(shortlist.length / pageSize),
  };
  const now = new Date();
  const timestamp = now.toISOString();
  const runId = timestamp.replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
  const report = {
    runId, timestamp, schemaVersion: 3,
    datasetDetails: expanded?.dataset ?? { version: "legacy", labels: new Set(allTickets.flatMap(item => item.fields.labels)).size },
    environment: { node: process.version, platform: platform(), architecture: arch() },
    dataset: 'Deterministic synthetic incidents; bounded ranking uses a subset of the same ' + totalTickets.toLocaleString('en-US') + ' tickets; ' + (expanded?.dataset.labels ?? new Set(allTickets.flatMap(item => item.fields.labels)).size) + ' distinct labels; fixture: ' + (expanded?.dataset.version ?? 'legacy') + '.',
    measurement: 'Production rankHistory function, local CPU time including tokenization, scoring, filtering and sorting. Jira retrieval and Rovo latency are excluded.',
    iterations, warmups, charsPerToken, pageSize,
    requestEstimate: 'Ideal full pages only; actual JQL requests depend on pagination, duplicate matches and eligibility.',
    tokenEstimate: 'Hypothetical description-only AI input at approximately four characters per token; both measured methods use zero AI tokens.',
    full, hybrid,
    speedup: full.timing.medianMs / hybrid.timing.medianMs,
    rankingTimeReductionPercent: (1 - hybrid.timing.medianMs / full.timing.medianMs) * 100,
    candidateReductionPercent: (1 - hybrid.candidates / full.candidates) * 100,
    estimatedTokensSaved: full.estimatedTokens - hybrid.estimatedTokens,
    estimatedTokenReductionPercent: (1 - hybrid.estimatedTokens / full.estimatedTokens) * 100,
  };

  const reportDirectory = join(reportsDirectory, runId);
  await mkdir(reportDirectory, { recursive: true });
  const markdown = [
    '# Incident Assistant performance benchmark',
    '',
    'Run: ' + timestamp,
    '',
    report.measurement,
    '',
    report.dataset,
    '',
    '| Metric | Full ranking | Hybrid bounded ranking |',
    '|---|---:|---:|',
    '| Candidates | ' + full.candidates + ' | ' + hybrid.candidates + ' |',
    '| Median ranking time (ms) | ' + rounded(full.timing.medianMs) + ' | ' + rounded(hybrid.timing.medianMs) + ' |',
    '| P95 ranking time (ms) | ' + rounded(full.timing.p95Ms) + ' | ' + rounded(hybrid.timing.p95Ms) + ' |',
    '| Mean ranking time (ms) | ' + rounded(full.timing.meanMs) + ' | ' + rounded(hybrid.timing.meanMs) + ' |',
    '| P99 ranking time (ms) | ' + rounded(full.timing.p99Ms) + ' | ' + rounded(hybrid.timing.p99Ms) + ' |',
    '| Sequential rankings per second | ' + rounded(full.timing.operationsPerSecond) + ' | ' + rounded(hybrid.timing.operationsPerSecond) + ' |',
    '| Median heap change per ranking (KiB) | ' + rounded(full.heap.medianDeltaBytes / 1024) + ' | ' + rounded(hybrid.heap.medianDeltaBytes / 1024) + ' |',
    '| Actual AI tokens | 0 | 0 |',
    '| Estimated description-only AI input tokens | ' + full.estimatedTokens + ' | ' + hybrid.estimatedTokens + ' |',
    '| Estimated full-page Jira requests | ' + full.estimatedPages + ' | ' + hybrid.estimatedPages + ' |',
    '',
    '- Ranking speedup: ' + rounded(report.speedup) + 'x',
    '- Ranking time reduction: ' + rounded(report.rankingTimeReductionPercent) + '%',
    '- Candidate reduction: ' + rounded(report.candidateReductionPercent) + '%',
    '- Hypothetical description tokens saved: ' + report.estimatedTokensSaved
      + ' (' + rounded(report.estimatedTokenReductionPercent) + '%)',
    '',
    "Heap change is a before/after Node.js heapUsed delta, affected by garbage collection; it may be negative and does not measure peak memory. Sequential rankings/s excludes retrieval and is not concurrent request throughput.",
    "",
    report.tokenEstimate,
    '',
    report.requestEstimate,
    '',
    'Measurements per method: ' + iterations + ' (after ' + warmups + ' warmups). Individual samples and environment details are in report.json.',
    '',
  ].join('\n');
  await writeFile(join(reportDirectory, 'report.md'), markdown, { flag: 'wx' });
  const temporaryJson = join(reportDirectory, 'report.json.tmp');
  await writeFile(temporaryJson, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  await rename(temporaryJson, join(reportDirectory, 'report.json'));

  console.log('Incident Assistant performance benchmark — ' + totalTickets.toLocaleString('en-US') + ' tickets');
  console.log(iterations + ' measured runs per method · ' + warmups + ' warmups · synthetic dataset');
  console.table({ 'Full ranking': displayRow(full), 'Hybrid bounded ranking': displayRow(hybrid) });
  console.log('Ranking speedup: ' + rounded(report.speedup) + 'x');
  console.log('Ranking time reduction: ' + rounded(report.rankingTimeReductionPercent) + '%');
  console.log('Candidate reduction: ' + rounded(report.candidateReductionPercent) + '%');
  console.log('Hypothetical description tokens saved: ' + report.estimatedTokensSaved
    + ' (' + rounded(report.estimatedTokenReductionPercent) + '%)');
  console.log('\nTiming excludes Jira network calls and Rovo. Token and page counts are estimates; actual AI tokens used: 0.');
  console.log('Reports saved to:', relative(process.cwd(), reportDirectory));
}

const { values } = parseArgs({
  options: {
    history: { type: 'boolean', default: false },
    iterations: { type: 'string', default: '25' },
    tickets: { type: 'string', default: String(defaultTicketCount) },
    labels: { type: 'string' },
    warmups: { type: 'string', default: String(defaultWarmups) },
  },
});
if (values.history) {
  await showHistory();
} else {
  const iterations = Number(values.iterations);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) {
    throw new Error('Use --iterations with an integer from 1 to 100.');
  }
  const warmups = Number(values.warmups);
  if (!Number.isInteger(warmups) || warmups < 0 || warmups > 20) {
    throw new Error('Use --warmups with an integer from 0 to 20.');
  }
  const labelCount = values.labels === undefined ? undefined : Number(values.labels);
  if (labelCount !== undefined && (!Number.isInteger(labelCount) || labelCount < 1 || labelCount > 1000)) {
    throw new Error('Use --labels with an integer from 1 to 1000.');
  }
  const minimumTickets = labelCount === undefined ? 1 : 200;
  const ticketCounts = values.tickets.split(',').map(value => Number(value.trim()));
  if (ticketCounts.some(count => !Number.isInteger(count) || count < minimumTickets || count > 100000)) {
    throw new Error('Use --tickets with one or more comma-separated integers from ' + minimumTickets + ' to 100000.');
  }
  for (const totalTickets of new Set(ticketCounts)) {
    await run(totalTickets, iterations, warmups, labelCount);
  }
}
