let homeEvolutionChartInstance = null;
let categoryChartInstance = null;
let monthlyLineChartInstance = null;
let monthlyBarChartInstance = null;

function money(n) {
  const val = Number(n || 0);
  const sign = val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function signedAmount(g) {
  const amt = Number(g?.monto || 0);
  const tipo = String(g?.tipo || '').toLowerCase();
  if (tipo === 'devolución' || tipo === 'devolucion' || amt < 0) return -Math.abs(amt);
  return Math.abs(amt);
}

export function shortMonthLabel(ym) {
  const [y, m] = String(ym || '').split('-').map(Number);
  if (!y || !m) return ym;
  const label = new Date(y, m - 1, 1).toLocaleDateString('es', { month: 'short', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function buildMonthlyDataset(gastosTodos, range = 'ALL') {
  const byMonth = new Map();

  for (const g of gastosTodos || []) {
    if (!g.mes || !/^\d{4}-\d{2}$/.test(g.mes)) continue;
    const entry = byMonth.get(g.mes) || {
      mes: g.mes,
      total: 0,
      basico: 0,
      lujo: 0,
      ahorro: 0,
      byCategory: new Map()
    };
    const amount = signedAmount(g);
    if (g.tipo === 'Ahorro') {
      entry.ahorro += Math.abs(amount);
      byMonth.set(g.mes, entry);
      continue;
    }

    entry.total += amount;
    if (g.tipo === 'Lujo') entry.lujo += amount;
    else if (g.tipo !== 'Devolución' && g.tipo !== 'Devolucion') entry.basico += amount;

    const cat = g.categoria || 'Por categorizar';
    entry.byCategory.set(cat, (entry.byCategory.get(cat) || 0) + amount);
    byMonth.set(g.mes, entry);
  }

  const rawMonths = [...byMonth.keys()].sort();
  if (rawMonths.length === 0) return [];

  const [startY, startM] = rawMonths[0].split('-').map(Number);
  const [endY, endM] = rawMonths[rawMonths.length - 1].split('-').map(Number);
  const continuous = [];
  let y = startY;
  let m = startM;
  while (y < endY || (y === endY && m <= endM)) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    const item = byMonth.get(ym) || { mes: ym, total: 0, basico: 0, lujo: 0, ahorro: 0, byCategory: new Map() };
    item.total = Math.max(0, Number(item.total.toFixed(2)));
    item.basico = Math.max(0, Number(item.basico.toFixed(2)));
    item.lujo = Math.max(0, Number(item.lujo.toFixed(2)));
    continuous.push(item);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }

  const limit = range === 'ALL' ? continuous.length : Number(range) || continuous.length;
  return continuous.slice(-limit);
}

export function renderHomeCharts({
  mode = 'evolution',
  month,
  selectedMonths,
  gastosTodos,
  gastosMes,
  gastosFiltrados,
  presupuestos,
  totalBudget,
  singleMonthBudget,
  onSelectMonth
}) {
  if (typeof window.Chart === 'undefined') return;

  if (mode === 'pace') {
    renderPaceIntoHomeChart(month, selectedMonths, gastosMes, totalBudget);
  } else {
    const series = buildMonthlyDataset(gastosTodos, '6');
    renderMonthlyEvolutionIntoHomeChart(series, singleMonthBudget, onSelectMonth);
  }
  renderCategoryChart(gastosFiltrados, presupuestos);
}

export function renderComparisonCharts({ series, presupuestos, totalBudget, lineMode = 'tipo', onSelectMonth }) {
  if (typeof window.Chart === 'undefined') return;
  renderMonthlyLineChart({ series, presupuestos, lineMode, onSelectMonth });
  renderMonthlyBudgetBarChart({ series, totalBudget, onSelectMonth });
}

export function resizeActiveCharts() {
  for (const chart of [
    homeEvolutionChartInstance,
    categoryChartInstance,
    monthlyLineChartInstance,
    monthlyBarChartInstance
  ]) {
    if (chart && chart.canvas && chart.canvas.isConnected) {
      try {
        chart.resize();
        chart.update('none');
      } catch {
        // Ignorar si el canvas aún no está visible en el viewport
      }
    }
  }
}

function renderMonthlyEvolutionIntoHomeChart(series, monthlyBudget, onSelectMonth) {
  const canvas = document.getElementById('homeEvolutionChart');
  if (!canvas) return;

  const labels = series.map((s) => shortMonthLabel(s.mes));
  const datasets = [
    {
      label: 'Gasto mensual',
      data: series.map((s) => s.total),
      borderColor: '#1b5e3c',
      backgroundColor: 'rgba(27, 94, 60, 0.12)',
      borderWidth: 2.5,
      fill: true,
      tension: 0.25,
      pointRadius: 5,
      pointHoverRadius: 7
    }
  ];

  if (monthlyBudget > 0) {
    datasets.push({
      label: 'Presupuesto mensual',
      data: series.map(() => Number(monthlyBudget.toFixed(2))),
      borderColor: '#94a3b8',
      borderDash: [6, 5],
      fill: false,
      pointRadius: 0
    });
  }

  if (homeEvolutionChartInstance) homeEvolutionChartInstance.destroy();
  homeEvolutionChartInstance = new window.Chart(canvas, {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 220 },
      interaction: { mode: 'index', intersect: false },
      onClick: (evt, elements) => {
        if (!onSelectMonth || !elements.length) return;
        const item = series[elements[0].index];
        if (item?.mes) onSelectMonth(item.mes);
      },
      plugins: {
        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${money(ctx.parsed.y)}` } }
      },
      scales: {
        y: { beginAtZero: true, ticks: { callback: (v) => `$${v}` } }
      }
    }
  });
}

function renderPaceIntoHomeChart(month, selectedMonths, gastosMes, totalBudget) {
  const canvas = document.getElementById('homeEvolutionChart');
  if (!canvas) return;

  const isMultiMonth = Array.isArray(selectedMonths) && selectedMonths.length > 1;
  const labels = [];
  const cumulative = [];
  const ideal = [];

  if (isMultiMonth) {
    const orderedMonths = [...selectedMonths].sort();
    const monthlyBudget = totalBudget / orderedMonths.length;
    const spentByMonth = new Map();
    for (const g of gastosMes) {
      if (g.tipo === 'Ahorro') continue;
      spentByMonth.set(g.mes, (spentByMonth.get(g.mes) || 0) + signedAmount(g));
    }
    let running = 0;
    orderedMonths.forEach((ym, idx) => {
      labels.push(shortMonthLabel(ym));
      running = Math.max(0, running + (spentByMonth.get(ym) || 0));
      cumulative.push(Number(running.toFixed(2)));
      ideal.push(Number((monthlyBudget * (idx + 1)).toFixed(2)));
    });
  } else {
    const singleMonth = (selectedMonths && selectedMonths[0]) || month;
    const [y, m] = String(singleMonth || '').split('-').map(Number);
    const daysInMonth = y && m ? new Date(y, m, 0).getDate() : 30;
    const dailySpend = new Array(daysInMonth).fill(0);

    for (const g of gastosMes) {
      if (g.tipo === 'Ahorro') continue;
      const d = parseInt((g.fecha || '').slice(8, 10), 10);
      if (d >= 1 && d <= daysInMonth) {
        dailySpend[d - 1] += signedAmount(g);
      }
    }

    let running = 0;
    const today = new Date();
    const isCurrentMonth = today.getFullYear() === y && today.getMonth() + 1 === m;
    const lastActiveDay = isCurrentMonth ? today.getDate() : daysInMonth;
    const maxSpentDay = gastosMes.reduce((acc, g) => Math.max(acc, parseInt((g.fecha || '').slice(8, 10), 10) || 1), 0);
    const cutoffDay = Math.max(lastActiveDay, maxSpentDay);

    for (let d = 1; d <= daysInMonth; d++) {
      labels.push(String(d));
      running = Math.max(0, running + dailySpend[d - 1]);
      cumulative.push(d <= cutoffDay ? Number(running.toFixed(2)) : null);
      ideal.push(Number(((totalBudget / daysInMonth) * d).toFixed(2)));
    }
  }

  if (homeEvolutionChartInstance) homeEvolutionChartInstance.destroy();
  homeEvolutionChartInstance = new window.Chart(canvas, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Gasto acumulado',
          data: cumulative,
          borderColor: '#1b5e3c',
          backgroundColor: 'rgba(27, 94, 60, 0.12)',
          fill: true,
          tension: 0.25,
          pointRadius: isMultiMonth ? 5 : 2
        },
        {
          label: 'Trayectoria ideal',
          data: ideal,
          borderColor: '#94a3b8',
          borderDash: [6, 5],
          fill: false,
          pointRadius: 0
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 220 },
      interaction: { mode: 'index', intersect: false },
      plugins: {
        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${money(ctx.parsed.y)}` } }
      },
      scales: {
        y: { beginAtZero: true, ticks: { callback: (v) => `$${v}` } }
      }
    }
  });
}

