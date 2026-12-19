export const NOTES_FIELD = 'Incident Assistant Resolution Notes';
export const SEARCH_LIMIT = 20;
export const LABEL_ONLY_LIMIT = 100;
export const LABEL_CANDIDATE_LIMIT = 40;
export const KEYWORD_PAIR_LIMIT = 40;
export const KEYWORD_PAIR_COUNT = 5;
export const BROAD_CANDIDATE_LIMIT = 60;
export const CANDIDATE_LIMIT = LABEL_CANDIDATE_LIMIT + KEYWORD_PAIR_COUNT * KEYWORD_PAIR_LIMIT + BROAD_CANDIDATE_LIMIT;
export const SEARCH_PAGE_SIZE = 20;
export const DISPLAY_LIMIT = 5;

export interface DocumentNode {
  type?: string;
  text?: string;
  content?: DocumentNode[];
}

export interface Notes {
  action: string;
  verification: string;
  responder: string;
  evidence: string;
}

export interface Issue {
  id: string;
  key: string;
  fields: {
    summary: string;
    description?: DocumentNode | null;
    created: string;
    labels?: string[];
    project: { id: string; name?: string; key?: string };
    issuetype: IssueType;
    status: { name: string; statusCategory: { key: string } };
    assignee?: { displayName: string } | null;
    issuelinks?: IssueLink[];
    [key: string]: unknown;
  };
}

export interface IssueType {
  id: string;
  name: string;
}

interface IssueLink {
  type: { name: string; inward: string; outward: string };
  inwardIssue?: { key: string };
  outwardIssue?: { key: string };
}

export function plainText(node: DocumentNode | null | undefined): string {
  if (!node) return '';
  if (node.type === 'hardBreak') return '\n';
  const text = node.text ?? (node.content ?? []).map(plainText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock'].includes(node.type ?? '')
    ? text + '\n'
    : text;
}

export function isIncidentType(type: IssueType) {
  return /^(?:\[system\] )?incident$/i.test(type.name);
}

// Common ticket vocabulary carries little evidence about the actual failure.
const COMMON_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'for', 'from', 'after', 'before', 'during',
  'has', 'have', 'i', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'our', 'please',
  'so', 'that', 'the', 'their', 'this', 'to', 'was', 'we', 'were', 'when', 'will',
  'with', 'you', 'your', 'incident', 'issue', 'problem', 'request', 'ticket',
  'test', 'testing', 'demo', 'latest', 'recent', 'new', 'old', 'again', 'fail', 'fails', 'failing', 'urgent', 'priority', 'critical', 'vip', 'error', 'failed',
  'failure', 'system', 'service', 'user', 'users', 'report',
]);

const WEAK_TERMS = new Set(['timeout', 'deploy', 'deployment', 'network', 'connection', 'server', 'app', 'application', 'device', 'access']);

const GENERIC_LABELS = new Set([
  'vip', 'urgent', 'critical', 'high-priority', 'low-priority', 'incident',
  'incident-follow-up', 'triage', 'test', 'testing', 'bug', 'support',
]);

function words(text: string) {
  return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length >= 2 && word.length <= 80 && !COMMON_WORDS.has(word) && !/^\d{1,2}$/.test(word));
}

function textProfile(issue: Issue) {
  const summary = words(issue.fields.summary);
  const description = words(plainText(issue.fields.description));
  const counts = new Map<string, number>();
  for (const term of description) counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const term of summary) counts.set(term, (counts.get(term) ?? 0) + 2);
  const labels = [...new Set(issue.fields.labels ?? [])];
  return { counts, labels };
}

export function extractSearchTerms(issue: Issue, limit = 6) {
  const profile = textProfile(issue);
  return [...profile.counts.entries()]
    .sort((a, b) => Number(WEAK_TERMS.has(a[0])) - Number(WEAK_TERMS.has(b[0]))
      || b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, limit)
    .map(([term]) => term);
}

export function isHistoricalIncident(current: Issue, candidate: Issue) {
  return candidate.id !== current.id
    && Date.parse(candidate.fields.created) < Date.parse(current.fields.created)
    && isIncidentType(candidate.fields.issuetype)
    && candidate.fields.status.statusCategory.key === 'done';
}

function cosineSimilarity(left: Map<string, number>, right: Map<string, number>, weights: Map<string, number>) {
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (const [term, count] of left) {
    const value = Math.log1p(count) * (weights.get(term) ?? 1);
    normLeft += value * value;
    dot += value * Math.log1p(right.get(term) ?? 0) * (weights.get(term) ?? 1);
  }
  for (const [term, count] of right) {
    const value = Math.log1p(count) * (weights.get(term) ?? 1);
    normRight += value * value;
  }
  return normLeft && normRight ? dot / Math.sqrt(normLeft * normRight) : 0;
}

