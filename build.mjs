import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const schema = JSON.parse(read('./schema/data-tables.json'));
const js = (file) => read('./src/' + file + '.js');
const exp = (code) => '={{ ' + code + ' }}';
const ref = (name) => "$('" + name + "').first().json";
const env = (name) => '$env.WORKSYNC_' + name;
const loc = (value, mode = 'id') => ({ __rl: true, value, mode });
const inline = (code) => 'return [{ json: ' + code.replaceAll('$json', '$input.first().json') + ' }];';
const cond = (value) => ({
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
    conditions: [{ leftValue: exp(value), rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    combinator: 'and',
  },
  options: {},
});
const cred = (name, label) => ({ [name]: { id: 'REPLACE_' + name, name: label } });

class Workflow {
  constructor(file, name, settings = {}) {
    this.file = file;
    this.json = {
      name: 'WorkSync ' + name, active: false, nodes: [], connections: {},
      settings: {
        executionOrder: 'v1', saveDataErrorExecution: 'none', saveDataSuccessExecution: 'none',
        saveManualExecutions: false, saveExecutionProgress: false, ...settings,
      },
      pinData: {}, tags: [],
    };
  }
  add(name, type, typeVersion, parameters, extra = {}) {
    const hash = createHash('sha256').update(this.file + '/' + name).digest('hex');
    const id = [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
    const index = this.json.nodes.length;
    this.json.nodes.push({
      parameters, name, type: 'n8n-nodes-base.' + type, typeVersion, id,
      position: [240 * (index % 6), 240 * Math.floor(index / 6)], ...extra,
    });
    return name;
  }
  link(...names) {
    for (let index = 0; index + 1 < names.length; index++) {
      const [from, output = 0] = Array.isArray(names[index]) ? names[index] : [names[index]];
      const to = Array.isArray(names[index + 1]) ? names[index + 1][0] : names[index + 1];
      const main = (this.json.connections[from] ??= { main: [] }).main;
      while (main.length <= output) main.push([]);
      main[output].push({ node: to, type: 'main', index: 0 });
    }
  }
  code(name, code) { return this.add(name, 'code', 2, { jsCode: code }); }
  check(name, value) { return this.add(name, 'if', 2.2, cond(value)); }
  route(name, field, values) {
    return this.add(name, 'switch', 3.2, {
      rules: { values: values.map((value) => ({
        renameOutput: true, outputKey: value,
        conditions: {
          options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
          conditions: [{ leftValue: exp(field), rightValue: value, operator: { type: 'string', operation: 'equals' } }],
          combinator: 'and',
        },
      })) }, options: { fallbackOutput: 'extra' },
    });
  }
  table(name, table, operation, filters = [], fields = null, extra = {}) {
    const columns = schema['WorkSync ' + table];
    const defaults = operation === 'get' ? { returnAll: true } : {};
    const mapping = fields ? {
      columns: {
        mappingMode: 'defineBelow',
        value: fields,
        matchingColumns: [],
        schema: Object.entries(columns).map(([field, type]) => ({
          id: field, displayName: field, type, required: false,
          defaultMatch: false, display: true, canBeUsedToMatch: true,
        })),
        attemptToConvertTypes: false, convertFieldsToString: false,
      },
    } : {};
    return this.add(name, 'dataTable', 1.1, {
      resource: 'row', operation, dataTableId: loc('WorkSync ' + table, 'name'),
      matchType: 'allConditions',
      filters: { conditions: filters.map(([keyName, keyValue]) => ({ keyName, condition: 'eq', keyValue })) },
      ...defaults, ...mapping, options: {}, ...extra,
    }, operation === 'get' ? { alwaysOutputData: true } : {});
  }
  trigger(name) { return this.add(name, 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }); }
  child(name, key) {
    return this.add(name, 'executeWorkflow', 1.3, {
      source: 'database', workflowId: loc(exp(env(key))), mode: 'once', options: { waitForSubWorkflow: true },
    }, { onError: 'continueErrorOutput' });
  }
  save() { writeFileSync(new URL('./workflows/' + this.file + '.json', import.meta.url), JSON.stringify(this.json, null, 2) + '\n'); }
}
const fieldMap = (table, base) => Object.fromEntries(Object.keys(schema['WorkSync ' + table]).map((key) => [key, exp(base + '.' + key)]));
const selectedFields = (fields, base) => Object.fromEntries(fields.map((key) => [key, exp(base + '.' + key)]));
const jobColumns = ['job_key', 'source', 'command', 'actor', 'payload', 'state', 'attempts', 'notified'];

const slack = new Workflow('01-slack-command-handler', '01 · Slack Command Handler', { executionTimeout: 10 });
slack.add('Slack webhook', 'webhook', 2.1, {
  httpMethod: 'POST', path: 'worksync/slack/commands', responseMode: 'responseNode', options: { rawBody: true },
}, { webhookId: '0692cbc4-bfb9-4b46-a779-99dd68ca9eaa' });
slack.code('Verify and parse Slack request', js('slack-ingress'));
const commands = ['/leave', '/wfh', '/leave-status', '/team-calendar', '/holidays', '/approve', '/reject', 'reply'];
slack.route('Route signed command', '$json.route', commands);
slack.table('Enqueue Slack job', 'Jobs', 'insert', [], selectedFields(jobColumns, '$json.job'));
const reply = (name, source) => slack.add(name, 'respondToWebhook', 1.4, {
  respondWith: 'json', responseBody: exp(source + '.response'), options: { responseCode: exp(source + '.status') },
});
reply('Acknowledge queued command', ref('Verify and parse Slack request'));
reply('Reply immediately', '$json');
slack.link('Slack webhook', 'Verify and parse Slack request', 'Route signed command');
for (let output = 0; output < commands.length - 1; output++) slack.link(['Route signed command', output], 'Enqueue Slack job');
slack.link(['Route signed command', 7], 'Reply immediately');
slack.link('Enqueue Slack job', 'Acknowledge queued command');
slack.save();

const calendar = new Workflow('03-calendar-synchronization', '03 · Calendar Synchronization', { executionTimeout: 16, callerPolicy: 'workflowsFromSameOwner' });
calendar.trigger('From request worker');
calendar.code('Calendar input', `
const event = $input.first().json;
const calendarId = $env.WORKSYNC_CALENDAR_ID;
if (!calendarId || calendarId === 'primary' || !/^[a-v0-9]{5,1024}$/.test(event.id ?? '') ||
    !/^(WS-[A-F0-9]{24}|ACT-[A-F0-9]{24})$/.test(event.reference ?? '') ||
    !['UPSERT', 'DELETE'].includes(event.action)) throw new Error('INVALID_CALENDAR_INPUT');
const collection = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(calendarId) + '/events';
return [{ json: { ...event, collection, item: collection + '/' + event.id } }];
`);
const calendarHttp = (name, method, url, sendBody, jsonBody) => calendar.add(name, 'httpRequest', 4.2, {
  method, url: exp(url), authentication: 'genericCredentialType', genericAuthType: 'oAuth2Api',
  sendQuery: true, queryParameters: { parameters: [{ name: 'sendUpdates', value: 'none' }] },
  ...(sendBody ? { sendBody, specifyBody: 'json', jsonBody: exp(jsonBody) } : { sendQuery: false }),
  options: { timeout: 4500, response: { response: { fullResponse: true, neverError: true, responseFormat: 'autodetect' } } },
}, { credentials: cred('oAuth2Api', 'WorkSync Calendar Events OAuth2') });
calendarHttp('Read event by ID', 'GET', '$json.item', false);
calendar.code('Calendar change', js('calendar-plan'));
calendar.check('Write required?', "$json.method !== 'NONE'");
calendarHttp('Write event', exp('$json.method'), '$json.url', exp("$json.method !== 'DELETE'"), 'JSON.stringify($json.body)');
calendar.code('Check Calendar write', js('calendar-result'));
calendar.code('Return existing event ID', inline('{ calendar_event_id: $json.calendar_event_id }'));
calendar.link('From request worker', 'Calendar input', 'Read event by ID', 'Calendar change', 'Write required?');
calendar.link('Write required?', 'Write event', 'Check Calendar write');
calendar.link(['Write required?', 1], 'Return existing event ID');
calendar.save();

const gmail = new Workflow('04-gmail-activity-monitoring', '04 · Gmail Activity Monitoring', { executionTimeout: 14, callerPolicy: 'workflowsFromSameOwner' });
gmail.add('Poll HR Gmail', 'gmailTrigger', 1.4, {
  authentication: 'oAuth2', event: 'messageReceived', simple: true, maxResults: 10,
  pollTimes: { item: [{ mode: 'everyMinute' }] },
  filters: {
    q: '{in:inbox in:sent} {subject:WorkSync subject:leave subject:WFH subject:holiday subject:event subject:announcement subject:"working from home" subject:"work from home"}',
    readStatus: 'both',
  },
}, { credentials: cred('gmailOAuth2', 'WorkSync HR Gmail') });
gmail.code('Extract Gmail delivery IDs', `
return $input.all().filter(({ json }) => /^[a-f0-9]{8,32}$/i.test(json.id ?? '')).map(({ json }) => ({
  json: {
    job_key: 'gmail:' + json.id, source: 'GMAIL', command: 'EMAIL', actor: '', payload: json.id,
    thread_id: /^[a-f0-9]{8,32}$/i.test(json.threadId ?? '') ? json.threadId : '',
    state: 'OPEN', attempts: 0, notified: 0,
  },
}));
`);
gmail.table('Enqueue Gmail jobs', 'Jobs', 'insert', [], selectedFields([...jobColumns, 'thread_id'], '$json'));
gmail.trigger('From request worker');
gmail.add('Read Gmail message', 'gmail', 2.2, {
  authentication: 'oAuth2', resource: 'message', operation: 'get', messageId: exp('$json.gmail_message_id'),
  simple: false, options: { downloadAttachments: false },
}, { credentials: cred('gmailOAuth2', 'WorkSync HR Gmail') });
gmail.code('Classify and verify Gmail message', js('gmail-extract'));
gmail.link('Poll HR Gmail', 'Extract Gmail delivery IDs', 'Enqueue Gmail jobs');
gmail.link('From request worker', 'Read Gmail message', 'Classify and verify Gmail message');
gmail.save();

const worker = new Workflow('02-request-and-approval', '02 · Request and Approval Worker', { executionTimeout: 24 });
worker.add('Process one queued job', 'scheduleTrigger', 1.2, { rule: { interval: [{ field: 'seconds', secondsInterval: 30 }] } });
worker.table('Read open queue', 'Jobs', 'get', [['state', 'OPEN']], null, { returnAll: false, limit: 1, orderBy: true, orderByColumn: 'id', orderByDirection: 'ASC' });
worker.code('Select ready job', `
const job = $input.first().json;
if (!job.id || job.due_at && Date.parse(job.due_at) > Date.now()) return [];
return [{ json: job }];
`);
const job = ref('Select ready job');
const updateJob = (name, fields, filters = []) =>
  worker.table(name, 'Jobs', 'update', [['id', exp(job + '.id')], ...filters], fields);
worker.table('Read matching deliveries', 'Jobs', 'get', [['job_key', exp(job + '.job_key')]]);
worker.code('Check earlier delivery', inline('{ duplicate: $input.all().some(item => item.json.id < ' + job + '.id) }'));
worker.check('Duplicate delivery?', '$json.duplicate');
updateJob('Record duplicate', { state: 'DUPLICATE', outcome: 'DUPLICATE', payload: '', completed_at: exp('new Date().toISOString()') });
worker.check('Attempts exhausted?', '(' + job + '.attempts ?? 0) >= 5');
updateJob('Record dead letter', { state: 'DEAD', last_error: exp(job + ".last_error || 'ATTEMPTS_EXHAUSTED'"), completed_at: exp('new Date().toISOString()') });
updateJob('Reserve retry window', {
  attempts: exp('(' + job + '.attempts ?? 0) + 1'),
  due_at: exp('new Date(Date.now() + Math.min(900000, 60000 * (2 ** (' + job + '.attempts ?? 0)))).toISOString()'),
}, [['state', 'OPEN'], ['attempts', exp(job + '.attempts ?? 0')]]);
worker.table('Read employee roster', 'Employees', 'get');
worker.code('Collect employee roster', inline('{ rows: $input.all().map(item => item.json).filter(row => row.id) }'));
worker.table('Read requests', 'LeaveRequests', 'get');
worker.code('Collect requests', inline('{ rows: $input.all().map(item => item.json).filter(row => row.id) }'));
worker.table('Read activities', 'Activities', 'get');
worker.code('Collect activities', inline('{ rows: $input.all().map(item => item.json).filter(row => row.id) }'));
worker.check('Already planned?', 'Boolean(' + job + '.plan)');
worker.code('Use stored plan', inline('{ plan: JSON.parse(' + job + '.plan) }'));
worker.check('Slack source?', job + ".source === 'SLACK'");
worker.code('Prepare Gmail lookup', inline('{ gmail_message_id: ' + job + '.payload }'));
worker.child('Extract and verify Gmail activity', 'GMAIL_WORKFLOW_ID');
worker.add('Verify Slack user profile', 'slack', 2.3, {
  authentication: 'accessToken', resource: 'user', operation: 'info', user: loc(exp(job + '.actor')),
}, { credentials: cred('slackApi', 'WorkSync Slack Bot'), onError: 'continueErrorOutput' });
worker.code('Build decision plan', `
const createPlan = (() => { ${js('plan')} })();
const job = ${job};
const config = {
  domain: $env.WORKSYNC_COMPANY_DOMAIN,
  teamId: $env.WORKSYNC_SLACK_TEAM_ID,
  hrChannel: $env.WORKSYNC_HR_CHANNEL_ID,
  teamChannel: $env.WORKSYNC_TEAM_CHANNEL_ID,
  allowSelf: $env.WORKSYNC_ALLOW_SELF_APPROVAL,
  timeZone: $env.GENERIC_TIMEZONE || 'UTC',
};
if (!/^[CG][A-Z0-9]{2,}$/.test(config.hrChannel ?? '') || !/^[CG][A-Z0-9]{2,}$/.test(config.teamChannel ?? '') ||
    config.hrChannel === config.teamChannel || !config.domain) throw new Error('INVALID_WORKSYNC_CONFIG');
const input = $input.first().json;
const plan = createPlan({
  job, config, slackUser: input.user ?? input, mail: input.mail, now: new Date().toISOString(),
  employees: ${ref('Collect employee roster')}.rows,
  requests: ${ref('Collect requests')}.rows,
  activities: ${ref('Collect activities')}.rows,
});
if (plan.row) plan.row.last_job_id = job.id;
return [{ json: { plan } }];
`);
worker.code('Decision plan', inline('$json.plan'));
const plan = ref('Decision plan');
worker.check('Superseded by a newer job?', `Boolean(${plan}.entity && (${plan}.entity === 'REQUEST' ?
  ${ref('Collect requests')}.rows.find(row => row.request_id === ${plan}.reference) :
  ${ref('Collect activities')}.rows.find(row => row.activity_id === ${plan}.reference))?.last_job_id > ${job}.id)`);
updateJob('Record superseded job', { state: 'DONE', outcome: 'SUPERSEDED', payload: '', plan: '', completed_at: exp('new Date().toISOString()') });
updateJob('Save decision plan', {
  plan: exp('JSON.stringify(' + plan + ')'), payload: '', outcome: exp(plan + '.outcome'),
  reference: exp(plan + '.reference'), decision_actor: exp(plan + '.decision_actor'),
});
worker.check('Entity write required?', 'Boolean(' + plan + '.entity) && (' + job + '.stage ?? 0) < 1');
worker.route('Choose entity table', plan + '.entity', ['REQUEST', 'ACTIVITY']);
const entityUpsert = (name, table, key, source) =>
  worker.table(name, table, 'upsert', [[key, exp(plan + '.reference')]], fieldMap(table, source));
entityUpsert('Save request state', 'LeaveRequests', 'request_id', plan + '.row');
entityUpsert('Save activity state', 'Activities', 'activity_id', plan + '.row');
updateJob('Checkpoint entity write', { stage: 1 });
worker.check('Calendar sync required?', 'Boolean(' + plan + '.event) && (' + job + '.stage ?? 0) < 2');
worker.code('Prepare Calendar sync', inline(plan + '.event'));
worker.child('Synchronize Calendar', 'CALENDAR_WORKFLOW_ID');
worker.code('Calendar checkpoint row', inline("{ ..."+ plan + ".row, calendar_event_id: $json.calendar_event_id, sync_status: 'SYNCED' }"));
worker.route('Choose synchronized entity', plan + '.entity', ['REQUEST', 'ACTIVITY']);
entityUpsert('Save Calendar ID on request', 'LeaveRequests', 'request_id', ref('Calendar checkpoint row'));
entityUpsert('Save Calendar ID on activity', 'Activities', 'activity_id', ref('Calendar checkpoint row'));
updateJob('Checkpoint Calendar sync', { stage: 2, calendar_event_id: exp(ref('Calendar checkpoint row') + '.calendar_event_id') });
const guardedFailure = (name) => worker.code(name, inline("{ failure: '" + name + "' }"));
guardedFailure('Slack profile lookup failed');
guardedFailure('Calendar synchronization failed');
guardedFailure('Gmail lookup failed');
guardedFailure('Slack notification failed');
updateJob('Record retryable failure', { last_error: exp('$json.failure') });

worker.link('Process one queued job', 'Read open queue', 'Select ready job', 'Read matching deliveries', 'Check earlier delivery', 'Duplicate delivery?');
worker.link('Duplicate delivery?', 'Record duplicate');
worker.link(['Duplicate delivery?', 1], 'Attempts exhausted?');
worker.check('Gmail dead letter?', job + ".source === 'GMAIL'");
const gmailLedger = (name, status, thread, classification) =>
  worker.table(name, 'ProcessedEmails', 'upsert', [['gmail_message_id', exp(job + '.job_key.slice(6)')]], {
    gmail_message_id: exp(job + '.job_key.slice(6)'), thread_id: exp(thread),
    classification: exp(classification), processing_status: status,
    processed_at: exp('new Date().toISOString()'),
  });
gmailLedger('Record failed email', 'DEAD', job + ".thread_id || ''",
  '(' + job + ".plan ? JSON.parse(" + job + ".plan).classification : '') || 'OTHER'");
worker.link('Attempts exhausted?', 'Gmail dead letter?');
worker.link('Gmail dead letter?', 'Record failed email', 'Record dead letter');
worker.link(['Gmail dead letter?', 1], 'Record dead letter');
worker.link(['Attempts exhausted?', 1], 'Reserve retry window', 'Read employee roster', 'Collect employee roster', 'Read requests', 'Collect requests', 'Read activities', 'Collect activities', 'Already planned?');
worker.link('Already planned?', 'Use stored plan', 'Decision plan');
worker.link(['Already planned?', 1], 'Slack source?');
worker.link('Slack source?', 'Verify Slack user profile', 'Build decision plan', 'Decision plan');
worker.link(['Verify Slack user profile', 1], 'Slack profile lookup failed', 'Record retryable failure');
worker.link(['Slack source?', 1], 'Prepare Gmail lookup', 'Extract and verify Gmail activity', 'Build decision plan');
worker.link(['Extract and verify Gmail activity', 1], 'Gmail lookup failed', 'Record retryable failure');
worker.link('Decision plan', 'Superseded by a newer job?');
worker.check('Gmail superseded?', job + ".source === 'GMAIL'");
gmailLedger('Record superseded email', 'SUPERSEDED', plan + ".thread_id || ''", plan + ".classification || 'OTHER'");
worker.link('Superseded by a newer job?', 'Gmail superseded?');
worker.link('Gmail superseded?', 'Record superseded email', 'Record superseded job');
worker.link(['Gmail superseded?', 1], 'Record superseded job');
worker.link(['Superseded by a newer job?', 1], 'Save decision plan', 'Entity write required?');
worker.link('Entity write required?', 'Choose entity table', 'Save request state', 'Checkpoint entity write');
worker.link(['Choose entity table', 1], 'Save activity state', 'Checkpoint entity write');
worker.link('Checkpoint entity write', 'Calendar sync required?');
worker.link(['Entity write required?', 1], 'Calendar sync required?');
worker.link('Calendar sync required?', 'Prepare Calendar sync', 'Synchronize Calendar', 'Calendar checkpoint row', 'Choose synchronized entity');
worker.link(['Synchronize Calendar', 1], 'Calendar synchronization failed', 'Record retryable failure');
worker.link('Choose synchronized entity', 'Save Calendar ID on request', 'Checkpoint Calendar sync');
worker.link(['Choose synchronized entity', 1], 'Save Calendar ID on activity', 'Checkpoint Calendar sync');

let preceding = [['Calendar sync required?', 1], 'Checkpoint Calendar sync'];
for (let index = 0; index < 3; index++) {
  const slot = 'Notification ' + (index + 1);
  const message = plan + '.messages[' + index + ']';
  worker.check('Send ' + slot + '?', '(' + job + '.notified ?? 0) <= ' + index + ' && Boolean(' + message + ')');
  for (const previous of preceding) worker.link(previous, 'Send ' + slot + '?');
  worker.add(slot, 'slack', 2.3, {
    authentication: 'accessToken', resource: 'message', operation: 'post',
    select: exp("/^[UW]/.test(" + message + ".target) ? 'user' : 'channel'"),
    user: loc(exp(message + '.target')), channelId: loc(exp(message + '.target')),
    messageType: exp(message + ".blocks ? 'block' : 'text'"),
    text: exp(message + '.text'), blocksUi: exp('JSON.stringify({ blocks: ' + message + '.blocks })'),
    otherOptions: { includeLinkToWorkflow: false, unfurl_links: false, unfurl_media: false },
  }, { credentials: cred('slackApi', 'WorkSync Slack Bot'), onError: 'continueErrorOutput' });
  updateJob('Checkpoint ' + slot, { notified: index + 1 });
  worker.link('Send ' + slot + '?', slot, 'Checkpoint ' + slot);
  worker.link([slot, 1], 'Slack notification failed', 'Record retryable failure');
  preceding = [['Send ' + slot + '?', 1], 'Checkpoint ' + slot];
}
updateJob('Complete and retain audit', {
  state: 'DONE', completed_at: exp('new Date().toISOString()'), last_error: '', plan: '', payload: '',
});
worker.check('Gmail audit required?', job + ".source === 'GMAIL'");
gmailLedger('Record processed email', exp(plan + '.outcome'), plan + ".thread_id || ''", plan + ".classification || 'OTHER'");
for (const previous of preceding) worker.link(previous, 'Gmail audit required?');
worker.link('Gmail audit required?', 'Record processed email', 'Complete and retain audit');
worker.link(['Gmail audit required?', 1], 'Complete and retain audit');
worker.save();
