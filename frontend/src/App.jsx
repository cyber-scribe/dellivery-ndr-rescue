import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Search, X } from 'lucide-react';
import {
  closeCase,
  fetchCaseById,
  fetchCases,
  fetchMetrics,
  sendHumanReply,
  sendCustomerMessage,
  simulateNdr,
  toggleHumanTakeover,
  triggerReminder,
} from './api/client.js';
import MetricsBar from './components/MetricsBar.jsx';
import WhatsAppChat from './components/WhatsAppChat.jsx';
import TimelinePanel from './components/TimelinePanel.jsx';

const REASON_OPTIONS = [
  { value: 'CUSTOMER_NOT_REACHABLE', label: 'Customer Not Reachable' },
  { value: 'ADDRESS_ISSUE', label: 'Address Issue / Pincode Mismatch' },
  { value: 'FUTURE_DELIVERY_REQUESTED', label: 'Future Delivery Requested' },
  { value: 'CUSTOMER_REFUSED', label: 'Customer Refused / Not Ordered' },
  { value: 'COD_NOT_READY', label: 'COD Cash Not Ready' },
];

const LANGUAGE_OPTIONS = [
  { value: 'en', label: 'English (en)' },
  { value: 'hinglish', label: 'Hinglish' },
  { value: 'hi', label: 'Hindi (Devanagari)' },
  { value: 'ta', label: 'Tamil (தமிழ்)' },
];

const STATUS_FILTERS = ['', 'OPEN', 'RESCUED', 'RTO', 'OPTED_OUT', 'HUMAN_TAKEOVER'];

const STATUS_TEXT_COLOR = {
  OPEN: 'text-sky-700',
  RESCUED: 'text-emerald-700',
  RTO: 'text-rose-700',
  OPTED_OUT: 'text-slate-500',
  HUMAN_TAKEOVER: 'text-amber-700',
};

