import { loadConfig, saveConfig, SHEETS, suggestRulePattern } from './config.js?v=20270102-8';
import { GoogleSheetsClient } from './sheets-api.js?v=20270102-8';
import { renderHomeCharts, renderComparisonCharts, buildMonthlyDataset, shortMonthLabel, resizeActiveCharts } from './charts.js?v=20270102-8';
import {
  RULE_PRESETS,
  DEFAULT_RULE,
  normalizeRule,
  buildFinancialDiagnosis,
  simulateSavingsPlan,
  generateAiSummaryMarkdown,
  detectPotentialDuplicates,
  isRefundTransaction,
  signedSpendAmount,
  parsePersonalGoalMeta,
  formatPersonalGoalNotes,
  parseGoalMetaFlags,
  formatFinancialGoalNotes
} from './planner.js?v=20270102-8';

const PLANNER_PREFS_KEY = 'dashboard_planner_prefs_v1';
const RANGE_OPTIONS = new Set(['LAST_3', 'LAST_6', 'ALL_MONTHS']);

function loadPlannerPrefs() {
  try {
    const raw = localStorage.getItem(PLANNER_PREFS_KEY);
    if (!raw) return { monthsWindow: '3', rule: { ...DEFAULT_RULE } };
    const parsed = JSON.parse(raw);
    return {
      monthsWindow: parsed.monthsWindow || '3',
      rule: normalizeRule(parsed.rule || DEFAULT_RULE)
    };
  } catch {
    return { monthsWindow: '3', rule: { ...DEFAULT_RULE } };
  }
}

function savePlannerPrefs(prefs) {
  try {
    localStorage.setItem(PLANNER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignorar errores de cuota de almacenamiento
  }
}

const sheets = new GoogleSheetsClient();
const initialPlannerPrefs = loadPlannerPrefs();
let isAuthFlowInProgress = false;
let pendingDashboardReveal = false;
let lastAuthTransitionAt = 0;
let revealCleanupTimer = null;

const state = {
  authenticated: false,
  selectedMonth: '',
  selectedQuincena: 'ALL',
  homeChartMode: 'evolution',
  monthlyRange: 'ALL',
  monthlyLineMode: 'tipo',
  activeTab: 'inicio',
  activePlanSubtab: 'diagnostico',
  gastos: [],
  presupuestos: [],
  reglas: [],
  balances: [],
  metas: [],
  syncLogs: [],
  hasMetasSheet: false,
  hasSyncLogSheet: false,
  duplicateIds: new Set(),
  planner: {
    monthsWindow: initialPlannerPrefs.monthsWindow,
    rule: initialPlannerPrefs.rule,
    cuts: {}
  },
  filters: {
    quick: 'ALL',
    search: '',
    dateFrom: '',
    dateTo: '',
    categoria: 'ALL',
    card: 'ALL',
    tipo: 'ALL'
  }
};

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  refreshAuthGate();
});
window.addEventListener('load', () => {
  sheets.ensureTokenClient();
});

function dismissMobileKeyboard() {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) {
    active.blur();
  }
}

function setAuthGateLoading(loading, message = 'Conectando con Google...') {
  const statusEl = document.getElementById('authGateStatus');
  const textEl = document.getElementById('authGateStatusText');
  if (textEl && message) textEl.textContent = message;
  if (statusEl) statusEl.classList.toggle('hidden', !loading);

  for (const id of ['btnGateSignIn', 'btnGateEditConfig', 'btnGateConfigSubmit']) {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = loading;
  }
}

function flushDashboardPaint({ animate = false, resetScroll = false } = {}) {
  if (!state.authenticated) return;

  dismissMobileKeyboard();

  const authGate = document.getElementById('authGate');
  const appShell = document.getElementById('appShell');
  if (!authGate || !appShell) return;

  authGate.classList.add('hidden');
  appShell.classList.remove('hidden');

  if (resetScroll) {
    try {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    } catch {
      window.scrollTo(0, 0);
    }
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }

  // Fuerza reflow y repintado en navegadores móviles tras volver del popup OAuth o cerrar el teclado.
  appShell.classList.remove('app-shell-entering');
  void appShell.offsetHeight;

  requestAnimationFrame(() => {
    if (!state.authenticated) return;
    if (animate) {
      appShell.classList.add('app-shell-entering');
      clearTimeout(revealCleanupTimer);
      revealCleanupTimer = setTimeout(() => {
        appShell.classList.remove('app-shell-entering');
        resizeActiveCharts();
      }, 150);
    } else {
      appShell.style.transform = 'translateZ(0)';
      void appShell.offsetHeight;
      requestAnimationFrame(() => {
        appShell.style.transform = '';
        resizeActiveCharts();
      });
    }

    requestAnimationFrame(() => {
      resizeActiveCharts();
    });
  });
}

function handleViewportResume() {
  if (!state.authenticated || document.visibilityState === 'hidden') return;
  if (!pendingDashboardReveal && window.scrollY > 20) {
    lastAuthTransitionAt = 0;
    return;
  }
  const withinTransitionWindow = Date.now() - lastAuthTransitionAt < 4000;
  if (!pendingDashboardReveal && !withinTransitionWindow) return;

  const shouldAnimate = pendingDashboardReveal;
  pendingDashboardReveal = false;
  flushDashboardPaint({
    animate: shouldAnimate,
    resetScroll: shouldAnimate || window.scrollY < 40
  });
}

function refreshAuthGate() {
  const cfg = loadConfig();
  const hasCfg = Boolean(cfg.clientId && cfg.spreadsheetId);
  if (hasCfg) {
    sheets.configure(cfg);
    document.getElementById('gateClientId').value = cfg.clientId;
    document.getElementById('gateSheetId').value = cfg.spreadsheetId;
    document.getElementById('cfgClientId').value = cfg.clientId;
    document.getElementById('cfgSheetId').value = cfg.spreadsheetId;
  }

  if (state.authenticated) {
    dismissMobileKeyboard();
    setAuthGateLoading(false);
  }

  const authGate = document.getElementById('authGate');
  const appShell = document.getElementById('appShell');
  authGate.classList.toggle('hidden', state.authenticated);
  appShell.classList.toggle('hidden', !state.authenticated);

  if (state.authenticated) {
    void appShell.offsetHeight;
  } else {
    document.getElementById('authQuickActions').classList.toggle('hidden', !hasCfg);
    document.getElementById('gateConfigForm').classList.toggle('hidden', hasCfg);
  }
}

async function syncFromGoogleSheets() {
  setBusy(true);
  const wasAuthenticated = state.authenticated;
  if (!wasAuthenticated) {
    setAuthGateLoading(true, 'Cargando datos del dashboard...');
  }
  try {
    const data = await sheets.loadAll();
    state.authenticated = true;
    state.gastos = data.gastos;
    state.presupuestos = data.presupuestos;
    state.reglas = data.reglas;
    state.balances = data.balances;
    state.metas = data.metas || [];
    state.syncLogs = data.syncLogs || [];
    state.hasMetasSheet = Boolean(data.hasMetasSheet);
    state.hasSyncLogSheet = Boolean(data.hasSyncLogSheet);
    state.duplicateIds = detectPotentialDuplicates(state.gastos).duplicateIds;

    refreshAuthGate();
    ensureSelectedMonth();
    renderAll();

    if (!wasAuthenticated) {
      lastAuthTransitionAt = Date.now();
      if (document.visibilityState === 'hidden') {
        pendingDashboardReveal = true;
      } else {
        pendingDashboardReveal = false;
        flushDashboardPaint({ animate: true, resetScroll: true });
      }
      setTimeout(() => {
        if (state.authenticated && document.visibilityState !== 'hidden' && window.scrollY < 40) {
          flushDashboardPaint({ animate: false, resetScroll: true });
        }
      }, 220);
    }

    const timeStr = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    document.getElementById('syncTimestamp').textContent = `Actualizado ${timeStr}`;
    renderAutoSyncStatus();
    showToast('Datos sincronizados.');
  } catch (err) {
    showToast(`Error al sincronizar: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    if (!state.authenticated) setAuthGateLoading(false);
    setBusy(false);
  }
}

function handleSignOut() {
  sheets.signOut();
  state.authenticated = false;
  pendingDashboardReveal = false;
  lastAuthTransitionAt = 0;
  clearTimeout(revealCleanupTimer);
  setAuthGateLoading(false);
  state.gastos = [];
  state.presupuestos = [];
  state.reglas = [];
  state.balances = [];
  state.metas = [];
  state.syncLogs = [];
  state.duplicateIds = new Set();
  state.planner.cuts = {};
  refreshAuthGate();
  showToast('Sesión cerrada.');
}

function bindEvents() {
  document.getElementById('btnGateSignIn').addEventListener('click', () => connectAndSync(''));
  document.getElementById('btnGateEditConfig').addEventListener('click', () => {
    document.getElementById('authQuickActions').classList.add('hidden');
    document.getElementById('gateConfigForm').classList.remove('hidden');
  });
  document.getElementById('gateConfigForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const saved = saveConfig({
      clientId: document.getElementById('gateClientId').value,
      spreadsheetId: document.getElementById('gateSheetId').value
    });
    sheets.configure(saved);
    await connectAndSync('');
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => switchPlanSubtab(btn.dataset.subtab));
  });

  document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.settingsTab));
  });

  document.getElementById('btnGoBudgets').addEventListener('click', () => {
    switchPlanSubtab('diagnostico', { skipRender: true });
    switchTab('planificacion');
    document.getElementById('budgetsCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  document.getElementById('btnGoTransactions').addEventListener('click', () => switchTab('movimientos'));

  document.getElementById('monthSelect').addEventListener('change', (e) => {
    state.selectedMonth = e.target.value;
    renderAll();
  });
  document.getElementById('quincenaSelect').addEventListener('change', (e) => {
    state.selectedQuincena = e.target.value;
    renderAll();
  });
  document.getElementById('homeChartMode').addEventListener('change', (e) => {
    state.homeChartMode = e.target.value;
    renderHomeSection();
  });
  document.getElementById('monthlyRangeSelect').addEventListener('change', (e) => {
    state.monthlyRange = e.target.value;
    renderHistorySubtab();
  });
  document.getElementById('monthlyLineMode').addEventListener('change', (e) => {
    state.monthlyLineMode = e.target.value;
    renderHistorySubtab();
  });

  document.getElementById('btnSync').addEventListener('click', syncFromGoogleSheets);
  document.getElementById('btnSignOut').addEventListener('click', handleSignOut);
  document.getElementById('btnOpenBalance').addEventListener('click', () => openBalanceModal());
  document.getElementById('btnRegisterIncome').addEventListener('click', () => openBalanceModal(true));

  document.getElementById('btnOpenSettings').addEventListener('click', () => {
    const cfg = loadConfig();
    document.getElementById('cfgClientId').value = cfg.clientId;
    document.getElementById('cfgSheetId').value = cfg.spreadsheetId;
    renderRulesTable();
    renderSyncLogList();
    document.getElementById('settingsModal').showModal();
  });

  document.getElementById('connectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const saved = saveConfig({
      clientId: document.getElementById('cfgClientId').value,
      spreadsheetId: document.getElementById('cfgSheetId').value
    });
    sheets.configure(saved);
    document.getElementById('settingsModal').close();
    await connectAndSync('select_account');
  });

  // Filtros de Movimientos
  document.getElementById('txQuickChips').querySelectorAll('[data-quick-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filters.quick = btn.dataset.quickFilter;
      updateQuickChipState();
      renderTransactions();
    });
  });

  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.filters.search = e.target.value.trim().toLowerCase();
    renderTransactions();
  });
  document.getElementById('filterDateFrom').addEventListener('change', (e) => {
    state.filters.dateFrom = e.target.value;
    renderTransactions();
  });
  document.getElementById('filterDateTo').addEventListener('change', (e) => {
    state.filters.dateTo = e.target.value;
    renderTransactions();
  });
  document.getElementById('filterCategory').addEventListener('change', (e) => {
    state.filters.categoria = e.target.value;
    renderTransactions();
  });
  document.getElementById('filterCard').addEventListener('change', (e) => {
    state.filters.card = e.target.value;
    renderTransactions();
  });
  document.getElementById('filterTipo').addEventListener('change', (e) => {
    state.filters.tipo = e.target.value;
    renderTransactions();
  });
  document.getElementById('btnClearTxFilters').addEventListener('click', () => {
    state.filters = { quick: 'ALL', search: '', dateFrom: '', dateTo: '', categoria: 'ALL', card: 'ALL', tipo: 'ALL' };
    document.getElementById('searchInput').value = '';
    document.getElementById('filterDateFrom').value = '';
    document.getElementById('filterDateTo').value = '';
    document.getElementById('filterCategory').value = 'ALL';
    document.getElementById('filterCard').value = 'ALL';
    document.getElementById('filterTipo').value = 'ALL';
    updateQuickChipState();
    renderTransactions();
  });

  // Modales CRUD
  document.getElementById('btnAddExpense').addEventListener('click', () => openExpenseModal(null));
  document.getElementById('btnAddExpenseInline').addEventListener('click', () => openExpenseModal(null));
  document.getElementById('expCreateRule').addEventListener('change', (e) => {
    document.getElementById('rulePatternWrap').classList.toggle('hidden', !e.target.checked);
  });
  document.getElementById('expCategoria').addEventListener('change', (e) => {
    if (document.getElementById('expTipo').value === 'Devolución') return;
    const pres = state.presupuestos.find((p) => p.categoria === e.target.value);
    if (pres?.tipoDefault) document.getElementById('expTipo').value = pres.tipoDefault;
  });
  document.getElementById('expenseForm').addEventListener('submit', handleSaveExpense);
  document.getElementById('btnDeleteExpense').addEventListener('click', handleDeleteExpense);

  document.getElementById('btnAddCategory').addEventListener('click', () => {
    document.getElementById('categoryForm').reset();
    document.getElementById('categoryModal').showModal();
  });
  document.getElementById('categoryForm').addEventListener('submit', handleAddCategory);

  document.getElementById('btnAddRule').addEventListener('click', () => {
    populateCategorySelect(document.getElementById('ruleCategory'), false);
    document.getElementById('ruleForm').reset();
    document.getElementById('ruleModal').showModal();
  });
  document.getElementById('ruleForm').addEventListener('submit', handleAddRule);
  document.getElementById('btnApplyRules').addEventListener('click', handleApplyRulesToPending);

  document.getElementById('balanceForm').addEventListener('submit', handleSaveBalance);

  // Planificación
  const planWindowEl = document.getElementById('planWindowSelect');
  planWindowEl.value = state.planner.monthsWindow;
  planWindowEl.addEventListener('change', (e) => {
    state.planner.monthsWindow = e.target.value;
    savePlannerPrefs({ monthsWindow: state.planner.monthsWindow, rule: state.planner.rule });
    renderPlanSection();
  });

  document.getElementById('planRuleForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const nextRule = normalizeRule({
      basico: parseFloat(document.getElementById('ruleBasicoInput').value),
      lujo: parseFloat(document.getElementById('ruleLujoInput').value),
      ahorro: parseFloat(document.getElementById('ruleAhorroInput').value)
    });
    state.planner.rule = nextRule;
    savePlannerPrefs({ monthsWindow: state.planner.monthsWindow, rule: nextRule });
    renderPlanSection();
    showToast(`Regla actualizada a ${nextRule.basico}% / ${nextRule.lujo}% / ${nextRule.ahorro}%.`);
  });

  document.getElementById('btnResetSim').addEventListener('click', () => {
    state.planner.cuts = {};
    renderPlanSection();
  });
  document.getElementById('btnApplyPlanBudgets').addEventListener('click', handleApplySimulatedPlan);
  document.getElementById('btnInitMetasSheet').addEventListener('click', handleInitMetasSheet);
  document.getElementById('btnQuickEmergencyGoal').addEventListener('click', handleQuickAddEmergencyGoal);
  document.getElementById('btnAddPersonalGoal').addEventListener('click', () => openGoalModal(null, 'personal'));
  document.getElementById('btnAddGoal').addEventListener('click', () => openGoalModal(null, 'financial'));
  document.getElementById('goalKind').addEventListener('change', (e) => syncGoalModalKind(e.target.value));
  document.getElementById('goalCategoria').addEventListener('change', (e) => {
    if (document.getElementById('goalKind').value === 'financial') {
      document.getElementById('goalDeductsFromSavings').checked = !String(e.target.value || '').toLowerCase().includes('emergencia');
    }
  });
  document.getElementById('goalForm').addEventListener('submit', handleSaveGoal);
  document.getElementById('btnDeleteGoal').addEventListener('click', handleDeleteGoal);

  const planAccCard = document.getElementById('planKpiAccumulatedCard');
  if (planAccCard) {
    planAccCard.addEventListener('click', () => openBalanceModal(false));
    planAccCard.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openBalanceModal(false);
      }
    });
  }

  document.getElementById('btnOpenAiExport').addEventListener('click', openAiExportModal);
  document.querySelectorAll('input[name="aiExportMode"]').forEach((radio) => {
    radio.addEventListener('change', refreshAiExportPreview);
  });
  document.getElementById('btnCopyAiSummary').addEventListener('click', handleCopyAiSummary);

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => btn.closest('dialog')?.close());
  });

  document.getElementById('appShell').addEventListener('animationend', (e) => {
    if (e.target === e.currentTarget) {
      e.currentTarget.classList.remove('app-shell-entering');
    }
  });
  document.addEventListener('visibilitychange', handleViewportResume);
  window.addEventListener('focus', handleViewportResume);
  window.addEventListener('pageshow', handleViewportResume);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', handleViewportResume);
  }
}

async function connectAndSync(prompt = '') {
  if (isAuthFlowInProgress) return;
  isAuthFlowInProgress = true;
  dismissMobileKeyboard();
  setBusy(true);
  if (!state.authenticated) {
    setAuthGateLoading(true, 'Conectando con Google...');
  }
  try {
    await sheets.signIn({ prompt });
    await syncFromGoogleSheets();
  } catch (err) {
    showToast(sheets.sanitizeMessage(err?.message), true);
  } finally {
    isAuthFlowInProgress = false;
    if (!state.authenticated) setAuthGateLoading(false);
    setBusy(false);
  }
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab').forEach((btn) => {
    const isActive = btn.dataset.tab === tabId;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabId}`);
  });
  if (!state.authenticated) return;
  if (tabId === 'inicio') renderHomeSection();
  if (tabId === 'movimientos') {
    populateCardFilterSelect();
    renderTransactions();
  }
  if (tabId === 'planificacion') {
    renderPlanSection();
  }
}

