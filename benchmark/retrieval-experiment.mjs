import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccuracyDataset } from './accuracy-fixtures.mjs';
import { extractSearchTerms, isHistoricalIncident, plainText, rankHistory } from '../src/domain.ts';

const reports = join(dirname(fileURLToPath(import.meta.url)), 'retrieval-experiments');
const words = text => new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
const strategies = {
  pairs: (terms, labels) => [
    { labels, limit: 40 },
    ...Array.from({ length: Math.min(3, Math.floor(terms.length / 2)) }, (_, i) => ({
      terms: terms.slice(i * 2, i * 2 + 2), minimum: 2, limit: 60,
    })),
    { terms: terms.slice(0, 6), minimum: 1, limit: 80 },
  ],
  expanded: (terms, labels) => [
    { labels, limit: 40 },
    ...Array.from({ length: Math.min(5, Math.floor(terms.length / 2)) }, (_, i) => ({
      terms: terms.slice(i * 2, i * 2 + 2), minimum: 2, limit: 40,
    })),
    { terms: terms.slice(0, 10), minimum: 1, limit: 60 },
  ],
  baseline: (terms, labels) => [
    { labels, limit: 100 },
    { terms: terms.slice(0, 2), minimum: 2, limit: 100 },
    { terms: terms.slice(0, 6), minimum: 1, limit: 100 },
  ],
  specificity: (terms, labels) => [
    { labels, limit: 40 },
    { terms: terms.slice(0, 6), minimum: 4, limit: 80 },
    { terms: terms.slice(0, 6), minimum: 3, limit: 80 },
    { terms: terms.slice(0, 6), minimum: 2, limit: 60 },
    { terms: terms.slice(0, 6), minimum: 1, limit: 40 },
  ],
  diversified: (terms, labels) => [
    { labels, limit: 40 },
    { terms: terms.slice(0, 6), minimum: 3, limit: 60 },
    ...Array.from({ length: Math.min(3, Math.floor(terms.length / 2)) }, (_, i) => ({
      terms: terms.slice(i * 2, i * 2 + 2), minimum: 2, limit: 50,
    })),
    { terms: terms.slice(0, 6), minimum: 1, limit: 50 },
  ],
};
const { values } = parseArgs({options: {
  tickets: {type:'string',default:'100000'}, labels: {type:'string',default:'100'},
  queries: {type:'string',default:'25'}, 'other-tickets': {type:'string',default:'0'},
}});
const config = {ticketCount:Number(values.tickets),labelCount:Number(values.labels),
  queryCount:Number(values.queries),otherTicketCount:Number(values['other-tickets'])};
for (const [value,min,max] of [[config.ticketCount,200,100000],[config.labelCount,1,1000],
  [config.queryCount,1,125],[config.otherTicketCount,0,100000]]) {
  if (!Number.isInteger(value) || value<min || value>max) throw new Error('Invalid dataset size or query count.');
}
const results = [];
for (const chronology of ['mixed', 'older-relevant']) {
  const {tickets, queries} = createAccuracyDataset(chronology, config);
  const indexed = tickets.filter(ticket => isHistoricalIncident(queries[0].current, ticket))
    .sort((a,b) => Date.parse(b.fields.created)-Date.parse(a.fields.created) || a.key.localeCompare(b.key))
    .map(ticket => ({ticket, terms: words(ticket.fields.summary + ' ' + plainText(ticket.fields.description))}));
  for (const [strategy, plan] of Object.entries(strategies)) {
    const rows = [];
    for (const query of queries) {
      const terms = extractSearchTerms(query.current, strategy === "expanded" ? 10 : 6);
      const labels = query.current.fields.labels;
      const selected = new Map();
      let requests = 0;
      const start = performance.now();
      for (const stream of plan(terms, labels)) {
        if (stream.labels ? !stream.labels.length : stream.terms.length < stream.minimum) continue;
        let count = 0;
        for (const {ticket, terms: indexedTerms} of indexed) {
          const matches = stream.labels
            ? ticket.fields.labels.some(label => stream.labels.includes(label))
            : stream.terms.filter(term => indexedTerms.has(term)).length >= stream.minimum;
          if (!matches) continue;
          selected.set(ticket.key, ticket);
          if (++count === stream.limit) break;
        }
        requests += Math.max(1, Math.ceil(count / 20));
      }
      const retrievedMs = performance.now()-start;
      const rankingStart = performance.now();
      const top = rankHistory(query.current, [...selected.values()]).slice(0,5).map(match => match.issue.key);
      const rankingMs = performance.now()-rankingStart;
      const expected = new Set(query.expectedKeys);
      const hits = top.filter(key => expected.has(key)).length;
      const dcg = top.reduce((sum,key,i)=>sum+(expected.has(key)?1/Math.log2(i+2):0),0);
      const ideal = Array.from({length:Math.min(5,expected.size)},(_,i)=>1/Math.log2(i+2)).reduce((a,b)=>a+b,0);
      rows.push({query:query.id, candidates:selected.size, requests, retrievedMs, rankingMs,
        candidateRecall: expected.size ? query.expectedKeys.filter(key=>selected.has(key)).length/expected.size : null,
        precisionAt5: expected.size ? hits/5 : null, recallAt5: expected.size ? hits/expected.size : null,
        ndcgAt5: ideal ? dcg/ideal : null, noMatchFalsePositive: !expected.size && top.length>0});
    }
    const avg = key => {const values=rows.map(row=>row[key]).filter(value=>value!==null);return values.reduce((a,b)=>a+b,0)/values.length;};
    const summary = Object.fromEntries(['candidates','requests','retrievedMs','rankingMs','candidateRecall','precisionAt5','recallAt5','ndcgAt5'].map(key=>[key,avg(key)]));
    results.push({chronology,strategy,summary,rows});
  }
}
const runId = new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8);
const directory = join(reports,runId);
await mkdir(directory,{recursive:true});
const scope = config.ticketCount + ' synthetic incidents, ' + config.labelCount + ' labels, ' + config.queryCount + ' queries per chronology, ' + config.otherTicketCount + ' additional work items. Boolean term matching against a pre-tokenized in-memory corpus; candidate selection ordered by creation date, production rankHistory for final ranking. Request counts are estimated, retrieval timings exclude index construction and network. Specificity tiers are expressible as OR combinations of AND clauses in JQL; actual Jira latency and stemming are not measured.';
await writeFile(join(directory,'report.json'),JSON.stringify({runId,config,scope,results},null,2));
const columns=['candidateRecall','precisionAt5','recallAt5','ndcgAt5','candidates','requests','retrievedMs','rankingMs'];
await writeFile(join(directory,'report.md'),['# Candidate retrieval experiment','',scope,'','| Chronology | Strategy | '+columns.join(' | ')+' |','|---|---|'+columns.map(()=> '---:').join('|')+'|',...results.map(({chronology,strategy,summary})=>'| '+chronology+' | '+strategy+' | '+columns.map(key=>summary[key].toFixed(3)).join(' | ')+' |')].join('\n')+'\n');
console.table(results.map(({chronology,strategy,summary})=>({chronology,strategy,...summary})));
console.log(directory);
