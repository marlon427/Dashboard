// SYNTHETIC_TEST_FIXTURE: datos artificiales para pruebas automatizadas, sin relación con registros personales.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const plannerSrc = readFileSync(new URL('../docs/js/planner.js', import.meta.url), 'utf8');
const {
  buildFinancialDiagnosis,
  computeEmergencyFundTargets,
  computeSavingsAllocation,
  simulateSavingsPlan,
  generateAiSummaryMarkdown,
  detectPotentialDuplicates,
  normalizeRule,
  parsePersonalGoalMeta,
  formatPersonalGoalNotes,
  parseGoalMetaFlags,
  formatFinancialGoalNotes
} = await import(`data:text/javascript;base64,${Buffer.from(plannerSrc, 'utf8').toString('base64')}`);

function buildSyntheticFixture() {
  const presupuestos = [
    { categoria: 'SYNTHETIC_CAT_BASIC_1', limite: 100, tipoDefault: 'Básico', color: '#10b981', activo: true },
    { categoria: 'SYNTHETIC_CAT_LUXURY_1', limite: 50, tipoDefault: 'Lujo', color: '#f59e0b', activo: true },
    { categoria: 'SYNTHETIC_CAT_ANT', limite: 20, tipoDefault: 'Lujo', color: '#ec4899', activo: true },
    { categoria: 'Suscripciones', limite: 15, tipoDefault: 'Lujo', color: '#8b5cf6', activo: true }
  ];

  const balances = [
    { mes: '2026-01', ingresosQ1: 250, ingresosQ2: 250, metaAhorro: 150, ahorroAcumulado: 200, liquidez: 250 },
    { mes: '2026-02', ingresosQ1: 250, ingresosQ2: 250, metaAhorro: 150, ahorroAcumulado: 300, liquidez: 350 },
    { mes: '2026-03', ingresosQ1: 250, ingresosQ2: 250, metaAhorro: 150, ahorroAcumulado: 400, liquidez: 450 }
  ];

  const gastos = [];
  const months = ['2026-01', '2026-02', '2026-03'];
  for (const m of months) {
    gastos.push({ id: `${m}-b1`, mes: m, fecha: `${m}-03`, quincena: 'Q1', comercio: 'SYNTHETIC_VENDOR_B1', monto: 80.1, categoria: 'SYNTHETIC_CAT_BASIC_1', tipo: 'Básico' });
    gastos.push({ id: `${m}-b2`, mes: m, fecha: `${m}-10`, quincena: 'Q1', comercio: 'SYNTHETIC_VENDOR_B2', monto: 19.9, categoria: 'SYNTHETIC_CAT_BASIC_1', tipo: 'Básico' });
    // Excedida en los 3 meses (80 > 50)
    gastos.push({ id: `${m}-l1`, mes: m, fecha: `${m}-14`, quincena: 'Q1', comercio: 'SYNTHETIC_VENDOR_L1', monto: 40, categoria: 'SYNTHETIC_CAT_LUXURY_1', tipo: 'Lujo' });
    gastos.push({ id: `${m}-l2`, mes: m, fecha: `${m}-21`, quincena: 'Q2', comercio: 'SYNTHETIC_VENDOR_L1', monto: 40, categoria: 'SYNTHETIC_CAT_LUXURY_1', tipo: 'Lujo' });
    // Gastos hormiga sintéticos: 4x $5 = $20/mes
    gastos.push({ id: `${m}-a1`, mes: m, fecha: `${m}-02`, quincena: 'Q1', comercio: 'SYNTHETIC_ANT_SHOP #1', monto: 5, categoria: 'SYNTHETIC_CAT_ANT', tipo: 'Lujo' });
    gastos.push({ id: `${m}-a2`, mes: m, fecha: `${m}-08`, quincena: 'Q1', comercio: 'SYNTHETIC_ANT_SHOP #2', monto: 5, categoria: 'SYNTHETIC_CAT_ANT', tipo: 'Lujo' });
    gastos.push({ id: `${m}-a3`, mes: m, fecha: `${m}-16`, quincena: 'Q2', comercio: 'SYNTHETIC_ANT_SHOP #3', monto: 5, categoria: 'SYNTHETIC_CAT_ANT', tipo: 'Lujo' });
    gastos.push({ id: `${m}-a4`, mes: m, fecha: `${m}-24`, quincena: 'Q2', comercio: 'SYNTHETIC_ANT_SHOP #4', monto: 5, categoria: 'SYNTHETIC_CAT_ANT', tipo: 'Lujo' });
    // Suscripción sintética
    gastos.push({ id: `${m}-s1`, mes: m, fecha: `${m}-18`, quincena: 'Q2', comercio: 'SYNTHETIC_SUB_SVC', monto: 10, categoria: 'Suscripciones', tipo: 'Lujo' });
  }

  // Devolución sintética en 2026-03 por -$30 en categoría Lujo (reduce promedio Lujo en $10/mes)
  gastos.push({ id: '2026-03-ref', mes: '2026-03', fecha: '2026-03-25', quincena: 'Q2', comercio: 'SYNTHETIC_VENDOR_L1', monto: -30, categoria: 'SYNTHETIC_CAT_LUXURY_1', tipo: 'Devolución' });

  const metas = [
    {
      id: 'syn-goal-1',
      nombre: 'SYNTHETIC_GOAL_1',
      categoria: 'Emergencia',
      montoObjetivo: 300,
      ahorroActual: 100,
      aporteMensual: 50,
      fechaObjetivo: '2026-10',
      prioridad: 'Alta',
      estado: 'Activa',
      notas: ''
    }
  ];

  return { gastos, presupuestos, balances, metas };
}

