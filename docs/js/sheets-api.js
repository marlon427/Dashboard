import { GOOGLE_SCOPE, SHEETS } from './config.js?v=20270102-7';

const BASE_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
const SHEET_CAPS_KEY = 'dashboard_sheet_caps_v1';

function loadSheetCaps() {
  try {
    const raw = localStorage.getItem(SHEET_CAPS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.hasMetas === 'boolean' && typeof parsed?.hasSyncLog === 'boolean') {
      return { hasMetas: parsed.hasMetas, hasSyncLog: parsed.hasSyncLog };
    }
    return null;
  } catch {
    return null;
  }
}

function saveSheetCaps(caps) {
  try {
    localStorage.setItem(
      SHEET_CAPS_KEY,
      JSON.stringify({ hasMetas: Boolean(caps?.hasMetas), hasSyncLog: Boolean(caps?.hasSyncLog) })
    );
  } catch {
    // Ignorar errores de cuota de almacenamiento
  }
}

function clearSheetCaps() {
  try {
    localStorage.removeItem(SHEET_CAPS_KEY);
  } catch {
    // Ignorar
  }
}

export class GoogleSheetsClient {
  constructor() {
    this.clientId = '';
    this.spreadsheetId = '';
    // Access token vive únicamente en memoria durante la sesión.
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.tokenClient = null;
    this._pendingAuth = null;
    this.sheetIds = {};
  }

  configure({ clientId, spreadsheetId }) {
    const nextClientId = String(clientId || '').trim();
    const nextSheetId = String(spreadsheetId || '').trim();
    const clientChanged = this.clientId !== nextClientId;
    const sheetChanged = Boolean(this.spreadsheetId && this.spreadsheetId !== nextSheetId);

    this.clientId = nextClientId;
    this.spreadsheetId = nextSheetId;
    if (clientChanged) {
      this.tokenClient = null;
      this.accessToken = null;
      this.tokenExpiresAt = 0;
    }
    if (sheetChanged) {
      this.sheetIds = {};
      clearSheetCaps();
    }
  }

  isConfigured() {
    return Boolean(this.clientId && this.spreadsheetId);
  }