export function rankHistory(current: Issue, candidates: Issue[]) {
  const query = textProfile(current);
  const eligible = [...new Map(candidates.filter(issue => isHistoricalIncident(current, issue))
    .map(issue => [issue.id, issue])).values()];
  const profiles = eligible.map(issue => ({ issue, ...textProfile(issue) }));
  const weights = new Map<string, number>();
  for (const term of query.counts.keys()) {
    const frequency = profiles.filter(profile => profile.counts.has(term)).length;
    weights.set(term, 1 + Math.log((profiles.length + 1) / (frequency + 1)));
  }

  return profiles.map(profile => {
    const sharedLabels = profile.labels.filter(label => query.labels.includes(label));
    const usefulLabels = sharedLabels.filter(label => !GENERIC_LABELS.has(label.toLowerCase()));
    const sharedTerms = [...query.counts.keys()].filter(term => profile.counts.has(term));
    const similarity = cosineSimilarity(query.counts, profile.counts, weights);
    const labelScore = usefulLabels.reduce((score, label) => {
      const frequency = profiles.filter(item => item.labels.includes(label)).length;
      return score + 1 + Math.log((profiles.length + 1) / (frequency + 1));
    }, 0);
    // An isolated generic label or word is insufficient; require corroborating evidence.
    const sharedLabelTerms = new Set(usefulLabels.flatMap(label => words(label)));
    const exactError = sharedTerms.some(term => /^(?:econnreset|econnrefused|etimedout|enotfound|[a-z]+[0-9]{3,})$/i.test(term));
    const distinctiveTerm = sharedTerms.some(term => !WEAK_TERMS.has(term));
    const textEvidence = (sharedTerms.length >= 2 && distinctiveTerm && similarity >= 0.18)
      || (sharedTerms.length >= 1 && distinctiveTerm && similarity >= 0.3 && usefulLabels.length >= 1)
      || (exactError && similarity >= 0.2);
    const sparseEvidence = query.counts.size <= 1 || profile.counts.size <= 1;
    const labelEvidence = sparseEvidence && usefulLabels.length >= 2
      && sharedLabelTerms.size >= 2;
    const reasons = [
      ...(sharedTerms.length ? ['Matching terms: ' + sharedTerms.slice(0, 6).join(', ')] : []),
      ...(usefulLabels.length ? ['Matching labels: ' + usefulLabels.join(', ')] : []),
    ];
    return {
      issue: profile.issue, sharedLabels, sharedTerms, reasons,
      score: similarity * 8 + Math.min(labelScore, 4) * 0.65 + Math.min(sharedTerms.length, 5) * 0.3,
      relevant: textEvidence || labelEvidence,
    };
  })
    .filter(match => match.relevant)
    .sort((a, b) => b.score - a.score
      || Date.parse(b.issue.fields.created) - Date.parse(a.issue.fields.created)
      || a.issue.key.localeCompare(b.issue.key))
    .slice(0, SEARCH_LIMIT);
}

export function suggestLabels(current: Issue, ranked: ReturnType<typeof rankHistory>) {
  const selected = new Set(current.fields.labels ?? []);
  const suggestions = new Map<string, { label: string; score: number; sources: string[] }>();
  const currentTerms = textProfile(current).counts;
  for (const match of ranked) {
    for (const label of new Set(match.issue.fields.labels ?? [])) {
      if (selected.has(label) || GENERIC_LABELS.has(label.toLowerCase())) continue;
      const matchingTerms = words(label).filter(term => currentTerms.has(term));
      if (!matchingTerms.length) continue;
      const entry = suggestions.get(label) ?? { label, score: 0, sources: [] };
      entry.score += match.score + matchingTerms.length;
      entry.sources.push(match.issue.key);
      suggestions.set(label, entry);
    }
  }
  return [...suggestions.values()].sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .slice(0, DISPLAY_LIMIT).map(({ label, sources }) => ({ label, sources }));
}

export function followUpSources(issues: Issue[]) {
  const sources = new Map<string, string[]>();
  for (const issue of issues) {
    for (const link of issue.fields.issuelinks ?? []) {
      const labels = [link.type.name, link.type.inward, link.type.outward];
      if (!labels.some(label => /^(relates|relates to)$/i.test(label))) continue;
      const key = link.inwardIssue?.key ?? link.outwardIssue?.key;
      if (!key) continue;
      const prior = sources.get(key) ?? [];
      if (!prior.includes(issue.key)) sources.set(key, [...prior, issue.key]);
    }
  }
  return sources;
}

export function cleanNotes(input: Partial<Notes>): Notes {
  const trim = (value: unknown, limit: number) =>
    typeof value === 'string' ? value.trim().slice(0, limit) : '';
  const notes = {
    action: trim(input.action, 6000),
    verification: trim(input.verification, 3000),
    responder: trim(input.responder, 200),
    evidence: trim(input.evidence, 2048),
  };
  if (notes.evidence) {
    let url: URL;
    try {
      url = new URL(notes.evidence);
    } catch {
      throw new Error('Evidence must be an HTTPS link.');
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Evidence must be an HTTPS link.');
    }
  }
  return notes;
}

const noteHeadings: Record<keyof Notes, string> = {
  action: 'Action taken',
  verification: 'Recovery verification',
  responder: 'Responder',
  evidence: 'Evidence link',
};

export function notesDocument(notes: Notes) {
  return {
    type: 'doc',
    version: 1,
    content: (Object.keys(noteHeadings) as (keyof Notes)[]).map(key => {
      const content = [{ type: 'text', text: noteHeadings[key] + ': ' }];
      for (const [index, line] of notes[key].split('\n').entries()) {
        if (index) content.push({ type: 'hardBreak', text: '' });
        if (line) content.push({ type: 'text', text: line });
      }
      return {
        type: 'paragraph',
        content: content.map(node => node.type === 'hardBreak' ? { type: 'hardBreak' } : node),
      };
    }),
  };
}

export function readNotes(document: DocumentNode | null | undefined): Notes {
  const notes = { action: '', verification: '', responder: '', evidence: '' };
  let foundHeading = false;
  for (const paragraph of document?.content ?? []) {
    const text = plainText(paragraph).trim();
    for (const key of Object.keys(noteHeadings) as (keyof Notes)[]) {
      const prefix = noteHeadings[key] + ':';
      if (text.startsWith(prefix)) {
        notes[key] = text.slice(prefix.length).trim();
        foundHeading = true;
        break;
      }
    }
  }
  if (!foundHeading) notes.action = plainText(document).trim();
  return notes;
}