test('normalizeRule normaliza sumas inválidas o desbalanceadas', () => {
  assert.deepEqual(normalizeRule({ basico: 50, lujo: 20, ahorro: 30 }), { basico: 50, lujo: 20, ahorro: 30 });
  assert.deepEqual(normalizeRule({ basico: 0, lujo: 0, ahorro: 0 }), { basico: 50, lujo: 30, ahorro: 20 });
  const scaled = normalizeRule({ basico: 40, lujo: 20, ahorro: 20 });
  assert.equal(Math.round(scaled.basico + scaled.lujo + scaled.ahorro), 100);
});

test('buildFinancialDiagnosis calcula en centavos, descuenta devoluciones y detecta fugas', () => {
  const data = buildSyntheticFixture();
  const diag = buildFinancialDiagnosis(data, { monthsWindow: '3', rule: { basico: 50, lujo: 20, ahorro: 30 } });

  assert.equal(diag.monthCount, 3);
  assert.equal(diag.avgIncome, 500);
  // 80.1 + 19.9 = 100.0 exacto en centavos
  assert.equal(diag.avgBasico, 100);
  // Lujo bruto 110/mes * 3 = 330 - 30 devolución = 300 / 3 = 100/mes
  assert.equal(diag.avgLujo, 100);
  assert.equal(diag.avgSpent, 200);
  assert.equal(diag.totalRefunds, 30);
  assert.equal(diag.estimatedMonthlySavings, 300);

  assert.equal(diag.antSummary.topMerchants[0].merchant, 'SYNTHETIC ANT SHOP');
  assert.equal(diag.antSummary.topMerchants[0].avgMonthly, 20);
  assert.ok(diag.recurringExpenses.some((x) => x.merchant === 'SYNTHETIC SUB SVC'));

  const ef = computeEmergencyFundTargets({ avgBasico: 100, currentLiquidity: 450 });
  assert.equal(ef.months3, 300);
  assert.equal(ef.months6, 600);
  assert.equal(ef.coveredMonths, 4.5);
});