function switchPlanSubtab(subtabId, { skipRender = false } = {}) {
  state.activePlanSubtab = subtabId;
  document.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.subtab === subtabId);
  });
  document.querySelectorAll('.subtab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `subtab-${subtabId}`);
  });
  if (!state.authenticated || skipRender) return;
  if (subtabId === 'historico') renderHistorySubtab();
}

function switchSettingsTab(tabId) {
  document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsTab === tabId);
  });
  document.querySelectorAll('.settings-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `settings-${tabId}`);
  });
}

function updateQuickChipState() {
  document.querySelectorAll('[data-quick-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.quickFilter === state.filters.quick);
  });
}

function getAvailableMonths() {
  const set = new Set();
  for (const g of state.gastos) if (g.mes) set.add(g.mes);
  for (const b of state.balances) if (b.mes) set.add(b.mes);
  const now = new Date();
  set.add(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
  return [...set].sort().reverse();
}

function isRangeSelection(val = state.selectedMonth) {
  return RANGE_OPTIONS.has(val);
}

function getSelectedMonthsList() {
  const months = getAvailableMonths();
  if (state.selectedMonth === 'LAST_3') return months.slice(0, 3);
  if (state.selectedMonth === 'LAST_6') return months.slice(0, 6);
  if (state.selectedMonth === 'ALL_MONTHS') return months;
  return state.selectedMonth ? [state.selectedMonth] : months.slice(0, 1);
}

function getBalanceTargetMonth() {
  const months = getAvailableMonths();
  return isRangeSelection() ? months[0] : state.selectedMonth;
}

function ensureSelectedMonth() {
  const months = getAvailableMonths();
  if (!state.selectedMonth || (!isRangeSelection() && !months.includes(state.selectedMonth))) {
    state.selectedMonth = months[0];
  }
  const select = document.getElementById('monthSelect');
  const rangeHtml = `
    <optgroup label="Rangos acumulados">
      <option value="LAST_3" ${state.selectedMonth === 'LAST_3' ? 'selected' : ''}>Últimos 3 meses</option>
      <option value="LAST_6" ${state.selectedMonth === 'LAST_6' ? 'selected' : ''}>Últimos 6 meses</option>
      <option value="ALL_MONTHS" ${state.selectedMonth === 'ALL_MONTHS' ? 'selected' : ''}>Todos los meses</option>
    </optgroup>
  `;
  const monthsHtml = `
    <optgroup label="Mes específico">
      ${months
        .map((m) => `<option value="${escapeHtml(m)}" ${m === state.selectedMonth ? 'selected' : ''}>${formatMonthLabel(m)}</option>`)
        .join('')}
    </optgroup>
  `;
  select.innerHTML = rangeHtml + monthsHtml;
  populatePlanWindowSelect(months);
}

function populatePlanWindowSelect(months = getAvailableMonths()) {
  const planSelect = document.getElementById('planWindowSelect');
  if (!planSelect) return;

  const validValues = new Set(['3', '6', 'ALL', '3_INC', ...months.map((m) => `MONTH:${m}`)]);
  if (!validValues.has(state.planner.monthsWindow)) {
    state.planner.monthsWindow = '3';
  }

  const cur = state.planner.monthsWindow;
  const rangesHtml = `
    <optgroup label="Rangos acumulados">
      <option value="3" ${cur === '3' ? 'selected' : ''}>Últimos 3 meses cerrados</option>
      <option value="6" ${cur === '6' ? 'selected' : ''}>Últimos 6 meses cerrados</option>
      <option value="ALL" ${cur === 'ALL' ? 'selected' : ''}>Todo el historial cerrado</option>
      <option value="3_INC" ${cur === '3_INC' ? 'selected' : ''}>Últimos 3 meses (incl. actual)</option>
    </optgroup>
  `;
  const monthsHtml = `
    <optgroup label="Mes específico">
      ${months
        .map((m) => {
          const val = `MONTH:${m}`;
          return `<option value="${escapeHtml(val)}" ${cur === val ? 'selected' : ''}>${escapeHtml(formatMonthLabel(m))}</option>`;
        })
        .join('')}
    </optgroup>
  `;
  planSelect.innerHTML = rangesHtml + monthsHtml;
  planSelect.value = cur;
}

function getMonthExpenses() {
  const selectedSet = new Set(getSelectedMonthsList());
  return state.gastos
    .filter((g) => selectedSet.has(g.mes))
    .sort((a, b) => `${b.fecha} ${b.hora}`.localeCompare(`${a.fecha} ${a.hora}`));
}

function getPeriodExpenses() {
  const monthExpenses = getMonthExpenses();
  if (state.selectedQuincena === 'ALL') return monthExpenses;
  return monthExpenses.filter((g) => g.quincena === state.selectedQuincena);
}

function getCurrentBalance() {
  const targetMonth = getBalanceTargetMonth();
  return (
    state.balances.find((b) => b.mes === targetMonth) || {
      rowIndex: null,
      mes: targetMonth,
      ingresosQ1: 0,
      ingresosQ2: 0,
      metaAhorro: 0,
      ahorroAcumulado: 0,
      liquidez: 0,
      notas: ''
    }
  );
}

function getPeriodBalanceSummary() {
  const selectedMonths = getSelectedMonthsList();
  if (selectedMonths.length <= 1) return getCurrentBalance();
  const matched = state.balances.filter((b) => selectedMonths.includes(b.mes));
  return {
    ingresosQ1: sum(matched, (b) => b.ingresosQ1),
    ingresosQ2: sum(matched, (b) => b.ingresosQ2),
    metaAhorro: sum(matched, (b) => b.metaAhorro),
    liquidez: getCurrentBalance().liquidez
  };
}

function getActiveCategories() {
  const names = state.presupuestos.filter((p) => p.activo).map((p) => p.categoria);
  if (!names.includes('Por categorizar')) names.push('Por categorizar');
  return names;
}

function isNeedsReview(g) {
  return g.categoria === 'Por categorizar' || /\[Revisar/i.test(String(g.notas || ''));
}

function isAutoImported(g) {
  return /gmail/i.test(String(g.origen || ''));
}

function updateReviewBadge(monthExpenses = getMonthExpenses()) {
  const reviewCount = monthExpenses.filter(isNeedsReview).length;
  const dupCount = monthExpenses.filter((g) => state.duplicateIds.has(g.id)).length;
  const totalAttention = reviewCount + dupCount;

  const badgeEl = document.getElementById('reviewBadge');
  badgeEl.textContent = String(totalAttention);
  badgeEl.classList.toggle('hidden', totalAttention === 0);
  return { reviewCount, dupCount };
}

function renderAll() {
  if (!state.authenticated) return;
  ensureSelectedMonth();
  populateCategorySelect(document.getElementById('filterCategory'), true);
  updateReviewBadge();

  if (state.activeTab === 'inicio') {
    renderHomeSection();
  } else if (state.activeTab === 'movimientos') {
    populateCardFilterSelect();
    renderTransactions();
  } else if (state.activeTab === 'planificacion') {
    renderPlanSection();
  }

  if (document.getElementById('settingsModal')?.open) {
    renderRulesTable();
    renderSyncLogList();
  }
}

function renderAutoSyncStatus() {
  const badge = document.getElementById('autoSyncBadge');
  const latest = state.syncLogs[0];
  if (!latest) {
    badge.classList.add('hidden');
    return;
  }
  badge.classList.remove('hidden');
  const hasErr = latest.errores > 0 || latest.estado === 'ERROR';
  badge.className = `badge ${hasErr ? 'badge-lujo' : 'badge-neutral'}`;
  badge.textContent = hasErr
    ? `Auto: ${latest.estado} (${latest.errores} err)`
    : `Auto: ${latest.timestamp.slice(5, 16)}`;
  badge.title = latest.detalle || '';
}

function renderSyncLogList() {
  const el = document.getElementById('syncLogList');
  if (!state.syncLogs.length) {
    el.innerHTML = '<p class="muted small">Sin registros de sincronización automática aún (se crean al ejecutar Apps Script).</p>';
    return;
  }
  el.innerHTML = state.syncLogs
    .slice(0, 6)
    .map(
      (s) => `
      <div class="compact-row">
        <div class="compact-row-main">
          <strong>${escapeHtml(s.timestamp)} · ${escapeHtml(s.estado)}</strong>
          <span class="compact-row-sub">${escapeHtml(s.detalle || 'OK')}</span>
        </div>
        <div class="num small">
          +${s.nuevos} · Pend: ${s.pendientes} · Dup: ${s.duplicados}
        </div>
      </div>`
    )
    .join('');
}

function getCurrentYearMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getLatestRecordedSavingsBalance() {
  const sorted = [...state.balances].sort((a, b) => String(b.mes).localeCompare(String(a.mes)));
  return sorted.find((b) => Number(b.ahorroAcumulado) > 0) || sorted[0] || null;
}

function renderHomeSection() {
  const selectedMonths = getSelectedMonthsList();
  const monthCount = Math.max(1, selectedMonths.length);
  const isCurrentMonthSelected = monthCount === 1 && selectedMonths[0] === getCurrentYearMonth();
  const monthExpenses = getMonthExpenses();
  const periodExpenses = getPeriodExpenses();
  const balance = getPeriodBalanceSummary();

  const spendOnlyPeriod = periodExpenses.filter((g) => g.tipo !== 'Ahorro');
  const spendOnlyMonth = monthExpenses.filter((g) => g.tipo !== 'Ahorro');

  const totalSpent = Math.max(0, sum(spendOnlyPeriod, (g) => signedSpendAmount(g)));
  const monthTotalSpent = Math.max(0, sum(spendOnlyMonth, (g) => signedSpendAmount(g)));
  const basicoSpent = Math.max(0, sum(spendOnlyPeriod.filter((g) => g.tipo === 'Básico'), (g) => signedSpendAmount(g)));
  const lujoSpent = Math.max(0, sum(spendOnlyPeriod.filter((g) => g.tipo === 'Lujo'), (g) => signedSpendAmount(g)));

  const activeBudgets = state.presupuestos.filter((p) => p.activo && p.limite > 0);
  const singleMonthBudget = sum(activeBudgets, (p) => p.limite);
  const fullPeriodBudget = singleMonthBudget * monthCount;
  const effectiveBudget = state.selectedQuincena === 'ALL' ? fullPeriodBudget : fullPeriodBudget / 2;
  const remaining = effectiveBudget - totalSpent;
  const budgetPct = effectiveBudget > 0 ? Math.round((totalSpent / effectiveBudget) * 100) : 0;

  const totalIngresos = balance.ingresosQ1 + balance.ingresosQ2;
  const estimatedSavings = totalIngresos - monthTotalSpent;
  const plannedByBudget = totalIngresos - fullPeriodBudget;
  const basicoPct = totalSpent > 0 ? Math.round((basicoSpent / totalSpent) * 100) : 0;
  const lujoPct = totalSpent > 0 ? Math.round((lujoSpent / totalSpent) * 100) : 0;

  document.getElementById('kpiSpent').textContent = money(totalSpent);
  document.getElementById('kpiSpentSub').textContent =
    totalIngresos > 0
      ? `Ingresos: ${money(totalIngresos)}${monthCount > 1 ? ` (${monthCount}m)` : ''}`
      : monthCount > 1
        ? `Promedio: ${money(totalSpent / monthCount)}/mes`
        : 'Sin ingresos registrados en Balance';

  const remEl = document.getElementById('kpiRemaining');
  remEl.textContent = money(remaining);
  remEl.className = `kpi-value ${remaining < 0 ? 'danger' : 'ok'}`;
  const daysLeft = monthCount === 1 ? computeRemainingDaysInMonth(selectedMonths[0]) : 0;
  const dailySafe = remaining > 0 && daysLeft > 0 ? `~${money(remaining / daysLeft)}/día` : '';
  document.getElementById('kpiRemainingSub').textContent =
    remaining < 0
      ? `Excedido por ${money(Math.abs(remaining))}`
      : dailySafe || `Presupuesto: ${money(effectiveBudget)}`;

  const savLabelEl = document.getElementById('kpiSavingsLabel');
  const savEl = document.getElementById('kpiSavings');
  const savSubEl = document.getElementById('kpiSavingsSub');
  if (isCurrentMonthSelected) {
    const goalTarget = balance.metaAhorro > 0 ? balance.metaAhorro : Math.max(0, plannedByBudget);
    savLabelEl.textContent = balance.metaAhorro > 0 ? 'Meta de ahorro' : 'Ahorro planeado';
    if (totalIngresos <= 0) {
      savEl.textContent = balance.metaAhorro > 0 ? money(balance.metaAhorro) : 'Sin ingresos';
      savEl.className = 'kpi-value ok';
      savSubEl.textContent = 'Configura ingresos en Balance';
    } else {
      savEl.textContent = money(goalTarget);
      savEl.className = `kpi-value ${estimatedSavings < goalTarget ? 'danger' : 'ok'}`;
      savSubEl.textContent =
        estimatedSavings < goalTarget
          ? `Estimado: ${money(estimatedSavings)} (faltan ${money(goalTarget - estimatedSavings)})`
          : `Estimado: ${money(estimatedSavings)}`;
    }
  } else {
    savLabelEl.textContent = 'Ahorro del período';
    savEl.textContent = totalIngresos > 0 ? money(estimatedSavings) : 'Sin ingresos';
    savEl.className = `kpi-value ${totalIngresos > 0 && estimatedSavings < balance.metaAhorro ? 'danger' : 'ok'}`;
    savSubEl.textContent =
      totalIngresos > 0
        ? `Meta: ${money(balance.metaAhorro)} · ${Math.round((estimatedSavings / totalIngresos) * 100)}%`
        : 'Configura ingresos en Balance';
  }

  const pctEl = document.getElementById('kpiBudgetPct');
  pctEl.textContent = effectiveBudget > 0 ? `${budgetPct}%` : '—';
  pctEl.className = `kpi-value ${budgetPct >= 100 ? 'danger' : 'ok'}`;
  document.getElementById('kpiBudgetPctSub').textContent = `Básico ${basicoPct}% · Lujo ${lujoPct}%`;

  // Semáforo por categoría
  const spentByCat = new Map();
  for (const g of spendOnlyPeriod) {
    spentByCat.set(g.categoria, (spentByCat.get(g.categoria) || 0) + signedSpendAmount(g));
  }

  const budgetRows = [];
  const seenCats = new Set();
  for (const p of state.presupuestos) {
    if (!p.activo) continue;
    seenCats.add(p.categoria);
    const spent = Math.max(0, spentByCat.get(p.categoria) || 0);
    const periodCatLimit = p.limite * monthCount;
    const limit = state.selectedQuincena === 'ALL' ? periodCatLimit : periodCatLimit / 2;
    if (limit <= 0 && spent <= 0) continue;
    const pct = limit > 0 ? (spent / limit) * 100 : 0;
    budgetRows.push({ categoria: p.categoria, spent, limit, pct, color: p.color });
  }
  for (const [cat, rawSpent] of spentByCat.entries()) {
    const spent = Math.max(0, rawSpent);
    if (!seenCats.has(cat) && spent > 0) {
      budgetRows.push({ categoria: cat, spent, limit: 0, pct: 0, color: '#94a3b8' });
    }
  }
  budgetRows.sort((a, b) => b.pct - a.pct || b.spent - a.spent);

  const barsContainer = document.getElementById('budgetBarsList');
  if (budgetRows.length === 0) {
    barsContainer.innerHTML = '<p class="muted small">Sin movimientos ni límites configurados para este período.</p>';
  } else {
    barsContainer.innerHTML = budgetRows
      .map((row) => {
        const statusClass = row.limit <= 0 ? 'ok' : row.pct >= 100 ? 'over' : row.pct >= 80 ? 'warn' : 'ok';
        const widthPct = row.limit > 0 ? Math.min(row.pct, 100) : 100;
        const diff = row.limit - row.spent;
        const metaRight =
          row.limit <= 0
            ? 'Sin límite'
            : diff < 0
              ? `<span class="text-over">Excedido por ${money(Math.abs(diff))} (${Math.round(row.pct)}%)</span>`
              : `<span class="text-${statusClass}">Quedan ${money(diff)} (${Math.round(row.pct)}%)</span>`;

        return `
          <div class="budget-item" data-jump-category="${escapeHtml(row.categoria)}">
            <div class="budget-row-top">
              <span class="budget-name">
                <span class="color-dot" style="background:${escapeHtml(row.color)}"></span>
                ${escapeHtml(row.categoria)}
              </span>
              <strong>${money(row.spent)}${row.limit > 0 ? ` <span class="muted small">/ ${money(row.limit)}</span>` : ''}</strong>
            </div>
            <div class="budget-track">
              <div class="budget-fill fill-${statusClass}" style="width:${widthPct}%"></div>
            </div>
            <div class="budget-meta">
              <span>${row.limit > 0 ? `Uso: ${Math.round(row.pct)}%` : 'Sin tope'}</span>
              ${metaRight}
            </div>
          </div>`;
      })
      .join('');

    barsContainer.querySelectorAll('[data-jump-category]').forEach((el) => {
      el.addEventListener('click', () => {
        state.filters.quick = 'ALL';
        state.filters.categoria = el.dataset.jumpCategory;
        document.getElementById('filterCategory').value = state.filters.categoria;
        updateQuickChipState();
        switchTab('movimientos');
      });
    });
  }

  // Últimos 6 movimientos
  const recentEl = document.getElementById('recentTransactionsList');
  const recent = periodExpenses.slice(0, 6);
  if (recent.length === 0) {
    recentEl.innerHTML = '<p class="muted small">Sin movimientos registrados en este período.</p>';
  } else {
    recentEl.innerHTML = recent
      .map((g) => {
        const refund = isRefundTransaction(g);
        const signed = signedSpendAmount(g);
        return `
          <div class="compact-row" data-recent-edit="${escapeHtml(g.id)}" style="cursor:pointer">
            <div class="compact-row-main">
              <strong>${escapeHtml(g.comercio)}</strong>
              <span class="compact-row-sub">${escapeHtml(g.fecha)} · ${escapeHtml(g.categoria)}${isAutoImported(g) ? ' · Auto' : ''}</span>
            </div>
            <div class="num ${refund ? 'text-ok' : ''}"><strong>${money(signed)}</strong></div>
          </div>`;
      })
      .join('');
    recentEl.querySelectorAll('[data-recent-edit]').forEach((row) => {
      row.addEventListener('click', () => {
        const found = state.gastos.find((x) => x.id === row.dataset.recentEdit);
        if (found) openExpenseModal(found);
      });
    });
  }

  // Alertas consolidadas y badge de revisión
  const { reviewCount, dupCount } = updateReviewBadge(monthExpenses);

  const alerts = [];
  const overCats = budgetRows.filter((r) => r.limit > 0 && r.pct >= 100);
  const warnCats = budgetRows.filter((r) => r.limit > 0 && r.pct >= 80 && r.pct < 100);

  if (overCats.length > 0) {
    const names = overCats.map((c) => `<strong>${escapeHtml(c.categoria)}</strong> (${money(c.spent)} / ${money(c.limit)})`).join(', ');
    alerts.push({ type: 'danger', html: `<span><strong>Presupuesto excedido:</strong> ${names}</span>` });
  }
  if (warnCats.length > 0) {
    const names = warnCats.map((c) => `<strong>${escapeHtml(c.categoria)}</strong> (${Math.round(c.pct)}%)`).join(', ');
    alerts.push({ type: 'warning', html: `<span><strong>Cerca del límite (≥80%):</strong> ${names}</span>` });
  }
  if (reviewCount > 0) {
    alerts.push({
      type: 'info',
      html: `<span>Tienes <strong>${reviewCount}</strong> movimiento(s) pendientes de revisión.</span>
             <button id="btnAlertReview" class="btn btn-sm btn-primary">Revisar</button>`
    });
  }
  if (dupCount > 0) {
    alerts.push({
      type: 'warning',
      html: `<span>Se detectaron <strong>${dupCount}</strong> posibles movimientos duplicados.</span>
             <button id="btnAlertDups" class="btn btn-sm btn-outline">Ver duplicados</button>`
    });
  }
  const latestSync = state.syncLogs[0];
  if (latestSync && (latestSync.errores > 0 || latestSync.estado === 'ERROR')) {
    alerts.push({
      type: 'danger',
      html: `<span><strong>Sincronización Gmail (${escapeHtml(latestSync.timestamp)}):</strong> ${escapeHtml(latestSync.detalle)}</span>`
    });
  }

  const alertsContainer = document.getElementById('alertsContainer');
  alertsContainer.classList.toggle('hidden', alerts.length === 0);
  alertsContainer.innerHTML = alerts.map((a) => `<div class="alert alert-${a.type}">${a.html}</div>`).join('');

  document.getElementById('btnAlertReview')?.addEventListener('click', () => {
    state.filters.quick = 'REVIEW';
    updateQuickChipState();
    switchTab('movimientos');
  });
  document.getElementById('btnAlertDups')?.addEventListener('click', () => {
    state.filters.quick = 'DUPLICATES';
    updateQuickChipState();
    switchTab('movimientos');
  });

  if (state.activeTab === 'inicio') {
    renderHomeCharts({
      mode: state.homeChartMode,
      month: state.selectedMonth,
      selectedMonths,
      gastosTodos: state.gastos,
      gastosMes: monthExpenses,
      gastosFiltrados: periodExpenses,
      presupuestos: state.presupuestos,
      totalBudget: fullPeriodBudget,
      singleMonthBudget,
      onSelectMonth: (ym) => {
        state.selectedMonth = ym;
        renderAll();
      }
    });
  }
}

function populateCardFilterSelect() {
  const sel = document.getElementById('filterCard');
  const prev = sel.value || 'ALL';
  const cards = [...new Set(state.gastos.map((g) => g.tarjeta).filter(Boolean))].sort();
  sel.innerHTML =
    '<option value="ALL">Todas las tarjetas</option>' +
    cards.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  sel.value = cards.includes(prev) ? prev : 'ALL';
}

function renderTransactions() {
  const tbody = document.getElementById('transactionsBody');
  const periodExpenses = getPeriodExpenses();
  const categories = getActiveCategories();

  document.getElementById('chipReviewCount').textContent = String(periodExpenses.filter(isNeedsReview).length);
  document.getElementById('chipDupCount').textContent = String(periodExpenses.filter((g) => state.duplicateIds.has(g.id)).length);

  const filtered = periodExpenses.filter((g) => {
    if (state.filters.quick === 'REVIEW' && !isNeedsReview(g)) return false;
    if (state.filters.quick === 'DUPLICATES' && !state.duplicateIds.has(g.id)) return false;
    if (state.filters.quick === 'AUTO' && !isAutoImported(g)) return false;
    if (state.filters.quick === 'REFUND' && !isRefundTransaction(g)) return false;
    if (state.filters.dateFrom && g.fecha < state.filters.dateFrom) return false;
    if (state.filters.dateTo && g.fecha > state.filters.dateTo) return false;
    if (state.filters.categoria !== 'ALL' && g.categoria !== state.filters.categoria) return false;
    if (state.filters.card !== 'ALL' && g.tarjeta !== state.filters.card) return false;
    if (state.filters.tipo !== 'ALL' && g.tipo !== state.filters.tipo) return false;
    if (state.filters.search) {
      const hay = `${g.comercio} ${g.notas} ${g.categoria} ${g.tarjeta}`.toLowerCase();
      if (!hay.includes(state.filters.search)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:1.5rem">No hay movimientos que coincidan con estos filtros.</td></tr>';
  } else {
    tbody.innerHTML = filtered
      .map((g) => {
        const needsReview = isNeedsReview(g);
        const isDup = state.duplicateIds.has(g.id);
        const refund = isRefundTransaction(g);
        const signed = signedSpendAmount(g);
        const catOptions = categories
          .map((c) => `<option value="${escapeHtml(c)}" ${c === g.categoria ? 'selected' : ''}>${escapeHtml(c)}</option>`)
          .join('');
        const tipoClass = refund
          ? 'badge-devolucion'
          : g.tipo === 'Lujo'
            ? 'badge-lujo'
            : g.tipo === 'Ahorro'
              ? 'badge-ahorro'
              : 'badge-basico';

        const badges = [];
        if (isAutoImported(g)) badges.push('<span class="badge badge-neutral">Auto</span>');
        if (isDup) badges.push('<span class="badge badge-warn">Posible duplicado</span>');
        if (refund) badges.push('<span class="badge badge-devolucion">Devolución</span>');

        const rowClass = isDup ? 'row-duplicate' : needsReview ? 'row-uncategorized' : '';

        return `
          <tr class="${rowClass}">
            <td style="white-space:nowrap">${escapeHtml(g.fecha)} <span class="muted small">${escapeHtml(g.quincena)}</span></td>
            <td>
              <div><strong>${escapeHtml(g.comercio)}</strong></div>
              ${g.notas ? `<div class="muted small">${escapeHtml(g.notas)}</div>` : ''}
              ${badges.length ? `<div class="tx-badges">${badges.join('')}</div>` : ''}
            </td>
            <td>
              <select class="inline-select" data-inline-cat="${escapeHtml(g.id)}" aria-label="Categoría">
                ${catOptions}
              </select>
            </td>
            <td>
              <button class="badge ${tipoClass}" style="border:none;cursor:pointer" data-toggle-tipo="${escapeHtml(g.id)}" title="Clic para alternar tipo">
                ${escapeHtml(g.tipo)}
              </button>
            </td>
            <td class="num ${refund ? 'text-ok' : ''}"><strong>${money(signed)}</strong></td>
            <td class="small muted">${escapeHtml(g.tarjeta || g.origen)}</td>
            <td class="actions-col">
              ${isDup ? `<button class="btn btn-sm btn-secondary" data-confirm-valid="${escapeHtml(g.id)}" title="Confirmar que no es duplicado">✓ Válido</button>` : ''}
              <button class="btn btn-sm btn-outline" data-edit-exp="${escapeHtml(g.id)}">Editar</button>
            </td>
          </tr>`;
      })
      .join('');

    tbody.querySelectorAll('[data-inline-cat]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const gasto = state.gastos.find((x) => x.id === sel.dataset.inlineCat);
        if (!gasto) return;
        const newCat = sel.value;
        const pres = state.presupuestos.find((p) => p.categoria === newCat);
        const newTipo = isRefundTransaction(gasto) ? 'Devolución' : pres?.tipoDefault || gasto.tipo;
        await quickUpdateExpenseCategory(gasto, newCat, newTipo);
      });
    });

    tbody.querySelectorAll('[data-toggle-tipo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const gasto = state.gastos.find((x) => x.id === btn.dataset.toggleTipo);
        if (!gasto || isRefundTransaction(gasto)) return;
        const nextTipo = gasto.tipo === 'Básico' ? 'Lujo' : 'Básico';
        await quickUpdateExpenseCategory(gasto, gasto.categoria, nextTipo);
      });
    });

    tbody.querySelectorAll('[data-edit-exp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gasto = state.gastos.find((x) => x.id === btn.dataset.editExp);
        if (gasto) openExpenseModal(gasto);
      });
    });

    tbody.querySelectorAll('[data-confirm-valid]').forEach((btn) => {
      btn.addEventListener('click', () => handleConfirmNotDuplicate(btn.dataset.confirmValid));
    });
  }

  const netFiltered = sum(filtered.filter((g) => g.tipo !== 'Ahorro'), (g) => signedSpendAmount(g));
  document.getElementById('transactionsSummary').innerHTML = `
    <span>Mostrando <strong>${filtered.length}</strong> movimientos</span>
    <span>Total neto filtrado: <strong>${money(netFiltered)}</strong></span>
  `;
}

