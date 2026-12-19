import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, Heading, Inline, Label, Link, SectionMessage,
  Spinner, Stack, Text, TextArea, Textfield,
} from '@forge/react';
import { invoke, rovo } from '@forge/bridge';
import type { PanelData } from './service';
import type { Notes } from './domain';

type SaveResult = { notes: Notes; noteVersion: string; outcome: string; status?: string };

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Could not complete the request. Try again.';
}

function App() {
  const [data, setData] = useState<PanelData>();
  const [draft, setDraft] = useState<Notes>();
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState<{ type: 'error' | 'success' | 'warning'; text: string }>();
  const [confirming, setConfirming] = useState(false);
  const [retry, setRetry] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [labelsToAdd, setLabelsToAdd] = useState<string[]>([]);
  const [labelsToRemove, setLabelsToRemove] = useState<string[]>([]);
  const [newLabel, setNewLabel] = useState('');

  async function refresh() {
    setBusy(true);
    setMessage(undefined);
    try {
      const response = await invoke<PanelData>('loadIncident');
      const result = 'body' in response ? response.body : response;
      setData(result);
      setDraft(result.notes);
      setRetry(false);
      setLabelsToAdd([]);
      setLabelsToRemove([]);
      setNewLabel('');
      return true;
    } catch (error) {
      setMessage({ type: 'error', text: errorMessage(error) });
      return false;
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  async function askRovo(key: string) {
    setChatBusy(true);
    setMessage(undefined);
    try {
      if (!await rovo.isEnabled()) {
        setMessage({ type: 'warning', text: 'Rovo is unavailable on this site. You can still use the Jira history below.' });
        return;
      }
      await rovo.open({
        type: 'forge',
        agentKey: 'incident-assistant-agent',
        agentName: 'Incident Assistant',
        prompt: 'Review the historical matches for ' + key + '. What should I check first, and which labels would describe this incident? Cite source tickets and explain any uncertainty.',
      });
    } catch {
      setMessage({ type: 'warning', text: 'Could not open Rovo. Open Incident Assistant in Rovo Chat and enter ' + key + '.' });
    } finally {
      setChatBusy(false);
    }
  }

  function toggleLabel(label: string, list: string[], setList: (labels: string[]) => void) {
    setList(list.includes(label) ? list.filter(item => item !== label) : [...list, label]);
  }

  function addManualLabel() {
    const label = newLabel.trim();
    if (!label || label.length > 255 || /\s/.test(label)) {
      setMessage({ type: 'error', text: 'Use labels of 1–255 characters without spaces.' });
      return;
    }
    if (data?.current.labels.includes(label)) {
      setLabelsToRemove(previous => previous.filter(item => item !== label));
    } else {
      setLabelsToAdd(previous => [...new Set([...previous, label])]);
    }
    setNewLabel('');
    setMessage(undefined);
  }

  async function applyLabels() {
    if (!data || busy) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await invoke('applyLabels', { add: labelsToAdd, remove: labelsToRemove });
      setLabelsToAdd([]);
      setLabelsToRemove([]);
      setNewLabel('');
      // Update visible labels immediately, even if Jira search is temporarily unavailable.
      setData({ ...data, current: {
        ...data.current,
        labels: [...new Set([...data.current.labels.filter(label => !labelsToRemove.includes(label)), ...labelsToAdd])],
      } });
      const refreshed = await refresh();
      setMessage(refreshed
        ? { type: 'success', text: 'Labels updated in Jira.' }
        : { type: 'warning', text: 'Labels were updated in Jira. Refresh to reload matching incidents.' });
    } catch (error) {
      setMessage({ type: 'error', text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  async function save(resolve: boolean, retryTransition = false) {
    if (!data || !draft || busy) return;
    if (resolve && (!draft.action.trim() || !draft.verification.trim())) {
      setMessage({ type: 'error', text: 'Enter the action taken and how you verified recovery.' });
      return;
    }
    setBusy(true);
    setMessage(undefined);
    setConfirming(false);
    try {
      const response = await invoke<SaveResult>('saveIncident', {
        notes: draft, noteVersion: data.noteVersion, resolve, retryTransition,
      });
      const result = 'body' in response ? response.body : response;
      const resolved = result.outcome === 'resolved';
      const transitionFailed = result.outcome.startsWith('transition-');
      setDraft(result.notes);
      setData({
        ...data,
        notes: result.notes,
        noteVersion: result.noteVersion,
        current: resolved ? { ...data.current, resolved: true, status: result.status ?? data.current.status } : data.current,
      });
      setRetry(transitionFailed);
      if (transitionFailed) {
        setMessage({ type: 'warning', text: result.outcome === 'transition-unavailable'
          ? 'Notes saved. Jira did not offer a unique transition to Resolved. Check the workflow or your permissions, then retry.'
          : 'Notes saved. Jira did not confirm the status change. Retry Resolve to check the current status.' });
      } else {
        setMessage({ type: 'success', text: resolved ? 'Notes saved and incident resolved.' : 'Resolution notes saved.' });
      }
    } catch (error) {
      setMessage({ type: 'error', text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  function update(field: keyof Notes, value: string) {
    setDraft(previous => previous ? { ...previous, [field]: value } : previous);
    setRetry(false);
  }

  const hasEdits = Boolean(draft && data && Object.keys(draft).some(
    key => draft[key as keyof Notes] !== data.notes[key as keyof Notes],
  ));
  const hasLabelEdits = labelsToAdd.length > 0 || labelsToRemove.length > 0;
  const open = data?.followUps.filter(task => task.open).length ?? 0;

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Heading size="medium">Incident Assistant</Heading>
        {busy && <Spinner size="small" />}
      </Inline>
      <Inline space="space.100">
        <Button onClick={() => void refresh()} isDisabled={busy || hasEdits || hasLabelEdits}>Refresh</Button>
        {data && <Button appearance="primary" isDisabled={busy || chatBusy}
          onClick={() => void askRovo(data.current.key)}>Ask Rovo</Button>}
      </Inline>
      {message && <SectionMessage appearance={message.type}><Text>{message.text}</Text></SectionMessage>}
      {data && <>
        <Heading size="small">{data.current.key} · {data.current.summary}</Heading>
        <Text>{[data.current.status, ...data.current.labels].join(' · ')}</Text>
        {data.current.description && <Text>{data.current.description}</Text>}
        <Heading size="small">Related incidents ({data.history.length})</Heading>
        {data.partialHistory && <SectionMessage appearance="warning"><Text>Some Jira searches failed. Refresh to check for additional matches.</Text></SectionMessage>}
        {data.history.length === 0 && <Text>No earlier resolved incidents with sufficient matching evidence were found in the spaces you can access.</Text>}
        {data.history.map(incident => (
          <Box key={incident.key} padding="space.150" backgroundColor="color.background.neutral">
            <Stack space="space.050">
              <Link href={incident.url}>{incident.key} · {incident.summary}</Link>
              {incident.space && <Text>{'Space: ' + incident.space}</Text>}
              {incident.reasons.map(reason => <Text key={reason}>{reason}</Text>)}
              {incident.description && <Text>{incident.description}</Text>}
              <Text>{'Action taken: ' + (incident.notes.action || 'No resolution notes recorded.')}</Text>
              <Text>{'Responder: ' + (incident.notes.responder || 'Not recorded')}</Text>
              {incident.notes.verification && <Text>{'Recovery verification: ' + incident.notes.verification}</Text>}
              {/^(https:\/\/)[^\s]+$/i.test(incident.notes.evidence) &&
                <Link href={incident.notes.evidence}>Open evidence</Link>}
            </Stack>
          </Box>
        ))}
        <Heading size="small">Suggested labels</Heading>
        {!data.labelSuggestions.length && <Text>No additional matching labels found. Add a label manually or ask Rovo for suggestions.</Text>}
        {data.labelSuggestions.map(suggestion => (
          <Inline key={suggestion.label} space="space.100" alignBlock="center">
            <Button isDisabled={busy} appearance={labelsToAdd.includes(suggestion.label) ? 'primary' : 'default'}
              onClick={() => toggleLabel(suggestion.label, labelsToAdd, setLabelsToAdd)}>
              {(labelsToAdd.includes(suggestion.label) ? 'Selected: ' : 'Add: ') + suggestion.label}
            </Button>
            {suggestion.sources.slice(0, 3).map(source => <Link key={source.key} href={source.url}>{source.key}</Link>)}
          </Inline>
        ))}
        {data.current.labels.map(label => (
          <Inline key={label} alignBlock="center" space="space.100">
            <Text>{label}</Text>
            <Button isDisabled={busy} appearance={labelsToRemove.includes(label) ? 'warning' : 'subtle'}
              onClick={() => toggleLabel(label, labelsToRemove, setLabelsToRemove)}>
              {labelsToRemove.includes(label) ? 'Keep' : 'Remove'}
            </Button>
          </Inline>
        ))}
        <Label labelFor="new-label">Add another label</Label>
        <Inline space="space.100">
          <Textfield id="new-label" name="new-label" value={newLabel} maxLength={255} isDisabled={busy}
            onChange={event => setNewLabel(event.target.value)} />
          <Button isDisabled={busy || !newLabel.trim()} onClick={addManualLabel}>Add</Button>
        </Inline>
        {labelsToAdd.filter(label => !data.labelSuggestions.some(suggestion => suggestion.label === label)).map(label => (
          <Inline key={label} alignBlock="center" space="space.100">
            <Text>{label}</Text>
            <Button isDisabled={busy} onClick={() => toggleLabel(label, labelsToAdd, setLabelsToAdd)}>Cancel add</Button>
          </Inline>
        ))}
        <Inline space="space.100">
          <Button appearance="primary" isDisabled={busy || !hasLabelEdits || hasEdits}
            onClick={() => void applyLabels()}>Apply labels</Button>
          {hasLabelEdits && <Button isDisabled={busy} onClick={() => {
            setLabelsToAdd([]);
            setLabelsToRemove([]);
          }}>Discard label changes</Button>}
        </Inline>
        {hasLabelEdits && hasEdits && <Text>Save or discard your resolution notes before applying label changes.</Text>}
        <Heading size="small">Preventive follow-ups ({open} open)</Heading>
        {data.partialFollowUps && <SectionMessage appearance="warning"><Text>Some linked tasks could not be checked. The count covers the tasks shown.</Text></SectionMessage>}
        {data.followUps.length ? <DynamicTable
          head={{ cells: ['Task', 'Status', 'Owner', 'Source incident'].map(label => ({ key: label, content: label })) }}
          rows={data.followUps.map(task => ({ key: task.key, cells: [
            { key: 'task', content: <Link href={task.url}>{task.key} · {task.summary}</Link> },
            { key: 'status', content: task.status },
            { key: 'owner', content: task.assignee },
            { key: 'sources', content: <Stack space="space.050">{task.sources.map(source =>
              <Link key={source.key} href={source.url}>{source.key}</Link>)}</Stack> },
          ] }))}
        /> : <Text>No follow-ups to display.</Text>}
        <Heading size="small">Record resolution</Heading>
        {data.setupMessage && <SectionMessage appearance="warning"><Text>{data.setupMessage}</Text></SectionMessage>}
        {!data.setupMessage && draft && <>
          <Label labelFor="action">Action taken</Label>
          <TextArea id="action" name="action" value={draft.action} maxLength={6000} isDisabled={busy}
            onChange={event => update('action', event.target.value)} />
          <Label labelFor="verification">Recovery verification</Label>
          <TextArea id="verification" name="verification" value={draft.verification} maxLength={3000} isDisabled={busy}
            onChange={event => update('verification', event.target.value)} />
          <Label labelFor="responder">Responder (optional)</Label>
          <Textfield id="responder" name="responder" value={draft.responder} maxLength={200} isDisabled={busy}
            onChange={event => update('responder', event.target.value)} />
          <Label labelFor="evidence">Evidence URL (optional)</Label>
          <Textfield id="evidence" name="evidence" value={draft.evidence} maxLength={2048} isDisabled={busy}
            onChange={event => update('evidence', event.target.value)} />
          <Inline space="space.100">
            <Button onClick={() => void save(false)} isDisabled={busy || !hasEdits}>Save notes</Button>
            {!data.current.resolved && <Button appearance="primary" isDisabled={busy}
              onClick={() => setConfirming(true)}>{retry ? 'Retry Resolve' : 'Save & resolve'}</Button>}
            {hasEdits && <Button isDisabled={busy} onClick={() => {
              setDraft(data.notes);
              setConfirming(false);
            }}>Discard edits</Button>}
          </Inline>
          {confirming && <SectionMessage appearance="warning" title="Confirm recovery">
            <Stack space="space.100">
              <Text>Confirm that the service has recovered before moving this incident to Resolved.</Text>
              <Inline space="space.100">
                <Button appearance="primary" isDisabled={busy} onClick={() => void save(true, retry)}>Confirm Resolve</Button>
                <Button onClick={() => setConfirming(false)}>Cancel</Button>
              </Inline>
            </Stack>
          </SectionMessage>}
        </>}
      </>}
    </Stack>
  );
}

ForgeReconciler.render(<App />);