test('buildFinancialDiagnosis excluye por defecto el mes en curso incompleto para no distorsionar promedios', () => {
  const data = buildSyntheticFixture();
  // Agregar mes en curso parcial (día 2 del mes con un gasto mínimo)
  data.gastos.push({
    id: '2026-04-partial',
    mes: '2026-04',
    fecha: '2026-04-02',
    quincena: 'Q1',
    comercio: 'SYNTHETIC_VENDOR_B1',
    monto: 10,
    categoria: 'SYNTHETIC_CAT_BASIC_1',
    tipo: 'Básico'
  });
  data.balances.push({
    mes: '2026-04',
    ingresosQ1: 250,
    ingresosQ2: 250,
    metaAhorro: 150,
    ahorroAcumulado: 0,
    liquidez: 0
  });

  const diagClosed = buildFinancialDiagnosis(data, {
    monthsWindow: '3',
    referenceDate: new Date(2026, 3, 2)
  });
  assert.equal(diagClosed.excludedCurrentMonth, true);
  assert.deepEqual(diagClosed.months, ['2026-03', '2026-02', '2026-01']);
  assert.equal(diagClosed.avgSpent, 200);
  // Conserva último ahorro acumulado registrado (>0) cuando el mes actual aún está en 0
  assert.equal(diagClosed.currentAccumulatedSavings, 400);
  assert.equal(diagClosed.savingsReferenceMonth, '2026-03');

  const diagIncluded = buildFinancialDiagnosis(data, {
    monthsWindow: '3',
    includeCurrentMonth: true,
    referenceDate: new Date(2026, 3, 2)
  });
  assert.equal(diagIncluded.excludedCurrentMonth, false);
  assert.deepEqual(diagIncluded.months, ['2026-04', '2026-03', '2026-02']);
});

test('buildFinancialDiagnosis tolera entradas vacías o corruptas sin NaN', () => {
  const diag = buildFinancialDiagnosis({
    gastos: [
      { id: 'bad1', mes: 'invalid', fecha: 'bad', monto: NaN, comercio: '' },
      { id: 'ok1', mes: '2026-04', fecha: '2026-04-01', quincena: 'Q1', monto: Infinity, comercio: 'X', tipo: 'Básico' }
    ],
    presupuestos: [],
    balances: []
  });
  assert.equal(Number.isFinite(diag.avgSpent), true);
  assert.equal(Number.isFinite(diag.actualPct.ahorro), true);
});

test('detectPotentialDuplicates detecta cargos duplicados en ±1 día e ignora devoluciones y verificados', () => {
  const res = detectPotentialDuplicates([
    { id: 't1', fecha: '2026-03-10', comercio: 'N1CO*SYNTHETIC_POS #12', monto: 25.5, tipo: 'Básico' },
    { id: 't2', fecha: '2026-03-11', comercio: 'SYNTHETIC_POS #99', monto: 25.5, tipo: 'Básico' },
    { id: 't3', fecha: '2026-03-11', comercio: 'SYNTHETIC_POS', monto: -25.5, tipo: 'Devolución' },
    { id: 't4', fecha: '2026-03-20', comercio: 'SYNTHETIC_POS', monto: 25.5, tipo: 'Básico' }
  ]);
  assert.equal(res.duplicateIds.has('t1'), true);
  assert.equal(res.duplicateIds.has('t2'), true);
  assert.equal(res.duplicateIds.has('t3'), false);
  assert.equal(res.duplicateIds.has('t4'), false);
  assert.equal(res.pairs.length, 1);

  const afterVerify = detectPotentialDuplicates([
    { id: 't1', fecha: '2026-03-10', comercio: 'N1CO*SYNTHETIC_POS #12', monto: 25.5, tipo: 'Básico', notas: '[Verificado]' },
    { id: 't2', fecha: '2026-03-11', comercio: 'SYNTHETIC_POS #99', monto: 25.5, tipo: 'Básico', notas: '[Revisar: posible duplicado] [Verificado]' }
  ]);
  assert.equal(afterVerify.duplicateIds.size, 0);
  assert.equal(afterVerify.pairs.length, 0);
});

