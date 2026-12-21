# Incident Assistant Privacy Policy

Effective date: December 20, 2026

Incident Assistant is a Jira Service Management app developed by Bach Do. It helps users find relevant historical incidents and document incident recovery within their Atlassian site.

## Information processed

The app reads Jira issue summaries, descriptions, labels, statuses, project information, related work items, resolution notes and assignee display names where available. It uses the signed-in user's Jira permissions to access and update issues. Forge supplies the user's account context to authorize requests.

## How information is used

The app uses incident information to retrieve and rank related incidents, suggest labels, show open preventive follow-ups and provide recovery guidance. When a user requests guidance in Rovo, the app supplies relevant incident context to Atlassian Rovo to generate a response. Users can confirm label changes, save resolution notes and request a workflow transition through the Jira interface.

## Storage and retention

Incident Assistant does not maintain a separate application database, persistent cache or external backend. User-entered recovery notes, including optional responder names and evidence links, are saved in a Jira custom field on the user's site. Label and workflow changes are also saved in Jira. These records remain subject to the site's Jira access, retention and deletion settings. Atlassian manages the underlying Forge and Rovo services and any associated platform data under its applicable policies.

## Data sharing

The app uses Atlassian Forge, Jira REST APIs and Atlassian Rovo. Its implementation does not send Jira incident data to an independently operated service or external AI API. Atlassian's privacy information is available at https://www.atlassian.com/legal/privacy-policy.

## Managing information

Authorized Jira users and administrators can edit or delete incident information through Jira, subject to their site's permissions and policies. Removing the app does not automatically remove notes or other changes previously saved in Jira. Contact the site administrator for requests concerning Jira records.

## Contact

For questions or requests about Incident Assistant, contact Bach Do at bach.do.office@gmail.com.
