// Módulo puro de diagnóstico financiero, simulador de ahorro, duplicados y resumen para IA.

export const RULE_PRESETS = [
  { id: 'clasica', label: '50 / 30 / 20', basico: 50, lujo: 30, ahorro: 20 },
  { id: 'ahorro_fuerte', label: '50 / 20 / 30', basico: 50, lujo: 20, ahorro: 30 },
  { id: 'acelerado', label: '45 / 15 / 40', basico: 45, lujo: 15, ahorro: 40 },
  { id: 'agresivo', label: '40 / 10 / 50', basico: 40, lujo: 10, ahorro: 50 }
];

export const DEFAULT_RULE = { basico: 50, lujo: 30, ahorro: 20 };

export function normalizeRule(rule = DEFAULT_RULE) {
  const b = clampPct(rule?.basico);
  const l = clampPct(rule?.lujo);
  const a = clampPct(rule?.ahorro);
  const total = b + l + a;
  if (total <= 0) return { ...DEFAULT_RULE };
  if (Math.abs(total - 100) < 0.01) {
    return { basico: round1(b), lujo: round1(l), ahorro: round1(a) };
  }
  const basico = round1((b / total) * 100);
  const lujo = round1((l / total) * 100);
  const ahorro = round1(Math.max(0, 100 - basico - lujo));
  return { basico, lujo, ahorro };
}

