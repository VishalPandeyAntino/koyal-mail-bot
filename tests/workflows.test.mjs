import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dir = new URL('../workflows/', import.meta.url);
const workflows = Object.fromEntries(readdirSync(dir).map((file) => [file.slice(0, 2), JSON.parse(readFileSync(new URL(file, dir), 'utf8'))]));
const schema = JSON.parse(readFileSync(new URL('../schema/data-tables.json', import.meta.url), 'utf8'));
const item = (json) => ({ json });
const configuration = {
  WORKSYNC_SLACK_SIGNING_SECRET: 'test-only-secret',
  WORKSYNC_SLACK_TEAM_ID: 'TTEST',
  WORKSYNC_SLACK_APP_ID: 'ATEST',
  WORKSYNC_COMPANY_DOMAIN: 'example.test',
  WORKSYNC_HR_CHANNEL_ID: 'CHRTEST',
  WORKSYNC_TEAM_CHANNEL_ID: 'CTEAMTEST',
  WORKSYNC_CALENDAR_ID: 'calendar@example.test',
  WORKSYNC_CALENDAR_WORKFLOW_ID: '03',
  WORKSYNC_GMAIL_WORKFLOW_ID: '04',
  WORKSYNC_GMAIL_INBOUND_SECRET: 'test-only-gmail-inbound-signing-secret',
  WORKSYNC_GMAIL_ACCOUNT: 'inbox@example.test',
  WORKSYNC_GMAIL_TRUSTED_SENDERS: 'inbox@example.test,approver@example.test',
  GENERIC_TIMEZONE: 'Asia/Kolkata',
};

class Simulation {
  constructor() {
    this.time = Date.parse('2026-12-08T12:00:00Z');
    this.tables = Object.fromEntries(Object.keys(schema).map((key) => [key, []]));
    this.sequences = {};
    this.events = new Map();
    this.slack = [];
    this.gmail = new Map();
    this.calendarWrites = [];
    this.failCalendarAfterWrite = false;
    this.failSlackTarget = '';
    this.profiles = {};
    for (const [id, name, address, role] of [
      ['UEMP', 'Vishal Pandey', 'employee@example.test', 'EMPLOYEE'],
      ['UHR', 'HR Approver', 'approver@example.test', 'HR'],
      ['UHRMAIL', 'HR Inbox', 'inbox@example.test', 'HR'],
    ]) {
      this.insert('WorkSync Employees', { slack_user_id: id, employee_name: name, company_email: address, role, active: true });
      this.profiles[id] = { id, team_id: 'TTEST', profile: { email: address } };
    }
  }
  insert(table, fields) {
    const id = this.sequences[table] = (this.sequences[table] ?? 0) + 1;
    const row = { id, ...fields };
    this.tables[table].push(row);
    return row;
  }
  get requests() { return this.tables['WorkSync LeaveRequests']; }
  get jobs() { return this.tables['WorkSync Jobs']; }