function getCurrentPlanData() {
  const rawWindow = String(state.planner.monthsWindow || '3');
  const isSpecificMonth = rawWindow.startsWith('MONTH:');
  const targetMonth = isSpecificMonth ? rawWindow.slice(6) : '';
  const includeCurrentMonth = !isSpecificMonth && rawWindow.endsWith('_INC');
  const monthsWindow = isSpecificMonth ? '1' : includeCurrentMonth ? rawWindow.replace('_INC', '') : rawWindow;
  const diagnosis = buildFinancialDiagnosis(
    { gastos: state.gastos, presupuestos: state.presupuestos, balances: state.balances },
    { monthsWindow, rule: state.planner.rule, includeCurrentMonth, targetMonth }
  );
  const simulation = simulateSavingsPlan(diagnosis, state.planner.cuts, state.metas);
  return { diagnosis, simulation };
}

function renderPlanSection() {
  if (!state.authenticated) return;
  const { diagnosis, simulation } = getCurrentPlanData();
  const r = diagnosis.rule;

  const contextEl = document.getElementById('planContextLine');
  if (contextEl) {
    const orderedMonths = [...diagnosis.months].sort();
    const rangeLabel =
      orderedMonths.length === 0
        ? 'Sin meses con movimientos aún'
        : orderedMonths.length === 1
          ? shortMonthLabel(orderedMonths[0])
          : `${shortMonthLabel(orderedMonths[0])} – ${shortMonthLabel(orderedMonths[orderedMonths.length - 1])}`;
    const exclNote = diagnosis.excludedCurrentMonth ? ` · ${shortMonthLabel(diagnosis.currentYm)} en curso excluido` : '';
    const incomeNote =
      diagnosis.avgIncome > 0
        ? ` · Ingreso base: ${money(diagnosis.avgIncome)}/mes${
            diagnosis.incomeSource === 'latest_fallback'
              ? ' (último Balance)'
              : diagnosis.incomeMonthsCount < diagnosis.monthCount
                ? ` (${diagnosis.incomeMonthsCount}/${diagnosis.monthCount}m con Balance)`
                : ''
          }`
        : ' · Sin ingresos en Balance';
    contextEl.textContent = `Analizando: ${rangeLabel} (${diagnosis.monthCount}m${exclNote})${incomeNote}`;
  }

  const alloc = simulation.savingsAllocation;
  const accEl = document.getElementById('planKpiAccumulated');
  const accSubEl = document.getElementById('planKpiAccumulatedSub');
  if (accEl && accSubEl) {
    accEl.textContent = money(diagnosis.currentAccumulatedSavings);
    accEl.className = `kpi-value ${diagnosis.currentAccumulatedSavings > 0 ? 'ok' : ''}`;
    if (alloc && alloc.allocatedToday > 0) {
      accSubEl.textContent = `Libre: ${money(alloc.unallocatedSavings)} · Apartado: ${money(alloc.allocatedToday)}`;
    } else {
      const parts = [];
      if (diagnosis.savingsReferenceMonth) parts.push(`Balance ${shortMonthLabel(diagnosis.savingsReferenceMonth)}`);
      if (diagnosis.currentLiquidity > 0) parts.push(`Liquidez: ${money(diagnosis.currentLiquidity)}`);
      accSubEl.textContent = parts.length > 0 ? parts.join(' · ') : 'Clic para registrar en Balance';
    }
  }

  document.getElementById('ruleBasicoInput').value = r.basico;
  document.getElementById('ruleLujoInput').value = r.lujo;
  document.getElementById('ruleAhorroInput').value = r.ahorro;

  const presetsEl = document.getElementById('planRulePresets');
  presetsEl.innerHTML = RULE_PRESETS.map((p) => {
    const active = p.basico === r.basico && p.lujo === r.lujo && p.ahorro === r.ahorro;
    return `<button type="button" class="rule-preset-btn ${active ? 'active' : ''}" data-preset="${p.id}">${escapeHtml(p.label)}</button>`;
  }).join('');
  presetsEl.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const found = RULE_PRESETS.find((x) => x.id === btn.dataset.preset);
      if (!found) return;
      state.planner.rule = { basico: found.basico, lujo: found.lujo, ahorro: found.ahorro };
      savePlannerPrefs({ monthsWindow: state.planner.monthsWindow, rule: state.planner.rule });
      renderPlanSection();
    });
  });

  const curSaveEl = document.getElementById('planKpiCurrentSave');
  curSaveEl.textContent = diagnosis.avgIncome > 0 ? `${diagnosis.actualPct.ahorro}%` : 'Sin ingresos';
  curSaveEl.className = `kpi-value ${diagnosis.avgIncome > 0 && diagnosis.actualPct.ahorro < r.ahorro ? 'danger' : 'ok'}`;
  document.getElementById('planKpiCurrentSaveSub').textContent =
    diagnosis.avgIncome > 0
      ? `${money(diagnosis.estimatedMonthlySavings)}/mes · Meta: ${r.ahorro}% (${money(diagnosis.targetAmounts.ahorro)})`
      : 'Registra ingresos en Balance';

  const lujoEl = document.getElementById('planKpiLujo');
  lujoEl.textContent = `${diagnosis.actualPct.lujo}%`;
  lujoEl.className = `kpi-value ${diagnosis.avgIncome > 0 && diagnosis.actualPct.lujo > r.lujo ? 'danger' : 'ok'}`;
  document.getElementById('planKpiLujoSub').textContent = `${money(diagnosis.avgLujo)}/mes · Objetivo ≤ ${r.lujo}%`;

  const coverMonthsDisplay = alloc && alloc.allocatedToday > 0 ? alloc.freeCoveredMonths : diagnosis.emergencyFund.coveredMonths;
  document.getElementById('planKpiEmergency').textContent = money(diagnosis.emergencyFund.months3);
  document.getElementById('planKpiEmergencySub').textContent =
    alloc && alloc.allocatedToday > 0
      ? `6m: ${money(diagnosis.emergencyFund.months6)} · Libre: ~${coverMonthsDisplay}m`
      : `6m: ${money(diagnosis.emergencyFund.months6)} · Cobertura: ~${coverMonthsDisplay}m`;

  renderSavingsAllocationBox(diagnosis, alloc);

  document.getElementById('planInsightsList').innerHTML = diagnosis.insights
    .map(
      (ins) => `
      <div class="insight-item sev-${escapeHtml(ins.severity)}">
        <strong>${escapeHtml(ins.title)}</strong>
        <p>${escapeHtml(ins.detail)}</p>
      </div>`
    )
    .join('');

  document.getElementById('planTimingBox').innerHTML = `
    <div class="timing-pill"><strong>Q1:</strong> ${diagnosis.timingPattern.q1Pct}% (${money(diagnosis.timingPattern.q1Avg)}/m)</div>
    <div class="timing-pill"><strong>Q2:</strong> ${diagnosis.timingPattern.q2Pct}% (${money(diagnosis.timingPattern.q2Avg)}/m)</div>
    <div class="timing-pill"><strong>Fin de semana:</strong> ${diagnosis.timingPattern.weekendPct}% total · ${diagnosis.timingPattern.weekendLujoPct}% Lujo</div>
  `;

  const antEl = document.getElementById('planAntList');
  if (diagnosis.antSummary.topMerchants.length === 0) {
    antEl.innerHTML = `<p class="muted small">Sin comercios hormiga repetitivos (≤ $${diagnosis.antSummary.threshold}). Compras pequeñas de lujo: ${money(diagnosis.antSummary.smallLujoMonthly)}/mes.</p>`;
  } else {
    antEl.innerHTML = diagnosis.antSummary.topMerchants
      .map(
        (a) => `
        <div class="compact-row">
          <div class="compact-row-main">
            <strong>${escapeHtml(a.merchant)}</strong>
            <span class="compact-row-sub">${escapeHtml(a.categoria)} · ${a.avgTxPerMonth}/mes (prom. ${money(a.avgTicket)})</span>
          </div>
          <div class="num">
            <strong>${money(a.avgMonthly)}/mes</strong>
            <div class="compact-row-sub">${money(a.annualImpact)}/año</div>
          </div>
        </div>`
      )
      .join('');
  }

  const chronicEl = document.getElementById('planChronicList');
  if (diagnosis.chronicOverBudget.length === 0) {
    chronicEl.innerHTML = '<p class="muted small">Sin categorías excedidas de forma recurrente.</p>';
  } else {
    chronicEl.innerHTML =
      '<div class="small" style="font-weight:700;color:var(--red)">Categorías excedidas:</div>' +
      diagnosis.chronicOverBudget
        .map(
          (c) => `
          <div class="compact-row">
            <div class="compact-row-main">
              <strong>${escapeHtml(c.categoria)}</strong>
              <span class="compact-row-sub">${c.monthsExceeded}/${diagnosis.monthCount} meses · Límite ${money(c.limite)}</span>
            </div>
            <div class="num text-over">+${money(c.avgExcess)}/mes</div>
          </div>`
        )
        .join('');
  }

  const recEl = document.getElementById('planRecurringList');
  if (diagnosis.recurringExpenses.length === 0) {
    recEl.innerHTML = '<p class="muted small">Sin cargos recurrentes detectados aún (se requieren ≥ 2 meses).</p>';
  } else {
    recEl.innerHTML =
      '<div class="small" style="font-weight:700;color:var(--muted)">Suscripciones / recurrentes:</div>' +
      diagnosis.recurringExpenses
        .slice(0, 6)
        .map(
          (x) => `
          <div class="compact-row">
            <div class="compact-row-main">
              <strong>${escapeHtml(x.merchant)}</strong>
              <span class="compact-row-sub">${escapeHtml(x.categoria)} · ${x.monthsSeen}/${diagnosis.monthCount} meses</span>
            </div>
            <div class="num">
              <strong>${money(x.avgMonthly)}/mes</strong>
              <div class="compact-row-sub">${money(x.annualImpact)}/año</div>
            </div>
          </div>`
        )
        .join('');
  }

  renderLeaksSection(diagnosis);
  renderSimulatorSection(diagnosis, simulation);
  renderBudgetsTable();
  if (state.activeTab === 'planificacion' && state.activePlanSubtab === 'historico') {
    renderHistorySubtab();
  }
}

