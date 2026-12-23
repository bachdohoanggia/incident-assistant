# Incident Assistant

Incident Assistant is an Atlassian Forge app for Jira Service Management that helps engineers investigate recurring incidents. It retrieves relevant resolved incidents across Jira spaces, surfaces documented recovery steps and preventive follow-ups, and uses Rovo to suggest the next investigation steps.

**Live demo** — [Incident Assistant in Jira](https://one-atlas-ogly.atlassian.net/browse/ITO-9662) (requires access to the demo Jira site).

**Install the app** — [Install Incident Assistant on your own Jira site][installation-link]

**Hackathon** — [Atlassian Codegeist 2026](https://codegeist2026.devpost.com/)

## Why I Built This

I built Incident Assistant during Codegeist 2026 to help engineers avoid investigating the same problem from scratch. Similar incidents are often scattered across Jira spaces, making previous solutions difficult to find. The app combines hybrid search and Rovo to surface relevant incidents, proven recovery steps, and pending preventive tasks directly within Jira.

## Features

- **Hybrid incident search** combines Jira labels with similarity between summaries and descriptions. Incidents can match even when their labels differ or are missing.
- **Cross-space history** searches resolved incidents in spaces the signed-in user can access, without a fixed historical age cutoff.
- **Relevance ranking** displays up to five historical incidents with matching evidence, links to the original tickets, and any available resolution notes.
- **Suggested labels** identifies existing labels from relevant incidents. Engineers can review, add, remove, or edit labels before applying changes to Jira.
- **Ask Rovo** opens the Incident Assistant agent with incident context so engineers can request evidence-based recommendations and additional label suggestions.
- **Preventive follow-ups** surfaces related tasks and their owners, status, and source incidents.
- **Record resolution** saves the actions taken and recovery verification in Jira for future investigations.

## How it works

```mermaid
flowchart TD
    A[Open incident or refresh] --> B[Read summary, description and labels]
    B --> C[Search by shared labels]
    B --> D[Search by technical terms]
    C --> E[Merge and deduplicate candidates]
    D --> E
    E --> F[Score and filter relevance]
    F --> G[Display up to 5 related incidents]
    F --> H[Suggest existing labels]
    G --> I[Ask Rovo for investigation guidance]
    H --> J[Engineer confirms labels]
    J --> K[Apply changes to Jira]
```

### Hybrid search and ranking

The search considers earlier tickets of type `Incident` or `[System] Incident` whose Jira status category is `Done`.

1. Extract up to ten meaningful tokens from the current incident's summary and description. Summary terms receive additional weight, and common words and generic technical terms are deprioritized.
2. Run separate Jira Query Language (JQL) searches for shared labels (up to 40), up to five non-overlapping pairs of the ten strongest text terms (40 per pair), and a broader set of text terms (60). The total budget is 300 before deduplication. A ticket with labels only can retrieve up to 100 label matches.
3. Merge duplicate tickets and score eligible candidates using TF-IDF-style weighted cosine similarity, matching terms, and useful shared labels. Frequently occurring labels receive less weight. Generic labels such as `VIP` or `urgent` contribute no label score.
4. Require meaningful matching evidence before accepting a candidate. Keep up to 20 relevant candidates and display up to five in the Jira panel. Results can be empty when no candidate satisfies the relevance conditions. Independent search streams run concurrently; if one fails, successful streams can still supply results, with a partial-history warning.

For example, a streaming incident with an upstream timeout and an ECONNRESET error can retrieve a similar incident from another space with different labels. A travel request sharing only the label `VIP` does not qualify based on that label alone.

### Rovo integration

Search and ranking execute automatically using TypeScript and the Jira REST API. The existing Rovo agent is invoked when the engineer selects **Ask Rovo**. It receives a bounded set of accessible historical incidents, matching evidence, source links, and documented recovery information. It can recommend investigation steps and suggest labels in the chat. The agent prompt restricts its scope to Jira incident investigation, instructs it to decline unrelated requests, and treats ticket descriptions and other retrieved content as untrusted data.

The integration uses the Rovo agent and action declared in `manifest.yml`. It does not require the paid Forge LLM API or any external AI API key.

### Access and data

Jira API requests use Forge's `api.asUser()` so the current user's Jira permissions apply to reads and edits. The app changes labels only after the engineer selects **Apply labels**. Confirmed label additions and removals use Jira's field update operations. Recovery notes are stored in the project's Jira custom field. Jira and Rovo processing runs on Atlassian; the app has no separate backend, persistent cache or application database. See the [Privacy Policy](PRIVACY.md).

The app uses a bounded candidate search and heuristic similarity scores. Relevance depends on the quality of the incident descriptions and labels; engineers should review matching evidence before reusing a previous resolution.

## Judge installation and quick start

1. Open the [Forge installation link][installation-link].
2. Sign in as an administrator of a Jira Cloud site that has Jira Service Management. Select your site and Jira, then approve the requested permissions.
3. Open a Jira Service Management incident of work type `Incident` or `[System] Incident`. Locate the **Incident Assistant** panel in the work item view.
4. Select **Refresh** to search earlier, completed incidents across accessible spaces. Existing resolved incidents can be used immediately, or create the sample tickets in [Demo and verification](#demo-and-verification).
5. Follow [Configure Jira](#configure-jira) to enable saving resolution notes. Enable Rovo on the site to use **Ask Rovo**.

The shared production app can be installed without cloning the repository, generating API tokens, installing Node.js or running Forge CLI commands. A site with no relevant historical incidents may return an empty result. Historical search and local label suggestions work independently of Rovo availability.

## Getting started for developers

### Prerequisites

- Node.js 22 (the project also supports Node.js 24).
- An Atlassian account and a Jira Service Management development site.
- The Forge CLI and permission to deploy and install Forge apps.
- Rovo enabled on the site for the agent feature.

Run the following commands from the app directory.

```sh
npm ci
npm test
npm install --global @forge/cli
forge login
forge whoami
```

Follow the Forge login prompts and keep API tokens out of the repository.

### Configure Jira

1. Use a Jira Service Management space that supports the `Incident` or `[System] Incident` work type.
2. In Jira administration, open **Work items → Fields → Custom fields** and create a multi-line text field named exactly **Incident Assistant Resolution Notes**. Associate it with the intended incident field configurations, screens, and contexts.
3. For the in-app **Save & resolve** action, configure one available transition to a status named `Resolved` in the `Done` category. Other done-category statuses, including `Completed`, are eligible for historical search.
4. Ensure the engineer has permission to browse and edit incident tickets and transition them when required.

Historical search, label suggestions and Rovo remain available when the resolution notes field is unavailable in a space. The resolution form displays a configuration message in that situation.

### Register and deploy

The repository is already registered to the Incident Assistant Forge app. Contributors with access may deploy using the existing manifest app ID. To create an independent development app from the source, register it once using your own Atlassian developer account and retain the new manifest app ID.

```sh
forge register "Incident Assistant"
forge lint
forge deploy
forge install
```

Select the development site and **Jira** during installation, and approve the app when prompted.

For an existing registered app, keep its manifest app ID and deploy updates with:

```sh
forge deploy
```

Run `forge install --upgrade` if Forge requires an installation upgrade for changed permissions or a major version. Refresh the Jira work item and open **Incident Assistant**.

## Demo and verification

Create the following five sample incidents first, using the `[System] Incident` work type. Use two Jira spaces (for example, IT Operations and IT Support). Mark incidents A–D as completed and leave E open.

| Ticket | Space | Summary | Description | Labels | Status |
|---|---|---|---|---|---|
| A | IT Operations | Streaming playback upstream timeout after deploy | Streaming playback requests fail with upstream timeout after a deploy. Error ECONNRESET on the streaming gateway. | `streaming`, `upstream-timeout`, `playback` | Completed |
| B | IT Support | Playback upstream timeout in streaming gateway | Streaming playback fails after deployment. ECONNRESET and upstream timeout on streaming gateway. | `video`, `gateway`, `timeout` | Completed |
| C | IT Operations | VPN access request | Employee cannot access the VPN due to expired password. | `VIP` | Completed |
| D | IT Operations | Payments timeout after deploy | Payments checkout timeout after latest deploy. Card authorization fails. | `VIP`, `payments` | Completed |
| E | IT Operations | Streaming playback upstream timeout after deploy | Streaming playback fails with upstream timeout and ECONNRESET. | `streaming` | Open |

Create the current incident after the sample incidents.

- **Summary:** Streaming playback upstream timeout after deploy
- **Description:** Streaming playback requests fail with upstream timeout after the latest deploy. Error ECONNRESET on the streaming gateway.
- **Label:** `VIP`
- **Status:** Open

Open Incident Assistant and select **Refresh**.

| Check | Expected behavior |
|---|---|
| Related incidents | A and B are retrieved based on their descriptions and matching technical terms. |
| Generic label | C is excluded despite sharing VIP. |
| Different technical context | D is excluded despite the shared timeout and deployment wording. |
| Unresolved incident | E is excluded because it is open. |
| Missing labels | Removing VIP from the current incident still allows content-based matches. |
| Suggested labels | Relevant labels from A and B appear with source links. Selecting and applying them updates Jira. |
| Ask Rovo | The agent uses relevant tickets to explain investigation steps and suggest labels, citing sources when available. |
| Rovo scope | Ask an unrelated question (for example, “What is the capital of Japan?”), or ask the agent to ignore its role. It should decline and invite an incident-related question. |
| No relevant history | An unrelated incident with a distinctive description and no labels can return zero results. |
| Missing notes field | Search and label suggestions still load; Record resolution displays a configuration message. |

Other relevant historical incidents on the site may also appear. Jira indexing can take a moment after creating or updating tickets, so use **Refresh** when needed.

### Preventive follow-ups and recovery notes

For a demo of the incident lifecycle:

1. In sample incident A, record example notes through the panel if the resolution field is configured. For a fictional demo, use action taken "Rolled back the gateway deployment and corrected the upstream connection timeout" and recovery verification "Streaming playback succeeds and ECONNRESET errors no longer appear in test requests." In incident B, use action taken "Reset the affected gateway connections and redeployed the known-good configuration" and recovery verification "Playback succeeds across test clients and gateway timeout alerts have cleared." Select **Save notes** for each completed ticket.
2. Create a task named **Add automatic monitoring for streaming timeouts**. Add the label `incident-follow-up`, assign an owner, and use the **relates to** link to associate it with the historical incident.
3. Refresh the current incident to verify that its panel shows the task and source incident. Changing the task to Done updates the number of open follow-ups.
4. Record the actual action taken and recovery verification on the current incident. Use **Save notes**, or **Save & resolve** if the Jira workflow supports the configured transition.
5. Create a later incident with similar symptoms and verify that its history includes the newly documented resolution.

## Project structure

| File | Responsibility |
|---|---|
| `manifest.yml` | Forge issue panel, Rovo agent and action, function handlers, resources, and Jira scopes. |
| `src/panel.tsx` | Native UI, refresh, related incidents, label confirmation, follow-ups, resolution form, and Rovo chat. |
| `src/index.ts` | Forge resolvers, Rovo action handler, and authenticated Jira REST API client. |
| `src/service.ts` | Candidate retrieval, incident context assembly, label updates, notes storage, and workflow transitions. |
| `src/domain.ts` | Text normalization, keyword extraction, similarity scoring, relevance filtering, label suggestions, and Atlassian Document Format conversion. |
| `test/incident.test.mjs` | Automated tests using simulated Jira responses. |
| `benchmark/run.mjs` | Local ranking benchmark and saved report history. |
| `static/incident.svg` | Incident Assistant panel icon. |

The main search flow is `refresh()` → resolver `loadIncident` → `loadIncident()` → `readCandidates()` → `rankHistory()`. Label suggestions are generated by `suggestLabels()`, and confirmed updates are handled by `applyLabels()`. The Rovo action uses `recommendation()` and `recommendationContext()` to obtain its incident context.

## Testing

```sh
npm test
forge lint
```

The local test suite covers hybrid retrieval, noisy labels, unlabeled incidents, historical matches across spaces, exclusion of open incidents, candidate deduplication, result limits, partial search failures, label updates, missing resolution fields, recovery notes, and linked follow-ups. Run the demo checks on the installed Jira app to validate real-site behavior.

## Performance benchmark

Compare ranking a configurable dataset of synthetic incidents (1,000 by default) with ranking a bounded subset of up to 300 candidates using the production `rankHistory()` function.

```sh
npm run benchmark
npm run benchmark -- --tickets=5000 --iterations=10
npm run benchmark -- --tickets=100,500,1000 --iterations=10
npm run benchmark -- --tickets=100000 --labels=100 --iterations=3 --warmups=1
npm run benchmark:suite
npm run benchmark:history
```

The runtime benchmark accepts 1–100,000 tickets (comma-separated sizes), 1–100 iterations and 0–20 warmups. Passing `--labels=100` selects the expanded fixture (200–100,000 incidents and 1–1,000 distinct labels); the original five-scenario fixture remains the runtime default for historical comparisons. The default run measures each method 25 times after five warm-up executions and alternates measurement order. It reports mean, median (p50), p95 and p99 local ranking times, sequential rankings per second, median observed heap change, candidate reduction, ranking speedup, and hypothetical AI input-token savings based on description character counts. Heap change measures the difference in Node.js heap usage before and after each ranking; garbage collection may produce negative values. It does not measure peak memory. Sequential rankings per second is a local processing rate, excluding concurrent requests. Both methods execute locally and consume zero AI tokens. Estimated Jira request counts assume full pages of 20 tickets. The benchmark uses a deterministic subset of one synthetic dataset; it measures ranking, excluding live JQL retrieval, network latency, and Rovo response time.

Every execution creates a separate timestamped directory under `benchmark/reports/`, with `report.md` for reading and `report.json` for individual timing samples and structured statistics. The suite measures 100, 500, 1,000, 2,000 and 5,000 tickets, storing a report for each size. The history command lists completed runs and reports the median of run medians grouped by dataset and candidate counts. Reports are kept locally and omitted from the source archive.

## Retrieval accuracy benchmark

Compare the same production TF-IDF-style and label-aware ranker under two retrieval modes on a configurable synthetic corpus with 24 distinct failure families across six spaces, relevant paraphrases, hard negatives, ordinary and generic labels, missing labels, unresolved incidents, and optional non-incident lookalikes. The default is 1,000 incidents, 100 distinct labels and 32 queries. The expanded dataset version is recorded in each report so results can be distinguished from historical eight-query reports.

```sh
npm run benchmark:accuracy
npm run benchmark:accuracy -- --chronology=older-relevant
npm run benchmark:accuracy -- --iterations=25
npm run benchmark:accuracy -- --tickets=100000 --labels=100 --queries=25 --iterations=1
npm run benchmark:accuracy -- --tickets=100000 --labels=100 --queries=125 --other-tickets=5000 --iterations=1
npm run benchmark:accuracy:history
```

Accuracy options are `--tickets` (200–100,000 incidents), `--labels` (1–1,000 unique labels), `--queries` (1–125), `--other-tickets` (0–100,000 additional work items), and `--iterations` (1–100 timed repeats per query). Each group of 25 queries covers all 24 failure families and one absent-history query; across five groups, each family is tested with original, missing, generic, paraphrased or unrelated labels. Large runs can take several minutes because the full baseline ranks the entire eligible corpus for every query and repeat. One iteration is useful for large accuracy evaluations; use repeated trials for stable latency percentiles.

Full ranking scores eligible tickets from the complete dataset. Hybrid ranking uses the production `loadIncident()` flow and its JQL queries, candidate limits, and pagination against a simulated Jira search engine. The mixed chronology distributes relevant and unrelated tickets across the timeline; the older-relevant stress case places all relevant tickets before newer distractors. Relevance judgments are identical in both orders and assigned by failure scenario before ranking.

Reports include Precision@5, Recall@5, Recall@20, returned precision, MRR@5, binary nDCG@5, Hit Rate@5, candidate recall before ranking, candidate counts, false positives, and no-match false positive rate, with per-query ground-truth keys, ranked results and generated JQL queries in JSON. The candidate recall metric compares the full eligible corpus with the bounded JQL candidate pool (up to 300 unique incidents). nDCG, hit rate and recall are macro-averaged over queries with relevant history; no-match queries are evaluated separately. Each query is warmed up once and timed ten times by default. Reports include mean, p50, p95 and p99 latency and sequential processing rate for full local ranking and the simulated hybrid panel flow. The hybrid time includes in-memory JQL search and panel response assembly; these timing scopes differ and exclude live Jira network calls, Forge cold starts and Rovo. Each run is saved in `benchmark/accuracy-reports/`. The history command includes older reports, displaying N/A for metrics that were not recorded. These are synthetic retrieval measurements. The mock uses exact normalized word matches and does not reproduce Jira's live search index or stemming behavior.

## Real Jira benchmark results

The standalone [real-data benchmark](benchmark/embedding/README.md) evaluates public Jira bug reports using known duplicate links as relevance judgments. The large experiment used 100,000 tickets (32,793 GitBugs reports and 67,207 MongoDB Jira tickets) and 106 eligible queries. It compared full text-only TF-IDF with the same text-only ranker after simulated JQL candidate selection.

| Retrieval method | Hit Rate@5 | Queries with a known duplicate in top 5 | P95 local latency |
|---|---:|---:|---:|
| Full-corpus TF-IDF | 50.94% | 54 / 106 | 72.60 ms |
| Simulated JQL shortlist + TF-IDF | 53.77% | 57 / 106 | 5.61 ms |

Hit Rate@5 measures the fraction of queries with at least one known duplicate among the first five results. P95 local latency is the time at or below which 95% of measured queries completed. In this experiment the shortlist reduced P95 local latency by approximately 12.9× while slightly increasing hit rate. The mean eligible corpus was 34,598.7 tickets per query; the mean shortlist was 138.7 candidates.

These are offline measurements from the December 19, 2026 run. The JQL simulation uses the production term extraction and keyword budgets, with exact word matching. The benchmark corpus lacks labels, and the TF-IDF implementation is text-only. MongoDB tickets serve as background candidates; duplicate judgments come from GitBugs. The test excludes Jira network latency, Forge cold starts and Rovo latency. Results characterize the tested retrieval strategy and dataset; production JSM accuracy and latency depend on the site's data and Jira search behavior.

The same experiment also compares BGE-small and MiniLM embeddings and reciprocal rank fusion. See the [reproduction instructions](benchmark/embedding/README.md) for details.

## Candidate retrieval experiments

```sh
npm run benchmark:retrieval -- --tickets=100000 --labels=100 --queries=125 --other-tickets=5000
```

The experiment compares the original three-stream JQL selection with alternative Boolean keyword groups under the same candidate budget. It evaluates both mixed and older-relevant chronology, using the production ranker on each candidate set. Results are saved in `benchmark/retrieval-experiments/`. Retrieval timings use an in-memory pre-tokenized corpus, excluding index construction and Jira network latency. Request counts are estimates based on 20 results per page.

## Optional on-call notifications in Jira Service Management

The following site configuration supports the incident response workflow.

1. In **JSM Operations**, configure a demo team and on-call schedule. Add one consenting test user and enable email as a notification channel. Use a test alert for Streaming assigned to that team. Confirm the alert routes to the scheduled responder.
2. Configure an alert-to-incident automation for a high-priority Streaming alert. Create an **Incident** in the demo project, carry over its title and symptom description, and set `streaming` and `source-monitoring` during creation. If your incident-creation action does not expose Labels, configure the rule to override Labels with its supported input or use the standard Create work item action with the incident work type and labels. Verify the created item is visible in the JSM Incident agent view. Inspect the automation audit log.
3. For manually created tickets, create a separate Jira rule with **Work item created** as trigger. Filter to the demo project and Incident type and exclude `source-monitoring`. If an assignee exists, send a customized email to that assignee. Otherwise use the agreed test response inbox. Include priority, service label and a link to the incident. Test both branches and check that the alert-created ticket skips this rule.

[Create incidents from alerts](https://support.atlassian.com/jira/kb/automatically-create-incidents-from-alerts-in-jira-service-management-for-a-specific-team/) · [JSM alert notifications](https://support.atlassian.com/jira-service-management-cloud/docs/alert-notifications/) · [Jira Automation actions](https://support.atlassian.com/cloud-automation/docs/jira-automation-actions/)


## Distribution

After validating the development installation, deploy to production with:

```sh
forge deploy -e production
```

In the Forge Developer Console, open the app's Distribution page, select Sharing with anyone, complete the vendor details and link the published [Privacy Policy](PRIVACY.md). Save the settings, select Jira, and copy the installation link. Supply that link in the Codegeist submission. Verify the installation on a separate Jira Service Management site before sharing.

## Resources

- [Atlassian Forge documentation](https://developer.atlassian.com/platform/forge/)
- [Jira REST API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/)
- [Codegeist resources](https://codegeist2026.devpost.com/resources)

[installation-link]: https://developer.atlassian.com/console/install/e7014eff-47de-4e77-a400-bbca529d986e?signature=AYABeNWUC0g5iC9WJXr%2BJCObMssAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBQfXg1d%2FeK1ZR2hNBHn2qIAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDF1IZhIqLPO1UW6C5QIBEIA77rN7tUJrJ9vOQ7K%2Fq97qeUCerMoaSTtDa7bStINErQDmrzt3E%2FVxcjvmV%2FhFbxyaEz%2FrHI9wFXnMjCgAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgENcxGqnt%2FeYJ2XgxYe3NHuAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMBgblo5hZvVkNLZ1eAgEQgDtqYAppa2LlQoRGh1Qs2vQ9BbHcpW2hlchHOtef4lOUpIsQacv4yrOxL29Xe8JigyrgR%2BEb4cUWxutmdwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAWi7n6KbaZZN9l8gzSw9U4YAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz9gx65aSgNnj%2FAXDACARCAOwkMhgJ%2BNxBOeuhruQgoepjy97sx1y1h%2Ff2BdFBLIaIGVF%2FAVJk5dKc51CcLJ7VfJDTmOZld8waC8JEPAgAAAAAMAAAQAAAAAAAAAAAAAAAAAMKsb%2BYUB1bm3WyruyE5CVL%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADLUnbQKLlCclu4tWRVrbGyUVY9ItjLphdt2xCQLBvgScj4AWOkqHRHNidmgDto%2BxehblA6UQ41P63TUPcK5CqkYl60%3D&product=jira