  async command(command, text, actor = 'UEMP', trigger = String(this.jobs.length + 1), modify = {}) {
    const fields = { team_id: 'TTEST', api_app_id: 'ATEST', user_id: actor, command, text, trigger_id: trigger, ...modify.fields };
    const raw = Buffer.from(new URLSearchParams(fields).toString());
    const timestamp = String(this.time / 1000 - (modify.age ?? 0));
    const signature = 'v0=' + createHmac('sha256', configuration.WORKSYNC_SLACK_SIGNING_SECRET)
      .update('v0:' + timestamp + ':').update(raw).digest('hex');
    const request = {
      json: { headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp,
        'x-slack-signature': modify.tamper ? 'v0=' + '0'.repeat(64) : signature } },
      binary: { data: {} },
    };
    return (await this.run('01', 'Slack webhook', [request], raw)).response;
  }
  async tick(seconds = 30) {
    this.time += seconds * 1000;
    return this.run('02', 'Process one queued job', [item({})]);
  }

  async run(id, entry, input, raw) {
    const exported = workflows[id];
    const outputs = new Map();
    const outcome = {};
    const clock = this;
    const DateForRun = class extends Date {
      constructor(...args) { super(...(args.length ? args : [clock.time])); }
      static now() { return clock.time; }
    };
    const visit = async (name, items) => {
      if (!items.length) return;
      const node = exported.nodes.find((candidate) => candidate.name === name);
      assert.ok(node, 'Missing node ' + name);
      const p = node.parameters;
      const context = {
        require, Date: DateForRun, Buffer, $env: configuration,
        $: (target) => ({ first: () => {
          assert.ok(outputs.has(target), 'Reference ran before ' + target);
          return outputs.get(target).flat()[0];
        } }),
        $input: { first: () => items[0], all: () => items },
      };
      const evaluate = (value, current = items[0]) => {
        if (typeof value !== 'string' || !value.startsWith('={{ ')) return value;
        return new Script('(' + value.slice(4, -3) + ')').runInNewContext({ ...context, $json: current.json });
      };
      const branches = [];
      const send = (output) => [output];
      const type = node.type.split('.').pop();
      let result;
      try {
        switch (type) {
          case 'webhook':
          case 'scheduleTrigger':
          case 'gmailTrigger':
          case 'executeWorkflowTrigger':
            result = send(items);
            break;
          case 'code': {
            const fn = new Script('(async function() {' + p.jsCode + '\n})').runInNewContext(context);
            result = send(await fn.call({ helpers: { getBinaryDataBuffer: async () => raw } }));
            break;
          }
          case 'respondToWebhook':
            outcome.response = { status: evaluate(p.options.responseCode), body: evaluate(p.responseBody) };
            result = send(items);
            break;
          case 'if':
            for (const current of items) {
              const index = evaluate(p.conditions.conditions[0].leftValue, current) ? 0 : 1;
              (branches[index] ??= []).push(current);
            }
            result = branches;
            break;
          case 'switch':
            for (const current of items) {
              const index = p.rules.values.findIndex(({ conditions }) => {
                const rule = conditions.conditions[0];
                return evaluate(rule.leftValue, current) === rule.rightValue;
              });
              (branches[index < 0 ? p.rules.values.length : index] ??= []).push(current);
            }
            result = branches;
            break;
          case 'dataTable': {
            const table = p.dataTableId.value;
            assert.ok(this.tables[table], 'Unknown Data Table');
            const rows = items.flatMap((current) => {
              let matching = this.tables[table].filter((row) => p.filters.conditions.every((filter) =>
                row[filter.keyName] === evaluate(filter.keyValue, current)));
              if (p.operation === 'get') {
                if (p.orderBy) matching = [...matching].sort((left, right) => left[p.orderByColumn] - right[p.orderByColumn]);
                return p.returnAll ? matching : matching.slice(0, p.limit);
              }
              const fields = Object.fromEntries(Object.entries(p.columns.value).map(([key, value]) => {
                const resolved = evaluate(value, current);
                assert.equal(typeof resolved, schema[table][key], table + ' field ' + key);
                return [key, resolved];
              }));
              if (p.operation === 'insert' || p.operation === 'upsert' && !matching.length) return [this.insert(table, fields)];
              return matching.map((row) => Object.assign(row, fields));
            });
            result = send(rows.length ? rows.map((row) => item({ ...row })) : node.alwaysOutputData ? [item({})] : []);
            break;
          }
          case 'slack': {
            if (p.resource === 'user') {
              const profile = this.profiles[evaluate(p.user.value)];
              if (!profile) throw Error('User not found');
              result = send([item(profile)]);
            } else {
              const target = evaluate(p[evaluate(p.select) === 'user' ? 'user' : 'channelId'].value);
              if (this.failSlackTarget === target) throw Error('Rate limited');
              this.slack.push({ target, text: evaluate(p.text), blocks: evaluate(p.blocksUi) });
              result = send([item({ ok: true })]);
            }
            break;
          }
          case 'httpRequest': {
            const method = evaluate(p.method);
            const url = new URL(evaluate(p.url));
            const eventId = url.pathname.split('/').at(-1);
            const body = evaluate(p.sendBody) ? JSON.parse(evaluate(p.jsonBody)) : null;
            const current = this.events.get(eventId);
            let response = { statusCode: 404, body: {} };
            if (method === 'GET' && current) response = { statusCode: 200, body: current };
            if (method === 'POST') {
              if (this.events.has(body.id)) response = { statusCode: 409 };
              else {
                this.events.set(body.id, body);
                response = { statusCode: 201, body };
              }
            }
            if (method === 'PATCH' && current) {
              this.events.set(eventId, { ...current, ...body });
              response = { statusCode: 200, body: this.events.get(eventId) };
            }
            if (method === 'DELETE' && current) {
              this.events.delete(eventId);
              response = { statusCode: 204 };
            }
            if (method !== 'GET') {
              this.calendarWrites.push(method);
              if (this.failCalendarAfterWrite) {
                this.failCalendarAfterWrite = false;
                response = { statusCode: 503 };
              }
            }
            result = send([item(response)]);
            break;
          }
          case 'executeWorkflow': {
            const child = evaluate(p.workflowId.value);
            const start = workflows[child].nodes.find((candidate) => candidate.type.endsWith('.executeWorkflowTrigger'));
            const executed = await this.run(child, start.name, items);
            result = send(executed.items);
            break;
          }
          case 'gmail': {
            const message = this.gmail.get(evaluate(p.messageId));
            if (!message) throw Error('Gmail message unavailable');
            result = send([item(message)]);
            break;
          }
          default:
            assert.fail('Unexpected node type ' + type);
        }
      } catch (error) {
        if (error instanceof assert.AssertionError || node.onError !== 'continueErrorOutput') throw error;
        result = [[], [item({ error: error.message })]];
      }
      outputs.set(name, result);
      if (exported.connections[name]) {
        for (const [branch, connections] of exported.connections[name].main.entries()) {
          for (const connection of connections) await visit(connection.node, result[branch] ?? []);
        }
      } else if (result[0]?.length) {
        outcome.items = result[0];
      }
    };
    await visit(entry, input);
    return outcome;
  }
}