function renderCategoryChart(gastosFiltrados, presupuestos) {
  const canvas = document.getElementById('categoryChart');
  if (!canvas) return;

  const totals = new Map();
  for (const g of gastosFiltrados) {
    if (g.tipo === 'Ahorro') continue;
    totals.set(g.categoria, (totals.get(g.categoria) || 0) + signedAmount(g));
  }

  const colorMap = new Map((presupuestos || []).map((p) => [p.categoria, p.color || '#10b981']));
  const sorted = [...totals.entries()]
    .map(([cat, val]) => [cat, Math.max(0, val)])
    .filter(([, val]) => val > 0)
    .sort((a, b) => b[1] - a[1]);

  if (categoryChartInstance) categoryChartInstance.destroy();
  categoryChartInstance = new window.Chart(canvas, {
    type: 'bar',
    data: {
      labels: sorted.map(([cat]) => cat),
      datasets: [
        {
          label: 'Gastado (USD)',
          data: sorted.map(([, val]) => Number(val.toFixed(2))),
          backgroundColor: sorted.map(([cat]) => colorMap.get(cat) || '#64748b'),
          borderRadius: 6
        }
      ]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 220 },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (ctx) => money(ctx.parsed.x) } }
      },
      scales: {
        x: { beginAtZero: true, ticks: { callback: (v) => `$${v}` } }
      }
    }
  });
}