  isSignedIn() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt - 15000);
  }

  sanitizeMessage(raw) {
    let text = String(raw || 'Error inesperado de comunicación.');
    if (this.accessToken) {
      text = text.split(this.accessToken).join('[TOKEN]');
    }
    if (this.spreadsheetId && this.spreadsheetId.length >= 10) {
      text = text.split(this.spreadsheetId).join('[SHEET_ID]');
    }
    if (this.clientId && this.clientId.length >= 10) {
      text = text.split(this.clientId).join('[CLIENT_ID]');
    }
    return text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [TOKEN]');
  }

  ensureTokenClient() {
    if (!this.tokenClient && window.google?.accounts?.oauth2 && this.clientId) {
      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: GOOGLE_SCOPE,
        callback: (resp) => {
          const pending = this._pendingAuth;
          this._pendingAuth = null;
          if (!pending) return;
          if (resp.error) {
            pending.reject(new Error(`Error de autenticación (${resp.error}). Vuelve a iniciar sesión.`));
            return;
          }
          this.accessToken = resp.access_token;
          this.tokenExpiresAt = Date.now() + Number(resp.expires_in || 3600) * 1000;
          pending.resolve(this.accessToken);
        },
        error_callback: () => {
          const pending = this._pendingAuth;
          this._pendingAuth = null;
          if (pending) {
            pending.reject(new Error('No se completó el inicio de sesión con Google.'));
          }
        }
      });
    }
    return this.tokenClient;
  }

  async signIn({ prompt = '' } = {}) {
    if (!this.isConfigured()) {
      throw new Error('Configura primero tu Client ID y el ID de tu Google Sheet.');
    }
    if (!window.google?.accounts?.oauth2) {
      await waitForGoogleIdentity();
    }

    const tokenClient = this.ensureTokenClient();
    return new Promise((resolve, reject) => {
      this._pendingAuth = { resolve, reject };
      tokenClient.requestAccessToken({ prompt });
    });
  }

  signOut() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken);
      } catch {
        // Ignorar si el token ya expiró
      }
    }
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.sheetIds = {};
  }

  async ensureToken() {
    if (this.isSignedIn()) return this.accessToken;
    return this.signIn({ prompt: '' });
  }

  async request(path, options = {}, retried = false) {
    const token = await this.ensureToken();
    let res;
    try {
      res = await fetch(`${BASE_URL}/${encodeURIComponent(this.spreadsheetId)}${path}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(options.headers || {})
        }
      });
    } catch {
      throw new Error('Sin conexión con Google Sheets. Verifica tu red e intenta de nuevo.');
    }

    if (res.status === 401 && !retried) {
      this.accessToken = null;
      this.tokenExpiresAt = 0;
      try {
        await this.signIn({ prompt: '' });
        return this.request(path, options, true);
      } catch {
        throw new Error('Tu sesión de Google expiró. Haz clic en "Conexión" o vuelve a iniciar sesión.');
      }
    }

    if (!res.ok) {
      if (res.status === 403) {
        throw new Error('Acceso denegado a la hoja. Verifica permisos OAuth y usuarios de prueba.');
      }
      if (res.status === 404) {
        throw new Error('No se encontró la hoja configurada. Verifica el ID en Configuración.');
      }
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        detail = this.sanitizeMessage(errJson?.error?.message || detail);
      } catch {
        // Mantener código HTTP
      }
      throw new Error(detail);
    }

    return res.json();
  }

  async loadMetadata() {
    const data = await this.request('?fields=sheets.properties(sheetId,title)');
    this.sheetIds = {};
    for (const sheet of data.sheets || []) {
      const props = sheet.properties;
      if (props?.title) {
        this.sheetIds[props.title] = props.sheetId;
      }
    }
    saveSheetCaps({
      hasMetas: this.sheetIds[SHEETS.METAS] !== undefined,
      hasSyncLog: this.sheetIds[SHEETS.SYNC_LOG] !== undefined
    });
  }

  async _fetchBatchRanges(hasMetasSheet, hasSyncLogSheet) {
    const ranges = [
      `${SHEETS.GASTOS}!A2:L`,
      `${SHEETS.PRESUPUESTOS}!A2:E`,
      `${SHEETS.REGLAS}!A2:C`,
      `${SHEETS.BALANCE}!A2:G`
    ];
    let metasIdx = -1;
    let syncLogIdx = -1;
    if (hasMetasSheet) {
      metasIdx = ranges.length;
      ranges.push(`${SHEETS.METAS}!A2:J`);
    }
    if (hasSyncLogSheet) {
      syncLogIdx = ranges.length;
      ranges.push(`${SHEETS.SYNC_LOG}!A2:G`);
    }

    const query = ranges.map((r) => `ranges=${encodeURIComponent(r)}`).join('&');
    const data = await this.request(`/values:batchGet?${query}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
    return { vr: data.valueRanges || [], metasIdx, syncLogIdx };
  }

  async loadAll() {
    const cachedCaps = loadSheetCaps();
    let hasMetasSheet;
    let hasSyncLogSheet;
    let batchResult;

    if (cachedCaps) {
      hasMetasSheet = cachedCaps.hasMetas;
      hasSyncLogSheet = cachedCaps.hasSyncLog;
      // Refresca metadata en paralelo (sin bloquear el batchGet) para mantener sheetIds y banderas al día.
      const metaPromise = this.loadMetadata().catch(() => null);
      try {
        batchResult = await this._fetchBatchRanges(hasMetasSheet, hasSyncLogSheet);
      } catch {
        // Si alguna hoja opcional cambió/fue eliminada, reintenta con metadata fresca.
        clearSheetCaps();
        await metaPromise;
        if (Object.keys(this.sheetIds).length === 0) {
          await this.loadMetadata();
        }
        hasMetasSheet = this.sheetIds[SHEETS.METAS] !== undefined;
        hasSyncLogSheet = this.sheetIds[SHEETS.SYNC_LOG] !== undefined;
        batchResult = await this._fetchBatchRanges(hasMetasSheet, hasSyncLogSheet);
      }
    } else {
      await this.loadMetadata();
      hasMetasSheet = this.sheetIds[SHEETS.METAS] !== undefined;
      hasSyncLogSheet = this.sheetIds[SHEETS.SYNC_LOG] !== undefined;
      batchResult = await this._fetchBatchRanges(hasMetasSheet, hasSyncLogSheet);
    }

    const { vr, metasIdx, syncLogIdx } = batchResult;

    const gastos = (vr[0]?.values || [])
      .map((row, idx) => parseGastoRow(row, idx + 2))
      .filter((g) => g.comercio || g.monto !== 0);

    const presupuestos = (vr[1]?.values || [])
      .map((row, idx) => parsePresupuestoRow(row, idx + 2))
      .filter((p) => p.categoria);

    const reglas = (vr[2]?.values || [])
      .map((row, idx) => parseReglaRow(row, idx + 2))
      .filter((r) => r.patron && r.categoria);

    const balances = (vr[3]?.values || [])
      .map((row, idx) => parseBalanceRow(row, idx + 2))
      .filter((b) => b.mes);

    const metas =
      metasIdx >= 0
        ? (vr[metasIdx]?.values || [])
            .map((row, idx) => parseMetaRow(row, idx + 2))
            .filter((m) => m.nombre)
        : [];

    const syncLogs =
      syncLogIdx >= 0
        ? (vr[syncLogIdx]?.values || [])
            .map((row, idx) => parseSyncLogRow(row, idx + 2))
            .filter((s) => s.timestamp)
            .slice(-15)
            .reverse()
        : [];

    return { gastos, presupuestos, reglas, balances, metas, hasMetasSheet, syncLogs, hasSyncLogSheet };
  }

  async ensureMetasSheet() {
    await this.loadMetadata();
    if (this.sheetIds[SHEETS.METAS] !== undefined) {
      return false;
    }
    await this.request(':batchUpdate', {
      method: 'POST',
      body: JSON.stringify({
        requests: [
          {
            addSheet: {
              properties: {
                title: SHEETS.METAS,
                gridProperties: { frozenRowCount: 1 }
              }
            }
          }
        ]
      })
    });
    await this.loadMetadata();
    await this.updateRange(`${SHEETS.METAS}!A1:J1`, [
      ['ID', 'Nombre', 'Categoria', 'Monto_Objetivo', 'Ahorro_Actual', 'Aporte_Mensual', 'Fecha_Objetivo', 'Prioridad', 'Estado', 'Notas']
    ]);
    return true;
  }

  async appendRow(sheetName, values) {
    const range = encodeURIComponent(`${sheetName}!A:L`);
    return this.request(`/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
      method: 'POST',
      body: JSON.stringify({ values: [values] })
    });
  }

  async updateRange(rangeA1, values) {
    const encoded = encodeURIComponent(rangeA1);
    return this.request(`/values/${encoded}?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      body: JSON.stringify({ values })
    });
  }

  async batchUpdateValues(updates) {
    if (!updates.length) return;
    return this.request('/values:batchUpdate', {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: updates
      })
    });
  }

  async deleteRow(sheetName, rowIndex1Based) {
    if (this.sheetIds[sheetName] === undefined) {
      await this.loadMetadata();
    }
    const sheetId = this.sheetIds[sheetName];
    if (sheetId === undefined) {
      throw new Error(`No se encontró la hoja "${sheetName}".`);
    }
    return this.request(':batchUpdate', {
      method: 'POST',
      body: JSON.stringify({
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'ROWS',
                startIndex: rowIndex1Based - 1,
                endIndex: rowIndex1Based
              }
            }
          }
        ]
      })
    });
  }
}