test('simulateSavingsPlan y modo anonimizado de generateAiSummaryMarkdown', () => {
  const data = buildSyntheticFixture();
  const diag = buildFinancialDiagnosis(data, { monthsWindow: '3', rule: { basico: 50, lujo: 20, ahorro: 30 } });
  const sim = simulateSavingsPlan(diag, { SYNTHETIC_CAT_LUXURY_1: 50 }, data.metas, new Date(2026, 3, 1));

  assert.equal(sim.totalMonthlyCut, 35);
  const g1 = sim.goalsProjection[0];
  assert.equal(g1.monthsCurrent, 4);
  assert.equal(g1.monthsWithPlan, 3);
  assert.equal(g1.monthsSaved, 1);

  const anon = generateAiSummaryMarkdown(diag, sim, data.metas, { anonymized: true });
  assert.ok(!anon.includes('$'));
  assert.ok(!anon.includes('SYNTHETIC ANT SHOP'));
  assert.ok(!anon.includes('SYNTHETIC SUB SVC'));
  assert.ok(!anon.includes('SYNTHETIC_GOAL_1'));
  assert.ok(anon.includes('Meta 1'));
});

test('categoryStats expone topMerchants y fugas, y metas personales no alteran metas financieras', () => {
  const data = buildSyntheticFixture();
  const personalGoal = {
    id: 'syn-personal-1',
    nombre: 'SYNTHETIC_PERSONAL_GOAL',
    categoria: 'Hábito',
    montoObjetivo: 12,
    ahorroActual: 3,
    aporteMensual: 0,
    fechaObjetivo: '2026-12',
    prioridad: 'Alta',
    estado: 'En progreso',
    notas: formatPersonalGoalNotes('Leer 1 capítulo diario', 'libros')
  };
  const parsed = parsePersonalGoalMeta(personalGoal);
  assert.equal(parsed.isPersonal, true);
  assert.equal(parsed.unit, 'libros');
  assert.equal(parsed.cleanNotes, 'Leer 1 capítulo diario');

  const diag = buildFinancialDiagnosis(data, { monthsWindow: '3', rule: { basico: 50, lujo: 20, ahorro: 30 } });
  const luxCat = diag.categoryStats.find((c) => c.categoria === 'SYNTHETIC_CAT_LUXURY_1');
  assert.ok(luxCat);
  assert.equal(luxCat.excessMonthly, 20);
  assert.equal(luxCat.topMerchants[0].merchant, 'SYNTHETIC VENDOR L1');

  const sim = simulateSavingsPlan(diag, { SYNTHETIC_CAT_LUXURY_1: 50 }, [...data.metas, personalGoal], new Date(2026, 3, 1));
  const finGoal = sim.goalsProjection.find((g) => g.id === 'syn-goal-1');
  const pGoal = sim.goalsProjection.find((g) => g.id === 'syn-personal-1');
  assert.equal(finGoal.monthsWithPlan, 3);
  assert.equal(pGoal.isPersonal, true);
  assert.equal(pGoal.progressPct, 25);
  assert.equal(pGoal.unit, 'libros');

  // Filtro de mes específico (2026-03 incluye la devolución de -$30 en Lujo)
  const diagSingle = buildFinancialDiagnosis(data, { targetMonth: '2026-03', rule: { basico: 50, lujo: 20, ahorro: 30 } });
  assert.equal(diagSingle.monthCount, 1);
  assert.deepEqual(diagSingle.months, ['2026-03']);
  assert.equal(diagSingle.avgBasico, 100);
  assert.equal(diagSingle.avgLujo, 80);
});

