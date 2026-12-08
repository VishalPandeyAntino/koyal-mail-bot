const { createHash } = require('crypto');
const email = (value) => String(value ?? '').trim().toLowerCase();
const isEmail = (value) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(value);
const isUser = (value) => /^[UW][A-Z0-9]{2,}$/.test(value ?? '');
const escape = (value) => String(value ?? '').replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]);
const plain = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const realDate = (date) => {
  if (!/^20\d\d-\d\d-\d\d$/.test(date ?? '')) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
};
const endExclusive = (date) => new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
const range = (start, end) => realDate(start) && realDate(end) && start <= end &&
  (Date.parse(end) - Date.parse(start)) / 86400000 <= 365;
const hash = (value) => createHash('sha256').update(value).digest('hex');

return function plan({ job, employees, requests, activities, slackUser, mail, config, now }) {
  const messages = [];
  const result = { messages, outcome: '', reference: '', classification: '', decision_actor: job.actor || '' };
  const done = (outcome, reference = '') => ({ ...result, outcome, reference });
  const dm = (target, text) => messages.push({ target, text });
  const channels = (target, text, blocks) => messages.push({ target, text, blocks });
  const respond = (text, outcome = 'INVALID') => {
    dm(job.actor, text);
    return done(outcome);
  };
  const domain = email(config.domain);
  const fromCompany = (address) => !!domain && isEmail(address) && address.split('@')[1] === domain;
  const matchEmployee = (predicate) => {
    const matches = employees.filter(predicate);
    if (matches.length !== 1) return null;
    const employee = matches[0];
    const address = email(employee.company_email);
    if (employee.active !== true || !isUser(employee.slack_user_id) || !fromCompany(address) ||
        !plain(employee.employee_name, 120) ||
        employees.filter((row) => row.slack_user_id === employee.slack_user_id).length !== 1 ||
        employees.filter((row) => email(row.company_email) === address).length !== 1) return null;
    return employee;
  };
  const actor = job.source === 'SLACK' && matchEmployee((row) => row.slack_user_id === job.actor);
  const verifiedSlack = actor && slackUser?.id === job.actor && slackUser.deleted !== true &&
    slackUser.is_bot !== true && slackUser.is_app_user !== true && slackUser.is_stranger !== true &&
    slackUser.team_id === config.teamId && email(slackUser.profile?.email) === email(actor.company_email);
  const isHR = (employee) => employee?.role === 'HR';
  const findRequest = (id) => {
    const matches = requests.filter((row) => row.request_id === id);
    return matches.length === 1 ? matches[0] : null;
  };
  const eventFor = (row, reference, summary, action = 'UPSERT') => ({
    action, reference, id: row.calendar_event_id || 'af' + hash(reference).slice(0, 40),
    summary, start: row.start_date, end: endExclusive(row.end_date),
  });
  const label = (request) => request.request_type === 'WFH' ? 'WFH' : 'leave';
  const requestFields = (row) => Object.fromEntries([
    'request_id', 'slack_user_id', 'employee_name', 'request_type', 'start_date', 'end_date', 'leave_type',
    'reason', 'status', 'approver_slack_user_id', 'created_at', 'approved_at', 'calendar_event_id', 'sync_status', 'last_change_at',
  ].map((field) => [field, row[field] ?? '']));
  const decision = (request, employee, action, start, end, changedAt = now) => {
    if (!request) return { error: 'I could not find that request.' };
    if (!isHR(employee)) return { error: 'Only authorized HR users can change requests.' };
    if (employee.slack_user_id === request.slack_user_id && config.allowSelf !== 'true') {
      return { error: 'HR cannot change their own requests.' };
    }
    const row = requestFields(request);
    const owner = matchEmployee((person) => person.slack_user_id === request.slack_user_id);
    if (!owner || !range(row.start_date, row.end_date) || !['LEAVE', 'WFH'].includes(row.request_type)) {
      return { error: 'The stored request or employee record needs HR review.' };
    }
    // Use the current verified roster name for newly published messages.
    row.employee_name = owner.employee_name;
    const approve = action === 'APPROVE';
    const reject = action === 'REJECT';
    const cancel = action === 'CANCEL';
    const dates = action === 'DATES';
    const retry = (approve && row.status === 'APPROVED' || cancel && row.status === 'CANCELLED') &&
      row.sync_status === 'PENDING';
    if (!retry && ((approve || reject) && row.status !== 'PENDING' ||
        cancel && !['PENDING', 'APPROVED'].includes(row.status) ||
        dates && row.status !== 'APPROVED')) return { error: 'This action is unavailable for a ' + row.status + ' request.' };
    if (dates && !range(start, end)) return { error: 'Enter a valid date range using YYYY-MM-DD.' };
    if (dates) {
      row.start_date = start;
      row.end_date = end;
    }
    if (approve) {
      row.status = 'APPROVED';
      if (!retry) row.approved_at = changedAt;
    }
    if (reject) row.status = 'REJECTED';
    if (cancel) row.status = 'CANCELLED';
    if (!dates && !retry) row.approver_slack_user_id = employee.slack_user_id;
    const sync = !reject && (!cancel || request.status === 'APPROVED' || !!row.calendar_event_id || retry);
    row.sync_status = sync ? 'PENDING' : 'NONE';
    row.last_change_at = changedAt;
    result.entity = 'REQUEST';
    result.row = row;
    result.decision_actor = employee.slack_user_id;
    if (sync) result.event = eventFor(row, row.request_id,
      row.employee_name + (row.request_type === 'WFH' ? ' · Working from home' : ' · Out of office'), cancel ? 'DELETE' : 'UPSERT');
    const outcome = dates ? 'DATES_UPDATED' : row.status;
    const statusText = dates ? 'updated' : row.status.toLowerCase();
    dm(row.slack_user_id, 'Your ' + label(row) + ' request ' + row.request_id + ' has been ' + statusText + '.' +
      (sync ? ' The shared team calendar has been updated.' : ''));
    if (sync) channels(config.teamChannel, escape(row.employee_name) + ' · ' + (row.request_type === 'WFH' ? 'WFH' : 'Out of office') +
      ' · ' + row.start_date + ' to ' + row.end_date + ' · ' + statusText);
    if (job.source === 'SLACK' && job.actor !== row.slack_user_id) dm(job.actor, row.request_id + ' · ' + statusText + '.');
    return done(outcome, row.request_id);
  };

  if (job.source === 'GMAIL') {
    const review = (reason) => {
      const thread = /^[a-f0-9]{8,32}$/i.test(mail?.thread_id ?? '') ? mail.thread_id : '';
      const link = thread ? ' <https://mail.google.com/mail/u/0/#all/' + thread + '|Open in the HR Gmail account>' : '';
      channels(config.hrChannel, 'Gmail activity needs HR review (' + reason + ').' + link);
      return done('REVIEW');
    };
    result.classification = mail?.category ?? 'OTHER';
    result.thread_id = mail?.thread_id || job.thread_id || '';
    if (!mail?.relevant) return done('IGNORED');
    if (!mail.verified || !mail.details) return review('sender or format');
    const sender = matchEmployee((row) => email(row.company_email) === mail.sender);
    if (!isHR(sender)) return review('sender is outside the active HR roster');
    result.decision_actor = sender.slack_user_id;
    const detail = mail.details;
    if (!range(detail.start_date, detail.end_date)) return review('invalid dates');
    const occurrence = mail.occurred_at;
    if (['COMPANY_HOLIDAY', 'OFFICE_EVENT'].includes(mail.category)) {
      if (!/^[a-z0-9][a-z0-9_-]{2,79}$/.test(detail.activity_key) || !plain(detail.title, 120) ||
          /[<>&]|https?:|www\./i.test(detail.title)) return review('activity title or key');
      const reference = 'ACT-' + hash(mail.category + ':' + detail.activity_key).slice(0, 24).toUpperCase();
      const existingRows = activities.filter((row) => row.activity_id === reference);
      if (existingRows.length > 1) return review('duplicate activity records');
      const previous = existingRows[0];
      if (previous?.last_change_at && occurrence <= previous.last_change_at) return done('IGNORED_STALE', reference);
      const row = {
        activity_id: reference, activity_type: mail.category, title: detail.title, description: '',
        start_date: detail.start_date, end_date: detail.end_date, status: 'CONFIRMED',
        source_email_id: mail.gmail_message_id, calendar_event_id: previous?.calendar_event_id ?? '',
        sync_status: 'PENDING', last_change_at: occurrence,
      };
      if (previous?.sync_status === 'SYNCED' && ['title', 'start_date', 'end_date'].every((key) => previous[key] === row[key])) {
        result.entity = 'ACTIVITY';
        result.row = { ...row, sync_status: 'SYNCED' };
        return done('UNCHANGED', reference);
      }
      result.entity = 'ACTIVITY';
      result.row = row;
      result.event = eventFor(row, reference, row.title);
      channels(config.teamChannel, escape(row.title) + ' · ' + row.start_date + ' to ' + row.end_date);
      return done(previous ? 'ACTIVITY_UPDATED' : 'ACTIVITY_CONFIRMED', reference);
    }
    const action = { LEAVE_APPROVED: 'APPROVE', LEAVE_REJECTED: 'REJECT', LEAVE_CANCELLED: 'CANCEL', WFH_APPROVED: 'APPROVE' }[mail.category];
    if (!action || !/^WS-[A-F0-9]{24}$/.test(detail.request_id)) return review('missing request reference');
    const request = findRequest(detail.request_id);
    const owner = matchEmployee((row) => email(row.company_email) === email(detail.employee_email));
    if (!request || !owner || request.slack_user_id !== owner.slack_user_id ||
        request.request_type !== (mail.category === 'WFH_APPROVED' ? 'WFH' : 'LEAVE') ||
        detail.start_date !== request.start_date || detail.end_date !== request.end_date) {
      return review('request, employee or dates did not match');
    }
    if (occurrence <= (request.last_change_at || request.created_at)) return done('IGNORED_STALE', request.request_id);
    const expectedStatus = { APPROVE: 'APPROVED', REJECT: 'REJECTED', CANCEL: 'CANCELLED' }[action];
    if (request.status === expectedStatus && request.sync_status !== 'PENDING') return done('UNCHANGED', request.request_id);
    const updated = decision(request, sender, action, undefined, undefined, occurrence);
    return updated.error ? review('decision failed authorization or status checks') : updated;
  }
  if (!verifiedSlack) return respond('Your Slack account could not be matched to an active company employee. Contact HR.', 'DENIED');

  if (job.command === '/leave' || job.command === '/wfh') {
    const leave = job.command === '/leave';
    const parts = job.payload.split('|').map((part) => part.trim());
    const [start, end, extra] = parts[0].split(/\s+/);
    const type = leave ? parts[1] : 'WFH';
    const reason = parts[leave ? 2 : 1];
    if (parts.length !== (leave ? 3 : 2) || extra || !range(start, end) || !plain(type, 60) || !plain(reason, 350)) {
      return respond('Enter valid dates, ' + (leave ? 'a leave type and ' : '') + 'a short reason. Use /help for the format.');
    }
    const reference = 'WS-' + hash(job.job_key).slice(0, 24).toUpperCase();
    result.entity = 'REQUEST';
    result.row = requestFields({
      request_id: reference, slack_user_id: actor.slack_user_id, employee_name: actor.employee_name,
      request_type: leave ? 'LEAVE' : 'WFH', start_date: start, end_date: end, leave_type: type,
      reason, status: 'PENDING', sync_status: 'NONE', created_at: now, last_change_at: now,
    });
    const header = 'New ' + (leave ? 'leave' : 'WFH') + ' request from ' + actor.employee_name;
    const details = 'Dates ' + start + ' to ' + end + '\nType ' + type + '\nStatus Pending\nRequest ID ' + reference +
      '\nUse /approve ' + reference + ' or /reject ' + reference + '.';
    channels(config.hrChannel, escape(header + '\n' + details), [
      { type: 'section', text: { type: 'plain_text', text: header + '\n\n' + details } },
    ]);
    dm(actor.slack_user_id, 'Your ' + (leave ? 'leave' : 'WFH') + ' request ' + reference + ' has been submitted. HR will review it.');
    return done('PENDING', reference);
  }
  if (job.command === '/approve' || job.command === '/reject') {
    if (!isHR(actor)) return respond('Only authorized HR users can approve or reject requests.', 'DENIED');
    const [id, subcommand, start, end, extra] = job.payload.split(/\s+/);
    const reject = job.command === '/reject';
    if (!/^WS-[A-F0-9]{24}$/i.test(id) || extra || (subcommand && (reject || !['dates', 'cancel'].includes(subcommand))) ||
        (subcommand === 'dates' ? !start || !end : !!start || !!end)) {
      return respond('Enter a request ID. Use /help for HR command formats.');
    }
    const action = reject ? 'REJECT' : subcommand ? subcommand.toUpperCase() : 'APPROVE';
    const updated = decision(findRequest(id.toUpperCase()), actor, action, start, end);
    return updated.error ? respond(updated.error, 'DENIED') : updated;
  }
  if (job.command === '/leave-status') {
    const id = job.payload.toUpperCase();
    const mine = requests.filter((row) => row.slack_user_id === actor.slack_user_id &&
      (!id || row.request_id === id)).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 8);
    return respond(mine.length ? mine.map((row) =>
      row.request_id + ' · ' + label(row) + ' · ' + row.start_date + ' to ' + row.end_date + ' · ' + row.status +
      (row.sync_status === 'PENDING' ? ' (calendar update pending)' : '')).join('\n') : 'No matching requests were found.', 'READ');
  }
  if (job.command === '/team-calendar' || job.command === '/holidays') {
    const holidays = job.command === '/holidays';
    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(now));
    const today = ['year', 'month', 'day'].map((type) => dateParts.find((part) => part.type === type).value).join('-');
    const entries = activities.filter((row) => row.status === 'CONFIRMED' && row.sync_status === 'SYNCED' &&
      (!holidays || row.activity_type === 'COMPANY_HOLIDAY')).map((row) => ({ ...row, title: escape(row.title) }));
    if (!holidays) entries.push(...requests.filter((row) => row.status === 'APPROVED' && row.sync_status === 'SYNCED')
      .map((row) => ({ ...row, title: escape(row.employee_name) + (row.request_type === 'WFH' ? ' · WFH' : ' · Out of office') })));
    const upcoming = entries.filter((row) => row.end_date >= today)
      .sort((a, b) => a.start_date.localeCompare(b.start_date)).slice(0, 12);
    return respond(upcoming.length ? upcoming.map((row) => row.start_date + ' to ' + row.end_date + ' · ' + row.title).join('\n') :
      'No upcoming ' + (holidays ? 'company holidays' : 'team activities') + ' were found.', 'READ');
  }
  return respond('Use /help to see the WorkSync commands.');
};