function renderLeaksSection(diagnosis) {
  const container = document.getElementById('planLeaksList');
  if (!container) return;

  const ranked = [...(diagnosis.categoryStats || [])]
    .filter((c) => c.avgMonthly > 0)
    .sort((a, b) => {
      if (b.excessMonthly !== a.excessMonthly) return b.excessMonthly - a.excessMonthly;
      if ((b.tipoDefault === 'Lujo') !== (a.tipoDefault === 'Lujo')) return b.tipoDefault === 'Lujo' ? 1 : -1;
      return b.avgMonthly - a.avgMonthly;
    });

  if (ranked.length === 0) {
    container.innerHTML = '<p class="muted small">Sin gastos registrados en el período analizado.</p>';
    return;
  }

  const maxSpend = Math.max(...ranked.map((c) => Math.max(c.avgMonthly, c.limite || 0)), 1);

  container.innerHTML = ranked
    .map((c) => {
      const hasLimit = c.limite > 0;
      const pctLimit = hasLimit ? Math.round((c.avgMonthly / c.limite) * 100) : 0;
      const isOver = hasLimit && c.excessMonthly > 0;
      const isWarn = !isOver && ((hasLimit && pctLimit >= 85) || c.tipoDefault === 'Lujo');
      const cardClass = isOver ? 'leak-over' : isWarn ? 'leak-warn' : '';
      const barPct = hasLimit ? Math.min(100, pctLimit) : Math.min(100, Math.round((c.avgMonthly / maxSpend) * 100));
      const fillClass = isOver ? 'fill-over' : isWarn ? 'fill-warn' : 'fill-ok';

      const statusBadge = isOver
        ? `<span class="badge badge-lujo">Fuga +${money(c.excessMonthly)}/mes</span>`
        : hasLimit
          ? `<span class="badge badge-basico">${pctLimit}% del límite</span>`
          : '<span class="badge badge-neutral">Sin límite</span>';

      const tipoBadge =
        c.tipoDefault === 'Lujo'
          ? '<span class="badge badge-lujo">Lujo</span>'
          : '<span class="badge badge-basico">Básico</span>';

      const merchantsHtml =
        c.topMerchants && c.topMerchants.length > 0
          ? `<span class="leak-merchants"><strong>Principales:</strong> ${c.topMerchants
              .map((m) => `${escapeHtml(m.merchant)} (${money(m.avgMonthly)}/m)`)
              .join(' · ')}</span>`
          : '<span>Sin comercios frecuentes</span>';

      return `
        <div class="leak-item ${cardClass}">
          <div class="leak-top">
            <div class="leak-title-wrap">
              <span class="budget-name">
                <span class="color-dot" style="background:${escapeHtml(c.color)}"></span>
                ${escapeHtml(c.categoria)}
              </span>
              ${tipoBadge}
              ${statusBadge}
            </div>
            <div class="leak-nums">
              <strong>${money(c.avgMonthly)}/mes</strong>
              ${hasLimit ? `<span class="muted small">vs límite ${money(c.limite)}</span>` : ''}
              <span class="muted small">(${c.pctOfTotal}% · ${money(c.annualSpend)}/año)</span>
            </div>
          </div>
          <div class="budget-track">
            <div class="budget-fill ${fillClass}" style="width:${barPct}%"></div>
          </div>
          <div class="leak-bottom">
            ${merchantsHtml}
            <button type="button" class="btn btn-ghost btn-sm" data-leak-jump="${escapeHtml(c.categoria)}">Ver gastos →</button>
          </div>
        </div>`;
    })
    .join('');

  container.querySelectorAll('[data-leak-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filters.quick = 'ALL';
      state.filters.categoria = btn.dataset.leakJump;
      document.getElementById('filterCategory').value = state.filters.categoria;
      updateQuickChipState();
      switchTab('movimientos');
    });
  });
}

