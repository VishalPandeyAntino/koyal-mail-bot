const { createHmac, timingSafeEqual } = require('crypto');
const input = $input.first().json;
const requestedId = $('From request worker').first().json.gmail_message_id;
if (input.id !== requestedId) throw new Error('GMAIL_MESSAGE_MISMATCH');

const categories = {
  LEAVE_APPROVED: 'APPROVED', LEAVE_REJECTED: 'REJECTED', LEAVE_CANCELLED: 'CANCELLED',
  WFH_APPROVED: 'APPROVED', COMPANY_HOLIDAY: 'CONFIRMED', OFFICE_EVENT: 'CONFIRMED',
};
const subject = typeof input.subject === 'string' ? input.subject : '';
const sender = input.from?.value?.length === 1 ? String(input.from.value[0].address ?? '').trim().toLowerCase() : '';
const tagged = /^\[WorkSync\] ([A-Z_]+)$/.exec(subject);
const template = tagged && Object.prototype.hasOwnProperty.call(categories, tagged[1]) ? tagged[1] : '';
const hints = [
  ['LEAVE_APPROVED', /\bleave\b.*\bapproved\b/i],
  ['LEAVE_REJECTED', /\bleave\b.*\b(?:rejected|declined|denied)\b/i],
  ['LEAVE_CANCELLED', /\bleave\b.*\bcancell?ed\b/i],
  ['WFH_APPROVED', /\b(?:wfh|work(?:ing)? from home)\b.*\bapproved\b/i],
  ['COMPANY_HOLIDAY', /\b(?:company|office) holiday\b/i],
  ['OFFICE_EVENT', /\b(?:office|company|team) (?:event|announcement)\b/i],
];
const matches = hints.filter(([, pattern]) => pattern.test(subject));
const category = template || (matches.length === 1 ? matches[0][0] : 'OTHER');
const relevant = !!tagged || /\b(worksync|leave|wfh|holiday|event|announcement|work(?:ing)? from home)\b/i.test(subject);
const result = {
  gmail_message_id: requestedId,
  thread_id: /^[a-f0-9]{8,32}$/i.test(input.threadId ?? '') ? input.threadId : '',
  sender, subject: subject.slice(0, 200), category, relevant, verified: false, details: null, occurred_at: '',
};
function extract() {
  if (!result.thread_id || !template || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(sender) ||
      typeof input.text !== 'string' || input.text.length > 2500) return result;

  let envelope;
  try { envelope = JSON.parse(input.text.trim()); } catch { return result; }
  const request = category.startsWith('LEAVE_') || category === 'WFH_APPROVED';
  const fields = request
    ? ['status', 'request_id', 'employee_email', 'start_date', 'end_date']
    : ['status', 'activity_key', 'title', 'start_date', 'end_date'];
  if (!envelope || Array.isArray(envelope) || typeof envelope !== 'object' ||
      Object.keys(envelope).some((key) => ![...fields, 'issued_at', 'signature'].includes(key)) ||
      fields.some((key) => typeof envelope[key] !== 'string') ||
      envelope.status !== categories[category]) return result;
  result.details = Object.fromEntries(fields.map((key) => [key, envelope[key]]));

  const trusted = String($env.WORKSYNC_GMAIL_TRUSTED_SENDERS ?? '').split(',').map((entry) => entry.trim().toLowerCase());
  if (!trusted.includes(sender)) return result;
  const labels = Array.isArray(input.labelIds) ? input.labelIds : [];
  if (labels.some((label) => ['DRAFT', 'TRASH', 'SPAM'].includes(label))) return result;
  const sent = labels.includes('SENT') && sender === String($env.WORKSYNC_GMAIL_ACCOUNT ?? '').trim().toLowerCase();
  const instant = sent ? input.date : envelope.issued_at;
  const timestamp = Date.parse(instant);
  if (typeof instant !== 'string' || !Number.isFinite(timestamp) ||
      timestamp > Date.now() + 300000 || timestamp < Date.now() - 7 * 86400000) return result;

  if (!sent) {
    const secret = $env.WORKSYNC_GMAIL_INBOUND_SECRET;
    if (!labels.includes('INBOX') || typeof secret !== 'string' || secret.length < 32 ||
        instant !== new Date(timestamp).toISOString() ||
        typeof envelope.signature !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.signature)) return result;
    const payload = JSON.stringify(['WORKSYNC-V1', sender, category, instant, ...fields.map((key) => envelope[key])]);
    const expected = createHmac('sha256', secret).update(payload, 'utf8').digest();
    if (!timingSafeEqual(expected, Buffer.from(envelope.signature, 'hex'))) return result;
  }
  result.verified = true;
  result.occurred_at = new Date(timestamp).toISOString();
  return result;
}
return [{ json: { mail: extract() } }];
