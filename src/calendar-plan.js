const input = $('Calendar input').first().json;
const response = $input.first().json;
const status = response.statusCode;
const existing = response.body;
const missing = status === 404 || status === 410;
const gone = missing || status === 200 && existing?.status === 'cancelled';
const failure = (code) => { throw new Error(code); };
if (!missing && status !== 200) failure('CALENDAR_READ_' + (Number.isInteger(status) ? status : 'FAILED'));
if (!gone && (existing?.id !== input.id || existing.extendedProperties?.private?.worksync_ref !== input.reference)) {
  failure('CALENDAR_OWNERSHIP_MISMATCH');
}
const end = { date: input.end };
const start = { date: input.start };
const event = { summary: input.summary, start, end, extendedProperties: { private: { worksync_ref: input.reference } } };
const unchanged = !gone && existing.summary === event.summary && existing.start?.date === start.date && existing.end?.date === end.date;
if (input.action === 'DELETE' && gone || input.action === 'UPSERT' && unchanged) {
  return [{ json: { method: 'NONE', calendar_event_id: input.id } }];
}
if (input.action === 'UPSERT' && status === 200 && gone) failure('CALENDAR_EVENT_CANCELLED_EXTERNALLY');
const method = input.action === 'DELETE' ? 'DELETE' : missing ? 'POST' : 'PATCH';
const body = method === 'POST' ? { id: input.id, ...event } : event;
return [{ json: { method, body, url: method === 'POST' ? input.collection : input.item, calendar_event_id: input.id } }];
