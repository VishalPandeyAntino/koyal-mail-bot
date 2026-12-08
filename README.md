# WorkSync

WorkSync is a Slack workplace assistant built with four n8n workflows. n8n Data Tables hold employee records, requests, activities, Gmail processing records and a retryable job queue. The first rollout is the Slack leave approval path. Enable Gmail polling after that path passes the live acceptance checks.

The checked-in workflows were exercised locally with simulated Slack, Gmail, Calendar and Data Table operations. A live n8n import and provider test still need a running instance and connected accounts.

## Workflow exports

| File | Entry point and responsibility |
| --- | --- |
| [01 · Slack Command Handler](workflows/01-slack-command-handler.json) | Receives the original Slack request body, verifies the signature, timestamp, app and workspace, and routes all eight commands through a Switch. Help and empty request commands respond immediately. Other commands are acknowledged after a local queue insert. |
| [02 · Request and Approval Worker](workflows/02-request-and-approval.json) | Claims one queued job every 30 seconds. Verifies Slack identities against the employee roster, applies HR decisions, persists the audit trail and sends Slack messages. |
| [03 · Calendar Synchronization](workflows/03-calendar-synchronization.json) | Reconciles one request or activity on the shared calendar. Looks up the saved or deterministic event ID, checks ownership, inserts or patches an all-day event, or removes it on cancellation. Returns the event ID to the worker. |
| [04 · Gmail Activity Monitoring](workflows/04-gmail-activity-monitoring.json) | Polls Gmail once a minute and queues message IDs. When called by the worker, fetches and classifies the original message and validates sender proof. The worker checks request context and applies the result through the same Calendar workflow. |

Use the [Data Table schema](schema/data-tables.json) and the [Slack app manifest template](slack-app.manifest.json). The [environment template](.env.example) lists the Render and WorkSync settings. Managed PostgreSQL backs the n8n Data Tables on Render.

Native n8n nodes handle webhooks, routing, polling, data storage, Slack and Gmail. JavaScript Code nodes verify Slack HMAC signatures over the exact request bytes, validate dates and identities, and parse the Gmail decision format. Calendar uses HTTP Request nodes for the deterministic event ID, private ownership marker and direct handling of provider status codes. User-facing date ranges are inclusive. Google Calendar receives the next day as an all-day event's exclusive end date. Events belong to the shared calendar and are visible according to its sharing settings.

## Deploy on Render

