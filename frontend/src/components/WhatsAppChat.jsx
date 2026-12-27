import { useEffect, useRef, useState } from 'react';
import { Send, UserCheck, Bot, ShieldAlert, XCircle, Smartphone } from 'lucide-react';

const STATUS_STYLES = {
  OPEN: 'bg-sky-50 text-sky-800 border-sky-200',
  RESCUED: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  RTO: 'bg-rose-50 text-rose-800 border-rose-200',
  OPTED_OUT: 'bg-slate-100 text-slate-700 border-slate-300',
  HUMAN_TAKEOVER: 'bg-amber-50 text-amber-800 border-amber-200',
};

const LANGUAGE_LABELS = {
  en: 'EN',
  hi: 'HI',
  hinglish: 'HINGLISH',
  ta: 'TA',
};

function formatTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatReasonLabel(code) {
  return String(code || '')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export default function WhatsAppChat({
  activeCase,
  sending,
  simulatingReply,
  takeoverBusy,
  closeBusy,
  onSendHuman,
  onSendCustomer,
  onToggleTakeover,
  onCloseCase,
}) {
  const [draft, setDraft] = useState('');
  const [customerDraft, setCustomerDraft] = useState('');
  const endRef = useRef(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeCase?._id, activeCase?.messages?.length]);

  useEffect(() => {
    setDraft('');
    setCustomerDraft('');
  }, [activeCase?._id]);

  if (!activeCase) {
    return (
      <div className="flex flex-col items-center justify-center h-full bg-white text-center px-8">
        <p className="text-base font-semibold text-slate-800">Select a shipment case</p>
        <p className="mt-1.5 text-sm text-slate-500 max-w-sm">
          Choose an NDR from the left queue or simulate a new failed delivery to start a live
          WhatsApp rescue conversation.
        </p>
      </div>
    );
  }

  const isTakeover = activeCase.status === 'HUMAN_TAKEOVER';
  const isOptedOut = activeCase.status === 'OPTED_OUT';
  const isClosed = ['RESCUED', 'RTO', 'OPTED_OUT'].includes(activeCase.status);
  const langCode = LANGUAGE_LABELS[String(activeCase.language || '').toLowerCase()] || 'EN';
  const statusClass = STATUS_STYLES[activeCase.status] || STATUS_STYLES.OPEN;

  async function handleSubmit(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !isTakeover || sending || isOptedOut || isClosed) return;

    setDraft('');
    await onSendHuman(text);
  }

  const isActive = activeCase.status === 'OPEN' || activeCase.status === 'HUMAN_TAKEOVER';
  const QUICK_CHIPS = ['Tomorrow Morning', 'Switch to Prepaid', 'Need address change', 'STOP'];

  async function handleCustomerSend(e) {
    e.preventDefault();
    const text = customerDraft.trim();
    if (!text || simulatingReply || !isActive) return;

    setCustomerDraft('');
    await onSendCustomer(text);
  }

  async function handleChip(text) {
    if (simulatingReply || !isActive) return;
    await onSendCustomer(text);
  }

  return (
    <div className="flex flex-col h-full min-h-0 bg-white">
      {/* Authentic WhatsApp-inspired conversation header */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 sm:px-5 py-3 bg-[#075E54] text-white shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="text-sm font-semibold font-mono tracking-tight truncate">
              {activeCase.awb}
            </h2>
            <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-white/15 text-white border border-white/25 whitespace-nowrap">
              {langCode}
            </span>
            <span
              className={`px-2 py-0.5 text-[11px] font-semibold rounded border whitespace-nowrap ${statusClass}`}
            >
              {activeCase.status.replace(/_/g, ' ')}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-emerald-100 truncate">
            {activeCase.brand_id} · {formatReasonLabel(activeCase.reason_code)}
          </p>
        </div>

        {/* Close case + Human Takeover controls */}
        <div className="flex items-center gap-3 shrink-0 flex-wrap justify-end ml-auto">
          <button
            type="button"
            onClick={onCloseCase}
            disabled={closeBusy || isClosed}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md bg-rose-500/90 hover:bg-rose-600 text-white text-[11px] font-semibold whitespace-nowrap transition-colors disabled:opacity-50"
          >
            <XCircle className="h-3.5 w-3.5" />
            <span>{isClosed ? 'Case Closed' : isTakeover ? 'Mark Resolved' : 'Close Case (RTO)'}</span>
          </button>
          <div className="flex items-center gap-2.5">
            <span className="text-xs font-medium text-emerald-50 whitespace-nowrap">
              Human Takeover
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={isTakeover}
              aria-label="Toggle human takeover"
              disabled={takeoverBusy || isOptedOut || isClosed}
              onClick={() => onToggleTakeover(!isTakeover)}
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-50 ${
                isTakeover ? 'bg-amber-400' : 'bg-white/30'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  isTakeover ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>
      </header>

      {/* Takeover / opt-out contextual banner */}
      {isTakeover && (
        <div className="flex items-center gap-2 px-5 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 shrink-0">
          <UserCheck className="h-3.5 w-3.5 shrink-0" />
          <span>
            AI replies are paused. Messages you send below go directly as a <strong>Human Ops Agent</strong>.
          </span>
        </div>
      )}
      {isOptedOut && (
        <div className="flex items-center gap-2 px-5 py-2 bg-slate-100 border-b border-slate-200 text-xs text-slate-700 shrink-0">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>Customer opted out (STOP). Outbound messaging is permanently locked.</span>
        </div>
      )}
      {!isTakeover && !isOptedOut && !isClosed && (
        <div className="flex items-center gap-2 px-5 py-2 bg-[#E7FCE3] border-b border-[#c1ebb9] text-xs text-[#075E54] shrink-0">
          <Bot className="h-3.5 w-3.5 shrink-0" />
          <span>
            🤖 AI Agent Active — Monitoring live WhatsApp thread. Toggle &lsquo;Human Takeover&rsquo;
            above to reply manually.
          </span>
        </div>
      )}

      {/* Scrollable chat transcript */}
      <div className="flex-1 overflow-y-auto wa-chat-canvas px-5 py-4 space-y-3 min-h-0">
        {(activeCase.messages || []).length === 0 ? (
          <p className="text-center text-xs text-slate-600 py-8">No messages yet for this case.</p>
        ) : (
          activeCase.messages.map((msg, idx) => {
            const isCustomer = msg.sender === 'customer';
            const isHuman = msg.sender === 'human_ops';

            return (
              <div
                key={msg._id || `${msg.sender}-${idx}`}
                className={`flex ${isCustomer ? 'justify-start' : 'justify-end'}`}
              >
                <div
                  className={`max-w-[78%] rounded-lg px-3.5 py-2 shadow-sm text-sm leading-relaxed border ${
                    isCustomer
                      ? 'bg-[#D9FDD3] text-slate-900 border-[#c1ebb9]'
                      : isHuman
                      ? 'bg-amber-50 text-slate-900 border-amber-200'
                      : 'bg-white text-slate-900 border-slate-200'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 mb-0.5">
                    {isCustomer ? (
                      <span>Customer</span>
                    ) : isHuman ? (
                      <>
                        <UserCheck className="h-3 w-3 text-amber-700" />
                        <span className="text-amber-800">Human Ops Agent</span>
                      </>
                    ) : (
                      <>
                        <Bot className="h-3 w-3 text-[#075E54]" />
                        <span className="text-[#075E54]">AI Rescue Agent</span>
                      </>
                    )}
                  </div>
                  <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                  <div className="mt-1 flex items-center justify-end gap-1 text-[10px] font-mono tabular-nums text-slate-500">
                    <span>{formatTime(msg.timestamp)}</span>
                    {isCustomer && (
                      <span
                        className="text-[11px] font-semibold leading-none tracking-tighter text-[#34B7F1]"
                        aria-label="Delivered"
                      >
                        ✓✓
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}

        {sending && (
          <div className="flex justify-start">
            <div className="rounded-lg px-3.5 py-2 bg-white border border-slate-200 text-xs text-slate-500 shadow-sm">
              {isTakeover ? 'Sending ops reply…' : 'AI agent is replying & syncing TMS…'}
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* Split-role input bar: customer test harness + ops agent reply */}
      <div className="border-t border-slate-200 bg-[#F0F2F5] shrink-0">
        {/* Section 1 — Incoming WhatsApp Customer Simulator (Test Harness) */}
        {isActive && (
          <div className="px-4 pt-3 pb-2 border-b border-slate-200">
            <div className="flex items-center gap-1.5 mb-2">
              <Smartphone className="h-3.5 w-3.5 text-[#075E54]" />
              <span className="text-[11px] font-semibold text-slate-700">
                📱 Incoming WhatsApp Customer Simulator (Test Harness)
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {QUICK_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={simulatingReply}
                  onClick={() => handleChip(chip)}
                  className="px-2.5 py-1 rounded-full bg-white border border-slate-300 text-[11px] text-slate-700 hover:border-[#128C7E] hover:text-[#075E54] transition-colors disabled:opacity-50"
                >
                  {chip}
                </button>
              ))}
            </div>
            <form onSubmit={handleCustomerSend} className="flex items-center gap-2.5">
              <input
                type="text"
                value={customerDraft}
                onChange={(e) => setCustomerDraft(e.target.value)}
                disabled={simulatingReply}
                placeholder="Type a customer reply (e.g. 'kal subah' or '1')…"
                className="flex-1 h-10 px-3.5 rounded-lg bg-white border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#128C7E] disabled:bg-slate-100"
              />
              <button
                type="submit"
                disabled={simulatingReply || !customerDraft.trim()}
                className="inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 bg-[#075E54] hover:bg-[#064e46]"
              >
                <Send className="h-4 w-4" />
                <span>Send as Customer</span>
              </button>
            </form>
          </div>
        )}

        {/* Section 2 — Ops Agent Console Reply */}
        <div className="px-4 py-3">
          <div className="flex items-center gap-1.5 mb-2">
            <UserCheck className="h-3.5 w-3.5 text-amber-700" />
            <span className="text-[11px] font-semibold text-slate-700">
              🎧 Ops Agent Console Reply
            </span>
          </div>
          {isTakeover ? (
            <form onSubmit={handleSubmit} className="flex items-center gap-2.5">
              <input
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={sending || isOptedOut || isClosed}
                placeholder={
                  isOptedOut
                    ? 'Messaging disabled (opted out)'
                    : isClosed
                    ? 'Case closed — no replies possible'
                    : 'Type a manual reply as Human Ops Agent…'
                }
                className="flex-1 h-10 px-3.5 rounded-lg bg-white border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#128C7E] disabled:bg-slate-100 disabled:text-slate-400"
              />
              <button
                type="submit"
                disabled={sending || isOptedOut || isClosed || !draft.trim()}
                className="inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 bg-amber-600 hover:bg-amber-700"
              >
                <Send className="h-4 w-4" />
                <span>Send as Ops</span>
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-2 h-10 px-3.5 rounded-lg bg-slate-100 border border-slate-200 text-xs text-slate-500">
              <Bot className="h-3.5 w-3.5 text-[#075E54] shrink-0" />
              <span>AI Agent is handling replies automatically. Toggle Human Takeover above to intervene.</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