export function normalizeMerchantKey(comercio) {
  return String(comercio || '')
    .toUpperCase()
    .replace(/^[A-Z0-9]{2,10}\*\s*/i, '')
    .replace(/#\s*\d+/g, '')
    .replace(/\b\d{3,}\b/g, '')
    .replace(/[^A-Z0-9ÁÉÍÓÚÑ\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32)
    .trim();
}

export function isRefundTransaction(gasto) {
  if (!gasto) return false;
  const tipo = String(gasto.tipo || '').toLowerCase();
  return tipo === 'devolución' || tipo === 'devolucion' || Number(gasto.monto) < 0;
}

export function signedSpendAmount(gasto) {
  const amt = safeNum(gasto?.monto);
  if (amt === 0) return 0;
  return isRefundTransaction(gasto) ? -Math.abs(amt) : Math.abs(amt);
}

export function isVerifiedNotDuplicate(gasto) {
  return /\[Verificado\]/i.test(String(gasto?.notas || ''));
}

const PERSONAL_GOAL_CATEGORIES = new Set([
  'salud / fitness',
  'estudio / carrera',
  'hábito',
  'habito',
  'proyecto',
  'organización',
  'organizacion'
]);

export function parsePersonalGoalMeta(meta) {
  const rawNotes = String(meta?.notas || '');
  const tagMatch = rawNotes.match(/^\s*\[Personal(?:\|([^\]]*))?\]\s*/i);
  const catLower = String(meta?.categoria || '').trim().toLowerCase();
  const isPersonal = Boolean(tagMatch) || PERSONAL_GOAL_CATEGORIES.has(catLower);
  const unit = tagMatch?.[1]?.trim() || '%';
  const cleanNotes = tagMatch ? rawNotes.slice(tagMatch[0].length).trim() : rawNotes.trim();
  return { isPersonal, unit, cleanNotes };
}

export function formatPersonalGoalNotes(cleanNotes, unit = '%') {
  const clean = String(cleanNotes || '').trim();
  const u = String(unit || '%').replace(/[\[\]|]/g, '').trim() || '%';
  const tag = u === '%' ? '[Personal]' : `[Personal|${u}]`;
  return clean ? `${tag} ${clean}` : tag;
}

export function parseGoalMetaFlags(meta) {
  const p = parsePersonalGoalMeta(meta);
  const catLower = String(meta?.categoria || '').trim().toLowerCase();
  const isEmergency = !p.isPersonal && catLower.includes('emergencia');
  let notes = p.cleanNotes;
  const isExternal = /\[Externo\]/i.test(notes);
  const isExecuted = /\[Ejecutada\]/i.test(notes);
  notes = notes.replace(/\[Externo\]/gi, '').replace(/\[Ejecutada\]/gi, '').replace(/\s+/g, ' ').trim();
  const deductsFromSavings = !p.isPersonal && !isEmergency && !isExternal;
  return {
    isPersonal: p.isPersonal,
    unit: p.unit,
    isEmergency,
    isExternal,
    isExecuted,
    deductsFromSavings,
    cleanNotes: notes
  };
}

export function formatFinancialGoalNotes(cleanNotes, { external = false, executed = false } = {}) {
  const base = String(cleanNotes || '')
    .replace(/\[Externo\]/gi, '')
    .replace(/\[Ejecutada\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const tags = [];
  if (external) tags.push('[Externo]');
  if (executed) tags.push('[Ejecutada]');
  return [...tags, base].filter(Boolean).join(' ');
}

/**
 * Detecta posibles transacciones duplicadas (mismo comercio normalizado, mismo monto y fecha dentro de ±1 día).
 */
export function detectPotentialDuplicates(gastos = []) {
  const duplicateIds = new Set();
  const pairs = [];
  const valid = (Array.isArray(gastos) ? gastos : []).filter(
    (g) =>
      g &&
      g.id &&
      !isRefundTransaction(g) &&
      !isVerifiedNotDuplicate(g) &&
      safeNum(g.monto) > 0 &&
      parseIsoDayMs(g.fecha) !== null
  );

  const byKey = new Map();
  for (const g of valid) {
    const merchant = normalizeMerchantKey(g.comercio);
    if (!merchant) continue;
    const cents = toCents(g.monto);
    const key = `${merchant}|${cents}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(g);
  }

  const ONE_DAY_MS = 86400000;
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => parseIsoDayMs(a.fecha) - parseIsoDayMs(b.fecha));
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1];
      const curr = group[i];
      const diff = Math.abs(parseIsoDayMs(curr.fecha) - parseIsoDayMs(prev.fecha));
      if (diff <= ONE_DAY_MS) {
        duplicateIds.add(prev.id);
        duplicateIds.add(curr.id);
        pairs.push({ firstId: prev.id, secondId: curr.id, merchant: normalizeMerchantKey(curr.comercio), monto: round2(curr.monto) });
      }
    }
  }

  // Incluir también filas marcadas explícitamente por Apps Script en Notas (si no fueron verificadas)
  for (const g of Array.isArray(gastos) ? gastos : []) {
    if (g?.id && !isVerifiedNotDuplicate(g) && /duplicado/i.test(String(g.notas || ''))) {
      duplicateIds.add(g.id);
    }
  }

  return { duplicateIds, pairs };
}

export function buildFinancialDiagnosis(
  { gastos = [], presupuestos = [], balances = [] } = {},
  { monthsWindow = '3', rule = DEFAULT_RULE, antMaxAmount = 15, includeCurrentMonth = false, referenceDate = new Date(), targetMonth = '' } = {}
) {
  const normRule = normalizeRule(rule);
  const safeGastos = Array.isArray(gastos) ? gastos : [];
  const safePresupuestos = Array.isArray(presupuestos) ? presupuestos : [];
  const safeBalances = Array.isArray(balances) ? balances : [];
  const threshold = Math.max(1, safeNum(antMaxAmount) || 15);

  const refDate = referenceDate instanceof Date && !Number.isNaN(referenceDate.getTime()) ? referenceDate : new Date();
  const currentYm = `${refDate.getFullYear()}-${String(refDate.getMonth() + 1).padStart(2, '0')}`;

  const allMonths = [...new Set(safeGastos.map((g) => g?.mes).filter((m) => /^\d{4}-\d{2}$/.test(String(m || ''))))]
    .sort()
    .reverse();

  const specificMonth = /^\d{4}-\d{2}$/.test(String(targetMonth || '')) ? String(targetMonth) : '';
  const closedMonths = allMonths.filter((m) => m < currentYm);
  const excludedCurrentMonth = !specificMonth && !includeCurrentMonth && allMonths.includes(currentYm) && closedMonths.length > 0;
  const candidateMonths = excludedCurrentMonth ? closedMonths : allMonths;

  let selectedMonths = candidateMonths;
  if (specificMonth) {
    selectedMonths = [specificMonth];
  } else if (monthsWindow !== 'ALL') {
    const n = Math.max(1, parseInt(monthsWindow, 10) || 3);
    selectedMonths = candidateMonths.slice(0, n);
  }
  const selectedSet = new Set(selectedMonths);
  const monthCount = Math.max(1, selectedMonths.length);

  const windowGastos = safeGastos.filter((g) => g && selectedSet.has(g.mes) && safeNum(g.monto) !== 0);
  const savingsEntries = windowGastos.filter((g) => g.tipo === 'Ahorro' && safeNum(g.monto) > 0);
  const spendGastos = windowGastos.filter((g) => g.tipo !== 'Ahorro');
  const positiveSpendGastos = spendGastos.filter((g) => !isRefundTransaction(g) && safeNum(g.monto) > 0);

  // Ingresos mensuales promedio
  const windowBalances = safeBalances.filter((b) => b && selectedSet.has(b.mes));
  const balancesWithIncome = windowBalances.filter((b) => safeNum(b.ingresosQ1) + safeNum(b.ingresosQ2) > 0);
  let avgIncomeCents = 0;
  let incomeSource = 'none';

  if (balancesWithIncome.length > 0) {
    const sumIncCents = balancesWithIncome.reduce(
      (acc, b) => acc + toCents(b.ingresosQ1) + toCents(b.ingresosQ2),
      0
    );
    avgIncomeCents = Math.round(sumIncCents / balancesWithIncome.length);
    incomeSource = 'window';
  } else {
    const latestWithIncome = [...safeBalances]
      .filter((b) => b && safeNum(b.ingresosQ1) + safeNum(b.ingresosQ2) > 0)
      .sort((a, b) => String(b.mes).localeCompare(String(a.mes)))[0];
    if (latestWithIncome) {
      avgIncomeCents = toCents(latestWithIncome.ingresosQ1) + toCents(latestWithIncome.ingresosQ2);
      incomeSource = 'latest_fallback';
    }
  }

  const avgIncome = fromCents(avgIncomeCents);
  const sortedBalances = [...safeBalances].filter(Boolean).sort((a, b) => String(b.mes).localeCompare(String(a.mes)));
  const latestBalance = sortedBalances[0] || null;
  const latestSavingsBalance = sortedBalances.find((b) => safeNum(b.ahorroAcumulado) > 0) || latestBalance;
  const latestLiquidityBalance = sortedBalances.find((b) => safeNum(b.liquidez) > 0) || latestBalance;
  const currentLiquidity = round2(Math.max(0, safeNum(latestLiquidityBalance?.liquidez)));
  const currentAccumulatedSavings = round2(Math.max(0, safeNum(latestSavingsBalance?.ahorroAcumulado)));
  const savingsReferenceMonth = latestSavingsBalance?.mes || '';
  const incomeMonthsCount = balancesWithIncome.length;

  const budgetMap = new Map(safePresupuestos.filter((p) => p?.categoria).map((p) => [p.categoria, p]));

  // Totales netos en centavos (las devoluciones descuentan del tipo de su categoría o de Básico)
  let totalBasicoCents = 0;
  let totalLujoCents = 0;
  let totalRefundsCents = 0;

  for (const g of spendGastos) {
    const signedCents = toCents(signedSpendAmount(g));
    if (isRefundTransaction(g)) {
      totalRefundsCents += Math.abs(signedCents);
      const catDefault = budgetMap.get(g.categoria)?.tipoDefault;
      if (catDefault === 'Lujo') totalLujoCents += signedCents;
      else totalBasicoCents += signedCents;
    } else if (g.tipo === 'Lujo') {
      totalLujoCents += signedCents;
    } else {
      totalBasicoCents += signedCents;
    }
  }

  totalBasicoCents = Math.max(0, totalBasicoCents);
  totalLujoCents = Math.max(0, totalLujoCents);
  const totalSpentCents = totalBasicoCents + totalLujoCents;
  const totalAhorroEntriesCents = sumCents(savingsEntries, (g) => Math.abs(safeNum(g.monto)));

  const avgBasico = fromCents(Math.round(totalBasicoCents / monthCount));
  const avgLujo = fromCents(Math.round(totalLujoCents / monthCount));
  const avgSpent = fromCents(Math.round(totalSpentCents / monthCount));
  const avgAhorroEntries = fromCents(Math.round(totalAhorroEntriesCents / monthCount));
  const estimatedMonthlySavings = avgIncome > 0 ? round2(avgIncome - avgSpent) : avgAhorroEntries;

  const denom = avgIncome > 0 ? avgIncome : Math.max(1, avgSpent);
  const actualPct = {
    basico: round1((avgBasico / denom) * 100),
    lujo: round1((avgLujo / denom) * 100),
    ahorro: avgIncome > 0 ? round1((estimatedMonthlySavings / avgIncome) * 100) : round1((avgAhorroEntries / denom) * 100)
  };

  const targetAmounts = {
    basico: avgIncome > 0 ? round2((avgIncome * normRule.basico) / 100) : 0,
    lujo: avgIncome > 0 ? round2((avgIncome * normRule.lujo) / 100) : 0,
    ahorro: avgIncome > 0 ? round2((avgIncome * normRule.ahorro) / 100) : 0
  };

  const deltas = {
    basico: avgIncome > 0 ? round2(avgBasico - targetAmounts.basico) : 0,
    lujo: avgIncome > 0 ? round2(avgLujo - targetAmounts.lujo) : 0,
    ahorro: avgIncome > 0 ? round2(estimatedMonthlySavings - targetAmounts.ahorro) : 0
  };

  const catNames = new Set([
    ...safePresupuestos.filter((p) => p?.activo && p.categoria).map((p) => p.categoria),
    ...spendGastos.map((g) => g.categoria || 'Por categorizar')
  ]);

  const categoryStats = [];
  for (const cat of catNames) {
    const pres = budgetMap.get(cat);
    const items = spendGastos.filter((g) => (g.categoria || 'Por categorizar') === cat);
    const totalWindowCents = Math.max(0, sumCents(items, (g) => signedSpendAmount(g)));
    const limite = Math.max(0, safeNum(pres?.limite));
    if (totalWindowCents === 0 && limite === 0) continue;

    const avgMonthly = fromCents(Math.round(totalWindowCents / monthCount));
    const tipoDefault = pres?.tipoDefault || items.find((i) => !isRefundTransaction(i))?.tipo || 'Básico';
    const color = pres?.color || '#64748b';

    let monthsExceeded = 0;
    let totalExcessCents = 0;
    if (limite > 0) {
      const limiteCents = toCents(limite);
      for (const m of selectedMonths) {
        const mSpentCents = Math.max(0, sumCents(items.filter((g) => g.mes === m), (g) => signedSpendAmount(g)));
        if (mSpentCents > limiteCents) {
          monthsExceeded += 1;
          totalExcessCents += mSpentCents - limiteCents;
        }
      }
    }

    const catMerchantCents = new Map();
    for (const g of items) {
      if (isRefundTransaction(g) || safeNum(g.monto) <= 0) continue;
      const mk = normalizeMerchantKey(g.comercio);
      if (!mk) continue;
      catMerchantCents.set(mk, (catMerchantCents.get(mk) || 0) + toCents(g.monto));
    }
    const topMerchants = [...catMerchantCents.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([merchant, cents]) => ({
        merchant,
        avgMonthly: fromCents(Math.round(cents / monthCount))
      }));

    const excessMonthly = limite > 0 ? round2(Math.max(0, avgMonthly - limite)) : 0;

    categoryStats.push({
      categoria: cat,
      tipoDefault,
      color,
      limite: round2(limite),
      avgMonthly,
      totalWindow: fromCents(totalWindowCents),
      txCount: items.length,
      monthsExceeded,
      avgExcess: monthsExceeded > 0 ? fromCents(Math.round(totalExcessCents / monthsExceeded)) : 0,
      excessMonthly,
      annualSpend: round2(avgMonthly * 12),
      annualExcess: round2(excessMonthly * 12),
      topMerchants,
      pctOfTotal: avgSpent > 0 ? round1((avgMonthly / avgSpent) * 100) : 0,
      pctOfIncome: avgIncome > 0 ? round1((avgMonthly / avgIncome) * 100) : 0
    });
  }
  categoryStats.sort((a, b) => b.avgMonthly - a.avgMonthly);

  const chronicOverBudget = categoryStats
    .filter((c) => c.limite > 0 && c.monthsExceeded >= Math.min(2, monthCount))
    .sort((a, b) => b.avgExcess - a.avgExcess);

  // Gastos hormiga (compras pequeñas repetitivas <= threshold)
  const smallItems = positiveSpendGastos.filter((g) => safeNum(g.monto) <= threshold);
  const smallLujoItems = smallItems.filter((g) => g.tipo === 'Lujo');
  const merchantGroups = new Map();

  for (const g of smallItems) {
    const key = normalizeMerchantKey(g.comercio);
    if (!key) continue;
    if (!merchantGroups.has(key)) {
      merchantGroups.set(key, { merchant: key, items: [], categoria: g.categoria || 'Por categorizar', tipo: g.tipo });
    }
    merchantGroups.get(key).items.push(g);
  }

  const antExpenses = [];
  for (const grp of merchantGroups.values()) {
    const avgTxPerMonth = grp.items.length / monthCount;
    if (grp.items.length >= 3 && avgTxPerMonth >= 2) {
      const totalCents = sumCents(grp.items, (x) => x.monto);
      const avgMonthly = fromCents(Math.round(totalCents / monthCount));
      antExpenses.push({
        merchant: grp.merchant,
        categoria: grp.categoria,
        tipo: grp.tipo,
        txCount: grp.items.length,
        avgTxPerMonth: round1(avgTxPerMonth),
        avgTicket: fromCents(Math.round(totalCents / grp.items.length)),
        avgMonthly,
        annualImpact: round2(avgMonthly * 12)
      });
    }
  }
  antExpenses.sort((a, b) => b.avgMonthly - a.avgMonthly);

  const smallLujoMonthly = fromCents(Math.round(sumCents(smallLujoItems, (g) => g.monto) / monthCount));
  const antSummary = {
    threshold,
    smallTxCount: smallItems.length,
    smallLujoMonthly,
    smallLujoAnnual: round2(smallLujoMonthly * 12),
    topMerchants: antExpenses.slice(0, 8)
  };

  // Suscripciones y cargos recurrentes
  const allMerchantMap = new Map();
  for (const g of positiveSpendGastos) {
    const key = normalizeMerchantKey(g.comercio);
    if (!key) continue;
    if (!allMerchantMap.has(key)) {
      allMerchantMap.set(key, { merchant: key, categoria: g.categoria || 'Por categorizar', tipo: g.tipo, byMonth: new Map(), amounts: [] });
    }
    const entry = allMerchantMap.get(key);
    const amt = safeNum(g.monto);
    entry.amounts.push(amt);
    entry.byMonth.set(g.mes, (entry.byMonth.get(g.mes) || 0) + toCents(amt));
  }

  const recurringExpenses = [];
  const minMonthsRecurring = monthCount >= 2 ? 2 : 1;
  for (const entry of allMerchantMap.values()) {
    const monthsSeen = entry.byMonth.size;
    const isSubCat = entry.categoria.toLowerCase().includes('suscrip');
    if (monthsSeen < minMonthsRecurring && !isSubCat) continue;

    const txPerSeenMonth = entry.amounts.length / Math.max(1, monthsSeen);
    if (!isSubCat && txPerSeenMonth > 2.2) continue;

    const avgAmt = entry.amounts.reduce((a, b) => a + b, 0) / entry.amounts.length;
    const variance = entry.amounts.reduce((a, b) => a + (b - avgAmt) ** 2, 0) / entry.amounts.length;
    const cv = avgAmt > 0 ? Math.sqrt(variance) / avgAmt : 1;

    if (isSubCat || (monthsSeen >= 2 && cv <= 0.25)) {
      const totalRecCents = [...entry.byMonth.values()].reduce((a, b) => a + b, 0);
      const avgMonthly = fromCents(Math.round(totalRecCents / monthCount));
      recurringExpenses.push({
        merchant: entry.merchant,
        categoria: entry.categoria,
        tipo: entry.tipo,
        monthsSeen,
        avgCharge: round2(avgAmt),
        avgMonthly,
        annualImpact: round2(avgMonthly * 12)
      });
    }
  }
  recurringExpenses.sort((a, b) => b.avgMonthly - a.avgMonthly);

  // Patrón Q1/Q2 y fin de semana (Vie-Dom)
  const q1Cents = sumCents(positiveSpendGastos.filter((g) => g.quincena === 'Q1'), (g) => g.monto);
  const q2Cents = sumCents(positiveSpendGastos.filter((g) => g.quincena === 'Q2'), (g) => g.monto);
  const qTotalCents = q1Cents + q2Cents;

  let weekendCents = 0;
  let weekdayCents = 0;
  let weekendLujoCents = 0;
  let totalLujoDatedCents = 0;

  for (const g of positiveSpendGastos) {
    const dow = getDayOfWeek(g.fecha);
    if (dow === null) continue;
    const c = toCents(g.monto);
    const isWeekend = dow === 0 || dow === 5 || dow === 6;
    if (isWeekend) {
      weekendCents += c;
      if (g.tipo === 'Lujo') weekendLujoCents += c;
    } else {
      weekdayCents += c;
    }
    if (g.tipo === 'Lujo') totalLujoDatedCents += c;
  }

  const timingPattern = {
    q1Avg: fromCents(Math.round(q1Cents / monthCount)),
    q2Avg: fromCents(Math.round(q2Cents / monthCount)),
    q1Pct: qTotalCents > 0 ? round1((q1Cents / qTotalCents) * 100) : 0,
    q2Pct: qTotalCents > 0 ? round1((q2Cents / qTotalCents) * 100) : 0,
    weekendAvg: fromCents(Math.round(weekendCents / monthCount)),
    weekdayAvg: fromCents(Math.round(weekdayCents / monthCount)),
    weekendPct: weekendCents + weekdayCents > 0 ? round1((weekendCents / (weekendCents + weekdayCents)) * 100) : 0,
    weekendLujoPct: totalLujoDatedCents > 0 ? round1((weekendLujoCents / totalLujoDatedCents) * 100) : 0
  };

  const emergencyFund = computeEmergencyFundTargets({ avgBasico, avgSpent, currentLiquidity, currentAccumulatedSavings });
  const insights = buildInsights({
    avgIncome,
    avgBasico,
    avgLujo,
    estimatedMonthlySavings,
    actualPct,
    rule: normRule,
    deltas,
    antSummary,
    chronicOverBudget,
    timingPattern,
    emergencyFund
  });

  return {
    months: selectedMonths,
    monthCount,
    currentYm,
    excludedCurrentMonth,
    incomeMonthsCount,
    savingsReferenceMonth,
    rule: normRule,
    avgIncome,
    incomeSource,
    currentLiquidity,
    currentAccumulatedSavings,
    avgBasico,
    avgLujo,
    avgSpent,
    totalRefunds: fromCents(totalRefundsCents),
    avgAhorroEntries,
    estimatedMonthlySavings,
    actualPct,
    targetAmounts,
    deltas,
    categoryStats,
    chronicOverBudget,
    antSummary,
    recurringExpenses: recurringExpenses.slice(0, 12),
    timingPattern,
    emergencyFund,
    insights
  };
}

export function computeEmergencyFundTargets({ avgBasico = 0, avgSpent = 0, currentLiquidity = 0, currentAccumulatedSavings = 0 } = {}) {
  const b = Math.max(0, safeNum(avgBasico));
  const s = Math.max(0, safeNum(avgSpent));
  const monthlyBasic = round2(b > 0 ? b : s);
  const months3 = round2(monthlyBasic * 3);
  const months6 = round2(monthlyBasic * 6);
  const currentCoverBase = round2(Math.max(0, safeNum(currentAccumulatedSavings), safeNum(currentLiquidity)));
  const coveredMonths = monthlyBasic > 0 ? round1(currentCoverBase / monthlyBasic) : 0;
  return { monthlyBasic, months3, months6, currentCoverBase, coveredMonths };
}

const BUCKET_COLORS = ['#2563eb', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#ea580c'];

export function computeSavingsAllocation({
  currentAccumulatedSavings = 0,
  currentLiquidity = 0,
  emergencyFund = null,
  metas = []
} = {}) {
  const safeMetas = Array.isArray(metas) ? metas : [];
  const totalSavingsCents = Math.max(0, toCents(currentAccumulatedSavings), toCents(currentLiquidity));
  const monthlyBasic = Math.max(0, safeNum(emergencyFund?.monthlyBasic));
  const emergency3MCents = toCents(emergencyFund?.months3 || monthlyBasic * 3);

  let allocatedTodayCents = 0;
  let committedTargetCents = 0;
  let remainingToCommitCents = 0;
  const goalBuckets = [];

  for (const meta of safeMetas) {
    if (!meta) continue;
    const flags = parseGoalMetaFlags(meta);
    if (!flags.deductsFromSavings || flags.isExecuted) continue;

    const objetivoCents = Math.max(0, toCents(meta.montoObjetivo));
    const actualCents = Math.max(0, toCents(meta.ahorroActual));
    const estadoLower = String(meta.estado || '').toLowerCase();
    // Si ya está marcada completada y llegó al objetivo (o no tiene saldo pendiente), no vuelve a comprometer dinero.
    if (estadoLower === 'completada' && (objetivoCents <= 0 || actualCents >= objetivoCents)) continue;

    allocatedTodayCents += actualCents;
    committedTargetCents += objetivoCents;
    remainingToCommitCents += Math.max(0, objetivoCents - actualCents);

    if (actualCents > 0) {
      goalBuckets.push({
        id: meta.id,
        label: String(meta.nombre || meta.categoria || 'Meta'),
        amount: fromCents(actualCents),
        amountCents: actualCents,
        target: fromCents(objetivoCents),
        color: BUCKET_COLORS[goalBuckets.length % BUCKET_COLORS.length],
        isFree: false
      });
    }
  }

  const unallocatedCents = Math.max(0, totalSavingsCents - allocatedTodayCents);
  const overAllocatedCents = Math.max(0, allocatedTodayCents - totalSavingsCents);
  const afterGoalsCents = totalSavingsCents - committedTargetCents;
  const neededToKeepEmergency3MCents = Math.max(0, emergency3MCents + committedTargetCents - totalSavingsCents);

  const totalSavings = fromCents(totalSavingsCents);
  const allocatedToday = fromCents(allocatedTodayCents);
  const unallocatedSavings = fromCents(unallocatedCents);
  const overAllocated = fromCents(overAllocatedCents);
  const committedTarget = fromCents(committedTargetCents);
  const remainingToCommit = fromCents(remainingToCommitCents);
  const afterGoalsSavings = fromCents(afterGoalsCents);
  const neededToKeepEmergency3M = fromCents(neededToKeepEmergency3MCents);

  const freeCoveredMonths = monthlyBasic > 0 ? round1(unallocatedSavings / monthlyBasic) : 0;
  const afterGoalsCoveredMonths = monthlyBasic > 0 ? round1(Math.max(0, afterGoalsSavings) / monthlyBasic) : 0;

  const barDenomCents = Math.max(totalSavingsCents, allocatedTodayCents, 1);
  const buckets = goalBuckets.map((b) => ({
    ...b,
    pct: round1((b.amountCents / barDenomCents) * 100)
  }));
  if (unallocatedCents > 0 || buckets.length === 0) {
    buckets.push({
      id: 'free-savings',
      label: 'Ahorro libre (Emergencia)',
      amount: unallocatedSavings,
      amountCents: unallocatedCents,
      target: fromCents(emergency3MCents),
      color: '#16a34a',
      isFree: true,
      pct: totalSavingsCents > 0 ? round1((unallocatedCents / barDenomCents) * 100) : 0
    });
  }

  return {
    totalSavings,
    allocatedToday,
    unallocatedSavings,
    overAllocated,
    committedTarget,
    remainingToCommit,
    afterGoalsSavings,
    neededToKeepEmergency3M,
    freeCoveredMonths,
    afterGoalsCoveredMonths,
    buckets
  };
}

export function simulateSavingsPlan(diagnosis, cutsByCategory = {}, metas = [], nowDate = new Date()) {
  const safeMetas = Array.isArray(metas) ? metas : [];
  const cutDetails = [];
  let totalMonthlyCutCents = 0;

  for (const cat of diagnosis?.categoryStats || []) {
    const rawPct = safeNum(cutsByCategory?.[cat.categoria]);
    const cutPct = Math.max(0, Math.min(80, rawPct));
    const savedCents = Math.round((toCents(cat.avgMonthly) * cutPct) / 100);
    const monthlySaved = fromCents(savedCents);
    const suggestedLimit = fromCents(Math.max(0, toCents(cat.avgMonthly) - savedCents));

    if (cutPct > 0 || cat.tipoDefault === 'Lujo' || cat.monthsExceeded > 0) {
      cutDetails.push({
        categoria: cat.categoria,
        tipoDefault: cat.tipoDefault,
        color: cat.color,
        currentLimit: cat.limite,
        avgMonthly: cat.avgMonthly,
        cutPct,
        monthlySaved,
        suggestedLimit
      });
    }
    totalMonthlyCutCents += savedCents;
  }

  const totalMonthlyCut = fromCents(totalMonthlyCutCents);
  const projectedSpent = fromCents(Math.max(0, toCents(diagnosis?.avgSpent) - totalMonthlyCutCents));
  const projectedMonthlySavings = fromCents(toCents(diagnosis?.estimatedMonthlySavings) + totalMonthlyCutCents);
  const projectedAnnualSavings = round2(projectedMonthlySavings * 12);
  const avgIncome = safeNum(diagnosis?.avgIncome);
  const projectedSavingsRatePct = avgIncome > 0 ? round1((projectedMonthlySavings / avgIncome) * 100) : 0;
  const gapToSavingsTarget = avgIncome > 0 ? round2(safeNum(diagnosis?.targetAmounts?.ahorro) - projectedMonthlySavings) : 0;

  const savingsAllocation = computeSavingsAllocation({
    currentAccumulatedSavings: diagnosis?.currentAccumulatedSavings,
    currentLiquidity: diagnosis?.currentLiquidity,
    emergencyFund: diagnosis?.emergencyFund,
    metas: safeMetas
  });

  const activeFinancialMetas = safeMetas.filter((m) => {
    const f = parseGoalMetaFlags(m);
    if (f.isPersonal || f.isExecuted) return false;
    const obj = Math.max(0, safeNum(m?.montoObjetivo));
    const act = Math.max(0, safeNum(m?.ahorroActual));
    if (obj > 0 && act >= obj) return false;
    if (obj <= 0 && String(m?.estado || '').toLowerCase() === 'completada') return false;
    return true;
  });
  const totalDeclaredAporte = activeFinancialMetas.reduce((acc, m) => acc + Math.max(0, safeNum(m?.aporteMensual)), 0);

  const goalsProjection = safeMetas.map((meta) => {
    const flags = parseGoalMetaFlags(meta);
    const objetivo = Math.max(0, safeNum(meta?.montoObjetivo));
    const actual = Math.max(0, safeNum(meta?.ahorroActual));
    const remaining = round2(Math.max(0, objetivo - actual));
    const progressPct = objetivo > 0 ? round1(Math.min(100, (actual / objetivo) * 100)) : 0;
    const estadoCompleted = String(meta?.estado || '').toLowerCase() === 'completada';
    const isCompleted = flags.isPersonal
      ? (objetivo > 0 && remaining <= 0) || estadoCompleted
      : flags.isExecuted || (objetivo > 0 ? remaining <= 0 : estadoCompleted);
    const hasStatusMismatch = !flags.isPersonal && estadoCompleted && !flags.isExecuted && objetivo > 0 && remaining > 0;

    if (flags.isPersonal) {
      return {
        ...meta,
        isPersonal: true,
        isEmergency: false,
        isExternal: false,
        isExecuted: false,
        deductsFromSavings: false,
        hasStatusMismatch: false,
        unit: flags.unit,
        cleanNotes: flags.cleanNotes,
        remaining,
        progressPct,
        isCompleted,
        baseAporte: 0,
        plannedAporte: 0,
        monthsCurrent: null,
        monthsWithPlan: null,
        etaCurrent: null,
        etaWithPlan: null,
        monthsSaved: 0,
        afterExecutionSavings: null
      };
    }

    const declaredAporte = Math.max(0, safeNum(meta?.aporteMensual));
    const baseAporte =
      declaredAporte > 0
        ? declaredAporte
        : Math.max(0, safeNum(diagnosis?.estimatedMonthlySavings)) / Math.max(1, activeFinancialMetas.length);

    const share = isCompleted
      ? 0
      : totalDeclaredAporte > 0 && declaredAporte > 0
        ? declaredAporte / totalDeclaredAporte
        : 1 / Math.max(1, activeFinancialMetas.length);

    const plannedAporte = round2(baseAporte + totalMonthlyCut * share);
    const monthsCurrent = isCompleted ? 0 : baseAporte > 0 && remaining > 0 ? Math.ceil(remaining / baseAporte) : null;
    const monthsWithPlan = isCompleted ? 0 : plannedAporte > 0 && remaining > 0 ? Math.ceil(remaining / plannedAporte) : null;
    const afterExecutionSavings =
      flags.deductsFromSavings && !flags.isExecuted ? round2(savingsAllocation.totalSavings - objetivo) : null;

    return {
      ...meta,
      isPersonal: false,
      isEmergency: flags.isEmergency,
      isExternal: flags.isExternal,
      isExecuted: flags.isExecuted,
      deductsFromSavings: flags.deductsFromSavings,
      hasStatusMismatch,
      unit: 'USD',
      cleanNotes: flags.cleanNotes,
      remaining,
      progressPct,
      isCompleted,
      baseAporte: round2(baseAporte),
      plannedAporte,
      monthsCurrent,
      monthsWithPlan,
      etaCurrent: monthsCurrent === null ? null : addMonthsYM(nowDate, monthsCurrent),
      etaWithPlan: monthsWithPlan === null ? null : addMonthsYM(nowDate, monthsWithPlan),
      monthsSaved: monthsCurrent !== null && monthsWithPlan !== null ? Math.max(0, monthsCurrent - monthsWithPlan) : 0,
      afterExecutionSavings
    };
  });

  return {
    totalMonthlyCut,
    totalAnnualCut: round2(totalMonthlyCut * 12),
    projectedSpent,
    projectedMonthlySavings,
    projectedAnnualSavings,
    projectedSavingsRatePct,
    gapToSavingsTarget,
    cutDetails,
    goalsProjection,
    savingsAllocation
  };
}

export function generateAiSummaryMarkdown(
  diagnosis,
  simulation,
  metas = [],
  { anonymized = false, currentContext = null } = {}
) {
  const r = diagnosis.rule;
  const lines = [];
  const alloc =
    simulation?.savingsAllocation ||
    computeSavingsAllocation({
      currentAccumulatedSavings: diagnosis?.currentAccumulatedSavings,
      currentLiquidity: diagnosis?.currentLiquidity,
      emergencyFund: diagnosis?.emergencyFund,
      metas
    });

  const orderedMonths = [...(diagnosis.months || [])].sort();
  const periodLabel =
    orderedMonths.length === 0
      ? `${diagnosis.monthCount} mes(es)`
      : orderedMonths.length === 1
        ? orderedMonths[0]
        : `${orderedMonths[0]} a ${orderedMonths[orderedMonths.length - 1]} (${diagnosis.monthCount} meses)`;
  const exclNote = diagnosis.excludedCurrentMonth ? `, excluyendo mes en curso ${diagnosis.currentYm}` : '';

  const totalBudgetFromStats = round2((diagnosis.categoryStats || []).reduce((acc, c) => acc + Math.max(0, safeNum(c.limite)), 0));
  const totalMonthlyBudget =
    safeNum(currentContext?.totalMonthlyBudget) > 0 ? round2(currentContext.totalMonthlyBudget) : totalBudgetFromStats;
  const currentMonthIncome = safeNum(currentContext?.currentMonthIncome);
  const currentMonthSavingsGoal = safeNum(currentContext?.currentMonthSavingsGoal);

  lines.push('# Solicitud de Presupuesto Proyectado y Plan de Ahorro');
  lines.push('');
  if (anonymized) {
    lines.push('> Modo Anonimizado: porcentajes relativos sin montos absolutos, comercios ni nombres de metas.');
    lines.push('');
  }

  lines.push(
    `Analiza el período **${periodLabel}**${exclNote} para diseñar un presupuesto proyectado enfocado en el ahorro (regla objetivo: **${r.basico}% Básico / ${r.lujo}% Lujo / ${r.ahorro}% Ahorro**).`
  );
  lines.push('');
  lines.push('## 1. Radiografía Actual vs Regla Objetivo');
  lines.push(`- **Básico:** ${diagnosis.actualPct.basico}% (objetivo ≤ ${r.basico}%)${anonymized ? '' : ` — ${fmtUsd(diagnosis.avgBasico)}/mes`}`);
  lines.push(`- **Lujo:** ${diagnosis.actualPct.lujo}% (objetivo ≤ ${r.lujo}%)${anonymized ? '' : ` — ${fmtUsd(diagnosis.avgLujo)}/mes`}`);
  lines.push(
    `- **Ahorro mensual actual:** ${diagnosis.actualPct.ahorro}% (objetivo ≥ ${r.ahorro}%)${anonymized ? '' : ` — ${fmtUsd(diagnosis.estimatedMonthlySavings)}/mes`}`
  );
  if (!anonymized) {
    lines.push(`- **Ingreso mensual promedio analizado:** ${fmtUsd(diagnosis.avgIncome)}/mes`);
    if (currentMonthIncome > 0 && Math.abs(currentMonthIncome - diagnosis.avgIncome) >= 1) {
      lines.push(`- **Ingreso mensual actual registrado (${currentContext?.currentMonthLabel || 'mes actual'}):** ${fmtUsd(currentMonthIncome)}/mes`);
    }
    if (totalMonthlyBudget > 0) {
      lines.push(`- **Presupuesto mensual configurado vs gasto real:** límite ${fmtUsd(totalMonthlyBudget)}/mes vs gasto promedio ${fmtUsd(diagnosis.avgSpent)}/mes`);
    } else {
      lines.push(`- **Gasto mensual promedio:** ${fmtUsd(diagnosis.avgSpent)}/mes`);
    }
    if (currentMonthSavingsGoal > 0) {
      lines.push(`- **Meta de ahorro mensual definida en Balance:** ${fmtUsd(currentMonthSavingsGoal)}/mes`);
    }
    lines.push(
      `- **Ahorro acumulado total:** ${fmtUsd(alloc.totalSavings)} (apartado hoy en metas: ${fmtUsd(alloc.allocatedToday)} · ahorro libre: ${fmtUsd(alloc.unallocatedSavings)})`
    );
    const freeMonths = alloc.allocatedToday > 0 ? alloc.freeCoveredMonths : diagnosis.emergencyFund.coveredMonths;
    lines.push(
      `- **Fondo de emergencia sugerido:** 3 meses = ${fmtUsd(diagnosis.emergencyFund.months3)} | 6 meses = ${fmtUsd(diagnosis.emergencyFund.months6)} (cobertura libre actual: ~${freeMonths}m)`
    );
    if (alloc.committedTarget > 0) {
      lines.push(
        `- **Compromiso futuro en metas de compra:** ${fmtUsd(alloc.committedTarget)} (faltan ${fmtUsd(alloc.remainingToCommit)} por apartar · si se pagaran hoy quedarían ${fmtUsd(alloc.afterGoalsSavings)} o ~${alloc.afterGoalsCoveredMonths}m de emergencia · extra necesario para no bajar de 3M: ${fmtUsd(alloc.neededToKeepEmergency3M)})`
      );
    }
  } else {
    const freeMonths = alloc.allocatedToday > 0 ? alloc.freeCoveredMonths : diagnosis.emergencyFund.coveredMonths;
    lines.push(`- **Cobertura libre actual de fondo de emergencia:** ~${freeMonths} meses de gastos básicos`);
    if (alloc.committedTarget > 0) {
      lines.push(`- **Respaldo estimado tras cumplir metas de compra actuales:** ~${alloc.afterGoalsCoveredMonths} meses de gastos básicos`);
    }
  }

  lines.push('');
  lines.push('## 2. Presupuesto y Gasto Real por Categoría');
  for (const c of diagnosis.categoryStats || []) {
    const pctLabel = diagnosis.avgIncome > 0 ? `${c.pctOfIncome}% del ingreso` : `${c.pctOfTotal}% del gasto`;
    const exc = c.monthsExceeded > 0 ? ` *(excedida ${c.monthsExceeded}/${diagnosis.monthCount} meses)*` : '';
    if (anonymized) {
      lines.push(`- **${c.categoria}** (${c.tipoDefault}): ${pctLabel} (${c.pctOfTotal}% del gasto)${exc}`);
    } else {
      const leakNote = c.excessMonthly > 0 ? ` · **fuga +${fmtUsd(c.excessMonthly)}/mes**` : '';
      const topNote =
        c.topMerchants && c.topMerchants.length > 0
          ? ` · principales: ${c.topMerchants.map((m) => `${m.merchant} (${fmtUsd(m.avgMonthly)}/m)`).join(', ')}`
          : '';
      lines.push(
        `- **${c.categoria}** (${c.tipoDefault}): ${fmtUsd(c.avgMonthly)}/mes (${pctLabel}, límite ${fmtUsd(c.limite)})${leakNote}${exc}${topNote}`
      );
    }
  }

  lines.push('');
  lines.push('## 3. Patrones y Fugas Detectadas');
  lines.push(`- **Quincenas:** Q1 = ${diagnosis.timingPattern.q1Pct}% · Q2 = ${diagnosis.timingPattern.q2Pct}%`);
  lines.push(
    `- **Fin de semana (Vie–Dom):** ${diagnosis.timingPattern.weekendPct}% del gasto total y ${diagnosis.timingPattern.weekendLujoPct}% del gasto en Lujo.`
  );
  if (anonymized) {
    const antPct = diagnosis.avgIncome > 0 ? round1((diagnosis.antSummary.smallLujoMonthly / diagnosis.avgIncome) * 100) : 0;
    lines.push(`- **Gastos hormiga:** ${diagnosis.antSummary.smallTxCount} compras pequeñas (~${antPct}% del ingreso).`);
    lines.push(`- **Cargos recurrentes detectados:** ${diagnosis.recurringExpenses.length}.`);
  } else {
    lines.push(
      `- **Gastos hormiga (≤ $${diagnosis.antSummary.threshold}):** ${fmtUsd(diagnosis.antSummary.smallLujoMonthly)}/mes (${fmtUsd(diagnosis.antSummary.smallLujoAnnual)}/año).`
    );
    if (diagnosis.antSummary.topMerchants.length > 0) {
      const topStr = diagnosis.antSummary.topMerchants
        .slice(0, 5)
        .map((a) => `${a.merchant} (${a.avgTxPerMonth}/mes, ${fmtUsd(a.avgMonthly)}/mes)`)
        .join('; ');
      lines.push(`  - Principales comercios: ${topStr}`);
    }
    if (diagnosis.recurringExpenses.length > 0) {
      const recStr = diagnosis.recurringExpenses
        .slice(0, 6)
        .map((x) => `${x.merchant} (${fmtUsd(x.avgMonthly)}/mes)`)
        .join('; ');
      lines.push(`- **Suscripciones / recurrentes:** ${recStr}`);
    }
  }

  if (simulation && simulation.totalMonthlyCut > 0) {
    lines.push('');
    lines.push('## 4. Simulación de Recortes');
    for (const d of simulation.cutDetails.filter((x) => x.cutPct > 0)) {
      if (anonymized) {
        lines.push(`- Recortar **${d.categoria}** en **-${d.cutPct}%**`);
      } else {
        lines.push(`- Recortar **${d.categoria}** en **-${d.cutPct}%** → ahorro ${fmtUsd(d.monthlySaved)}/mes (límite sugerido: ${fmtUsd(d.suggestedLimit)})`);
      }
    }
    if (anonymized) {
      lines.push(`- **Tasa de ahorro proyectada:** ${simulation.projectedSavingsRatePct}%`);
    } else {
      lines.push(
        `- **Ahorro proyectado:** ${fmtUsd(simulation.projectedMonthlySavings)}/mes (${simulation.projectedSavingsRatePct}% · ${fmtUsd(simulation.projectedAnnualSavings)}/año)`
      );
    }
  }

  const financialMetas = (Array.isArray(metas) ? metas : []).filter((m) => !parseGoalMetaFlags(m).isPersonal);
  if (financialMetas.length > 0) {
    lines.push('');
    lines.push('## 5. Metas Financieras');
    financialMetas.forEach((m, idx) => {
      const flags = parseGoalMetaFlags(m);
      const proj = simulation?.goalsProjection?.find((g) => g.id === m.id);
      const pct = proj ? `${proj.progressPct}%` : '0%';
      const sourceNote = flags.isExecuted
        ? 'ya ejecutada y descontada'
        : flags.deductsFromSavings
          ? 'sale del ahorro acumulado'
          : flags.isEmergency
            ? 'fondo de emergencia'
            : 'cuenta externa';
      if (anonymized) {
        const eta = proj?.monthsWithPlan != null ? `~${proj.monthsWithPlan} meses` : 'sin plazo';
        lines.push(`- **Meta ${idx + 1}** (${m.categoria || 'General'}, prioridad ${m.prioridad || 'Media'}, ${sourceNote}): avance ${pct}, estimado ${eta}`);
      } else {
        const eta = proj?.etaWithPlan ? `estimado ${proj.etaWithPlan} (${proj.monthsWithPlan}m)` : 'sin aporte mensual definido';
        const targetDateNote = m.fechaObjetivo ? `, fecha objetivo ${m.fechaObjetivo}` : '';
        const aporteNote = safeNum(m.aporteMensual) > 0 ? `, aporte ${fmtUsd(m.aporteMensual)}/mes` : '';
        lines.push(
          `- **${m.nombre}** (${m.categoria || 'General'}, prioridad ${m.prioridad || 'Media'}, ${sourceNote}${targetDateNote}): ${fmtUsd(m.ahorroActual)} / ${fmtUsd(m.montoObjetivo)} (${pct}${aporteNote}) · ${eta}`
        );
      }
    });
  }

  lines.push('');
  lines.push('## Solicitud');
  lines.push('1. Diseña un **presupuesto mensual proyectado por categoría** en tabla (`Categoría | Gasto actual | Límite actual | Límite sugerido | Ahorro mensual`) enfocado en maximizar el ahorro de forma realista.');
  lines.push('2. Propón cómo repartir el **ahorro mensual entre mis metas financieras** y el **fondo de emergencia (3M / 6M)** para cumplir mis metas sin quedarme debajo de 3 meses de respaldo.');
  lines.push('3. Define **reglas prácticas por quincena (Q1/Q2) y fin de semana** para reducir las categorías con fuga y los gastos hormiga.');

  return lines.join('\n');
}

function buildInsights(ctx) {
  const list = [];
  if (ctx.avgIncome <= 0) {
    list.push({
      severity: 'info',
      title: 'Falta registrar ingresos en Balance',
      detail: 'Registra tus ingresos quincenales (Q1 y Q2) para calcular tu tasa real de ahorro y tu regla objetivo.'
    });
  } else {
    if (ctx.deltas.ahorro < 0) {
      list.push({
        severity: 'warning',
        title: `Ahorro debajo de tu objetivo (${ctx.actualPct.ahorro}% vs ${ctx.rule.ahorro}%)`,
        detail: `Faltan ${fmtUsd(Math.abs(ctx.deltas.ahorro))}/mes para alcanzar el ${ctx.rule.ahorro}% (${fmtUsd(ctx.targetAmounts.ahorro)}/mes).`
      });
    } else {
      list.push({
        severity: 'ok',
        title: `Cumples tu objetivo de ahorro (${ctx.actualPct.ahorro}% ≥ ${ctx.rule.ahorro}%)`,
        detail: `Superas tu objetivo mensual por ${fmtUsd(ctx.deltas.ahorro)}/mes.`
      });
    }

    if (ctx.deltas.lujo > 0) {
      list.push({
        severity: 'danger',
        title: `Gasto en Lujo sobre el objetivo (${ctx.actualPct.lujo}% vs ${ctx.rule.lujo}%)`,
        detail: `Exceso promedio de ${fmtUsd(ctx.deltas.lujo)}/mes (${fmtUsd(ctx.deltas.lujo * 12)}/año).`
      });
    }
  }

  if (ctx.antSummary.smallLujoMonthly >= 25) {
    list.push({
      severity: 'warning',
      title: `Gastos hormiga detectados: ${fmtUsd(ctx.antSummary.smallLujoMonthly)}/mes`,
      detail: `Compras pequeñas de lujo (≤ $${ctx.antSummary.threshold}) equivalen a ${fmtUsd(ctx.antSummary.smallLujoAnnual)}/año.`
    });
  }

  if (ctx.chronicOverBudget.length > 0) {
    const names = ctx.chronicOverBudget
      .slice(0, 3)
      .map((c) => `${c.categoria} (+${fmtUsd(c.avgExcess)})`)
      .join(', ');
    list.push({
      severity: 'danger',
      title: `${ctx.chronicOverBudget.length} categoría(s) excedidas de forma recurrente`,
      detail: names
    });
  }

  if (ctx.timingPattern.weekendLujoPct >= 55) {
    list.push({
      severity: 'info',
      title: `El ${ctx.timingPattern.weekendLujoPct}% del gasto en Lujo ocurre en fin de semana`,
      detail: 'Un límite semanal para viernes–domingo ayuda a estabilizar el ahorro mensual.'
    });
  }

  if (ctx.emergencyFund.monthlyBasic > 0 && ctx.emergencyFund.coveredMonths < 3) {
    list.push({
      severity: 'info',
      title: `Fondo de emergencia: ${ctx.emergencyFund.coveredMonths} de 3 meses básicos`,
      detail: `Meta base sugerida: ${fmtUsd(ctx.emergencyFund.months3)} (3 meses de gastos básicos).`
    });
  }

  return list;
}

function getDayOfWeek(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d.getDay();
}

function parseIsoDayMs(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? t : null;
}

function addMonthsYM(baseDate, monthsToAdd) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth() + monthsToAdd, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function safeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function clampPct(v) {
  return Math.max(0, Math.min(100, safeNum(v)));
}

function toCents(n) {
  return Math.round(safeNum(n) * 100);
}

function fromCents(c) {
  return Math.round(safeNum(c)) / 100;
}

function sumCents(arr, fn) {
  let total = 0;
  for (const item of arr) {
    total += toCents(fn(item));
  }
  return total;
}

function round1(n) {
  return Math.round(safeNum(n) * 10) / 10;
}

function round2(n) {
  return Math.round(safeNum(n) * 100) / 100;
}

function fmtUsd(n) {
  const v = safeNum(n);
  const sign = v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
