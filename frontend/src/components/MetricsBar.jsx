export default function MetricsBar({ metrics, loading }) {
  const cards = [
    {
      label: 'Total Contacted',
      value: metrics ? String(metrics.total_contacted) : '0',
      sub: metrics ? `${metrics.open_count} open · ${metrics.opted_out_count} opted out` : 'Loading…',
    },
    {
      label: 'Rescued Rate',
      value: metrics ? `${metrics.rescued_rate_pct.toFixed(1)}%` : '0.0%',
      sub: metrics ? `${metrics.rescued_count} rescued shipments` : 'Target > 70% re-attempt',
      accent: 'text-emerald-700',
    },
    {
      label: 'Resolved',
      value: metrics ? String(metrics.resolved_count) : '0',
      sub: metrics ? `${metrics.rto_count} RTO (${metrics.rto_rate_pct.toFixed(1)}%)` : 'Rescued + RTO',
    },
    {
      label: 'Avg Resolution Time',
      value: metrics ? `${metrics.avg_resolution_minutes.toFixed(1)} min` : '0.0 min',
      sub: 'Target < 120 min median',
    },
    {
      label: 'Estimated RTO Savings',
      value: metrics
        ? `₹${Number(metrics.estimated_savings_inr || 0).toLocaleString('en-IN')}`
        : '₹0',
      sub: metrics
        ? `₹175 / rescue · AI cost ₹${Number(metrics.total_ai_cost_inr || 0).toFixed(2)}`
        : '₹150–₹200 freight saved',
      accent: 'text-[#075E54]',
    },
  ];

  return (
    <section
      aria-label="Key recovery metrics"
      className="grid grid-cols-2 lg:grid-cols-5 border-b border-slate-200 bg-white divide-x divide-y lg:divide-y-0 divide-slate-200"
    >
      {cards.map((card) => (
        <div key={card.label} className="px-5 py-3.5 min-w-0">
          <div className="text-xs font-medium text-slate-500 truncate">{card.label}</div>
          {loading ? (
            <div className="mt-1.5 h-7 w-20 rounded bg-slate-100 animate-pulse" />
          ) : (
            <div
              className={`mt-1 text-2xl font-semibold tracking-tight font-mono tabular-nums ${
                card.accent || 'text-slate-900'
              }`}
            >
              {card.value}
            </div>
          )}
          <div className="mt-0.5 text-xs text-slate-500 tabular-nums truncate">{card.sub}</div>
        </div>
      ))}
    </section>
  );
}
