export const STORAGE_KEY = 'dashboard_sheets_config_v1';

export const SHEETS = {
  GASTOS: 'Gastos',
  PRESUPUESTOS: 'Presupuestos',
  REGLAS: 'Reglas',
  BALANCE: 'Balance',
  METAS: 'Metas',
  SYNC_LOG: 'Sync_Log'
};

// drive.file solo permite acceder a archivos creados por la app; para hojas creadas por el usuario se requiere spreadsheets.
export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

export function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { clientId: '', spreadsheetId: '' };
    const parsed = JSON.parse(raw);
    return {
      clientId: String(parsed.clientId || '').trim(),
      spreadsheetId: String(parsed.spreadsheetId || '').trim()
    };
  } catch {
    return { clientId: '', spreadsheetId: '' };
  }
}

export function saveConfig({ clientId, spreadsheetId }) {
  const cleanId = extractSpreadsheetId(spreadsheetId);
  const cfg = {
    clientId: String(clientId || '').trim(),
    spreadsheetId: cleanId
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  return cfg;
}

export function extractSpreadsheetId(input) {
  const str = String(input || '').trim();
  const match = str.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : str;
}

export function suggestRulePattern(comercio) {
  return String(comercio || '')
    .toUpperCase()
    .replace(/^[A-Z0-9]{2,10}\*\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28)
    .trim();
}
