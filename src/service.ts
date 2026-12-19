import {
  DISPLAY_LIMIT, NOTES_FIELD, LABEL_ONLY_LIMIT, LABEL_CANDIDATE_LIMIT, KEYWORD_PAIR_LIMIT, KEYWORD_PAIR_COUNT, BROAD_CANDIDATE_LIMIT, SEARCH_PAGE_SIZE,
  cleanNotes, extractSearchTerms, followUpSources, isHistoricalIncident, isIncidentType, notesDocument, plainText, rankHistory, readNotes, suggestLabels,
} from './domain';
import type { DocumentNode, Issue, IssueType, Notes } from './domain';

export interface Jira {
  issue(id: string, fields: string): Promise<Issue>;
  search(jql: string, fields: string[], nextPageToken?: string): Promise<{ issues: Issue[]; nextPageToken?: string }>;
  issueTypes(): Promise<IssueType[]>;
  fields(): Promise<{ id: string; name: string; schema?: { custom?: string } }[]>;
  baseUrl(): Promise<string>;
  editLabels(issueId: string, add: string[], remove: string[]): Promise<void>;
  editNotes(issueId: string, fieldId: string, doc: ReturnType<typeof notesDocument>): Promise<void>;
  transitions(issueId: string): Promise<{ id: string; to: { name: string; statusCategory: { key: string } } }[]>;
  transition(issueId: string, transitionId: string): Promise<void>;
}

const BASE_FIELDS = ['summary', 'description', 'created', 'labels', 'project', 'issuetype', 'status'];
const FOLLOW_UP_LIMIT = 40;
// Jira may return fewer than the requested page size or ineligible work items.
const MAX_SEARCH_PAGES = Math.ceil(LABEL_ONLY_LIMIT / SEARCH_PAGE_SIZE) * 2;

async function notesField(jira: Jira) {
  const fields = (await jira.fields()).filter(field => field.name === NOTES_FIELD);
  if (fields.length !== 1 || fields[0].schema?.custom !== 'com.atlassian.jira.plugin.system.customfieldtypes:textarea') {
    return undefined;
  }
  return fields[0].id;
}

function fieldDocument(issue: Issue | undefined, field: string | undefined) {
  return field ? issue?.fields?.[field] as DocumentNode | null | undefined : undefined;
}

function hasNotesField(issue: Issue | undefined, field: string | undefined) {
  return Boolean(field && issue?.fields && Object.hasOwn(issue.fields, field));
}

function dateInJql(milliseconds: number) {
  return new Date(milliseconds).toISOString().slice(0, 10);
}

async function readCandidates(jira: Jira, current: Issue, field: string | undefined) {
  const fields = [...BASE_FIELDS, 'issuelinks', ...(field ? [field] : [])];
  const labels = [...new Set(current.fields.labels ?? [])];
  const terms = extractSearchTerms(current, KEYWORD_PAIR_COUNT * 2);
  if (!labels.length && !terms.length) return { ranked: [], partial: false };

  const created = Date.parse(current.fields.created);
  const incidentTypeIds = new Set([current.fields.issuetype.id]);
  for (const type of await jira.issueTypes()) {
    if (isIncidentType(type)) incidentTypeIds.add(type.id);
  }
  // A date buffer allows for Jira's query timezone. Compare exact timestamps below.
  const base = [
    'workType IN (' + [...incidentTypeIds].join(', ') + ')',
    'statusCategory = Done',
    'created < "' + dateInJql(created + 2 * 86400000) + '"',
  ].join(' AND ');

  const queries: { condition: string; order: string; limit: number }[] = [];
  if (labels.length) queries.push({
    condition: 'labels IN (' + labels.map(label => JSON.stringify(label)).join(', ') + ')',
    order: 'created DESC, key ASC',
    limit: terms.length ? LABEL_CANDIDATE_LIMIT : LABEL_ONLY_LIMIT,
  });
  // Terms contain only Unicode letters/numbers. JSON.stringify quotes each JQL value.
  const clauses = terms.map(term => '(summary ~ ' + JSON.stringify(term)
    + ' OR description ~ ' + JSON.stringify(term) + ')');
  for (let index = 0; index + 1 < clauses.length; index += 2) {
    queries.push({
      condition: clauses.slice(index, index + 2).join(' AND '),
      order: 'created DESC, key ASC',
      limit: KEYWORD_PAIR_LIMIT,
    });
  }
  if (clauses.length) queries.push({
    condition: clauses.join(' OR '),
    order: 'created DESC, key ASC',
    limit: BROAD_CANDIDATE_LIMIT,
  });

  // Every search stream gets its own budget so a broad label cannot crowd out text matches.
  const batches = await Promise.allSettled(queries.map(async query => {
    const jql = base + ' AND (' + query.condition + ') ORDER BY ' + query.order;
    const results = new Map<string, Issue>();
    let token: string | undefined;
    for (let pageNumber = 0; pageNumber < MAX_SEARCH_PAGES && results.size < query.limit; pageNumber++) {
      const page = await jira.search(jql, fields, token);
      for (const issue of page.issues) {
        if (isHistoricalIncident(current, issue)) results.set(issue.id, issue);
        if (results.size >= query.limit) break;
      }
      if (!page.nextPageToken || page.nextPageToken === token) break;
      token = page.nextPageToken;
    }
    return [...results.values()];
  }));
  const completed = batches.filter(batch => batch.status === 'fulfilled');
  if (!completed.length && batches[0]?.status === 'rejected') throw batches[0].reason;
  return {
    ranked: rankHistory(current, completed.flatMap(batch => batch.value)),
    partial: completed.length !== batches.length,
  };
}