function renderMonthlyLineChart({ series, presupuestos, lineMode, onSelectMonth }) {
  const canvas = document.getElementById('monthlyLineChart');
  if (!canvas) return;

  const labels = series.map((s) => shortMonthLabel(s.mes));
  let datasets = [];

  if (lineMode === 'categorias') {
    const catTotals = new Map();
    for (const s of series) {
      for (const [cat, val] of s.byCategory.entries()) {
        catTotals.set(cat, (catTotals.get(cat) || 0) + Math.max(0, val));
      }
    }
    const topCats = [...catTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([cat]) => cat);

    const fallbackColors = ['#3898ec', '#dc2626', '#f59e0b', '#10b981', '#8b5cf6'];
    const colorMap = new Map((presupuestos || []).map((p) => [p.categoria, p.color]));

    datasets = topCats.map((cat, idx) => {
      const color = colorMap.get(cat) || fallbackColors[idx % fallbackColors.length];
      return {
        label: cat,
        data: series.map((s) => Math.max(0, Number((s.byCategory.get(cat) || 0).toFixed(2)))),
        borderColor: color,
        backgroundColor: color,
        borderWidth: 2.5,
        fill: false,
        tension: 0.15,
        pointRadius: 5,
        pointHoverRadius: 7
      };
    });
  } else {
    datasets = [
      { label: 'Total gastado', data: series.map((s) => s.total), borderColor: '#2563eb', backgroundColor: '#2563eb', borderWidth: 2.5, fill: false, tension: 0.15, pointRadius: 5 },
      { label: 'Básico', data: series.map((s) => s.basico), borderColor: '#16a34a', backgroundColor: '#16a34a', borderWidth: 2.2, fill: false, tension: 0.15, pointRadius: 4 },
      { label: 'Lujo', data: series.map((s) => s.lujo), borderColor: '#dc2626', backgroundColor: '#dc2626', borderWidth: 2.2, fill: false, tension: 0.15, pointRadius: 4 }
    ];
  }

  if (monthlyLineChartInstance) monthlyLineChartInstance.destroy();
  monthlyLineChartInstance = new window.Chart(canvas, {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 220 },
      interaction: { mode: 'index', intersect: false },
      onClick: (evt, elements) => {
        if (!onSelectMonth || !elements.length) return;
        const item = series[elements[0].index];
        if (item?.mes) onSelectMonth(item.mes);
      },
      plugins: {
        legend: { position: 'top' },
        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${money(ctx.parsed.y)}` } }
      },
      scales: {
        y: { beginAtZero: true, ticks: { callback: (v) => `$${v}` } }
      }
    }
  });
}

function renderMonthlyBudgetBarChart({ series, totalBudget, onSelectMonth }) {
  const canvas = document.getElementById('monthlyBudgetBarChart');
  if (!canvas) return;

  const labels = series.map((s) => shortMonthLabel(s.mes));
  const budgetVal = Number((totalBudget || 0).toFixed(2));
  const spentValues = series.map((s) => s.total);
  const budgetValues = series.map(() => budgetVal);
  const spentBarColors = spentValues.map((val) => (budgetVal > 0 && val > budgetVal ? '#dc2626' : '#ea7731'));

  if (monthlyBarChartInstance) monthlyBarChartInstance.destroy();
  monthlyBarChartInstance = new window.Chart(canvas, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Presupuesto', data: budgetValues, backgroundColor: '#3b72c4', borderRadius: 4 },
        { label: 'Gasto real', data: spentValues, backgroundColor: spentBarColors, borderRadius: 4 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 220 },
      interaction: { mode: 'index', intersect: false },
      onClick: (evt, elements) => {
        if (!onSelectMonth || !elements.length) return;
        const item = series[elements[0].index];
        if (item?.mes) onSelectMonth(item.mes);
      },
      plugins: {
        legend: { position: 'top' },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.dataset.label}: ${money(ctx.parsed.y)}`,
            afterBody: (items) => {
              const idx = items[0]?.dataIndex;
              if (idx === undefined || budgetVal <= 0) return '';
              const diff = spentValues[idx] - budgetVal;
              return diff > 0
                ? `Excedido por +${money(diff)} (${Math.round((spentValues[idx] / budgetVal) * 100)}%)`
                : `Disponible: ${money(Math.abs(diff))}`;
            }
          }
        }
      },
      scales: {
        x: { grid: { display: false } },
        y: { beginAtZero: true, ticks: { callback: (v) => `$${v}` } }
      }
    }
  });
}