function shortReason(code) {
  return String(code || '')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export default function App() {
  const [metrics, setMetrics] = useState(null);
  const [cases, setCases] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [activeCase, setActiveCase] = useState(null);

  const [statusFilter, setStatusFilter] = useState('');
  const [languageFilter, setLanguageFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  const [loadingList, setLoadingList] = useState(true);
  const [sending, setSending] = useState(false);
  const [simulatingReply, setSimulatingReply] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [reminderBusy, setReminderBusy] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [errorBanner, setErrorBanner] = useState('');

  const [showSimulateModal, setShowSimulateModal] = useState(false);
  const [simForm, setSimForm] = useState({
    reason_code: 'CUSTOMER_NOT_REACHABLE',
    language: 'hinglish',
    customer_name: 'Aarav Sharma',
  });

  const loadDashboard = useCallback(async () => {
    setErrorBanner('');
    try {
      const [metricsData, listData] = await Promise.all([
        fetchMetrics(),
        fetchCases({
          status: statusFilter,
          language: languageFilter,
          search: searchQuery.trim(),
        }),
      ]);
      setMetrics(metricsData);
      const nextCases = listData?.cases || [];
      setCases(nextCases);

      if (!selectedId && nextCases.length > 0) {
        setSelectedId(nextCases[0]._id);
      }
    } catch (err) {
      setErrorBanner(err.message || 'Could not reach backend API.');
    } finally {
      setLoadingList(false);
    }
  }, [statusFilter, languageFilter, searchQuery, selectedId]);

  const loadActiveCase = useCallback(async (id) => {
    if (!id) {
      setActiveCase(null);
      return;
    }
    try {
      const detail = await fetchCaseById(id);
      setActiveCase(detail);
    } catch (err) {
      setErrorBanner(err.message || 'Failed to load shipment details.');
    }
  }, []);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  useEffect(() => {
    loadActiveCase(selectedId);
  }, [selectedId, loadActiveCase]);

  async function refreshAll(targetId = selectedId) {
    await Promise.all([loadDashboard(), targetId ? loadActiveCase(targetId) : Promise.resolve()]);
  }

  async function handleSendHuman(text) {
    if (!activeCase?._id) return;
    setSending(true);
    setErrorBanner('');
    try {
      const updated = await sendHumanReply(activeCase._id, text);
      setActiveCase(updated);
      await loadDashboard();
    } catch (err) {
      setErrorBanner(err.message || 'Failed to send manual ops reply.');
    } finally {
      setSending(false);
    }
  }

  async function handleSendCustomer(text) {
    if (!activeCase?._id) return;
    setSimulatingReply(true);
    setErrorBanner('');
    try {
      await sendCustomerMessage(activeCase._id, text);
      await Promise.all([loadActiveCase(activeCase._id), loadDashboard()]);
    } catch (err) {
      setErrorBanner(err.message || 'Failed to simulate customer reply.');
    } finally {
      setSimulatingReply(false);
    }
  }

  async function handleToggleTakeover(enabled) {
    if (!activeCase?._id) return;
    setTakeoverBusy(true);
    setErrorBanner('');
    try {
      const updated = await toggleHumanTakeover(activeCase._id, enabled);
      setActiveCase(updated);
      await loadDashboard();
    } catch (err) {
      setErrorBanner(err.message || 'Failed to toggle human takeover.');
    } finally {
      setTakeoverBusy(false);
    }
  }

  async function handleCloseCase() {
    if (!activeCase?._id) return;
    setCloseBusy(true);
    setErrorBanner('');
    try {
      const outcome = activeCase.status === 'HUMAN_TAKEOVER' ? 'RESCUED' : 'RTO';
      const updated = await closeCase(activeCase._id, '', outcome);
      setActiveCase(updated);
      await loadDashboard();
    } catch (err) {
      setErrorBanner(err.message || 'Failed to close case.');
    } finally {
      setCloseBusy(false);
    }
  }

  async function handleTriggerReminder() {
    if (!activeCase?._id) return;
    setReminderBusy(true);
    setErrorBanner('');
    try {
      const res = await triggerReminder(activeCase._id);
      if (res?.case) setActiveCase(res.case);
      await loadDashboard();
    } catch (err) {
      setErrorBanner(err.message || 'Reminder could not be sent.');
    } finally {
      setReminderBusy(false);
    }
  }

  async function handleSimulateSubmit(e) {
    e.preventDefault();
    setSimulating(true);
    setErrorBanner('');
    try {
      const created = await simulateNdr(simForm);
      setShowSimulateModal(false);
      setSelectedId(created.conversation_id);
      setActiveCase(created.case);
      await loadDashboard();
    } catch (err) {
      setErrorBanner(err.message || 'Failed to simulate a new NDR in the TMS sandbox.');
    } finally {
      setSimulating(false);
    }
  }

  return (
    <div className="flex flex-col min-h-screen lg:h-screen bg-[#F6F7F8] text-slate-900 lg:overflow-hidden overflow-y-auto">
      {/* Top Bar Contract: single wordmark + primary action */}
      <header className="flex items-center justify-between gap-3 sm:gap-6 px-4 sm:px-6 h-14 bg-white border-b border-slate-200 shrink-0">
        <span className="text-sm sm:text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
          Dellivery NDR Rescue
        </span>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => refreshAll()}
            aria-label="Refresh dashboard"
            className="inline-flex items-center justify-center h-9 w-9 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 transition-colors shrink-0"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setShowSimulateModal(true)}
            className="inline-flex items-center gap-1.5 h-9 px-3 sm:px-4 rounded-lg bg-[#075E54] hover:bg-[#064e46] text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span className="hidden sm:inline">Simulate New Failed Delivery</span>
            <span className="sm:hidden">Simulate NDR</span>
          </button>
        </div>
      </header>

      {/* Top KPI strip */}
      <MetricsBar metrics={metrics} loading={loadingList && !metrics} />

      {/* Inline error banner */}
      {errorBanner && (
        <div className="flex items-center justify-between gap-3 px-6 py-2 bg-rose-50 border-b border-rose-200 text-xs text-rose-800 shrink-0">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner('')}
            aria-label="Dismiss error"
            className="text-rose-700 hover:text-rose-900"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 3-column split-screen Ops Console */}
      <main className="flex-1 grid grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)_320px] lg:min-h-0 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        {/* Left column: Filterable NDR case queue */}
        <section className="flex flex-col min-h-[300px] lg:min-h-0 bg-white">
          <div className="p-3.5 border-b border-slate-200 space-y-2.5 shrink-0">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search AWB, brand, or reason…"
                className="w-full h-9 pl-8 pr-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-[#128C7E]"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="h-8 px-2 rounded-md border border-slate-200 bg-white text-xs text-slate-700 focus:outline-none focus:border-[#128C7E]"
              >
                {STATUS_FILTERS.map((st) => (
                  <option key={st || 'ALL'} value={st}>
                    {st ? st.replace(/_/g, ' ') : 'All statuses'}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by language"
                value={languageFilter}
                onChange={(e) => setLanguageFilter(e.target.value)}
                className="h-8 px-2 rounded-md border border-slate-200 bg-white text-xs text-slate-700 focus:outline-none focus:border-[#128C7E]"
              >
                <option value="">All languages</option>
                {LANGUAGE_OPTIONS.map((lang) => (
                  <option key={lang.value} value={lang.value}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100 min-h-0">
            {loadingList ? (
              <div className="p-4 space-y-3">
                {[1, 2, 3].map((n) => (
                  <div key={n} className="h-14 rounded bg-slate-100 animate-pulse" />
                ))}
              </div>
            ) : cases.length === 0 ? (
              <div className="px-5 py-10 text-center">
                <p className="text-sm font-medium text-slate-800">No NDR cases yet</p>
                <p className="mt-1 text-xs text-slate-500">
                  Click &ldquo;Simulate New Failed Delivery&rdquo; to create a live sandbox shipment.
                </p>
              </div>
            ) : (
              cases.map((item) => {
                const isSelected = item._id === selectedId;
                return (
                  <button
                    key={item._id}
                    type="button"
                    onClick={() => setSelectedId(item._id)}
                    className={`w-full text-left px-4 py-3 transition-colors hover:bg-slate-50 ${
                      isSelected ? 'bg-[#F0F7F6]' : 'bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold font-mono text-slate-900 truncate">
                        {item.awb}
                      </span>
                      <span
                        className={`text-[11px] font-semibold whitespace-nowrap ${
                          STATUS_TEXT_COLOR[item.status] || 'text-slate-600'
                        }`}
                      >
                        {item.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500 truncate">
                      {item.brand_id} · {item.language.toUpperCase()} · {shortReason(item.reason_code)}
                    </div>
                    {item.latest_message && (
                      <p className="mt-1 text-xs text-slate-600 truncate">
                        {item.latest_message.text}
                      </p>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Center column: Live WhatsApp Simulator & Human Takeover */}
        <section className="min-h-[560px] lg:min-h-0 flex flex-col">
          <WhatsAppChat
            activeCase={activeCase}
            sending={sending}
            simulatingReply={simulatingReply}
            takeoverBusy={takeoverBusy}
            closeBusy={closeBusy}
            onSendHuman={handleSendHuman}
            onSendCustomer={handleSendCustomer}
            onToggleTakeover={handleToggleTakeover}
            onCloseCase={handleCloseCase}
          />
        </section>

        {/* Right column: Audit Timeline & Quick Action */}
        <section className="min-h-[420px] lg:min-h-0 flex flex-col">
          <TimelinePanel
            activeCase={activeCase}
            reminderBusy={reminderBusy}
            onTriggerReminder={handleTriggerReminder}
          />
        </section>
      </main>

      {/* Simulate New Failed Delivery Modal */}
      {showSimulateModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="sim-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4"
        >
          <div className="w-full max-w-md rounded-xl bg-white border border-slate-200 p-6 shadow-xl">
            <div className="flex items-center justify-between">
              <h2 id="sim-modal-title" className="text-base font-semibold text-slate-900">
                Simulate New Failed Delivery
              </h2>
              <button
                type="button"
                onClick={() => setShowSimulateModal(false)}
                aria-label="Close modal"
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="mt-1 text-xs text-slate-500">
              Creates a fresh NDR inside the Dellivery TMS sandbox and immediately sends the first
              proactive WhatsApp message.
            </p>

            <form onSubmit={handleSimulateSubmit} className="mt-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Failure Reason
                </label>
                <select
                  value={simForm.reason_code}
                  onChange={(e) => setSimForm((prev) => ({ ...prev, reason_code: e.target.value }))}
                  className="w-full h-10 px-3 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 focus:outline-none focus:border-[#128C7E]"
                >
                  {REASON_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Customer Language
                </label>
                <select
                  value={simForm.language}
                  onChange={(e) => setSimForm((prev) => ({ ...prev, language: e.target.value }))}
                  className="w-full h-10 px-3 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 focus:outline-none focus:border-[#128C7E]"
                >
                  {LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Customer Name
                </label>
                <input
                  type="text"
                  value={simForm.customer_name}
                  onChange={(e) =>
                    setSimForm((prev) => ({ ...prev, customer_name: e.target.value }))
                  }
                  placeholder="Aarav Sharma"
                  className="w-full h-10 px-3 rounded-lg border border-slate-300 text-sm text-slate-900 focus:outline-none focus:border-[#128C7E]"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setShowSimulateModal(false)}
                  className="h-9 px-4 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={simulating}
                  className="h-9 px-4 rounded-lg bg-[#075E54] hover:bg-[#064e46] text-xs font-semibold text-white disabled:opacity-50"
                >
                  {simulating ? 'Creating NDR…' : 'Create & Start Chat'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