export async function loadIncident(jira: Jira, issueId: string) {
  const current = await jira.issue(issueId, BASE_FIELDS.join(','));
  if (!isIncidentType(current.fields.issuetype)) throw new Error('Open a Jira Service Management ticket of type Incident.');
  const [baseUrl, field] = await Promise.all([jira.baseUrl(), notesField(jira)]);
  const labels = new Set(current.fields.labels);
  const link = (key: string) => baseUrl.replace(/\/$/, '') + '/browse/' + encodeURIComponent(key);
  const [notesIssue, search] = await Promise.all([
    // A Jira custom field can exist globally but be unavailable in this project's field context.
    field ? jira.issue(current.id, 'summary,' + field).catch(() => undefined) : Promise.resolve(undefined),
    readCandidates(jira, current, field),
  ]);
  const { ranked } = search;
  const displayed = ranked.slice(0, DISPLAY_LIMIT);
  const sources = followUpSources(displayed.map(match => match.issue));
  const keys = [...sources.keys()].slice(0, FOLLOW_UP_LIMIT);
  const followUps = [];
  let partialFollowUps = sources.size > keys.length;
  for (let start = 0; start < keys.length; start += 8) {
    const batch = await Promise.allSettled(keys.slice(start, start + 8).map(async key => {
      const issue = await jira.issue(key, 'summary,labels,status,assignee');
      if (!issue.fields.labels?.includes('incident-follow-up')) return null;
      return {
        key: issue.key,
        summary: issue.fields.summary,
        url: link(issue.key),
        status: issue.fields.status.name,
        open: issue.fields.status.statusCategory.key !== 'done',
        assignee: issue.fields.assignee?.displayName ?? 'Unassigned',
        sources: (sources.get(key) ?? []).map(key => ({ key, url: link(key) })),
      };
    }));
    for (const result of batch) {
      if (result.status === 'rejected') partialFollowUps = true;
      else if (result.value) followUps.push(result.value);
    }
  }

  return {
    current: {
      key: current.key,
      summary: current.fields.summary,
      status: current.fields.status.name,
      resolved: current.fields.status.statusCategory.key === 'done',
      description: plainText(current.fields.description).trim(),
      labels: [...labels],
    },
    setupMessage: hasNotesField(notesIssue, field) ? null
      : 'Resolution notes are unavailable for this incident. Ask an admin to configure the multi-line Jira field '
        + NOTES_FIELD + ' for this space and incident type. Incident search and label suggestions are still available.',
    labelSuggestions: suggestLabels(current, ranked).map(suggestion => ({
      label: suggestion.label,
      sources: suggestion.sources.map(key => ({ key, url: link(key) })),
    })),
    notes: readNotes(fieldDocument(notesIssue, field)),
    noteVersion: plainText(fieldDocument(notesIssue, field)),
    history: displayed.map(({ issue, sharedLabels, reasons }) => ({
      key: issue.key,
      summary: issue.fields.summary,
      space: issue.fields.project.name ?? issue.fields.project.key,
      url: link(issue.key),
      sharedLabels,
      reasons,
      description: plainText(issue.fields.description).trim().slice(0, 1500),
      notes: readNotes(fieldDocument(issue, field)),
    })),
    partialHistory: search.partial,
    candidates: ranked.map(({ issue, reasons }) => ({
      key: issue.key, summary: issue.fields.summary, url: link(issue.key),
      description: plainText(issue.fields.description).trim().slice(0, 500),
      labels: issue.fields.labels ?? [], reasons,
    })),
    followUps,
    partialFollowUps,
  };
}