function renderSimulatorSection(diagnosis, simulation) {
  const listEl = document.getElementById('planSimulatorList');
  if (simulation.cutDetails.length === 0) {
    listEl.innerHTML = '<p class="muted small">Sin categorías de Lujo o excedidas en este período.</p>';
  } else {
    listEl.innerHTML = simulation.cutDetails
      .map(
        (d) => `
        <div class="sim-row">
          <div>
            <span class="budget-name"><span class="color-dot" style="background:${escapeHtml(d.color)}"></span>${escapeHtml(d.categoria)}</span>
            <div class="compact-row-sub">Promedio: ${money(d.avgMonthly)}/mes · Límite: ${money(d.currentLimit)}</div>
          </div>
          <div class="sim-slider-wrap">
            <input type="range" class="sim-slider" min="0" max="60" step="5" value="${d.cutPct}" data-sim-cat="${escapeHtml(d.categoria)}" />
            <span class="sim-pct">-${d.cutPct}%</span>
          </div>
          <div class="sim-result">
            <div>Ahorro: <strong class="text-ok">+${money(d.monthlySaved)}/mes</strong></div>
            <div class="compact-row-sub">Límite sugerido: ${money(d.suggestedLimit)}</div>
          </div>
        </div>`
      )
      .join('');

    listEl.querySelectorAll('[data-sim-cat]').forEach((slider) => {
      slider.addEventListener('input', (e) => {
        const cat = e.target.dataset.simCat;
        state.planner.cuts[cat] = Number(e.target.value) || 0;
        const { diagnosis: dNow, simulation: sNow } = getCurrentPlanData();
        const row = e.target.closest('.sim-row');
        const detail = sNow.cutDetails.find((x) => x.categoria === cat);
        if (row && detail) {
          row.querySelector('.sim-pct').textContent = `-${detail.cutPct}%`;
          row.querySelector('.sim-result').innerHTML = `
            <div>Ahorro: <strong class="text-ok">+${money(detail.monthlySaved)}/mes</strong></div>
            <div class="compact-row-sub">Límite sugerido: ${money(detail.suggestedLimit)}</div>
          `;
        }
        updatePlanDynamicOutputs(dNow, sNow);
      });
    });
  }
  updatePlanDynamicOutputs(diagnosis, simulation);
}

function updatePlanDynamicOutputs(diagnosis, simulation) {
  const gapText =
    diagnosis.avgIncome > 0
      ? simulation.gapToSavingsTarget <= 0
        ? `Superas tu meta de ${diagnosis.rule.ahorro}% por ${money(Math.abs(simulation.gapToSavingsTarget))}/mes`
        : `Faltan ${money(simulation.gapToSavingsTarget)}/mes para el ${diagnosis.rule.ahorro}%`
      : 'Registra ingresos en Balance';

  document.getElementById('planSimulatorSummary').innerHTML = `
    <span>Ahorro proyectado: ${money(simulation.projectedMonthlySavings)}/mes (${simulation.projectedSavingsRatePct}%)</span>
    <span>Recorte: +${money(simulation.totalMonthlyCut)}/mes (+${money(simulation.totalAnnualCut)}/año)</span>
    <span>${gapText}</span>
  `;
  renderGoalsSection(diagnosis, simulation);
}

function renderSavingsAllocationBox(diagnosis, alloc) {
  const barEl = document.getElementById('savingsAllocBar');
  const legendEl = document.getElementById('savingsAllocLegend');
  const summaryEl = document.getElementById('emergencySummaryBox');
  const impactEl = document.getElementById('savingsImpactBanner');
  if (!summaryEl || !alloc) return;

  if (barEl && legendEl) {
    if (alloc.totalSavings <= 0 && alloc.allocatedToday <= 0) {
      barEl.innerHTML = '';
      legendEl.innerHTML = '<span class="muted small">Registra tu Ahorro acumulado en Balance para ver cómo se reparte entre metas y emergencia.</span>';
    } else {
      barEl.innerHTML = alloc.buckets
        .filter((b) => b.pct > 0)
        .map(
          (b) =>
            `<div class="alloc-segment" style="width:${b.pct}%;background:${escapeHtml(b.color)}" title="${escapeHtml(b.label)}: ${money(b.amount)} (${b.pct}%)"></div>`
        )
        .join('');

      legendEl.innerHTML = alloc.buckets
        .map(
          (b) => `
          <span class="alloc-legend-item">
            <span class="color-dot" style="background:${escapeHtml(b.color)}"></span>
            <span><strong>${escapeHtml(b.label)}:</strong> ${money(b.amount)} (${b.pct}%)</span>
          </span>`
        )
        .join('');
    }
  }

  summaryEl.innerHTML = `
    <div class="timing-pill"><strong>Ahorro total:</strong> ${money(alloc.totalSavings)}</div>
    <div class="timing-pill"><strong>Apartado hoy en metas:</strong> ${money(alloc.allocatedToday)}</div>
    <div class="timing-pill"><strong>Ahorro libre (Emergencia):</strong> ${money(alloc.unallocatedSavings)} (~${alloc.freeCoveredMonths}m)</div>
    <div class="timing-pill"><strong>Meta emergencia 3M:</strong> ${money(diagnosis.emergencyFund.months3)}</div>
    <div class="timing-pill"><strong>Meta 6M:</strong> ${money(diagnosis.emergencyFund.months6)}</div>
  `;

  if (impactEl) {
    if (alloc.overAllocated > 0) {
      impactEl.className = 'insight-item sev-danger';
      impactEl.innerHTML = `
        <strong>Apartaste ${money(alloc.overAllocated)} más de lo que tienes en Balance</strong>
        <p>Tus metas suman ${money(alloc.allocatedToday)} apartados, pero tu Ahorro acumulado registrado es ${money(alloc.totalSavings)}. Actualiza tu Balance o ajusta el avance de tus metas.</p>
      `;
    } else if (alloc.committedTarget > 0) {
      const keeps3M = alloc.neededToKeepEmergency3M <= 0;
      const sevClass = keeps3M ? 'sev-ok' : alloc.afterGoalsSavings < 0 ? 'sev-danger' : 'sev-warning';
      const detail = keeps3M
        ? `Si pagaras hoy tus metas (${money(alloc.committedTarget)} en total) desde tu ahorro, todavía te quedarían <strong>${money(alloc.afterGoalsSavings)}</strong> (~${alloc.afterGoalsCoveredMonths} meses de respaldo de emergencia), arriba de tu colchón de 3 meses.`
        : `Si pagaras hoy tus metas (${money(alloc.committedTarget)} en total) desde tu ahorro actual, te quedarían <strong>${money(alloc.afterGoalsSavings)}</strong> (~${alloc.afterGoalsCoveredMonths} meses de respaldo de emergencia). Para no bajar de 3 meses de emergencia necesitas <strong>${money(alloc.neededToKeepEmergency3M)}</strong> adicionales.`;
      impactEl.className = `insight-item ${sevClass}`;
      impactEl.innerHTML = `
        <strong>Compromiso futuro en metas: ${money(alloc.committedTarget)} (faltan ${money(alloc.remainingToCommit)} por apartar)</strong>
        <p>${detail}</p>
      `;
    } else {
      impactEl.className = 'hidden';
      impactEl.innerHTML = '';
    }
  }
}

function formatPersonalMeasure(value, unit) {
  const num = Number(value || 0);
  const rounded = Number.isInteger(num) ? String(num) : String(Math.round(num * 10) / 10);
  return unit === '%' ? `${rounded}%` : `${rounded} ${unit}`;
}

function renderGoalsSection(diagnosis, simulation) {
  document.getElementById('btnInitMetasSheet').classList.toggle('hidden', state.hasMetasSheet);
  const personalContainer = document.getElementById('personalGoalsContainer');
  const financialContainer = document.getElementById('planGoalsContainer');

  const allProj = simulation.goalsProjection || [];
  const personalGoals = allProj.filter((g) => g.isPersonal);
  const financialGoals = allProj.filter((g) => !g.isPersonal);

  if (personalContainer) {
    if (personalGoals.length === 0) {
      personalContainer.innerHTML =
        '<p class="muted small" style="grid-column:1 / -1">Aún no tienes metas personales (ej: salud, lectura, proyectos o hábitos). Usa <strong>+ Nueva meta personal</strong> para agregar una.</p>';
    } else {
      personalContainer.innerHTML = personalGoals
        .map((g) => {
          const fillClass = g.isCompleted || g.progressPct >= 50 ? 'fill-ok' : 'fill-warn';
          const unit = g.unit || '%';
          const progressText =
            g.montoObjetivo > 0
              ? `${formatPersonalMeasure(g.ahorroActual, unit)} / ${formatPersonalMeasure(g.montoObjetivo, unit)}`
              : `${g.progressPct}%`;
          const dateText = g.fechaObjetivo ? `Objetivo: ${escapeHtml(g.fechaObjetivo)}` : 'Sin fecha límite';

          return `
            <article class="goal-card">
              <div class="goal-card-top">
                <div>
                  <h3>${escapeHtml(g.nombre)}</h3>
                  <span class="compact-row-sub">${escapeHtml(g.categoria)} · Prioridad ${escapeHtml(g.prioridad)} · ${escapeHtml(g.estado)}</span>
                </div>
                <span class="badge ${g.isCompleted ? 'badge-live' : 'badge-ahorro'}">${g.progressPct}%</span>
              </div>
              <div class="budget-track">
                <div class="budget-fill ${fillClass}" style="width:${Math.min(100, g.progressPct)}%"></div>
              </div>
              <div class="goal-meta">
                <span>Avance: <strong>${escapeHtml(progressText)}</strong></span>
                <span>${dateText}</span>
              </div>
              ${g.cleanNotes ? `<p class="goal-notes">${escapeHtml(g.cleanNotes)}</p>` : ''}
              <div class="goal-actions">
                ${
                  g.isCompleted
                    ? ''
                    : `<button type="button" class="btn btn-secondary btn-sm" data-progress-personal="${escapeHtml(g.id)}">+ Avance</button>
                       <button type="button" class="btn btn-outline btn-sm" data-complete-personal="${escapeHtml(g.id)}">✓ Completar</button>`
                }
                <button type="button" class="btn btn-ghost btn-sm" data-edit-goal="${escapeHtml(g.id)}">Editar</button>
              </div>
            </article>`;
        })
        .join('');

      personalContainer.querySelectorAll('[data-edit-goal]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const meta = state.metas.find((m) => m.id === btn.dataset.editGoal);
          if (meta) openGoalModal(meta);
        });
      });
      personalContainer.querySelectorAll('[data-progress-personal]').forEach((btn) => {
        btn.addEventListener('click', () => handleQuickProgressPersonalGoal(btn.dataset.progressPersonal));
      });
      personalContainer.querySelectorAll('[data-complete-personal]').forEach((btn) => {
        btn.addEventListener('click', () => handleCompletePersonalGoal(btn.dataset.completePersonal));
      });
    }
  }

  if (!state.hasMetasSheet && state.metas.length === 0) {
    financialContainer.innerHTML = `
      <div class="insight-item sev-info" style="grid-column:1 / -1">
        <strong>Tu Google Sheet aún no tiene la hoja "Metas"</strong>
        <p>Usa <strong>Crear hoja "Metas"</strong> o <strong>+ Nueva meta</strong> para inicializarla automáticamente sin modificar tus hojas existentes.</p>
      </div>`;
    return;
  }

  if (financialGoals.length === 0) {
    financialContainer.innerHTML = '<p class="muted small" style="grid-column:1 / -1">Aún no tienes metas de ahorro registradas.</p>';
    return;
  }

  financialContainer.innerHTML = financialGoals
    .map((g) => {
      const fillClass = g.isCompleted || g.progressPct >= 50 ? 'fill-ok' : 'fill-warn';
      const etaText = g.isExecuted
        ? 'Ejecutada y descontada del ahorro'
        : g.isCompleted
          ? 'Meta alcanzada · lista para descontar cuando realices la compra'
          : g.monthsWithPlan === null
            ? 'Define un aporte mensual para calcular fecha'
            : g.monthsSaved > 0
              ? `Ritmo actual: ${g.etaCurrent} (${g.monthsCurrent}m) → <strong>Con plan: ${g.etaWithPlan} (${g.monthsWithPlan}m, ahorras ${g.monthsSaved}m)</strong>`
              : `Estimado: <strong>${g.etaWithPlan}</strong> (${g.monthsWithPlan}m a ${money(g.plannedAporte)}/mes)`;

      const statusDisplay = g.isExecuted
        ? 'Ejecutada'
        : g.hasStatusMismatch
          ? 'En progreso'
          : g.estado;

      const impactLine = g.isExecuted
        ? '<div class="goal-impact-note">Ya fue descontada de tu Ahorro acumulado.</div>'
        : g.deductsFromSavings
          ? `<div class="goal-impact-note"><span>Sale de tu ahorro acumulado · Al comprarla descuenta <strong>${money(g.montoObjetivo)}</strong> (quedarían ${money(g.afterExecutionSavings)} de tu saldo actual)</span></div>`
          : g.isEmergency
            ? '<div class="goal-impact-note">Colchón de emergencia (no se descuenta de tu ahorro libre).</div>'
            : '<div class="goal-impact-note">Cuenta externa (no descuenta de tu Balance).</div>';

      return `
        <article class="goal-card">
          <div class="goal-card-top">
            <div>
              <h3>${escapeHtml(g.nombre)}</h3>
              <span class="compact-row-sub">${escapeHtml(g.categoria)} · Prioridad ${escapeHtml(g.prioridad)} · ${escapeHtml(statusDisplay)}</span>
            </div>
            <span class="badge ${g.isCompleted ? 'badge-live' : 'badge-ahorro'}">${g.progressPct}%</span>
          </div>
          <div class="budget-track">
            <div class="budget-fill ${fillClass}" style="width:${Math.min(100, g.progressPct)}%"></div>
          </div>
          <div class="goal-meta">
            <span>Apartado: <strong>${money(g.ahorroActual)}</strong> / ${money(g.montoObjetivo)}</span>
            <span>Faltan: <strong>${money(g.remaining)}</strong></span>
          </div>
          ${impactLine}
          ${g.cleanNotes ? `<p class="goal-notes">${escapeHtml(g.cleanNotes)}</p>` : ''}
          <div class="goal-eta">${etaText}</div>
          <div class="goal-actions">
            ${g.isExecuted ? '' : `<button type="button" class="btn btn-secondary btn-sm" data-contribute-goal="${escapeHtml(g.id)}">+ Aportar</button>`}
            ${
              g.deductsFromSavings && !g.isExecuted
                ? `<button type="button" class="btn btn-outline btn-sm" data-execute-goal="${escapeHtml(g.id)}" title="Marcar comprada y descontar de tu Ahorro acumulado">Descontar</button>`
                : ''
            }
            <button type="button" class="btn btn-ghost btn-sm" data-edit-goal="${escapeHtml(g.id)}">Editar</button>
          </div>
        </article>`;
    })
    .join('');

  financialContainer.querySelectorAll('[data-edit-goal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const meta = state.metas.find((m) => m.id === btn.dataset.editGoal);
      if (meta) openGoalModal(meta);
    });
  });
  financialContainer.querySelectorAll('[data-contribute-goal]').forEach((btn) => {
    btn.addEventListener('click', () => handleQuickContributeGoal(btn.dataset.contributeGoal));
  });
  financialContainer.querySelectorAll('[data-execute-goal]').forEach((btn) => {
    btn.addEventListener('click', () => handleExecuteAndDeductGoal(btn.dataset.executeGoal));
  });
}

