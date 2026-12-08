const write = $('Calendar change').first().json;
const response = $input.first().json;
const status = response.statusCode;
if (write.method === 'DELETE') {
  if (![200, 204, 404, 410].includes(status)) throw new Error('CALENDAR_DELETE_' + (status ?? 'FAILED'));
} else if (![200, 201].includes(status) || response.body?.id !== write.calendar_event_id) {
  throw new Error('CALENDAR_WRITE_' + (status ?? 'FAILED'));
}
return [{ json: { calendar_event_id: write.calendar_event_id } }];
