const { createHmac, timingSafeEqual, createHash } = require('crypto');
const deny = (status) => [{ json: { route: 'reply', status, response: { text: 'Request could not be verified.' } } }];
const input = $input.first();
const headers = input.json.headers ?? {};
const timestamp = headers['x-slack-request-timestamp'];
const signature = headers['x-slack-signature'];
const secret = $env.WORKSYNC_SLACK_SIGNING_SECRET;
if (!secret || !$env.WORKSYNC_SLACK_TEAM_ID || !$env.WORKSYNC_SLACK_APP_ID) return deny(503);
if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    typeof signature !== 'string' || !/^v0=[a-f0-9]{64}$/.test(signature) ||
    !/^application\/x-www-form-urlencoded(?:;|$)/i.test(headers['content-type'] ?? '') ||
    !input.binary?.data) return deny(401);

const raw = await this.helpers.getBinaryDataBuffer(0, 'data');
if (raw.length > 16384) return deny(413);
const expected = createHmac('sha256', secret).update('v0:' + timestamp + ':').update(raw).digest();
if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'))) return deny(401);

const form = Object.create(null);
try {
  const decode = (part) => decodeURIComponent(part.replace(/\+/g, ' '));
  for (const field of raw.toString('utf8').split('&')) {
    const separator = field.indexOf('=');
    if (separator < 0) return deny(400);
    const key = decode(field.slice(0, separator));
    if (Object.prototype.hasOwnProperty.call(form, key)) return deny(400);
    form[key] = decode(field.slice(separator + 1));
  }
} catch {
  return deny(400);
}
if (form.team_id !== $env.WORKSYNC_SLACK_TEAM_ID || form.api_app_id !== $env.WORKSYNC_SLACK_APP_ID ||
    !/^[UW][A-Z0-9]{2,}$/.test(form.user_id ?? '') || !form.trigger_id) return deny(403);

const help = [
  '*WorkSync commands*',
  '/leave YYYY-MM-DD YYYY-MM-DD | leave type | reason',
  '/wfh YYYY-MM-DD YYYY-MM-DD | reason',
  '/leave-status [request ID]',
  '/team-calendar and /holidays',
  '*HR only*',
  '/approve REQUEST_ID and /reject REQUEST_ID',
  '/approve REQUEST_ID dates YYYY-MM-DD YYYY-MM-DD',
  '/approve REQUEST_ID cancel',
].join('\n');
const reply = (text) => [{ json: { route: 'reply', status: 200, response: { response_type: 'ephemeral', text } } }];
const command = form.command;
const text = (form.text ?? '').trim();
if (command === '/help') return reply(help);
if (!['/leave', '/wfh', '/leave-status', '/team-calendar', '/holidays', '/approve', '/reject'].includes(command)) {
  return reply('Use /help to see the WorkSync commands.');
}
if (!text && command === '/leave') return reply('Use /leave YYYY-MM-DD YYYY-MM-DD | leave type | reason. Enter only the information HR needs.');
if (!text && command === '/wfh') return reply('Use /wfh YYYY-MM-DD YYYY-MM-DD | reason. For one day, enter the same date twice.');
if (text.length > 650) return reply('That input is too long. Shorten it and try again.');
const eventKey = createHash('sha256').update(form.team_id + ':' + form.trigger_id).digest('hex');
return [{ json: {
  route: command, status: 200, response: { response_type: 'ephemeral', text: 'WorkSync received your command. Check your WorkSync messages for the result.' },
  job: { job_key: 'slack:' + eventKey, source: 'SLACK', command, actor: form.user_id, payload: text, state: 'OPEN', attempts: 0, notified: 0 },
} }];