test('workflow exports have unique node IDs and valid connection targets', () => {
  for (const workflow of Object.values(workflows)) {
    assert.equal(workflow.active, false);
    assert.equal(new Set(workflow.nodes.map((node) => node.id)).size, workflow.nodes.length);
    const names = new Set(workflow.nodes.map((node) => node.name));
    for (const [from, edges] of Object.entries(workflow.connections)) {
      assert.ok(names.has(from));
      for (const edge of edges.main.flat()) assert.ok(names.has(edge.node));
    }
  }
});

test('workflow deployment dependencies match the environment template and Data Table schema', () => {
  const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const keys = new Set(Array.from(template.matchAll(/^([A-Z0-9_]+)=/gm), (match) => match[1]));
  const workflowEnvironment = new Set();
  const tables = new Set();
  const children = new Set();
  const modules = new Set();
  for (const workflow of Object.values(workflows)) {
    assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
    assert.equal(workflow.settings.saveDataErrorExecution, 'none');
    assert.equal(workflow.settings.saveManualExecutions, false);
    assert.equal(workflow.settings.saveExecutionProgress, false);
    for (const node of workflow.nodes) {
      const { parameters } = node;
      const encoded = JSON.stringify(parameters);
      for (const [, key] of encoded.matchAll(/\$env\.([A-Z0-9_]+)/g)) {
        assert.ok(keys.has(key), key + ' is missing from .env.example');
        workflowEnvironment.add(key);
      }
      if (node.type.endsWith('.code')) {
        for (const [, name] of parameters.jsCode.matchAll(/require\(['"]([^'"]+)['"]\)/g)) modules.add(name);
      }
      if (node.type.endsWith('.executeWorkflow')) children.add(parameters.workflowId.value);
      if (node.type.endsWith('.dataTable')) {
        const table = parameters.dataTableId.value;
        assert.ok(Object.hasOwn(schema, table), table);
        tables.add(table);
        for (const column of Object.keys(parameters.columns?.value ?? {})) {
          assert.ok(Object.hasOwn(schema[table], column), table + '.' + column);
        }
        for (const { keyName } of parameters.filters.conditions) {
          assert.ok(keyName === 'id' || Object.hasOwn(schema[table], keyName), table + '.' + keyName);
        }
      }
    }
  }
  assert.deepEqual(tables, new Set(Object.keys(schema)));
  assert.deepEqual(modules, new Set(['crypto']));
  assert.deepEqual(children, new Set([
    '={{ $env.WORKSYNC_CALENDAR_WORKFLOW_ID }}', '={{ $env.WORKSYNC_GMAIL_WORKFLOW_ID }}',
  ]));
  assert.deepEqual(workflowEnvironment, new Set([...keys].filter((key) =>
    key.startsWith('WORKSYNC_') || key === 'GENERIC_TIMEZONE')));
});