export type PanelData = Awaited<ReturnType<typeof loadIncident>>;

export async function applyLabels(jira: Jira, issueId: string, input: { add?: unknown; remove?: unknown }) {
  function validatedLabels(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 50 || value.some(label =>
      typeof label !== 'string' || !label.length || label.length > 255 || /[\s\x00-\x1f\x7f]/.test(label))) {
      throw new Error('Use labels of 1–255 characters without spaces.');
    }
    return [...new Set(value)];
  }
  const add = validatedLabels(input.add);
  const remove = validatedLabels(input.remove);
  if (add.some(label => remove.includes(label))) throw new Error('A label cannot be added and removed together.');
  const current = await jira.issue(issueId, 'issuetype,labels');
  if (!isIncidentType(current.fields.issuetype)) throw new Error('Open an Incident to update its labels.');
  const existing = new Set(current.fields.labels ?? []);
  const additions = add.filter(label => !existing.has(label));
  const removals = remove.filter(label => existing.has(label));
  // Jira update operations change only the selected labels, including when another agent edits labels.
  if (additions.length || removals.length) await jira.editLabels(current.id, additions, removals);
  return { added: additions.length, removed: removals.length };
}

export async function saveIncident(jira: Jira, issueId: string, input: {
  notes?: Partial<Notes>;
  noteVersion?: string;
  resolve: boolean;
  retryTransition?: boolean;
}) {
  const field = await notesField(jira);
  if (!field) throw new Error('Ask an admin to configure ' + NOTES_FIELD + '.');
  const current = await jira.issue(issueId, 'issuetype,status,' + field);
  if (!isIncidentType(current.fields.issuetype)) throw new Error('Open an Incident to record its resolution.');
  if (!hasNotesField(current, field)) {
    throw new Error('The resolution notes field is unavailable for this incident. Ask an admin to configure it for this space and incident type.');
  }
  const storedNotes = fieldDocument(current, field);
  if (input.noteVersion !== plainText(storedNotes)) {
    throw new Error('The Jira notes changed. Copy your edits, choose Discard edits, then refresh before applying them to the latest notes.');
  }
  const notes = input.retryTransition ? readNotes(storedNotes) : cleanNotes(input.notes ?? {});
  if (input.resolve && (!notes.action || !notes.verification)) {
    throw new Error('Enter the action taken and how you verified recovery.');
  }

  let noteVersion = input.noteVersion;
  if (!input.retryTransition) {
    const document = notesDocument(notes);
    await jira.editNotes(current.id, field, document);
    noteVersion = plainText(document);
  }
  if (!input.resolve || current.fields.status.statusCategory.key === 'done') {
    return { notes, noteVersion, status: current.fields.status.name, outcome: input.resolve ? 'resolved' : 'saved' };
  }
  try {
    const available = (await jira.transitions(current.id)).filter(transition =>
      transition.to.statusCategory.key === 'done' && transition.to.name.toLowerCase() === 'resolved');
    if (available.length !== 1) return { notes, noteVersion, outcome: 'transition-unavailable' };
    await jira.transition(current.id, available[0].id);
    return { notes, noteVersion, status: available[0].to.name, outcome: 'resolved' };
  } catch {
    return { notes, noteVersion, outcome: 'transition-failed' };
  }
}

export function recommendationContext(data: PanelData) {
  return {
    current: { ...data.current, description: data.current.description.slice(0, 3000) },
    labelSuggestions: data.labelSuggestions,
    candidates: data.candidates,
    partialHistory: data.partialHistory,
    history: data.history.map(({ notes, ...incident }) => ({
      ...incident,
      actionTaken: notes.action.slice(0, 1500),
      recoveryVerification: notes.verification.slice(0, 800),
    })),
    openFollowUps: data.followUps.filter(task => task.open).slice(0, 10),
    partialFollowUps: data.partialFollowUps,
  };
}