Use the [Render deployment guide](docs/render-deployment.md) for the paid setup or its [free pilot Blueprint](docs/render-deployment.md#deploy-a-free-pilot). The steps below also apply to a self-hosted instance.

## 1. Prepare n8n and the Data Tables

1. Use a current patched self-hosted n8n release with Data Table node v1.1 and Gmail Trigger v1.4, on one instance in regular execution mode. Keep persistent storage for the n8n database and the encryption key. Configure a public HTTPS endpoint for the Slack webhook and authenticated editor access for your administrators. If using a reverse proxy, forward the original request body unchanged, set the correct proxy hop count and forward the host and protocol headers. [n8n Docker Compose installation](https://docs.n8n.io/deploy/host-n8n/install-options/install-using-docker-compose.md) · [n8n webhook URLs behind a proxy](https://docs.n8n.io/hosting/configuration/configuration-examples/webhook-url/)
2. Use the environment template with your host or secret manager. Set `N8N_WEBHOOK_URL` to the external HTTPS base URL shown to Slack, `N8N_EDITOR_BASE_URL` to the editor base URL used for OAuth, `GENERIC_TIMEZONE` to your company time zone, and `N8N_ENCRYPTION_KEY` to a persistent, randomly generated secret on a new instance. Preserve the existing encryption key when adapting an instance. The exports use `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` to read the signing secret and configuration. Restrict workflow editing and n8n access to trusted administrators on this instance. Allow the `crypto` built-in in the JavaScript runner. In external runner mode, set `NODE_FUNCTION_ALLOW_BUILTIN=crypto` in the JavaScript runner's `env-overrides` in `/etc/n8n-task-runners.json`. Leave the runner's insecure mode disabled. [n8n security settings](https://docs.n8n.io/hosting/configuration/environment-variables/security/) · [n8n task runner settings](https://docs.n8n.io/hosting/configuration/environment-variables/task-runners/)
3. Use one n8n project for the four workflows and five tables. In **Data tables → Create Data table → From scratch**, enter each exact table name and its columns from the schema. Use the listed types. n8n creates the `id`, `createdAt` and `updatedAt` system columns. Confirm each table has a unique name in the project. [n8n Data Tables](https://docs.n8n.io/data/data-tables/)
4. Add the pilot employees in `WorkSync Employees`. Populate `slack_user_id` from the Slack member profile's **More → Copy member ID**. Verify the matching `company_email` in your approved directory and in Slack. Set `active` to the boolean true and `role` to `EMPLOYEE` or `HR`. Use one row per email and one per Slack user. Keep at least one distinct HR approver and one employee for the pilot. Only authorized administrators should edit this roster.
5. Import each JSON through **Create workflow → ⋯ → Import from File**. Save all four under the same project and owner. Copy workflows 03 and 04's IDs from their editor URLs into `WORKSYNC_CALENDAR_WORKFLOW_ID` and `WORKSYNC_GMAIL_WORKFLOW_ID`. Confirm the worker's Execute Sub-workflow nodes resolve those IDs. The Calendar workflow uses a sub-workflow trigger only. Leave the Gmail poll unpublished during the Slack pilot. If the editor does not display a Data Table binding correctly, open the node and choose the exact table in the **From List** picker. Check the column mappings after selecting it. [n8n workflow imports](https://docs.n8n.io/workflows/export-import/)

## 2. Configure the Slack app

1. Open workflow 01, select **Slack webhook**, and copy the **Production URL**. Replace every `__WORKSYNC_SLACK_REQUEST_URL__` in a copy of the Slack manifest with that exact URL. The expected path ends in `/webhook/worksync/slack/commands` with n8n's default webhook endpoint settings. Paste the configured JSON into **Create New App → From an app manifest → select workspace → JSON → Create**. [Slack app dashboard](https://api.slack.com/apps) · [Slack manifest reference](https://docs.slack.dev/reference/app-manifest/)
2. In **Slash Commands**, verify the eight command URLs. In **App Home**, keep the Messages tab enabled. In **OAuth & Permissions → Bot Token Scopes**, verify the manifest's scopes and select **Install to Workspace**. Request approval from your Slack app administrator if your workspace requires it. The installed bot token goes into an n8n **Slack API** credential called `WorkSync Slack Bot`. Set all Slack nodes in workflow 02 to use that credential with **Access Token** authentication. [Slack command delivery](https://docs.slack.dev/interactivity/implementing-slash-commands/) · [Slack App Home](https://docs.slack.dev/surfaces/app-home/)
3. In **Basic Information → App Credentials**, copy the signing secret into `WORKSYNC_SLACK_SIGNING_SECRET` and the app ID into `WORKSYNC_SLACK_APP_ID`. Copy the workspace ID into `WORKSYNC_SLACK_TEAM_ID` from your Slack admin view or the `/client/` workspace segment in the Slack web URL. Configure `WORKSYNC_COMPANY_DOMAIN` as the exact email domain without `@`. Leave `WORKSYNC_ALLOW_SELF_APPROVAL=false` for the default HR policy. [Slack request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/)
4. Create or identify a private HR channel and a separate internal team channel. Add WorkSync to both via **Channel details → Integrations → Add apps** or `/invite @WorkSync`. In each channel's details, copy its ID into `WORKSYNC_HR_CHANNEL_ID` or `WORKSYNC_TEAM_CHANNEL_ID`. The app relies on channel membership for posting. [Slack message permissions](https://docs.slack.dev/reference/methods/chat.postMessage/)

| Slack bot scope | Use |
| --- | --- |
| `commands` | Receive slash commands |
| `chat:write` | Post in joined channels and the employee's WorkSync Messages tab |
| `users:read` and `users:read.email` | Verify a command sender's workspace profile and email |

Restart or redeploy n8n after populating its environment. Keep the Slack OAuth token in the n8n credential store and the signing secret in the host's environment or secret manager.

## 3. Configure Calendar and run the leave pilot

1. In Google Calendar, open **Settings → Add calendar → Create new calendar**. Name it **Company HR & Team Activities** and choose your company time zone. Under the calendar's **Settings and sharing**, grant the Google account connecting n8n **Make changes to events**. Share read access with the intended team. Copy **Integrate calendar → Calendar ID** into `WORKSYNC_CALENDAR_ID`. [Create and share calendars](https://support.google.com/calendar/answer/37095) · [Google Calendar event creation](https://developers.google.com/workspace/calendar/api/guides/create-events)
2. In Google Cloud Console, select a project under your organization. Open **APIs & Services → Library**, enable **Google Calendar API**, and configure **Google Auth Platform → Branding**, **Audience** and **Data Access**. Use **Internal** when your Workspace organization allows it. If testing with an external OAuth app, register the test users and account for refresh token expiry in testing mode. Open **Clients → Create client → Web application** and add the OAuth Redirect URL displayed by the n8n credential to **Authorized redirect URIs** verbatim. [Google web OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server) · [n8n Google OAuth setup](https://docs.n8n.io/integrations/builtin/credentials/google/oauth-single-service/)
3. Create the n8n generic **OAuth2 API** credential `WorkSync Calendar Events OAuth2`. Use the **Authorization Code** grant with the Google client ID and secret. In **Auth URI Query Parameters**, enter `access_type=offline&prompt=consent`. Set **Authentication** to **Body** and leave the token request properties at their defaults. Under **Scope** use `https://www.googleapis.com/auth/calendar.events`. Connect the Calendar account that has write access to the shared calendar, then bind the same credential to workflow 03's two HTTP Request nodes. [Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth)

   | OAuth setting | Value |
   | --- | --- |
   | Authorization URL | `https://accounts.google.com/o/oauth2/v2/auth` |
   | Access Token URL | `https://oauth2.googleapis.com/token` |

4. Save workflow 03 and publish it if required by your n8n release for production sub-workflow resolution. Publish workflow 02, then workflow 01. Keep workflow 04's poll unpublished. Run the live Slack and Calendar checklist below before enabling Gmail. The worker normally returns results within one scheduling interval plus processing time when the queue is clear.

## 4. Configure Gmail after the leave pilot

1. In Google Cloud Console, enable **Gmail API** and create a web OAuth client using the redirect URL shown by n8n's **Gmail OAuth2 API** credential. In n8n, create `WorkSync HR Gmail` and sign in as the dedicated, authorized HR mailbox. Select that credential on **Poll HR Gmail** and **Read Gmail message** in workflow 04. The built-in Gmail OAuth credential requests broad Gmail access, including `https://mail.google.com/`. The WorkSync nodes only list and read messages, which require `https://www.googleapis.com/auth/gmail.readonly` at the API level. If your organization's OAuth policy only permits read-only Gmail scope, keep the Gmail workflow unpublished until a compatible credential is approved and configured for the native trigger. [n8n Gmail OAuth credential definition](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/credentials/GmailOAuth2Api.credentials.ts) · [Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
2. Set `WORKSYNC_GMAIL_ACCOUNT` to the mailbox's exact email address and `WORKSYNC_GMAIL_TRUSTED_SENDERS` to a comma-separated list of approved HR mailbox addresses. Each trusted address must match one active `HR` roster row on the company domain. The connected mailbox qualifies for automatic decisions for strict-format messages it sends itself, based on Gmail's system `SENT` label and the confirmed mailbox address. Treat all users and integrations with send or insert access to that mailbox as HR decision-makers. Incoming mail requires the optional authenticated template below. A sender display name, allowlisted From address or matching subject by itself is insufficient. [Gmail system label behavior](https://developers.google.com/workspace/gmail/api/guides/labels)
3. Restart or redeploy after applying the Gmail settings. Publish workflow 04 and send a new pilot message after its first poll. The native Gmail Trigger searches the Inbox and Sent folders for relevant subjects, and a Gmail Message Get node fetches a fresh copy for validation. No Gmail watch renewal is needed for the polling setup. [n8n Gmail Trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.gmailtrigger/)

### Decision emails

The subject is `[WorkSync] CATEGORY` and the plain-text body is a single JSON object with no signature block, quoted reply or commentary. Use the exact WorkSync request ID, the employee's roster email, and both dates from the current request. Required keys and status values are below. Incoming mail from an automated HR sender also needs `issued_at` and `signature`.

| Category | Exact status | Other required JSON keys |
| --- | --- | --- |
| `LEAVE_APPROVED` | `APPROVED` | `request_id`, `employee_email`, `start_date`, `end_date` |
| `LEAVE_REJECTED` | `REJECTED` | Same request fields |
| `LEAVE_CANCELLED` | `CANCELLED` | Same request fields |
| `WFH_APPROVED` | `APPROVED` | Same request fields |
| `COMPANY_HOLIDAY` | `CONFIRMED` | `activity_key`, `title`, `start_date`, `end_date` |
| `OFFICE_EVENT` | `CONFIRMED` | Same activity fields |
| `OTHER` | None | Relevant or ambiguous messages go to HR review. Irrelevant messages are ignored. |

Use an activity key of 3–80 lowercase letters, digits, underscores or hyphens, starting with a letter or digit. Reuse the same key and category to change a holiday or office event. Use a public-safe title of at most 120 characters. Private Slack reviews contain a link to open the thread in Gmail, with no subject or body. Open the link with the HR mailbox selected as the first signed-in Google account.

For automated inbound decisions, generate a separate high-entropy secret of at least 32 characters and supply it securely to the trusted producer and `WORKSYNC_GMAIL_INBOUND_SECRET`. Set `issued_at` to an ISO UTC timestamp with milliseconds (the format produced by `new Date().toISOString()`). For `signature`, compute a lowercase hex HMAC-SHA256 of the UTF-8 compact JSON array below. The signature covers the exact values before normalization. Use the lowercase From address, and generate array JSON with JavaScript `JSON.stringify` or byte-equivalent compact JSON with unescaped Unicode. The verifier rejects decisions older than seven days, more than five minutes ahead, or earlier than the latest applied decision for the request or activity.

```text
["WORKSYNC-V1", sender, category, issued_at, status, request_id, employee_email, start_date, end_date]
["WORKSYNC-V1", sender, category, issued_at, status, activity_key, title, start_date, end_date]
```

## Live acceptance checklist

Use a private pilot channel, a test employee and a different test HR user. Use placeholder reasons with no employee health or personal information.

| Check | Expected result |
| --- | --- |
| Import each file and resolve all node types, table bindings and credentials | Four workflows save successfully. Calendar and Gmail child calls resolve to workflows 03 and 04. |
| Run `/help` and then `/leave` without arguments | Private Slack replies appear in under three seconds and no job is created. |
| Run `/leave YYYY-MM-DD YYYY-MM-DD \| Casual \| Personal` with valid pilot dates | Slack acknowledges in under three seconds. One `PENDING` request with a `WS-` ID is saved, the HR channel gets a Block Kit notification and the employee receives a private confirmation. The reason is visible only in restricted n8n data. |
| Submit reversed or invalid dates; use an inactive or mismatched Slack identity | Private rejection and no request record. |
| Run `/approve REQUEST_ID` as an employee and against an HR user's own request | Both actions are denied by default, with no Calendar event. Check the audit row. |
| Have another verified HR user run `/approve REQUEST_ID` | Status becomes `APPROVED`. Exactly one all-day event exists on the shared calendar with the right time span and a saved ID. The employee and team receive notifications after synchronization. |
| Submit a second request and run `/reject REQUEST_ID` as HR | Status becomes `REJECTED`. The employee receives a notice and Calendar has no event for it. |
| Submit `/wfh YYYY-MM-DD YYYY-MM-DD \| Personal` and approve it | Same lifecycle, with a WFH event. A one-day request uses the same date twice. |
| Run `/leave-status` and `/leave-status REQUEST_ID`, then check another user's ID | The requester sees their own requests and Calendar sync status. Other users' requests stay private. |
| Run `/approve REQUEST_ID dates YYYY-MM-DD YYYY-MM-DD`, then `/approve REQUEST_ID cancel` | The event ID is reused for the date change. Cancellation removes the event and changes the request to `CANCELLED`. |
| Temporarily remove Calendar write access for a pilot approval, then restore it during retries | The request shows Calendar synchronization pending. After recovery it has one event and the saved ID, and the downstream Slack messages are sent. |
| Submit overlapping HR decisions and send a duplicate Slack delivery in a safe test | The first valid terminal decision wins, and a replay with the same Slack trigger ID is audited as `DUPLICATE`. |
| Enable Gmail and send a template from the authorized mailbox, or from a signed inbound producer | A matching pending request reaches the approved or rejected state. A cancellation removes a matching approved event. An unsigned inbound copy or mismatched dates go to HR review. |
| Requeue the same Gmail message ID in the test environment | A duplicate job is recorded. One ProcessedEmails record and one activity or event remain. |
| Send a holiday and an office event, then use the same key in a correction | Each creates one activity, the correction updates the same Calendar event, `/holidays` lists holidays, and `/team-calendar` lists upcoming synchronized entries. |

To rerun the local workflow simulation from this directory, use `node --test tests/workflows.test.mjs`. To regenerate exports after editing the workflow sources, run `node build.mjs` before running the tests. These commands require Node.js and have no third-party package dependencies.

## Operating and recovering WorkSync

- Review `WorkSync Jobs` regularly. `OPEN` rows show the next attempt in `due_at`; `DEAD` rows need administrator attention. The worker stores the original approver, outcome, reference, returned event ID, attempt count and completion time. `WorkSync ProcessedEmails` records one outcome per Gmail message. Keep audit and deduplication keys under your HR retention policy. The employee reason lives in `LeaveRequests` and may temporarily appear in an open or failed job's payload or plan.
- Provider failures use retry delays of about 1, 2, 4, 8 and 15 minutes after the respective attempts. Calendar creation uses a stable ID and checks the event's WorkSync ownership before updating or deleting it. If Google applied a write whose response was lost, the next attempt reconciles with the existing event. Slack notifications resume after the last saved notification checkpoint. A provider success followed by a crash before that checkpoint can cause a repeated Slack message.
- For expired or revoked Google OAuth credentials, reconnect the appropriate n8n credential and confirm its Calendar or mailbox access. For Slack token revocation or a scope change, reinstall the app if needed and update the n8n Slack credential. Keep provider secrets out of execution data, tickets and logs. The exports disable execution payload retention. Use pilot data when diagnosing failures manually and avoid enabling debug or request-body logging in production.
- To replay a `DEAD` job after correcting the cause, pause workflow 02 and wait for current executions to stop. In `WorkSync Jobs`, set that row's `attempts` to `0`, clear `due_at` and `last_error`, and set `state` to `OPEN`. Keep its original key, payload or saved plan, and notification and Calendar progress. Publish workflow 02 again. A newer mutation on the same request or activity marks the replay `SUPERSEDED` without applying the old plan. An HR user can also retry Calendar synchronization for an approved or cancelled request that still shows sync pending by repeating its approve or cancel command after the failed job has stopped retrying.
- The Gmail poll cursor is independent of the job table. To recover a missed message after downtime, obtain the exact Gmail API message ID and thread ID using the Gmail API or a credential-bound n8n Gmail Get Many node. Add a Jobs row with `job_key` set to `gmail:` followed by the message ID, `source=GMAIL`, `command=EMAIL`, `payload` set to the message ID, `thread_id` set to its thread ID, `state=OPEN`, and `attempts` and `notified` both set to `0`. Existing deliveries are deduplicated. To recover a recorded `DEAD` delivery, replay its existing row.

## Known limits and future improvements

- The worker deliberately processes a single FIFO queue on one n8n instance. One long retry can delay later jobs, and roster, request and activity reads are sized for a small pilot. Keep one published worker and avoid concurrent manual executions against the same tables. A larger rollout would benefit from indexed storage with unique constraints, per-entity job ordering, and backoff that honors provider retry headers.
- Slack request collection is text-based and the HR Block Kit notification gives slash-command instructions. Slack modals or interactive approval buttons can make collection and approval easier in a later version. The records cover all-day events, one workspace, one company domain and one shared calendar.
- Free-form, forwarded and ambiguous email stays in manual review. An authorized HR user can apply a reviewed request using a Slack command. To publish a reviewed announcement, send a new template from the trusted HR mailbox. Gmail date corrections for leave requests use the HR Slack date command. Calendar changes made outside WorkSync are outside the event reconciliation loop.
- The shared calendar team can see employee names and whether someone is out of office or working from home. WorkSync never copies the reason into Slack or Calendar. Employee DMs confirm a shared calendar update, and individual calendars reflect it according to their subscriptions.
