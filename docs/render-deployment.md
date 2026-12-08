# Deploy WorkSync on Render

WorkSync runs on one paid Render Web Service using the official n8n image `docker.io/n8nio/n8n:2.50.8`. A paid PostgreSQL 17 instance in the same Singapore region stores workflows, user accounts, encrypted credentials, workflow state and all five WorkSync Data Tables. A 1 GB service disk mounted at `/home/node` retains n8n's `.n8n` configuration and binary files. Render terminates HTTPS, and n8n listens on port `5678` behind Render's proxy. The Blueprint uses the public Render URL for the editor and webhooks and checks database readiness at `/healthz/readiness`. [Render n8n template](https://github.com/render-examples/n8n) · [n8n 2.50.8 release](https://github.com/n8n-io/n8n/releases/tag/n8n%402.50.8) · [Render disks](https://render.com/docs/disks)

The baseline is one 2 GB web instance (`1c-2g`), a small paid database (`0.1c-256mb`) with 5 GB storage, and the service disk. Review the billable resources in Render before applying the Blueprint. Paid compute avoids idle shutdown, which can cause Slack to miss its three-second response deadline and can interrupt scheduled work. Free PostgreSQL expires. The disk requires one web instance and adds a short interruption during redeploys. [Render pricing](https://render.com/pricing) · [Render n8n hosting guidance](https://render.com/docs/deploy-n8n)

## Deploy a free pilot

For a short pilot, use [render-free.yaml](../render-free.yaml). It pins the same image and uses one **Free** Web Service and one **Free** Render Postgres database. There is no service disk. PostgreSQL stores workflows, users, encrypted credentials and the WorkSync tables and queue while the database is active. Render keeps the generated encryption key in the service environment. Slack uses the container's temporary filesystem only for raw request bytes during signature verification. [Render's free n8n setup](https://render.com/docs/deploy-n8n)

1. Commit and push the free Blueprint to your GitHub repository.
2. In Render, open **New → Blueprint**, connect your repository, select branch **main** and set **Blueprint Path** to `render-free.yaml`.
3. Verify the preview lists **worksync-n8n-free** and **worksync-postgres-free**, both on **Free**, with no persistent disk. Supply the same four owner fields described below. Then deploy. If your workspace already has a free PostgreSQL database, Render will block creation of a second one.
4. Follow the rest of this guide using the free resource names. Skip the paid disk and backup checks. Configure Slack and Calendar first and use synthetic pilot data. Open the n8n URL and wait for `/healthz/readiness` to return HTTP 200 before trying Slack.

Render sleeps the free web service after 15 minutes without inbound traffic. It can take about a minute to wake, so the first Slack command can miss Slack's three-second deadline. Scheduled jobs and Gmail polling stop while the service sleeps. Free Postgres has a 1 GB cap, no managed backups, and expires 30 days after creation. This setup is for a short pilot using test data. [Render Free limits](https://render.com/docs/free)

## 1. Before deploying

1. Use your existing `VishalPandeyAntino/koyal-mail-bot` GitHub repository, or create an empty private repository using **GitHub → New repository**. Give the account that pushes and the Render GitHub App access to that repository. Keep `render.yaml` at its root beside the WorkSync folders.
2. From the WorkSync repository, review, stage, commit and push the deployment files. If you created a different repository, change `origin` once with `git remote set-url origin <your-repository-url>`. If the original push authenticates as another GitHub account, select an SSH identity that has write access before retrying. Your existing deployment on GitHub may already be tracked as `origin/main`.

   ```sh
   git status --short --branch
   git remote -v
   git add -- render.yaml .dockerignore .env.example README.md docs/render-deployment.md tests/workflows.test.mjs
   git diff --cached --check
   git diff --cached --stat
   git commit -m "Prepare WorkSync for Render deployment"
   git push -u origin main
   ```

3. Open [Render Dashboard](https://dashboard.render.com/) and choose **New → Blueprint → Connect GitHub**. If the repository is missing, use the GitHub App configuration to add it to the repositories Render can access. Select your WorkSync repository and `main`. Use `render.yaml` as the Blueprint path. [Render Blueprint setup](https://render.com/docs/infrastructure-as-code)
4. Prepare an n8n owner email and name, and choose a strong, unique owner password in your password manager. Generate its bcrypt hash locally using a tool that prompts for the password. For example, on a machine with Apache `htpasswd`, run the command below and copy the resulting hash into the Render field. The command removes the username prefix and normalizes the Apache bcrypt prefix for compatibility. Treat the hash as sensitive and clear it from your clipboard after use. [n8n environment-managed owner setup](https://docs.n8n.io/hosting/configuration/settings-env-vars)

   ```sh
   htpasswd -nBC 12 worksync | sed -e 's/^worksync://' -e 's/^\$2y\$/\$2b\$/'
   ```

5. In the Blueprint setup, supply the four prompted owner values listed below. Render generates the n8n encryption key and provides the database credential bindings. Confirm that you see one Web Service and one PostgreSQL instance in the same region. Select **Deploy Blueprint**. This provisions paid resources. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

| Enter before the first deploy | Where the value comes from |
| --- | --- |
| `N8N_INSTANCE_OWNER_EMAIL` | Email of the trusted n8n administrator |
| `N8N_INSTANCE_OWNER_FIRST_NAME`, `N8N_INSTANCE_OWNER_LAST_NAME` | Administrator's name |
| `N8N_INSTANCE_OWNER_PASSWORD_HASH` | Locally generated bcrypt hash of the owner password |

You can also create the shared Calendar, set up the Google Cloud project and API enablement, and identify your Slack channels before deploying. Wait for the deployed n8n URL before registering OAuth redirect URLs or finalizing the Slack command URLs.

## 2. Verify the Render service and sign in

1. In **Render → worksync-postgres → Info**, check that the database is available in the same region as `worksync-n8n`. Under **Networking**, the Blueprint's empty IP allowlist blocks external database connections. Leave it empty. The web service reaches PostgreSQL by its internal hostname. PostgreSQL transport uses TLS on that private connection. Render uses a self-signed certificate on the internal endpoint, so the Blueprint does not validate that certificate. The public HTTPS site continues to use normal Render certificate validation. [Render Postgres connections and TLS](https://render.com/docs/postgresql-creating-connecting)
2. In **Render → worksync-n8n → Disks**, verify the 1 GB disk at `/home/node`. The web service image starts as its normal container user with n8n's default data folder. Keep workflows, credentials, job ledgers and employee data backed up through Render PostgreSQL. Keep a secure recovery copy of the generated `N8N_ENCRYPTION_KEY` outside Git and retain it across deploys and database restores. [Render database backups](https://render.com/docs/postgresql-backups) · [n8n encryption key](https://docs.n8n.io/hosting/configuration/configuration-examples/encryption-key/)
3. In the web service overview, copy the actual `https://…onrender.com` URL. Verify that **Environment** resolves `N8N_HOST` to the public hostname and `N8N_WEBHOOK_URL` and `N8N_EDITOR_BASE_URL` to the HTTPS origin. If you later move to a custom domain, attach it in Render and update those three Blueprint bindings deliberately, then re-register the Slack URL and Google callbacks. Render forwards requests to HTTP port `5678` internally. Keep the public URL on HTTPS and leave the container SSL certificate variables unset. [Render service environment variables](https://render.com/docs/environment-variables) · [n8n proxy setup](https://docs.n8n.io/hosting/configuration/configuration-examples/webhook-url/)
4. Open that URL with `/healthz/readiness` appended and expect HTTP 200 after PostgreSQL migrations finish. Open the origin in a browser and sign in with the pre-provisioned owner's email and the original password. You should see the login screen on first launch. If you see an unauthenticated owner setup form, review the four owner settings in Render before proceeding. Enable two-factor authentication in n8n's **Settings → Personal** and retain your recovery codes. Use this instance for WorkSync only and give editor access only to trusted administrators. Slack users and HR approvers use Slack. [n8n monitor and readiness](https://docs.n8n.io/hosting/logging-monitoring/monitoring/) · [n8n 2FA](https://docs.n8n.io/user-management/two-factor-auth/)

### Blueprint-managed environment

| Variables | Assignment or purpose |
| --- | --- |
| `PORT`, `N8N_PORT`, `N8N_LISTEN_ADDRESS` | Render and n8n agree on `5678`, listening on `0.0.0.0` |
| `N8N_HOST`, `N8N_WEBHOOK_URL`, `N8N_EDITOR_BASE_URL` | Self-references to Render's `RENDER_EXTERNAL_HOSTNAME` and `RENDER_EXTERNAL_URL` |
| `N8N_PROTOCOL`, `N8N_PROXY_HOPS`, `N8N_SECURE_COOKIE` | HTTPS public URL, one Render proxy hop, secure login cookies |
| `TZ`, `GENERIC_TIMEZONE` | Both `Asia/Kolkata`. Workflow 02 reads `GENERIC_TIMEZONE` for calendar queries |
| `N8N_ENCRYPTION_KEY`, `N8N_INSTANCE_OWNER_MANAGED_BY_ENV` | Render-generated credential encryption key and environment-managed owner |
| `DB_TYPE`, `DB_POSTGRESDB_HOST`, `DB_POSTGRESDB_PORT`, `DB_POSTGRESDB_DATABASE`, `DB_POSTGRESDB_USER`, `DB_POSTGRESDB_PASSWORD` | `postgresdb`, port `5432` and Render's private database bindings |
| `DB_POSTGRESDB_SSL_ENABLED`, `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED` | TLS on the private Render database leg with its self-signed certificate |
| `EXECUTIONS_MODE`, `N8N_DEFAULT_BINARY_DATA_MODE` | Regular execution mode and filesystem-backed binary data on the service disk |
| `N8N_RUNNERS_MODE`, `NODE_FUNCTION_ALLOW_BUILTIN`, `N8N_BLOCK_ENV_ACCESS_IN_NODE` | Internal JS runner with `crypto` allowed and workflow environment access enabled |
| `N8N_LOG_LEVEL`, `N8N_DIAGNOSTICS_ENABLED` | Info logs and n8n diagnostics disabled |
| `EXECUTIONS_DATA_SAVE_ON_ERROR`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS`, `EXECUTIONS_DATA_SAVE_ON_PROGRESS`, `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS` | Execution payload retention disabled |
| `WORKSYNC_ALLOW_SELF_APPROVAL` | `false`, preserving the existing default for workflow 02 |

## 3. Create the WorkSync tables and import the workflows

1. Log in to n8n and choose one project owned by the same administrator for all four workflows and five tables. In **Data tables → Create Data table → From scratch**, create the names and column types in [data-tables.json](../schema/data-tables.json). Create `WorkSync Employees`, `WorkSync LeaveRequests`, `WorkSync Activities`, `WorkSync ProcessedEmails`, and `WorkSync Jobs`. n8n creates the system columns `id`, `createdAt`, and `updatedAt`. [n8n Data Tables](https://docs.n8n.io/data/data-tables/)
2. In `WorkSync Employees`, add a pilot employee and a distinct active HR approver with exact Slack member IDs and matching company email addresses. Use `EMPLOYEE` and `HR` in `role`, and boolean `true` in `active`. Keep a single row per member ID and email. If enabling Gmail, also add active `HR` rows for the trusted sender addresses.
3. Create a workflow and select **⋯ → Import from File** for each export. Save them in the same project and keep them unpublished while configuring:

   - [01 · Slack Command Handler](../workflows/01-slack-command-handler.json)
   - [02 · Request and Approval Worker](../workflows/02-request-and-approval.json)
   - [03 · Calendar Synchronization](../workflows/03-calendar-synchronization.json)
   - [04 · Gmail Activity Monitoring](../workflows/04-gmail-activity-monitoring.json)

4. Confirm Data Table nodes resolve tables by name. If the editor leaves a table unresolved, select the exact table from the picker and review its mappings. In workflows 03 and 04, copy the workflow ID from the editor URL. Set those IDs in the Render environment for workflow 02. Keep workflow ownership consistent so n8n can enforce the same-owner child-workflow policy. [n8n workflow imports](https://docs.n8n.io/workflows/export-import/) · [n8n sub-workflows](https://docs.n8n.io/flow-logic/subworkflows/)

### WorkSync values to add after deployment

Open **Render → worksync-n8n → Environment**. Add the following values as you configure the integrations. Save the changes together and redeploy before testing. Avoid committing actual values, dumping the process environment in logs, or adding secrets to Code node source. Put the Slack bot token and the Google OAuth client credentials in **n8n Credentials**.

| Render variable | Where to obtain it | Workflow |
| --- | --- | --- |
| `WORKSYNC_SLACK_SIGNING_SECRET` | Slack app **Basic Information → App Credentials → Signing Secret** | 01 |
| `WORKSYNC_SLACK_TEAM_ID` | Slack workspace ID from admin settings or the workspace segment in the Slack web client URL | 01, 02 |
| `WORKSYNC_SLACK_APP_ID` | Slack app **Basic Information → App Credentials → App ID** | 01 |
| `WORKSYNC_COMPANY_DOMAIN` | Exact company email domain, without `@` | 02 |
| `WORKSYNC_HR_CHANNEL_ID` | ID of the private HR channel, from its Slack channel details | 02 |
| `WORKSYNC_TEAM_CHANNEL_ID` | ID of a separate internal team channel | 02 |
| `WORKSYNC_CALENDAR_WORKFLOW_ID` | Imported workflow 03's n8n ID | 02 |
| `WORKSYNC_CALENDAR_ID` | Google Calendar **Settings and sharing → Integrate calendar → Calendar ID** | 03 |
| `WORKSYNC_GMAIL_WORKFLOW_ID` | Imported workflow 04's n8n ID. Needed before Gmail activation | 02 |
| `WORKSYNC_GMAIL_ACCOUNT` | Exact address of the HR mailbox connected to workflow 04 | 04 |
| `WORKSYNC_GMAIL_TRUSTED_SENDERS` | Comma-separated approved HR email addresses that match active roster rows | 04 |
| `WORKSYNC_GMAIL_INBOUND_SECRET` | High-entropy shared secret of at least 32 characters from your secret manager, also configured in the trusted sender. Omit for a Sent-only pilot. Inbound decisions without a valid signature go to HR review | 04 |

**Instance trust boundary.** Workflows 01 and 04 use `crypto` for HMAC-SHA256. Workflow 02 also uses it for stable IDs. The binary read in workflow 01 uses n8n's `getBinaryDataBuffer` helper on the raw Webhook input. None of the workflows reads arbitrary host files or uses external npm modules. Render supports the existing process environment settings. The internal JS runner is suitable for this dedicated, trusted-editor instance, with the runner's insecure mode left off. `$env` permission is instance-wide and allows trusted workflow editors to read process secrets. A shared n8n Cloud instance without custom process environment access cannot use these exports as configured. [n8n Code modules](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.code/) · [n8n runner configuration](https://docs.n8n.io/hosting/configuration/task-runners/)

## 4. Configure Slack and Calendar, then publish the pilot

1. Open workflow 01 and copy the **Production URL** from **Slack webhook**. It should use the deployed HTTPS origin and end with `/webhook/worksync/slack/commands`. Replace every `__WORKSYNC_SLACK_REQUEST_URL__` in a copy of the [Slack app manifest](../slack-app.manifest.json). In **Slack API → Your Apps**, use **Create New App → From an app manifest** or update the eight commands in the existing app. [Slack dashboard](https://api.slack.com/apps) · [Slack request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/)
2. Check the Slack bot scopes `commands`, `chat:write`, `users:read` and `users:read.email`. Install the app to the intended workspace, enable its Messages tab, and invite the bot to both HR and team channels. Create a **Slack API** credential in n8n named `WorkSync Slack Bot`, using the **Bot User OAuth Token** from **Slack → OAuth & Permissions**. Bind it to the Slack nodes in workflow 02. Enter the Slack environment variables from the preceding table. [Slack slash commands](https://docs.slack.dev/interactivity/implementing-slash-commands/)
3. Create or select **Company HR & Team Activities** in Google Calendar, set the time zone to Asia/Kolkata, share read access with the team, and give the integration account permission to make changes to events. Copy its Calendar ID to Render. In **Google Cloud Console → APIs & Services → Library**, enable **Google Calendar API**. In **Google Auth Platform**, configure **Branding**, **Audience** and **Data Access**. Prefer an Internal app if your Workspace organization allows it. [Google Calendar event creation](https://developers.google.com/workspace/calendar/api/guides/create-events)
4. In n8n, create a generic **OAuth2 API** credential named `WorkSync Calendar Events OAuth2`. Copy the redirect URL displayed by n8n. In **Google Auth Platform → Clients → Create client → Web application**, paste it under **Authorized redirect URIs**. Copy the generated client ID and secret to the n8n credential. Verify the callback starts with the public n8n HTTPS origin and ends in `/rest/oauth2-credential/callback`. [Google OAuth web client setup](https://developers.google.com/identity/protocols/oauth2/web-server)

   | Calendar OAuth field | Value |
   | --- | --- |
   | Grant Type | Authorization Code |
   | Authorization URL | `https://accounts.google.com/o/oauth2/v2/auth` |
   | Access Token URL | `https://oauth2.googleapis.com/token` |
   | Scope | `https://www.googleapis.com/auth/calendar.events` |
   | Auth URI Query Parameters | `access_type=offline&prompt=consent` |
   | Client Authentication | Body |

5. Connect the Google account with write access to the shared Calendar. Use the credential on the **Read event by ID** and **Write event** HTTP Request nodes in workflow 03. Verify the Render environment has both the Calendar ID and workflow ID. Redeploy and wait for readiness.
6. Save and publish **03 · Calendar Synchronization**. Its trigger is callable from another workflow and exposes no public webhook. Publish **02 · Request and Approval Worker**, then **01 · Slack Command Handler**. Keep **04 · Gmail Activity Monitoring** unpublished during the Slack and Calendar pilot.

### Slack and Calendar acceptance checks

Substitute valid pilot dates and the request IDs returned by Slack. Use two separate identities and a private test channel.

| Command or action | Expected result |
| --- | --- |
| `/help`, then `/leave` with no arguments | Private instructions in under three seconds, with no job created |
| `/leave START END \| Casual \| Pilot reason` | Fast acknowledgement, then one pending request, an HR notification and an employee DM |
| `/wfh START END \| Pilot reason` | One pending WFH request after acknowledgement |
| `/leave-status` and `/leave-status REQUEST_ID` | Employee can see their own requests and cannot see another employee's |
| `/approve REQUEST_ID` as an employee, then as HR on their own request | Both denied, with no Calendar write |
| `/approve REQUEST_ID` as a different HR user | One shared all-day Calendar event, saved event ID, and employee and team notifications |
| `/reject REQUEST_ID` on a separate pending request | Status is rejected, with an employee notification and no Calendar write |
| `/approve REQUEST_ID dates START END`, then `/approve REQUEST_ID cancel` | The original event ID is used for the date change, then the event is removed |
| `/team-calendar`, then `/holidays` | Upcoming team activities and company holidays are filtered separately. Upcoming entries appear after synchronization |
| Send an unsigned POST to the **Production URL** with a form body and no Slack headers | HTTP 401 after Slack signing is configured, no job inserted |
| For a test approval, briefly remove Calendar write permission, then restore it before retries expire | Pending sync recovers to a single event. The stored Calendar ID and completed job survive retry |

## 5. Enable Gmail after the pilot

1. Enable **Gmail API** in Google Cloud and create a **Web application** OAuth client with the callback URL displayed by n8n's **Gmail OAuth2 API** credential. In n8n, create `WorkSync HR Gmail`, supply the Google client ID and secret, and connect the dedicated HR mailbox. Assign the credential to **Poll HR Gmail** and **Read Gmail message** in workflow 04. The built-in Gmail credential requests broad Gmail scopes. If Workspace policy blocks them, leave Gmail unpublished until the credential is approved. [n8n Google OAuth setup](https://docs.n8n.io/integrations/builtin/credentials/google/oauth-single-service/) · [Gmail OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
2. Add the Gmail workflow ID, account, sender allowlist and optional HMAC secret in Render. Redeploy, confirm readiness and publish workflow 04. Allow the first poll to initialize before sending pilot mail. On any existing n8n instance, disable its WorkSync Slack, worker and Gmail workflows before switching production URLs and credentials to this instance. This avoids running two independent queues against the same Calendar and inbox.
3. Use the [decision email formats and signing specification](../README.md#decision-emails). For a matching pending request, verify that a valid Sent template from the authorized mailbox or an HMAC-signed Inbox decision is processed. Try an unsigned Inbox copy, a mismatched request ID or dates, and a tampered signed template. These should go to HR review. Replay the same Gmail API message ID through the [existing missed-message recovery procedure](../README.md#operating-and-recovering-worksync) and check that it is marked duplicate without a second activity or event.
4. Send a test holiday and office announcement. Confirm both are synced, then check `/team-calendar` and `/holidays`. A correction using the same activity key should update the existing event. Keep real employee information out of test messages and debug logs.

## 6. Operations and troubleshooting

| Symptom | Check |
| --- | --- |
| Blueprint validation or creation fails | Run `render blueprints validate render.yaml` with a working Render connection. Confirm the repo, branch and image tag. Supply all four owner fields at Blueprint creation. Review plan availability and billing in your workspace. |
| Health check fails or Postgres cannot connect | Check the two regions, private `fromDatabase` bindings, DB readiness and Render logs. Keep port `5432` and the Blueprint's private TLS settings. Do not open the public DB allowlist or print connection strings to diagnose this setup. |
| n8n cannot write its data folder | Check the disk at `/home/node` and look for mount or permission errors. Do not start a fresh SQLite deployment as a recovery path. |
| Login or owner setup fails | Check that the hash is bcrypt, with the initial `$2b$` prefix intact. Use the original password on the HTTPS origin and keep secure cookies enabled. Preserve the existing n8n encryption key. |
| Wrong public URL, Slack times out or Slack shows an error | Verify Render's external URL, workflow 01's published **Production URL**, proxy hops, bot installation, and copied workspace/app/signing values. A local queue insert must finish before the response. Check both cold-start or restart timing and peak-hour latency. |
| Code node cannot load crypto, read environment variables or access the raw body | Check `N8N_RUNNERS_MODE=internal`, `NODE_FUNCTION_ALLOW_BUILTIN=crypto`, and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`. Keep the Webhook node's raw body option enabled. |
| OAuth redirect mismatch, revoked scopes or stuck Gmail poll | Compare the exact HTTPS callback from the credential with the Google client. Reconnect the credential when necessary and confirm the correct authorized account and Gmail search query. |
| Worker cannot find tables or sub-workflows | Confirm their project, exact table names, owner policy and environment workflow IDs. The service needs a redeploy after an environment change. |
| Approvals queue up or Calendar sync stays pending | Check `WorkSync Jobs` for `OPEN`, `due_at` and `DEAD`. One job runs per tick, and retries can delay later jobs. Restore access and use the [existing dead-letter recovery steps](../README.md#operating-and-recovering-worksync). Never delete job or Gmail deduplication rows during a retry. |

Before rollout, create a synthetic pending request, record its ID and queue status, then restart the Render Web Service from its dashboard. After readiness, check that the request, published workflow, Data Tables and existing credentials survived. Approve the request and verify a single Calendar event. Repeat the persistence check after the first redeploy. A live restart check is required to verify persistence and is separate from local simulation.

The unchanged worker schedule produces 2,880 ticks per day, or about 86,400 per 30 days. An idle tick reads the oldest open job and exits without a Slack or Calendar request. Gmail polls once per minute when enabled. Render bills the continuously running service and database, so this polling frequency mainly affects compute, database load and latency within the chosen plan. Review memory, CPU, queue depth and Slack acknowledgement timing during the pilot. If idle polling becomes material, first consider a longer interval if the business can tolerate slower results. At higher volume, consider a best-effort worker wake-up after durable enqueue plus a periodic recovery scan, with an atomic claim and the existing deduplication and Calendar keys. Keep one consumer until concurrency and failure recovery are proven. [Render compute plans](https://render.com/docs/compute-plans)
