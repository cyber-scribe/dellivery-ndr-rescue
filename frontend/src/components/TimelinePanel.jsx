import { BellRing } from 'lucide-react';

function formatEventTitle(rawType) {
  return String(rawType || 'EVENT')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatTimestamp(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function summarizeDetails(details) {
  if (!details || typeof details !== 'object') return null;
  const entries = Object.entries(details).filter(
    ([, value]) => value !== null && value !== undefined && value !== ''
  );
  if (entries.length === 0) return null;
  return entries.slice(0, 5);
}

export default function TimelinePanel({
  activeCase,
  reminderBusy,
  onTriggerReminder,
}) {
  if (!activeCase) {
    return (
      <aside className="flex flex-col h-full bg-white p-5">
        <h3 className="text-sm font-semibold text-slate-900">Audit Timeline</h3>
        <p className="mt-2 text-xs text-slate-500">
          Select a shipment to inspect every NDR event, guardrail check, and TMS write-back.
        </p>
      </aside>
    );
  }

  const events = Array.isArray(activeCase.timeline) ? activeCase.timeline : [];
  const canRemind =
    activeCase.status === 'OPEN' &&
    !activeCase.reminder_sent &&
    !(activeCase.messages || []).some((m) => m.sender === 'customer');

  return (
    <aside className="flex flex-col h-full min-h-0 bg-white">
      <div className="px-5 py-3.5 border-b border-slate-200 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900">Audit Timeline</h3>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {events.length} events
          </span>
        </div>

        {/* Cost & reminder metadata (clean unboxed text) */}
        <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
          AI cost ₹{Number(activeCase.token_cost_inr || 0).toFixed(4)} · Reminder{' '}
          {activeCase.reminder_sent ? 'sent (1/1)' : '0/1'}
        </p>

        <button
          type="button"
          disabled={!canRemind || reminderBusy}
          onClick={onTriggerReminder}
          className="mt-3 w-full inline-flex items-center justify-center gap-2 h-9 px-3 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-800 hover:bg-slate-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
        >
          <BellRing className="h-3.5 w-3.5" />
          <span>
            {reminderBusy
              ? 'Sending Reminder…'
              : activeCase.reminder_sent
              ? '1-Time Reminder Already Sent'
              : 'Trigger 1-Time Reminder'}
          </span>
        </button>
      </div>

      {/* Vertical audit trail */}
      <div className="flex-1 overflow-y-auto px-5 py-4 min-h-0">
        {events.length === 0 ? (
          <p className="text-xs text-slate-500">No timeline events recorded yet.</p>
        ) : (
          <ol className="relative space-y-4 border-l border-slate-200 pl-4 ml-1">
            {events.map((evt, idx) => {
              const detailEntries = summarizeDetails(evt.details);
              return (
                <li key={`${evt.event_type}-${idx}`} className="relative">
                  <span
                    aria-hidden="true"
                    className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-slate-400 ring-4 ring-white"
                  />
                  <div className="text-xs font-semibold text-slate-900">
                    {formatEventTitle(evt.event_type)}
                  </div>
                  <div className="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500">
                    {formatTimestamp(evt.timestamp)}
                  </div>
                  {detailEntries && (
                    <dl className="mt-1.5 space-y-0.5 text-[11px] text-slate-600">
                      {detailEntries.map(([key, value]) => (
                        <div key={key} className="flex gap-1.5 min-w-0">
                          <dt className="text-slate-400 shrink-0">{key}:</dt>
                          <dd className="font-mono break-all text-slate-700">
                            {typeof value === 'object' ? JSON.stringify(value) : String(value)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </aside>
  );
}