test('computeSavingsAllocation reparte ahorro acumulado en sobres e ignora emergencia, externas y ejecutadas', () => {
  const emergencyFund = { monthlyBasic: 100, months3: 300, months6: 600 };
  const metas = [
    {
      id: 'g-car',
      nombre: 'SYNTHETIC_PURCHASE_GOAL',
      categoria: 'Compra grande',
      montoObjetivo: 250,
      ahorroActual: 60,
      aporteMensual: 50,
      estado: 'Completada', // estado desincronizado con 24% -> aún debe contar como activa
      notas: ''
    },
    {
      id: 'g-emerg',
      nombre: 'SYNTHETIC_EMERGENCY_GOAL',
      categoria: 'Emergencia',
      montoObjetivo: 300,
      ahorroActual: 200,
      estado: 'Activa',
      notas: ''
    },
    {
      id: 'g-ext',
      nombre: 'SYNTHETIC_EXTERNAL_GOAL',
      categoria: 'Viaje',
      montoObjetivo: 150,
      ahorroActual: 50,
      estado: 'Activa',
      notas: formatFinancialGoalNotes('Cuenta aparte', { external: true })
    },
    {
      id: 'g-done',
      nombre: 'SYNTHETIC_EXECUTED_GOAL',
      categoria: 'Compra grande',
      montoObjetivo: 120,
      ahorroActual: 120,
      estado: 'Completada',
      notas: formatFinancialGoalNotes('Pagado', { executed: true })
    },
    {
      id: 'g-pers',
      nombre: 'SYNTHETIC_PERSONAL_GOAL',
      categoria: 'Hábito',
      montoObjetivo: 100,
      ahorroActual: 40,
      estado: 'En progreso',
      notas: formatPersonalGoalNotes('', '%')
    }
  ];

  const alloc = computeSavingsAllocation({
    currentAccumulatedSavings: 400,
    currentLiquidity: 0,
    emergencyFund,
    metas
  });

  assert.equal(alloc.totalSavings, 400);
  assert.equal(alloc.allocatedToday, 60);
  assert.equal(alloc.unallocatedSavings, 340);
  assert.equal(alloc.overAllocated, 0);
  assert.equal(alloc.committedTarget, 250);
  assert.equal(alloc.remainingToCommit, 190);
  assert.equal(alloc.afterGoalsSavings, 150);
  assert.equal(alloc.neededToKeepEmergency3M, 150);
  assert.equal(alloc.freeCoveredMonths, 3.4);
  assert.equal(alloc.afterGoalsCoveredMonths, 1.5);
  assert.equal(alloc.buckets.length, 2);

  const extFlags = parseGoalMetaFlags(metas[2]);
  assert.equal(extFlags.isExternal, true);
  assert.equal(extFlags.deductsFromSavings, false);
  assert.equal(extFlags.cleanNotes, 'Cuenta aparte');

  const doneFlags = parseGoalMetaFlags(metas[3]);
  assert.equal(doneFlags.isExecuted, true);

  // Sobre-asignación: no produce negativos en unallocatedSavings
  const over = computeSavingsAllocation({
    currentAccumulatedSavings: 50,
    emergencyFund,
    metas: [metas[0]]
  });
  assert.equal(over.unallocatedSavings, 0);
  assert.equal(over.overAllocated, 10);

  // Resumen para IA incluye sobres/fugas/comercios en modo completo, excluye metas personales y respeta anonimizado
  const data = buildSyntheticFixture();
  const diag = buildFinancialDiagnosis(data, { monthsWindow: '3', rule: { basico: 50, lujo: 20, ahorro: 30 } });
  const sim = simulateSavingsPlan(diag, {}, metas, new Date(2026, 3, 1));
  const fullMd = generateAiSummaryMarkdown(diag, sim, metas, {
    anonymized: false,
    currentContext: { totalMonthlyBudget: 185, currentMonthLabel: '2026-04', currentMonthIncome: 520, currentMonthSavingsGoal: 150 }
  });
  assert.ok(fullMd.includes('Ahorro acumulado total'));
  assert.ok(fullMd.includes('Compromiso futuro en metas de compra'));
  assert.ok(fullMd.includes('SYNTHETIC VENDOR L1'));
  assert.ok(fullMd.includes('SYNTHETIC_PURCHASE_GOAL'));
  assert.ok(!fullMd.includes('SYNTHETIC_PERSONAL_GOAL'));

  const anonMd = generateAiSummaryMarkdown(diag, sim, metas, { anonymized: true });
  assert.ok(!anonMd.includes('$'));
  assert.ok(!anonMd.includes('SYNTHETIC VENDOR L1'));
  assert.ok(!anonMd.includes('SYNTHETIC_PURCHASE_GOAL'));
  assert.ok(!anonMd.includes('SYNTHETIC_PERSONAL_GOAL'));
});