function waitForGoogleIdentity(timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (window.google?.accounts?.oauth2) {
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error('No se pudo cargar Google Identity Services. Verifica tu conexión.'));
      } else {
        setTimeout(check, 150);
      }
    };
    check();
  });
}

function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const cleaned = String(v || '').replace(/[$,\s]/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function normalizeDate(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return s.slice(0, 10);
}

function parseGastoRow(row, rowIndex) {
  const fecha = normalizeDate(row[1]);
  const day = parseInt(fecha.slice(8, 10), 10) || 1;
  const mes = String(row[3] || fecha.slice(0, 7)).trim();
  const quincena = String(row[4] || (day <= 15 ? 'Q1' : 'Q2')).trim();

  return {
    rowIndex,
    id: String(row[0] || `row-${rowIndex}`),
    fecha,
    hora: String(row[2] || '00:00:00'),
    mes,
    quincena,
    comercio: String(row[5] || '').trim(),
    monto: toNumber(row[6]),
    categoria: String(row[7] || 'Por categorizar').trim() || 'Por categorizar',
    tipo: String(row[8] || 'Básico').trim() || 'Básico',
    tarjeta: String(row[9] || '').trim(),
    notas: String(row[10] || '').trim(),
    origen: String(row[11] || 'Manual').trim()
  };
}

function parsePresupuestoRow(row, rowIndex) {
  const activoRaw = row[4];
  const activo = activoRaw === undefined ? true : String(activoRaw).toLowerCase() !== 'false' && activoRaw !== false;
  return {
    rowIndex,
    categoria: String(row[0] || '').trim(),
    limite: toNumber(row[1]),
    tipoDefault: String(row[2] || 'Básico').trim(),
    color: String(row[3] || '#10b981').trim() || '#10b981',
    activo
  };
}

function parseReglaRow(row, rowIndex) {
  return {
    rowIndex,
    patron: String(row[0] || '').trim(),
    categoria: String(row[1] || '').trim(),
    tipo: String(row[2] || 'Básico').trim()
  };
}

function parseBalanceRow(row, rowIndex) {
  return {
    rowIndex,
    mes: String(row[0] || '').trim(),
    ingresosQ1: toNumber(row[1]),
    ingresosQ2: toNumber(row[2]),
    metaAhorro: toNumber(row[3]),
    ahorroAcumulado: toNumber(row[4]),
    liquidez: toNumber(row[5]),
    notas: String(row[6] || '').trim()
  };
}

function parseMetaRow(row, rowIndex) {
  return {
    rowIndex,
    id: String(row[0] || `meta-${rowIndex}`),
    nombre: String(row[1] || '').trim(),
    categoria: String(row[2] || 'General').trim() || 'General',
    montoObjetivo: toNumber(row[3]),
    ahorroActual: toNumber(row[4]),
    aporteMensual: toNumber(row[5]),
    fechaObjetivo: String(row[6] || '').trim(),
    prioridad: String(row[7] || 'Media').trim() || 'Media',
    estado: String(row[8] || 'Activa').trim() || 'Activa',
    notas: String(row[9] || '').trim()
  };
}

function parseSyncLogRow(row, rowIndex) {
  return {
    rowIndex,
    timestamp: String(row[0] || '').trim(),
    estado: String(row[1] || 'OK').trim(),
    nuevos: toNumber(row[2]),
    pendientes: toNumber(row[3]),
    duplicados: toNumber(row[4]),
    errores: toNumber(row[5]),
    detalle: String(row[6] || '').trim()
  };
}