test('signed Slack ingress handles help, empty leave, stale signatures, wrong app and tampering', async () => {
  const sim = new Simulation();
  assert.match((await sim.command('/help', '')).body.text, /\/leave-status/);
  assert.match((await sim.command('/leave', '')).body.text, /leave type/);
  assert.equal((await sim.command('/leave', 'x', 'UEMP', '1', { age: 301 })).status, 401);
  assert.equal((await sim.command('/leave', 'x', 'UEMP', '1', { tamper: true })).status, 401);
  assert.equal((await sim.command('/leave', 'x', 'UEMP', '1', { fields: { api_app_id: 'AOTHER' } })).status, 403);
  assert.equal(sim.jobs.length, 0);
});

test('leave submission, duplicate delivery, employee denial and HR approval survive an ambiguous Calendar write', async () => {
  const sim = new Simulation();
  const args = ['/leave', '2026-12-15 2026-12-16 | Casual | private reason & notes + travel', 'UEMP', 'stable'];
  const acknowledgements = await Promise.all([sim.command(...args), sim.command(...args)]);
  assert.ok(acknowledgements.every((reply) => reply.status === 200));
  await sim.tick();
  await sim.tick();
  assert.equal(sim.jobs[1].state, 'DUPLICATE');
  assert.equal(sim.requests.length, 1);
  const request = sim.requests[0];
  assert.equal(request.status, 'PENDING');
  assert.equal(request.reason, 'private reason & notes + travel');
  assert.equal(sim.slack[0].target, 'CHRTEST');
  assert.match(sim.slack[0].blocks, /plain_text/);
  assert.ok(sim.slack.every((message) => !message.text.includes(request.reason)));
  await sim.command('/approve', request.request_id);
  await sim.tick();
  assert.equal(request.status, 'PENDING');
  assert.equal(sim.events.size, 0);
  await sim.command('/approve', request.request_id, 'UHR');
  sim.failCalendarAfterWrite = true;
  await sim.tick();
  assert.equal(request.status, 'APPROVED');
  assert.equal(request.sync_status, 'PENDING');
  assert.equal(sim.events.size, 1);
  assert.ok(!sim.slack.some((message) => message.text.includes('calendar has been updated')));
  await sim.tick(60);
  assert.equal(sim.jobs.at(-1).state, 'DONE');
  assert.equal(request.sync_status, 'SYNCED');
  assert.equal(sim.events.get(request.calendar_event_id).end.date, '2026-12-17');
  assert.deepEqual(sim.calendarWrites, ['POST']);
  assert.ok(sim.slack.some((message) => message.target === 'UEMP' && message.text.includes('calendar has been updated')));
  assert.ok(sim.slack.some((message) => message.target === 'CTEAMTEST'));
  assert.equal(sim.jobs.at(-1).decision_actor, 'UHR');
  assert.equal(sim.jobs[0].payload, '');
  assert.equal(sim.jobs[0].plan, '');

  const event = request.calendar_event_id;
  await sim.command('/approve', request.request_id + ' dates 2026-12-17 2026-12-18', 'UHR');
  await sim.tick();
  assert.equal(request.calendar_event_id, event);
  assert.equal(sim.events.get(event).start.date, '2026-12-17');
  await sim.command('/approve', request.request_id + ' cancel', 'UHR');
  await sim.tick();
  assert.equal(request.status, 'CANCELLED');
  assert.equal(sim.events.size, 0);
  assert.deepEqual(sim.calendarWrites, ['POST', 'PATCH', 'DELETE']);
});

