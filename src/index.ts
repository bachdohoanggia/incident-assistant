import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import { applyLabels, loadIncident, recommendationContext, saveIncident } from './service';
import type { Jira } from './service';
import { SEARCH_PAGE_SIZE } from './domain';

function jiraError(status: number) {
  if (status === 401 || status === 403) return 'Jira access is unavailable. Check app consent and your project permissions.';
  if (status === 404) return 'Jira could not find this ticket or you do not have access.';
  if (status === 429) return 'Jira is busy. Wait a moment, then try again.';
  return 'Jira rejected the request (HTTP ' + status + '). Check the project configuration and try again.';
}

function client(): Jira {
  const user = api.asUser();
  async function request<T>(path: ReturnType<typeof route>, method = 'GET', body?: unknown): Promise<T> {
    const response = await user.requestJira(path, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(jiraError(response.status));
    if (method === 'PUT' || response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  return {
    issue: (id, fields) => request(route`/rest/api/3/issue/${id}?fields=${fields}`),
    search: (jql, fields, nextPageToken) => request(route`/rest/api/3/search/jql`, 'POST', {
      jql, fields, maxResults: SEARCH_PAGE_SIZE, ...(nextPageToken ? { nextPageToken } : {}),
    }),
    issueTypes: () => request(route`/rest/api/3/issuetype`),
    fields: () => request(route`/rest/api/3/field`),
    baseUrl: async () => (await request<{ baseUrl: string }>(route`/rest/api/3/serverInfo`)).baseUrl,
    editLabels: (id, add, remove) => request(route`/rest/api/3/issue/${id}`, 'PUT', {
      update: { labels: [...add.map(label => ({ add: label })), ...remove.map(label => ({ remove: label }))] },
    }),
    editNotes: (id, fieldId, doc) => request(route`/rest/api/3/issue/${id}`, 'PUT', { fields: { [fieldId]: doc } }),
    transitions: async id => (await request<{ transitions: Awaited<ReturnType<Jira['transitions']>> }>(
      route`/rest/api/3/issue/${id}/transitions`,
    )).transitions,
    transition: (id, transitionId) => request(route`/rest/api/3/issue/${id}/transitions`, 'POST', {
      transition: { id: transitionId },
    }),
  };
}

function panelIssue(context: { extension?: unknown }) {
  const extension = context.extension as { issue?: { id?: string } } | undefined;
  const id = extension?.issue?.id;
  if (!id || !/^\d+$/.test(id)) throw new Error('Open the app inside a Jira incident.');
  return id;
}

const resolver = new Resolver();
resolver.define('loadIncident', ({ context }) => loadIncident(client(), panelIssue(context)));
resolver.define('applyLabels', ({ context, payload }) => applyLabels(client(), panelIssue(context), {
  add: payload?.add, remove: payload?.remove,
}));
resolver.define('saveIncident', ({ context, payload }) => saveIncident(client(), panelIssue(context), {
  notes: payload?.notes,
  noteVersion: payload?.noteVersion,
  resolve: payload?.resolve === true,
  retryTransition: payload?.retryTransition === true,
}));

export const handler = resolver.getDefinitions();

export async function recommendation(
  payload: { issueKey?: string },
  context: { principal?: { accountId?: string }; accountId?: string },
) {
  const key = typeof payload?.issueKey === 'string' ? payload.issueKey.trim().toUpperCase() : '';
  if (!/^[A-Z][A-Z0-9_]{0,39}-[1-9][0-9]{0,14}$/.test(key)) {
    return { error: 'Provide a Jira incident key.' };
  }
  // Hosted Forge actions expose the caller under principal; some contexts also expose it directly.
  if (!context?.principal?.accountId && !context?.accountId) {
    return { error: 'Forge did not supply a signed-in user for this action.' };
  }
  try {
    return recommendationContext(await loadIncident(client(), key));
  } catch {
    return { error: 'Jira incident data is unavailable for this request. Check the incident key and your access, then try again.' };
  }
}