function renderHistorySubtab() {
  const activeBudgets = state.presupuestos.filter((p) => p.activo && p.limite > 0);
  const fullMonthBudget = sum(activeBudgets, (p) => p.limite);
  const series = buildMonthlyDataset(state.gastos, state.monthlyRange);
  const activeMonths = series.filter((s) => s.total > 0);

  const avg = activeMonths.length ? sum(activeMonths, (s) => s.total) / activeMonths.length : 0;
  const highest = activeMonths.length ? activeMonths.reduce((a, b) => (b.total > a.total ? b : a)) : null;
  const lowest = activeMonths.length ? activeMonths.reduce((a, b) => (b.total < a.total ? b : a)) : null;
  const withinCount = activeMonths.filter((s) => fullMonthBudget <= 0 || s.total <= fullMonthBudget).length;
  const overCount = activeMonths.length - withinCount;

  document.getElementById('compAvgSpent').textContent = money(avg);
  document.getElementById('compAvgSub').textContent = `${activeMonths.length} mes(es)`;
  document.getElementById('compMaxSpent').textContent = highest ? money(highest.total) : '$0.00';
  document.getElementById('compMaxSub').textContent = highest ? shortMonthLabel(highest.mes) : '—';
  document.getElementById('compMinSpent').textContent = lowest ? money(lowest.total) : '$0.00';
  document.getElementById('compMinSub').textContent = lowest ? shortMonthLabel(lowest.mes) : '—';

  const withinEl = document.getElementById('compWithinBudget');
  withinEl.textContent = `${withinCount} / ${activeMonths.length}`;
  withinEl.className = `kpi-value ${overCount > 0 ? 'danger' : 'ok'}`;
  document.getElementById('compWithinSub').textContent = `Presupuesto: ${money(fullMonthBudget)}`;

  const jumpToMonth = (ym) => {
    state.selectedMonth = ym;
    switchTab('inicio');
    renderAll();
  };

  renderComparisonCharts({
    series,
    presupuestos: state.presupuestos,
    totalBudget: fullMonthBudget,
    lineMode: state.monthlyLineMode,
    onSelectMonth: jumpToMonth
  });

  const tbody = document.getElementById('monthlyTableBody');
  if (series.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:1.5rem">Sin meses registrados.</td></tr>';
    return;
  }

  tbody.innerHTML = [...series]
    .reverse()
    .map((s) => {
      const diff = fullMonthBudget - s.total;
      const isOver = fullMonthBudget > 0 && s.total > fullMonthBudget;
      const statusBadge =
        fullMonthBudget <= 0
          ? '<span class="badge badge-neutral">Sin límite</span>'
          : isOver
            ? `<span class="badge badge-lujo">Excedido (${Math.round((s.total / fullMonthBudget) * 100)}%)</span>`
            : `<span class="badge badge-basico">En meta (${Math.round((s.total / fullMonthBudget) * 100)}%)</span>`;

      return `
        <tr data-jump-month="${escapeHtml(s.mes)}" style="cursor:pointer">
          <td><strong>${escapeHtml(shortMonthLabel(s.mes))}</strong></td>
          <td class="num">${money(fullMonthBudget)}</td>
          <td class="num"><strong>${money(s.total)}</strong></td>
          <td class="num ${isOver ? 'text-over' : 'text-ok'}">${diff >= 0 ? `+${money(diff)}` : money(diff)}</td>
          <td class="num">${money(s.basico)}</td>
          <td class="num">${money(s.lujo)}</td>
          <td>${statusBadge}</td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-jump-month]').forEach((row) => {
    row.addEventListener('click', () => jumpToMonth(row.dataset.jumpMonth));
  });
}

function renderBudgetsTable() {
  const tbody = document.getElementById('budgetsTableBody');
  const totalBudget = sum(state.presupuestos.filter((p) => p.activo), (p) => p.limite);
  const bal = getCurrentBalance();
  const ingresos = bal.ingresosQ1 + bal.ingresosQ2;

  document.getElementById('totalBudgetCaption').textContent =
    ingresos > 0
      ? `Total presupuestado: ${money(totalBudget)} de ${money(ingresos)} (${Math.round((totalBudget / ingresos) * 100)}%)`
      : `Total presupuestado mensual: ${money(totalBudget)}`;

  tbody.innerHTML = state.presupuestos
    .map(
      (p, idx) => `
      <tr data-budget-idx="${idx}">
        <td><input type="color" class="input-color" value="${escapeHtml(p.color || '#10b981')}" data-field="color" /></td>
        <td><input type="text" class="input" value="${escapeHtml(p.categoria)}" data-field="categoria" ${p.categoria === 'Por categorizar' ? 'readonly' : ''} /></td>
        <td><input type="number" step="0.01" min="0" class="input" value="${p.limite}" data-field="limite" style="width:120px" /></td>
        <td>
          <select class="input-select" data-field="tipoDefault">
            <option value="Básico" ${p.tipoDefault === 'Básico' ? 'selected' : ''}>Básico</option>
            <option value="Lujo" ${p.tipoDefault === 'Lujo' ? 'selected' : ''}>Lujo</option>
            <option value="Ahorro" ${p.tipoDefault === 'Ahorro' ? 'selected' : ''}>Ahorro</option>
          </select>
        </td>
        <td><input type="checkbox" ${p.activo ? 'checked' : ''} data-field="activo" /></td>
        <td class="actions-col">
          <button class="btn btn-sm btn-secondary" data-save-budget="${idx}">Guardar</button>
        </td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('[data-save-budget]').forEach((btn) => {
    btn.addEventListener('click', () => handleSaveBudgetRow(Number(btn.dataset.saveBudget)));
  });
}

function renderRulesTable() {
  const tbody = document.getElementById('rulesTableBody');
  if (state.reglas.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="muted" style="text-align:center;padding:1.5rem">Sin reglas configuradas.</td></tr>';
    return;
  }

  tbody.innerHTML = state.reglas
    .map((r, idx) => {
      const tipoClass = r.tipo === 'Lujo' ? 'badge-lujo' : r.tipo === 'Ahorro' ? 'badge-ahorro' : 'badge-basico';
      return `
        <tr>
          <td><code>${escapeHtml(r.patron)}</code></td>
          <td><strong>${escapeHtml(r.categoria)}</strong></td>
          <td><span class="badge ${tipoClass}">${escapeHtml(r.tipo)}</span></td>
          <td class="actions-col">
            <button class="btn btn-sm btn-danger" data-delete-rule="${idx}">Eliminar</button>
          </td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-delete-rule]').forEach((btn) => {
    btn.addEventListener('click', () => handleDeleteRule(Number(btn.dataset.deleteRule)));
  });
}

function openBalanceModal(focusIncome = false) {
  const targetMonth = getBalanceTargetMonth();
  const bal = getCurrentBalance();
  const monthExpenses = state.gastos.filter((g) => g.mes === targetMonth && g.tipo !== 'Ahorro');
  const gastosMes = Math.max(0, sum(monthExpenses, (g) => signedSpendAmount(g)));
  const totalIngresos = bal.ingresosQ1 + bal.ingresosQ2;
  const flujoMes = totalIngresos - gastosMes;

  const prevSavingsBal = !bal.rowIndex ? getLatestRecordedSavingsBalance() : null;
  document.getElementById('balanceMonthLabel').textContent = formatMonthLabel(targetMonth);
  document.getElementById('balIngresosQ1').value = bal.ingresosQ1;
  document.getElementById('balIngresosQ2').value = bal.ingresosQ2;
  document.getElementById('balMetaAhorro').value = bal.metaAhorro || prevSavingsBal?.metaAhorro || 0;
  document.getElementById('balAhorroAcum').value = bal.ahorroAcumulado || prevSavingsBal?.ahorroAcumulado || 0;
  document.getElementById('balLiquidez').value = bal.liquidez || prevSavingsBal?.liquidez || 0;
  document.getElementById('balNotas').value = bal.notas || '';

  document.getElementById('balanceSummaryList').innerHTML = `
    <div class="summary-row"><dt>Total ingresos (Q1 + Q2)</dt><dd>${money(totalIngresos)}</dd></div>
    <div class="summary-row"><dt>Gastos netos del mes</dt><dd>${money(gastosMes)}</dd></div>
    <div class="summary-row highlight"><dt>Ahorro estimado del mes</dt><dd>${money(flujoMes)}</dd></div>
  `;

  document.getElementById('balanceModal').showModal();
  if (focusIncome) {
    document.getElementById('balIngresosQ1').focus();
  }
}

async function quickUpdateExpenseCategory(gasto, newCat, newTipo) {
  gasto.categoria = newCat;
  gasto.tipo = newTipo;
  gasto.notas = String(gasto.notas || '').replace(/\[Revisar: comercio desconocido\]/g, '').trim();

  try {
    await sheets.batchUpdateValues([
      { range: `${SHEETS.GASTOS}!H${gasto.rowIndex}:I${gasto.rowIndex}`, values: [[newCat, newTipo]] },
      { range: `${SHEETS.GASTOS}!K${gasto.rowIndex}`, values: [[gasto.notas]] }
    ]);
    showToast(`Guardado: ${gasto.comercio} → ${newCat}`);
    renderAll();
  } catch (err) {
    showToast(`No se pudo guardar: ${sheets.sanitizeMessage(err?.message)}`, true);
    await syncFromGoogleSheets();
  }
}

async function handleConfirmNotDuplicate(gastoId) {
  const target = state.gastos.find((g) => g.id === gastoId);
  if (!target?.rowIndex) return;

  const { pairs } = detectPotentialDuplicates(state.gastos);
  const idsToVerify = new Set([target.id]);
  for (const p of pairs) {
    if (p.firstId === target.id) idsToVerify.add(p.secondId);
    if (p.secondId === target.id) idsToVerify.add(p.firstId);
  }

  const updates = [];
  for (const id of idsToVerify) {
    const g = state.gastos.find((x) => x.id === id);
    if (!g?.rowIndex) continue;
    const cleaned = String(g.notas || '')
      .replace(/\[Revisar:\s*posible duplicado\]/gi, '')
      .replace(/\[Verificado\]/gi, '')
      .trim();
    g.notas = cleaned ? `${cleaned} [Verificado]` : '[Verificado]';
    updates.push({ range: `${SHEETS.GASTOS}!K${g.rowIndex}`, values: [[g.notas]] });
  }

  setBusy(true);
  try {
    await sheets.batchUpdateValues(updates);
    state.duplicateIds = detectPotentialDuplicates(state.gastos).duplicateIds;
    renderAll();
    showToast('Confirmado como válido (ya no se marcará como duplicado).');
  } catch (err) {
    showToast(`No se pudo confirmar: ${sheets.sanitizeMessage(err?.message)}`, true);
    await syncFromGoogleSheets();
  } finally {
    setBusy(false);
  }
}

function openExpenseModal(gasto) {
  const modal = document.getElementById('expenseModal');
  const isEdit = Boolean(gasto);
  document.getElementById('expenseModalTitle').textContent = isEdit ? 'Editar movimiento' : 'Nuevo movimiento';
  document.getElementById('btnDeleteExpense').classList.toggle('hidden', !isEdit);
  document.getElementById('saveRuleBox').classList.toggle('hidden', !isEdit);

  populateCategorySelect(document.getElementById('expCategoria'), false);

  if (isEdit) {
    document.getElementById('expId').value = gasto.id;
    document.getElementById('expRowIndex').value = gasto.rowIndex;
    document.getElementById('expFecha').value = gasto.fecha;
    document.getElementById('expMonto').value = Math.abs(gasto.monto);
    document.getElementById('expComercio').value = gasto.comercio;
    document.getElementById('expCategoria').value = gasto.categoria;
    document.getElementById('expTipo').value = isRefundTransaction(gasto) ? 'Devolución' : gasto.tipo;
    document.getElementById('expTarjeta').value = gasto.tarjeta;
    document.getElementById('expNotas').value = gasto.notas;

    const createRuleCb = document.getElementById('expCreateRule');
    createRuleCb.checked = gasto.categoria === 'Por categorizar';
    document.getElementById('rulePatternWrap').classList.toggle('hidden', !createRuleCb.checked);
    document.getElementById('expRulePattern').value = suggestRulePattern(gasto.comercio);
  } else {
    document.getElementById('expId').value = '';
    document.getElementById('expRowIndex').value = '';
    document.getElementById('expFecha').value = new Date().toISOString().slice(0, 10);
    document.getElementById('expMonto').value = '';
    document.getElementById('expComercio').value = '';
    document.getElementById('expCategoria').value = getActiveCategories()[0] || 'Por categorizar';
    document.getElementById('expTipo').value = 'Básico';
    document.getElementById('expTarjeta').value = 'Manual';
    document.getElementById('expNotas').value = '';
    document.getElementById('expCreateRule').checked = false;
    document.getElementById('rulePatternWrap').classList.add('hidden');
  }

  modal.showModal();
}

async function handleSaveExpense(e) {
  e.preventDefault();
  const id = document.getElementById('expId').value;
  const fecha = document.getElementById('expFecha').value;
  const rawMonto = Math.abs(parseFloat(document.getElementById('expMonto').value) || 0);
  const comercio = document.getElementById('expComercio').value.trim();
  const categoria = document.getElementById('expCategoria').value;
  const tipo = document.getElementById('expTipo').value;
  const tarjeta = document.getElementById('expTarjeta').value.trim() || 'Manual';
  const notasRaw = document.getElementById('expNotas').value.trim();
  const notas = categoria !== 'Por categorizar' ? notasRaw.replace(/\[Revisar: comercio desconocido\]/g, '').trim() : notasRaw;
  const monto = tipo === 'Devolución' ? -rawMonto : rawMonto;

  const mes = fecha.slice(0, 7);
  const day = parseInt(fecha.slice(8, 10), 10) || 1;
  const quincena = day <= 15 ? 'Q1' : 'Q2';

  setBusy(true);
  try {
    if (id) {
      const gasto = state.gastos.find((g) => g.id === id);
      if (!gasto) return;
      Object.assign(gasto, { fecha, mes, quincena, comercio, monto, categoria, tipo, tarjeta, notas });

      await sheets.updateRange(`${SHEETS.GASTOS}!A${gasto.rowIndex}:L${gasto.rowIndex}`, [
        [gasto.id, gasto.fecha, gasto.hora, gasto.mes, gasto.quincena, gasto.comercio, gasto.monto, gasto.categoria, gasto.tipo, gasto.tarjeta, gasto.notas, gasto.origen]
      ]);

      const wantsRule = document.getElementById('expCreateRule').checked;
      const pattern = document.getElementById('expRulePattern').value.trim().toUpperCase();
      if (wantsRule && pattern && categoria !== 'Por categorizar') {
        await addRuleInternal(pattern, categoria, tipo === 'Devolución' ? 'Básico' : tipo);
        if (document.getElementById('expApplyExisting').checked) {
          await applySingleRuleToExisting(pattern, categoria, tipo === 'Devolución' ? 'Básico' : tipo);
        }
      }
      showToast('Movimiento actualizado.');
    } else {
      const newId = `MAN-${Date.now()}`;
      const hora = new Date().toTimeString().slice(0, 8);
      await sheets.appendRow(SHEETS.GASTOS, [newId, fecha, hora, mes, quincena, comercio, monto, categoria, tipo, tarjeta, notas, 'Manual']);
      showToast('Movimiento agregado.');
    }

    document.getElementById('expenseModal').close();
    await syncFromGoogleSheets();
  } catch (err) {
    showToast(`Error al guardar: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleDeleteExpense() {
  const id = document.getElementById('expId').value;
  const gasto = state.gastos.find((g) => g.id === id);
  if (!gasto) return;
  if (!window.confirm(`¿Eliminar "${gasto.comercio}" (${money(gasto.monto)})?`)) return;

  setBusy(true);
  try {
    await sheets.deleteRow(SHEETS.GASTOS, gasto.rowIndex);
    document.getElementById('expenseModal').close();
    await syncFromGoogleSheets();
    showToast('Movimiento eliminado.');
  } catch (err) {
    showToast(`Error al eliminar: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleSaveBudgetRow(idx) {
  const rowEl = document.querySelector(`tr[data-budget-idx="${idx}"]`);
  const pres = state.presupuestos[idx];
  if (!rowEl || !pres) return;

  const updated = {
    categoria: rowEl.querySelector('[data-field="categoria"]').value.trim(),
    limite: Math.max(0, parseFloat(rowEl.querySelector('[data-field="limite"]').value) || 0),
    tipoDefault: rowEl.querySelector('[data-field="tipoDefault"]').value,
    color: rowEl.querySelector('[data-field="color"]').value,
    activo: rowEl.querySelector('[data-field="activo"]').checked
  };

  setBusy(true);
  try {
    Object.assign(pres, updated);
    await sheets.updateRange(`${SHEETS.PRESUPUESTOS}!A${pres.rowIndex}:E${pres.rowIndex}`, [
      [updated.categoria, updated.limite, updated.tipoDefault, updated.color, updated.activo]
    ]);
    renderAll();
    showToast(`Categoría "${updated.categoria}" guardada.`);
  } catch (err) {
    showToast(`Error al guardar categoría: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleAddCategory(e) {
  e.preventDefault();
  const categoria = document.getElementById('catName').value.trim();
  const limite = Math.max(0, parseFloat(document.getElementById('catLimit').value) || 0);
  const tipoDefault = document.getElementById('catTipo').value;
  const color = document.getElementById('catColor').value;

  if (state.presupuestos.some((p) => p.categoria.toLowerCase() === categoria.toLowerCase())) {
    showToast('Ya existe esa categoría.', true);
    return;
  }

  setBusy(true);
  try {
    await sheets.appendRow(SHEETS.PRESUPUESTOS, [categoria, limite, tipoDefault, color, true]);
    document.getElementById('categoryModal').close();
    await syncFromGoogleSheets();
    showToast(`Categoría "${categoria}" creada.`);
  } catch (err) {
    showToast(`Error al crear categoría: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleAddRule(e) {
  e.preventDefault();
  const patron = document.getElementById('rulePattern').value.trim().toUpperCase();
  const categoria = document.getElementById('ruleCategory').value;
  const tipo = document.getElementById('ruleTipo').value;

  setBusy(true);
  try {
    await addRuleInternal(patron, categoria, tipo);
    document.getElementById('ruleModal').close();
    renderAll();
    showToast(`Regla "${patron}" guardada.`);
  } catch (err) {
    showToast(`Error al guardar regla: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function addRuleInternal(patron, categoria, tipo) {
  const existing = state.reglas.find((r) => r.patron.toUpperCase() === patron.toUpperCase());
  if (existing) {
    existing.categoria = categoria;
    existing.tipo = tipo;
    await sheets.updateRange(`${SHEETS.REGLAS}!A${existing.rowIndex}:C${existing.rowIndex}`, [[patron, categoria, tipo]]);
    return;
  }
  await sheets.appendRow(SHEETS.REGLAS, [patron, categoria, tipo]);
  await syncFromGoogleSheets();
}

async function handleDeleteRule(idx) {
  const rule = state.reglas[idx];
  if (!rule) return;
  if (!window.confirm(`¿Eliminar la regla "${rule.patron}"?`)) return;

  setBusy(true);
  try {
    await sheets.deleteRow(SHEETS.REGLAS, rule.rowIndex);
    await syncFromGoogleSheets();
    showToast('Regla eliminada.');
  } catch (err) {
    showToast(`Error al eliminar regla: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function applySingleRuleToExisting(patron, categoria, tipo) {
  const updates = [];
  for (const g of state.gastos) {
    if (g.comercio.toUpperCase().includes(patron) && g.categoria === 'Por categorizar') {
      const nextTipo = isRefundTransaction(g) ? 'Devolución' : tipo;
      const nextNotas = String(g.notas || '').replace(/\[Revisar: comercio desconocido\]/g, '').trim();
      g.categoria = categoria;
      g.tipo = nextTipo;
      g.notas = nextNotas;
      updates.push({ range: `${SHEETS.GASTOS}!H${g.rowIndex}:I${g.rowIndex}`, values: [[categoria, nextTipo]] });
      updates.push({ range: `${SHEETS.GASTOS}!K${g.rowIndex}`, values: [[nextNotas]] });
    }
  }
  if (updates.length > 0) await sheets.batchUpdateValues(updates);
}

async function handleApplyRulesToPending() {
  const updates = [];
  let count = 0;
  for (const g of state.gastos) {
    if (g.categoria !== 'Por categorizar') continue;
    const match = matchRule(g.comercio, state.reglas);
    if (match) {
      const nextTipo = isRefundTransaction(g) ? 'Devolución' : match.tipo;
      const nextNotas = String(g.notas || '').replace(/\[Revisar: comercio desconocido\]/g, '').trim();
      g.categoria = match.categoria;
      g.tipo = nextTipo;
      g.notas = nextNotas;
      updates.push({ range: `${SHEETS.GASTOS}!H${g.rowIndex}:I${g.rowIndex}`, values: [[match.categoria, nextTipo]] });
      updates.push({ range: `${SHEETS.GASTOS}!K${g.rowIndex}`, values: [[nextNotas]] });
      count++;
    }
  }

  if (count === 0) {
    showToast('Sin coincidencias nuevas para pendientes.');
    return;
  }

  setBusy(true);
  try {
    await sheets.batchUpdateValues(updates);
    renderAll();
    showToast(`Categorizados ${count} registros.`);
  } catch (err) {
    showToast(`Error al aplicar reglas: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleSaveBalance(e) {
  e.preventDefault();
  const targetMonth = getBalanceTargetMonth();
  const existing = state.balances.find((b) => b.mes === targetMonth);
  const payload = {
    mes: targetMonth,
    ingresosQ1: Math.max(0, parseFloat(document.getElementById('balIngresosQ1').value) || 0),
    ingresosQ2: Math.max(0, parseFloat(document.getElementById('balIngresosQ2').value) || 0),
    metaAhorro: Math.max(0, parseFloat(document.getElementById('balMetaAhorro').value) || 0),
    ahorroAcumulado: Math.max(0, parseFloat(document.getElementById('balAhorroAcum').value) || 0),
    liquidez: Math.max(0, parseFloat(document.getElementById('balLiquidez').value) || 0),
    notas: document.getElementById('balNotas').value.trim()
  };

  setBusy(true);
  try {
    if (existing) {
      Object.assign(existing, payload);
      await sheets.updateRange(`${SHEETS.BALANCE}!A${existing.rowIndex}:G${existing.rowIndex}`, [
        [payload.mes, payload.ingresosQ1, payload.ingresosQ2, payload.metaAhorro, payload.ahorroAcumulado, payload.liquidez, payload.notas]
      ]);
      renderAll();
    } else {
      await sheets.appendRow(SHEETS.BALANCE, [
        payload.mes, payload.ingresosQ1, payload.ingresosQ2, payload.metaAhorro, payload.ahorroAcumulado, payload.liquidez, payload.notas
      ]);
      await syncFromGoogleSheets();
    }
    document.getElementById('balanceModal').close();
    showToast('Balance guardado.');
  } catch (err) {
    showToast(`Error al guardar balance: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleInitMetasSheet() {
  setBusy(true);
  try {
    const created = await sheets.ensureMetasSheet();
    await syncFromGoogleSheets();
    showToast(created ? 'Hoja "Metas" creada.' : 'La hoja "Metas" ya existía.');
  } catch (err) {
    showToast(`Error al crear hoja Metas: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleApplySimulatedPlan() {
  const { diagnosis, simulation } = getCurrentPlanData();
  const activeCuts = simulation.cutDetails.filter((d) => d.cutPct > 0);
  if (activeCuts.length === 0) {
    showToast('Ajusta al menos un recorte antes de aplicar.', true);
    return;
  }

  if (!window.confirm(`¿Actualizar ${activeCuts.length} límite(s) en Presupuestos y fijar la Meta de ahorro en ${money(simulation.projectedMonthlySavings)}?`)) {
    return;
  }

  setBusy(true);
  try {
    const updates = [];
    for (const d of activeCuts) {
      const pres = state.presupuestos.find((p) => p.categoria === d.categoria);
      if (pres?.rowIndex) {
        updates.push({ range: `${SHEETS.PRESUPUESTOS}!B${pres.rowIndex}`, values: [[d.suggestedLimit]] });
      }
    }
    if (updates.length > 0) await sheets.batchUpdateValues(updates);

    const targetMonth = getBalanceTargetMonth();
    const existingBal = state.balances.find((b) => b.mes === targetMonth);
    const newMeta = Math.max(0, Math.round(simulation.projectedMonthlySavings * 100) / 100);
    if (existingBal?.rowIndex) {
      await sheets.updateRange(`${SHEETS.BALANCE}!D${existingBal.rowIndex}`, [[newMeta]]);
    } else if (diagnosis.avgIncome > 0) {
      await sheets.appendRow(SHEETS.BALANCE, [targetMonth, diagnosis.avgIncome / 2, diagnosis.avgIncome / 2, newMeta, 0, 0, '']);
    }

    state.planner.cuts = {};
    await syncFromGoogleSheets();
    showToast('Plan aplicado a Presupuestos y Balance.');
  } catch (err) {
    showToast(`Error al aplicar plan: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

const FINANCIAL_GOAL_CATS = ['Emergencia', 'Ahorro / Inversión', 'Viaje', 'Compra grande', 'Deuda'];
const PERSONAL_GOAL_CATS = ['Personal', 'Salud / Fitness', 'Estudio / Carrera', 'Hábito', 'Proyecto', 'Organización'];

function syncGoalModalKind(kind, selectedCat = '', deductsChecked = null) {
  const isPersonal = kind === 'personal';
  const catSel = document.getElementById('goalCategoria');
  const cats = isPersonal ? PERSONAL_GOAL_CATS : FINANCIAL_GOAL_CATS;
  catSel.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  if (selectedCat && cats.includes(selectedCat)) {
    catSel.value = selectedCat;
  }

  document.getElementById('goalObjetivoLabel').textContent = isPersonal ? 'Objetivo (ej: 100 si es %)' : 'Monto objetivo (USD)';
  document.getElementById('goalActualLabel').textContent = isPersonal ? 'Avance actual' : 'Apartado actual (USD)';
  document.getElementById('goalAporteField').classList.toggle('hidden', isPersonal);
  document.getElementById('goalUnitField').classList.toggle('hidden', !isPersonal);
  document.getElementById('goalDeductsWrap').classList.toggle('hidden', isPersonal);
  document.getElementById('goalAporte').required = !isPersonal;

  if (!isPersonal) {
    const isEmerg = String(catSel.value || '').toLowerCase().includes('emergencia');
    document.getElementById('goalDeductsFromSavings').checked = deductsChecked !== null ? Boolean(deductsChecked) : !isEmerg;
  }
}

function openGoalModal(meta, defaultKind = 'financial') {
  const modal = document.getElementById('goalModal');
  const deleteBtn = document.getElementById('btnDeleteGoal');
  if (meta) {
    const flags = parseGoalMetaFlags(meta);
    const kind = flags.isPersonal ? 'personal' : 'financial';
    document.getElementById('goalModalTitle').textContent = flags.isPersonal ? 'Editar meta personal' : 'Editar meta de ahorro';
    document.getElementById('goalKind').value = kind;
    syncGoalModalKind(kind, meta.categoria, !flags.isExternal && !flags.isEmergency);
    document.getElementById('goalId').value = meta.id;
    document.getElementById('goalRowIndex').value = meta.rowIndex || '';
    document.getElementById('goalNombre').value = meta.nombre;
    document.getElementById('goalPrioridad').value = meta.prioridad;
    document.getElementById('goalObjetivo').value = meta.montoObjetivo;
    document.getElementById('goalActual').value = meta.ahorroActual;
    document.getElementById('goalAporte').value = meta.aporteMensual;
    document.getElementById('goalUnit').value = flags.unit || '%';
    document.getElementById('goalFecha').value = meta.fechaObjetivo;
    document.getElementById('goalEstado').value = meta.estado;
    document.getElementById('goalNotas').value = flags.cleanNotes;
    deleteBtn.classList.remove('hidden');
  } else {
    document.getElementById('goalForm').reset();
    const isPersonal = defaultKind === 'personal';
    document.getElementById('goalModalTitle').textContent = isPersonal ? 'Nueva meta personal' : 'Nueva meta de ahorro';
    document.getElementById('goalKind').value = defaultKind;
    syncGoalModalKind(defaultKind, isPersonal ? 'Personal' : 'Compra grande', true);
    document.getElementById('goalId').value = '';
    document.getElementById('goalRowIndex').value = '';
    document.getElementById('goalObjetivo').value = isPersonal ? '100' : '';
    document.getElementById('goalActual').value = '0';
    document.getElementById('goalAporte').value = isPersonal ? '0' : '';
    document.getElementById('goalUnit').value = '%';
    document.getElementById('goalPrioridad').value = 'Media';
    document.getElementById('goalEstado').value = 'Activa';
    deleteBtn.classList.add('hidden');
  }
  modal.showModal();
}

function handleQuickAddEmergencyGoal() {
  const { diagnosis } = getCurrentPlanData();
  const target = Math.round(diagnosis.emergencyFund.months3);
  const current = target > 0 ? Math.min(target, Math.round(diagnosis.emergencyFund.currentCoverBase)) : 0;
  const suggestedAporte = diagnosis.targetAmounts.ahorro > 0 ? Math.round(diagnosis.targetAmounts.ahorro * 0.5) : 0;
  openGoalModal(null, 'financial');
  document.getElementById('goalNombre').value = 'Fondo de Emergencia (3 meses)';
  document.getElementById('goalCategoria').value = 'Emergencia';
  document.getElementById('goalDeductsFromSavings').checked = false;
  document.getElementById('goalPrioridad').value = 'Alta';
  document.getElementById('goalObjetivo').value = target > 0 ? target : '';
  document.getElementById('goalActual').value = current;
  document.getElementById('goalAporte').value = suggestedAporte > 0 ? suggestedAporte : '';
}

async function handleSaveGoal(e) {
  e.preventDefault();
  const existingRow = parseInt(document.getElementById('goalRowIndex').value, 10);
  const existingMeta = existingRow ? state.metas.find((m) => m.rowIndex === existingRow) : null;
  const existingFlags = existingMeta ? parseGoalMetaFlags(existingMeta) : null;

  const isPersonal = document.getElementById('goalKind').value === 'personal';
  const id = document.getElementById('goalId').value || `META-${Date.now()}`;
  const nombre = document.getElementById('goalNombre').value.trim();
  const categoria = document.getElementById('goalCategoria').value;
  const montoObjetivo = Math.max(0, parseFloat(document.getElementById('goalObjetivo').value) || (isPersonal ? 100 : 0));
  const ahorroActual = Math.max(0, parseFloat(document.getElementById('goalActual').value) || 0);
  const aporteMensual = isPersonal ? 0 : Math.max(0, parseFloat(document.getElementById('goalAporte').value) || 0);
  const fechaObjetivo = document.getElementById('goalFecha').value || '';
  const prioridad = document.getElementById('goalPrioridad').value;
  let estado = document.getElementById('goalEstado').value;
  if (ahorroActual >= montoObjetivo && montoObjetivo > 0) {
    estado = 'Completada';
  } else if (!isPersonal && estado === 'Completada' && !existingFlags?.isExecuted) {
    estado = ahorroActual > 0 ? 'En progreso' : 'Activa';
  }
  const rawNotas = document.getElementById('goalNotas').value.trim();
  const unit = document.getElementById('goalUnit').value.trim() || '%';
  const isEmergency = !isPersonal && String(categoria || '').toLowerCase().includes('emergencia');
  const deducts = !isPersonal && !isEmergency && document.getElementById('goalDeductsFromSavings').checked;
  const notas = isPersonal
    ? formatPersonalGoalNotes(rawNotas, unit)
    : formatFinancialGoalNotes(rawNotas, { external: !isEmergency && !deducts, executed: Boolean(existingFlags?.isExecuted) });

  const rowValues = [id, nombre, categoria, montoObjetivo, ahorroActual, aporteMensual, fechaObjetivo, prioridad, estado, notas];

  setBusy(true);
  try {
    if (!state.hasMetasSheet) await sheets.ensureMetasSheet();
    if (existingRow) {
      await sheets.updateRange(`${SHEETS.METAS}!A${existingRow}:J${existingRow}`, [rowValues]);
    } else {
      await sheets.appendRow(SHEETS.METAS, rowValues);
    }
    document.getElementById('goalModal').close();
    await syncFromGoogleSheets();
    showToast(`Meta "${nombre}" guardada.`);
  } catch (err) {
    showToast(`Error al guardar meta: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleQuickProgressPersonalGoal(goalId) {
  const meta = state.metas.find((m) => m.id === goalId);
  if (!meta?.rowIndex) return;
  const pInfo = parsePersonalGoalMeta(meta);
  const unit = pInfo.unit || '%';
  const defaultStep = unit === '%' ? '10' : '1';
  const raw = window.prompt(
    `¿Cuánto sumar al avance de "${meta.nombre}" (${unit})?\nActual: ${formatPersonalMeasure(meta.ahorroActual, unit)} de ${formatPersonalMeasure(meta.montoObjetivo, unit)}`,
    defaultStep
  );
  if (raw === null) return;
  const add = parseFloat(raw);
  if (!Number.isFinite(add) || add <= 0) {
    showToast('Ingresa un avance positivo válido.', true);
    return;
  }

  const nextActual = Math.min(meta.montoObjetivo || Infinity, Math.round((meta.ahorroActual + add) * 100) / 100);
  const nextEstado = meta.montoObjetivo > 0 && nextActual >= meta.montoObjetivo ? 'Completada' : 'En progreso';

  setBusy(true);
  try {
    await sheets.batchUpdateValues([
      { range: `${SHEETS.METAS}!E${meta.rowIndex}`, values: [[nextActual]] },
      { range: `${SHEETS.METAS}!I${meta.rowIndex}`, values: [[nextEstado]] }
    ]);
    await syncFromGoogleSheets();
    showToast(`Avance actualizado en "${meta.nombre}".`);
  } catch (err) {
    showToast(`Error al actualizar avance: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleCompletePersonalGoal(goalId) {
  const meta = state.metas.find((m) => m.id === goalId);
  if (!meta?.rowIndex) return;
  const nextActual = meta.montoObjetivo > 0 ? meta.montoObjetivo : Math.max(meta.ahorroActual, 100);

  setBusy(true);
  try {
    await sheets.batchUpdateValues([
      { range: `${SHEETS.METAS}!E${meta.rowIndex}`, values: [[nextActual]] },
      { range: `${SHEETS.METAS}!I${meta.rowIndex}`, values: [['Completada']] }
    ]);
    await syncFromGoogleSheets();
    showToast(`¡Meta "${meta.nombre}" completada!`);
  } catch (err) {
    showToast(`Error al completar meta: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function adjustBalanceAccumulatedSavings(delta) {
  const targetMonth = getBalanceTargetMonth();
  const existing = state.balances.find((b) => b.mes === targetMonth);
  const prevRef = getLatestRecordedSavingsBalance();
  const baseSavings = existing?.ahorroAcumulado > 0 ? existing.ahorroAcumulado : prevRef?.ahorroAcumulado || 0;
  const nextSavings = Math.max(0, Math.round((baseSavings + delta) * 100) / 100);

  if (existing?.rowIndex) {
    await sheets.updateRange(`${SHEETS.BALANCE}!E${existing.rowIndex}`, [[nextSavings]]);
  } else {
    await sheets.appendRow(SHEETS.BALANCE, [
      targetMonth,
      0,
      0,
      prevRef?.metaAhorro || 0,
      nextSavings,
      prevRef?.liquidez || 0,
      ''
    ]);
  }
  return { prevSavings: baseSavings, nextSavings };
}

async function handleQuickContributeGoal(goalId) {
  const meta = state.metas.find((m) => m.id === goalId);
  if (!meta?.rowIndex) return;
  const flags = parseGoalMetaFlags(meta);
  const raw = window.prompt(`Monto a aportar a "${meta.nombre}" (USD):`, meta.aporteMensual > 0 ? String(meta.aporteMensual) : '');
  if (raw === null) return;
  const add = parseFloat(raw);
  if (!Number.isFinite(add) || add <= 0) {
    showToast('Ingresa un monto positivo válido.', true);
    return;
  }

  let alsoAddToBalance = false;
  if (flags.deductsFromSavings) {
    alsoAddToBalance = window.confirm(
      `¿Sumar también ${money(add)} a tu Ahorro acumulado en Balance?\n\n• Aceptar = Dinero nuevo (sube Balance y sube esta meta)\n• Cancelar = Ya está en tu Balance (solo se aparta de tu ahorro libre)`
    );
  }

  const nextActual = Math.round((meta.ahorroActual + add) * 100) / 100;
  const nextEstado = nextActual >= meta.montoObjetivo && meta.montoObjetivo > 0 ? 'Completada' : 'En progreso';

  setBusy(true);
  try {
    await sheets.batchUpdateValues([
      { range: `${SHEETS.METAS}!E${meta.rowIndex}`, values: [[nextActual]] },
      { range: `${SHEETS.METAS}!I${meta.rowIndex}`, values: [[nextEstado]] }
    ]);
    if (alsoAddToBalance) {
      await adjustBalanceAccumulatedSavings(add);
    }
    await syncFromGoogleSheets();
    showToast(
      alsoAddToBalance
        ? `+${money(add)} sumados a "${meta.nombre}" y a tu Ahorro acumulado.`
        : `+${money(add)} apartados para "${meta.nombre}".`
    );
  } catch (err) {
    showToast(`Error al registrar aporte: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleExecuteAndDeductGoal(goalId) {
  const meta = state.metas.find((m) => m.id === goalId);
  if (!meta?.rowIndex) return;
  const flags = parseGoalMetaFlags(meta);
  const { simulation } = getCurrentPlanData();
  const currentTotal = simulation.savingsAllocation.totalSavings;
  const suggested = meta.montoObjetivo > 0 ? meta.montoObjetivo : meta.ahorroActual;

  const raw = window.prompt(
    `Monto final a descontar de tu Ahorro acumulado por "${meta.nombre}" (USD):\nAhorro acumulado actual: ${money(currentTotal)}`,
    String(suggested)
  );
  if (raw === null) return;
  const amount = parseFloat(raw);
  if (!Number.isFinite(amount) || amount <= 0) {
    showToast('Ingresa un monto positivo válido.', true);
    return;
  }

  const projectedAfter = Math.max(0, Math.round((currentTotal - amount) * 100) / 100);
  const ok = window.confirm(
    `Se descontará ${money(amount)} de tu Ahorro acumulado (${money(currentTotal)} → ${money(projectedAfter)}) y "${meta.nombre}" quedará marcada como Ejecutada.\n\n¿Confirmar?`
  );
  if (!ok) return;

  const nextNotes = formatFinancialGoalNotes(flags.cleanNotes, { external: flags.isExternal, executed: true });
  const finalSaved = Math.max(meta.ahorroActual, meta.montoObjetivo || amount);

  setBusy(true);
  try {
    await adjustBalanceAccumulatedSavings(-amount);
    await sheets.batchUpdateValues([
      { range: `${SHEETS.METAS}!E${meta.rowIndex}`, values: [[finalSaved]] },
      { range: `${SHEETS.METAS}!I${meta.rowIndex}`, values: [['Completada']] },
      { range: `${SHEETS.METAS}!J${meta.rowIndex}`, values: [[nextNotes]] }
    ]);
    await syncFromGoogleSheets();
    showToast(`Meta "${meta.nombre}" ejecutada y ${money(amount)} descontados del ahorro.`);
  } catch (err) {
    showToast(`Error al descontar meta: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

async function handleDeleteGoal() {
  const rowIndex = parseInt(document.getElementById('goalRowIndex').value, 10);
  const nombre = document.getElementById('goalNombre').value;
  if (!rowIndex) return;
  if (!window.confirm(`¿Eliminar la meta "${nombre}"?`)) return;

  setBusy(true);
  try {
    await sheets.deleteRow(SHEETS.METAS, rowIndex);
    document.getElementById('goalModal').close();
    await syncFromGoogleSheets();
    showToast('Meta eliminada.');
  } catch (err) {
    showToast(`Error al eliminar meta: ${sheets.sanitizeMessage(err?.message)}`, true);
  } finally {
    setBusy(false);
  }
}

function openAiExportModal() {
  refreshAiExportPreview();
  document.getElementById('aiExportModal').showModal();
}

function refreshAiExportPreview() {
  const mode = document.querySelector('input[name="aiExportMode"]:checked')?.value || 'full';
  const { diagnosis, simulation } = getCurrentPlanData();
  const currentBal = getCurrentBalance();
  const totalMonthlyBudget = sum(
    state.presupuestos.filter((p) => p.activo && p.limite > 0),
    (p) => p.limite
  );
  document.getElementById('aiExportText').value = generateAiSummaryMarkdown(diagnosis, simulation, state.metas, {
    anonymized: mode === 'anon',
    currentContext: {
      totalMonthlyBudget,
      currentMonthLabel: currentBal.mes,
      currentMonthIncome: currentBal.ingresosQ1 + currentBal.ingresosQ2,
      currentMonthSavingsGoal: currentBal.metaAhorro
    }
  });
}

async function handleCopyAiSummary() {
  const txt = document.getElementById('aiExportText').value;
  try {
    await navigator.clipboard.writeText(txt);
    showToast('Resumen copiado.');
  } catch {
    const area = document.getElementById('aiExportText');
    area.select();
    document.execCommand('copy');
    showToast('Resumen copiado.');
  }
}

function populateCategorySelect(selectEl, includeAll) {
  const prev = selectEl.value;
  const cats = getActiveCategories();
  const options = [];
  if (includeAll) options.push('<option value="ALL">Todas las categorías</option>');
  for (const c of cats) {
    options.push(`<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`);
  }
  selectEl.innerHTML = options.join('');
  if (prev && [...selectEl.options].some((o) => o.value === prev)) {
    selectEl.value = prev;
  }
}

function matchRule(comercio, reglas) {
  const upper = String(comercio || '').toUpperCase();
  let best = null;
  for (const r of reglas) {
    const p = String(r.patron || '').toUpperCase().trim();
    if (p && upper.includes(p)) {
      if (!best || p.length > best.patron.length) best = r;
    }
  }
  return best;
}

function sum(arr, fn) {
  return arr.reduce((acc, x) => acc + Number(fn(x) || 0), 0);
}

function money(n) {
  const val = Number(n || 0);
  const sign = val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatMonthLabel(ym) {
  const [y, m] = String(ym || '').split('-').map(Number);
  if (!y || !m) return ym;
  const label = new Date(y, m - 1, 1).toLocaleDateString('es', { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function computeRemainingDaysInMonth(ym) {
  const [y, m] = String(ym || '').split('-').map(Number);
  if (!y || !m) return 0;
  const today = new Date();
  const daysInMonth = new Date(y, m, 0).getDate();
  if (today.getFullYear() === y && today.getMonth() + 1 === m) {
    return Math.max(1, daysInMonth - today.getDate() + 1);
  }
  return 0;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setBusy(busy) {
  document.body.style.cursor = busy ? 'progress' : '';
  const syncBtn = document.getElementById('btnSync');
  if (syncBtn) syncBtn.disabled = busy;
}

let toastTimer = null;
function showToast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.style.background = isError ? '#991b1b' : '#14221a';
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
}