test('WFH, self-approval denial, HR rejection, status privacy and date validation', async () => {
  const sim = new Simulation();
  await sim.command('/leave', '2026-02-30 2026-03-01 | Casual | invalid');
  await sim.tick();
  assert.equal(sim.requests.length, 0);
  await sim.command('/wfh', '2026-12-15 2026-12-15 | personal', 'UHR');
  await sim.tick();
  const request = sim.requests[0];
  await sim.command('/approve', request.request_id, 'UHR');
  await sim.tick();
  assert.equal(request.status, 'PENDING');
  await sim.command('/leave-status', request.request_id);
  await sim.tick();
  assert.match(sim.slack.at(-1).text, /No matching/);
  await sim.command('/reject', request.request_id, 'UHRMAIL');
  await sim.tick();
  assert.equal(request.status, 'REJECTED');
  assert.equal(sim.events.size, 0);
  assert.equal(sim.slack.find((message) => /has been rejected/.test(message.text)).target, 'UHR');
});

test('Slack notification retries resume after the last successful checkpoint', async () => {
  const sim = new Simulation();
  await sim.command('/leave', '2026-12-15 2026-12-15 | Casual | Personal');
  await sim.tick();
  await sim.command('/approve', sim.requests[0].request_id, 'UHR');
  sim.failSlackTarget = 'CTEAMTEST';
  await sim.tick();
  assert.equal(sim.jobs.at(-1).notified, 1);
  assert.equal(sim.requests[0].sync_status, 'SYNCED');
  sim.failSlackTarget = '';
  await sim.tick(60);
  assert.equal(sim.jobs.at(-1).state, 'DONE');
  assert.equal(sim.slack.filter((message) => message.target === 'UEMP' && /has been approved/.test(message.text)).length, 1);
  assert.deepEqual(sim.calendarWrites, ['POST']);
});

async function pollEmail(sim, id, category, fields, options = {}) {
  const date = new Date(sim.time + 1000).toISOString();
  const sender = options.sender ?? 'inbox@example.test';
  const subject = options.subject ?? '[WorkSync] ' + category;
  const envelope = { ...fields };
  if (options.signed) {
    envelope.issued_at = date;
    const keys = category.startsWith('LEAVE_') || category === 'WFH_APPROVED'
      ? ['status', 'request_id', 'employee_email', 'start_date', 'end_date']
      : ['status', 'activity_key', 'title', 'start_date', 'end_date'];
    envelope.signature = createHmac('sha256', configuration.WORKSYNC_GMAIL_INBOUND_SECRET)
      .update(JSON.stringify(['WORKSYNC-V1', sender, category, date, ...keys.map((key) => fields[key])]))
      .digest('hex');
    if (options.tamper) envelope.employee_email = 'other@example.test';
  }
  const threadId = 'abcde1234567';
  sim.gmail.set(id, {
    id, threadId, date, subject, labelIds: [options.inbox ? 'INBOX' : 'SENT'],
    from: { value: [{ address: sender }] }, text: JSON.stringify(envelope),
  });
  await sim.run('04', 'Poll HR Gmail', [item({ id, threadId })]);
}

