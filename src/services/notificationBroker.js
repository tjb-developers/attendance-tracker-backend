const subscribers = new Set();

function matchesRecipient(entry, client) {
  const scope = String(entry.target_scope || 'employees').trim().toLowerCase();
  const empIds = [...new Set(
    [
      entry.target_emp_id,
      ...(Array.isArray(entry.target_emp_ids) ? entry.target_emp_ids : [])
    ]
      .filter(Boolean)
      .map(String)
  )];

  if (scope === 'all_employees') {
    return true;
  }

  if (scope === 'employees' || empIds.length > 0) {
    return Boolean(client.userId && empIds.includes(String(client.userId)));
  }

  if (scope === 'office' && entry.office_id) {
    if (client.role === 'super_admin') return true;
    return Boolean(client.officeId && String(client.officeId) === String(entry.office_id));
  }

  return true;
}

export function formatOutboxEntryForClient(entry) {
  return {
    id: entry.outbox_id || entry.reference_id || null,
    outbox_id: entry.outbox_id || null,
    type: entry.event_type || entry.type || 'announcement',
    title: entry.title || 'Attendance Tracker',
    message: entry.message ?? '',
    sender_name: entry.sender_name || 'TJB Administration',
    office_id: entry.office_id ?? null,
    reference_id: entry.reference_id ?? null,
    created_at: entry.created_at || new Date().toISOString(),
    is_read: false,
    ...(entry.attachment ? { attachment: entry.attachment } : {}),
    ...(entry.metadata ? { metadata: entry.metadata } : {})
  };
}

export const notificationBroker = {
  subscribe({ res, userId, role = 'employee', officeId = null }) {
    const client = { res, userId: userId ? String(userId) : null, role, officeId: officeId ? String(officeId) : null };
    subscribers.add(client);

    const keepAlive = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(keepAlive);
        subscribers.delete(client);
        return;
      }
      res.write(': keepalive\n\n');
    }, 25000);
    keepAlive.unref?.();

    return () => {
      clearInterval(keepAlive);
      subscribers.delete(client);
    };
  },

  publishOutboxEntry(entry) {
    if (!entry || subscribers.size === 0) return 0;
    const payload = formatOutboxEntryForClient(entry);
    const frame = `event: notification\ndata: ${JSON.stringify(payload)}\n\n`;
    let sentCount = 0;

    for (const client of subscribers) {
      if (!client.res || client.res.writableEnded) {
        subscribers.delete(client);
        continue;
      }
      if (matchesRecipient(entry, client)) {
        try {
          client.res.write(frame);
          sentCount += 1;
        } catch {
          subscribers.delete(client);
        }
      }
    }

    return sentCount;
  },

  getSubscriberCount() {
    return subscribers.size;
  }
};