test('Gmail requires sender proof and matching request context before applying an approval', async () => {
  const sim = new Simulation();
  await sim.command('/leave', '2026-12-15 2026-12-16 | Casual | personal');
  await sim.tick();
  const request = sim.requests[0];
  const approval = {
    status: 'APPROVED', request_id: request.request_id, employee_email: 'employee@example.test',
    start_date: request.start_date, end_date: request.end_date,
  };
  const ledger = sim.tables['WorkSync ProcessedEmails'];
  await pollEmail(sim, 'aaaa0001', 'LEAVE_APPROVED', approval, { inbox: true });
  await sim.tick();
  assert.equal(ledger.at(-1).processing_status, 'REVIEW');
  assert.equal(sim.slack.at(-1).target, 'CHRTEST');
  assert.ok(!sim.slack.at(-1).text.includes(approval.employee_email));
  await pollEmail(sim, 'aaaa0002', 'LEAVE_APPROVED', approval, {
    inbox: true, signed: true, tamper: true, sender: 'approver@example.test',
  });
  await sim.tick();
  assert.equal(ledger.at(-1).processing_status, 'REVIEW');
  await pollEmail(sim, 'aaaa0003', 'LEAVE_APPROVED', { ...approval, end_date: '2026-12-25' });
  await sim.tick();
  assert.equal(ledger.at(-1).processing_status, 'REVIEW');
  assert.equal(request.status, 'PENDING');
  assert.equal(sim.events.size, 0);
  await pollEmail(sim, 'aaaa0004', 'LEAVE_APPROVED', approval, {
    inbox: true, signed: true, sender: 'approver@example.test',
  });
  await sim.tick();
  assert.equal(request.status, 'APPROVED');
  assert.equal(ledger.at(-1).processing_status, 'APPROVED');
  assert.equal(ledger.at(-1).classification, 'LEAVE_APPROVED');
  assert.equal(sim.jobs.at(-1).decision_actor, 'UHR');
  const eventId = request.calendar_event_id;
  await pollEmail(sim, 'aaaa0005', 'LEAVE_CANCELLED', { ...approval, status: 'CANCELLED' });
  await sim.tick();
  assert.equal(request.status, 'CANCELLED');
  assert.equal(ledger.at(-1).processing_status, 'CANCELLED');
  assert.equal(sim.events.has(eventId), false);
});

test('Gmail deduplicates deliveries and updates a holiday in place', async () => {
  const sim = new Simulation();
  const holiday = {
    status: 'CONFIRMED', activity_key: 'office-holiday-dec27', title: 'Company holiday',
    start_date: '2026-12-27', end_date: '2026-12-27',
  };
  await pollEmail(sim, 'bbbb0001', 'COMPANY_HOLIDAY', holiday);
  await sim.run('04', 'Poll HR Gmail', [item({ id: 'bbbb0001', threadId: 'abcde1234567' })]);
  await sim.tick();
  await sim.tick();
  const activities = sim.tables['WorkSync Activities'];
  assert.equal(activities.length, 1);
  assert.equal(sim.tables['WorkSync ProcessedEmails'].length, 1);
  assert.equal(sim.jobs[1].state, 'DUPLICATE');
  const eventId = activities[0].calendar_event_id;
  await pollEmail(sim, 'bbbb0002', 'COMPANY_HOLIDAY', { ...holiday, start_date: '2026-12-28', end_date: '2026-12-28' });
  await sim.tick();
  assert.equal(activities[0].calendar_event_id, eventId);
  assert.equal(sim.events.get(eventId).start.date, '2026-12-28');
  assert.deepEqual(sim.calendarWrites, ['POST', 'PATCH']);
  await sim.command('/holidays', '');
  await sim.tick();
  assert.match(sim.slack.at(-1).text, /2026-12-28.*Company holiday/);
  await sim.command('/team-calendar', '');
  await sim.tick();
  assert.match(sim.slack.at(-1).text, /Company holiday/);
});

test('concurrent worker attempts claim the same open delivery only once', async () => {
  const sim = new Simulation();
  await sim.command('/leave', '2026-12-15 2026-12-16 | Casual | personal');
  await Promise.all([sim.tick(), sim.tick(0)]);
  assert.equal(sim.requests.length, 1);
  assert.equal(sim.slack.length, 2);
  assert.equal(sim.jobs[0].attempts, 1);
});

test('verified Gmail can reject leave, approve WFH and publish an office event', async () => {
  const sim = new Simulation();
  await sim.command('/leave', '2026-12-15 2026-12-15 | Casual | personal');
  await sim.command('/wfh', '2026-12-16 2026-12-16 | personal');
  await sim.tick();
  await sim.tick();
  for (const [index, category, status] of [[0, 'LEAVE_REJECTED', 'REJECTED'], [1, 'WFH_APPROVED', 'APPROVED']]) {
    const request = sim.requests[index];
    await pollEmail(sim, 'cccc000' + index, category, {
      status, request_id: request.request_id, employee_email: 'employee@example.test',
      start_date: request.start_date, end_date: request.end_date,
    });
    await sim.tick();
    assert.equal(request.status, status);
  }
  assert.equal(sim.events.size, 1);
  await pollEmail(sim, 'cccc0002', 'OFFICE_EVENT', {
    status: 'CONFIRMED', activity_key: 'office-meeting-dec20', title: 'Office meeting',
    start_date: '2026-12-20', end_date: '2026-12-20',
  });
  await sim.tick();
  assert.equal(sim.events.size, 2);
  assert.equal(sim.tables['WorkSync Activities'][0].activity_type, 'OFFICE_EVENT');
  await sim.command('/holidays', '');
  await sim.tick();
  assert.match(sim.slack.at(-1).text, /No upcoming company holidays/);
});

test('dead-letter replay skips a plan superseded by a newer HR decision', async () => {
  const sim = new Simulation();
  await sim.command('/leave', '2026-12-15 2026-12-16 | Casual | private');
  await sim.tick();
  const request = sim.requests[0];
  await sim.command('/approve', request.request_id, 'UHR');
  sim.failSlackTarget = 'CTEAMTEST';
  await sim.tick();
  const oldApproval = sim.jobs.at(-1);
  for (const seconds of [60, 120, 240, 480, 900]) await sim.tick(seconds);
  assert.equal(oldApproval.state, 'DEAD');
  sim.failSlackTarget = '';
  await sim.command('/approve', request.request_id + ' cancel', 'UHR');
  await sim.tick();
  assert.equal(request.status, 'CANCELLED');
  Object.assign(oldApproval, { state: 'OPEN', attempts: 0, due_at: '' });
  await sim.tick();
  assert.equal(oldApproval.outcome, 'SUPERSEDED');
  assert.equal(sim.events.size, 0);
  assert.deepEqual(sim.calendarWrites, ['POST', 'DELETE']);
});

test('Calendar refuses to update or delete an event owned by another request', async () => {
  const sim = new Simulation();
  const eventId = 'eventabcdef012345';
  const requestId = 'WS-' + '1'.repeat(24);
  const unrelatedEvent = {
    id: eventId, summary: 'Another request',
    start: { date: '2026-12-18' }, end: { date: '2026-12-19' },
    extendedProperties: { private: { worksync_ref: 'WS-' + '2'.repeat(24) } },
  };
  sim.events.set(eventId, unrelatedEvent);
  for (const action of ['UPSERT', 'DELETE']) {
    await assert.rejects(sim.run('03', 'From request worker', [item({
      action, id: eventId, reference: requestId,
      summary: 'WorkSync request', start: '2026-12-15', end: '2026-12-16',
    })]), /CALENDAR_OWNERSHIP_MISMATCH/);
  }
  assert.deepEqual(sim.events.get(eventId), unrelatedEvent);
  assert.deepEqual(sim.calendarWrites, []);
});
