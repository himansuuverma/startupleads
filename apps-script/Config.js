/**
 * Config.gs — Central configuration, secrets loader, Profile reader, normalization, and runtime guard.
 */

const TABS = {
  QUEUE: 'Queue',
  DONE: 'Done',
  LEADS: 'Leads',
  QUERIES: 'Queries',
  CONFIG: 'Config',
  LOGS: 'Logs',
  PROFILE: 'Profile',
};

const DEFAULT_CONFIG = {
  BATCH_SIZE: 3,
  MIN_QUEUE_THRESHOLD: 5,
  DISCOVERY_COOLDOWN_HOURS: 24,
  LAST_DISCOVERY_AT: '',
  DISCOVERY_QUERY_INDEX: 0,
  MAX_RUNTIME_SECONDS: 270,
  SEND_TELEGRAM: true,
  ENABLE_EMAIL_VERIFY: false,
  ENABLE_JINA_SCRAPE: true,
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  ENABLE_OUTREACH_COPY: true,
  EMAIL_MODE: 'DRAFT', // OFF | DRAFT | AUTO_SEND
  MAX_EMAILS_PER_STARTUP: 6,
  MAX_EMAILS_PER_DAY: 20,
  EMAILS_SENT_TODAY: 0,
  EMAILS_SENT_DATE: '',
};

const Config = {
  /**
   * Read API keys & IDs from Apps Script PropertiesService (never stored in code).
   */
  getSecrets() {
    const props = PropertiesService.getScriptProperties().getProperties();
    return {
      SERPER_API_KEY: (props.SERPER_API_KEY || '').trim(),
      TELEGRAM_BOT_TOKEN: (props.TELEGRAM_BOT_TOKEN || '').trim(),
      TELEGRAM_CHAT_ID: (props.TELEGRAM_CHAT_ID || '').trim(),
      GEMINI_API_KEY: (props.GEMINI_API_KEY || '').trim(),
      QEV_API_KEY: (props.QEV_API_KEY || '').trim(),
      SERPAPI_KEY: (props.SERPAPI_KEY || '').trim(),
      JINA_API_KEY: (props.JINA_API_KEY || '').trim(),
      RESUME_FILE_ID: (props.RESUME_FILE_ID || '').trim(),
    };
  },

  /**
   * Read runtime knobs from the Config tab with safe type coercion and defaults.
   */
  getAll() {
    const cfg = Object.assign({}, DEFAULT_CONFIG);
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.CONFIG);
    if (!sheet || sheet.getLastRow() < 2) return cfg;

    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
    rows.forEach(([rawKey, rawVal]) => {
      const key = String(rawKey || '').trim();
      if (!key) return;
      cfg[key] = this._coerce(key, rawVal);
    });
    return cfg;
  },

  /**
   * Read candidate dossier from the Profile tab as a key-value object.
   */
  getProfile() {
    const profile = {};
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.PROFILE);
    if (!sheet || sheet.getLastRow() < 2) return profile;

    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
    rows.forEach(([rawField, rawVal]) => {
      const field = String(rawField || '').trim();
      if (!field) return;
      profile[field] = String(rawVal || '').trim();
    });
    return profile;
  },

  /**
   * Update a single key in the Config tab.
   */
  set(key, value) {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.CONFIG);
    if (!sheet) throw new Error(`Missing tab: ${TABS.CONFIG}`);

    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      const keys = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (let i = 0; i < keys.length; i++) {
        if (String(keys[i][0] || '').trim() === key) {
          sheet.getRange(i + 2, 2).setValue(value);
          SpreadsheetApp.flush();
          return;
        }
      }
    }
    sheet.appendRow([key, value, 'Auto-created by script']);
    SpreadsheetApp.flush();
  },

  _coerce(key, val) {
    if (val === '' || val === null || val === undefined) {
      return key in DEFAULT_CONFIG ? DEFAULT_CONFIG[key] : '';
    }
    const boolKeys = ['SEND_TELEGRAM', 'ENABLE_EMAIL_VERIFY', 'ENABLE_JINA_SCRAPE', 'ENABLE_OUTREACH_COPY'];
    if (boolKeys.indexOf(key) !== -1) {
      if (typeof val === 'boolean') return val;
      return String(val).trim().toUpperCase() === 'TRUE';
    }
    const numKeys = [
      'BATCH_SIZE',
      'MIN_QUEUE_THRESHOLD',
      'DISCOVERY_COOLDOWN_HOURS',
      'DISCOVERY_QUERY_INDEX',
      'MAX_RUNTIME_SECONDS',
      'MAX_EMAILS_PER_STARTUP',
      'MAX_EMAILS_PER_DAY',
      'EMAILS_SENT_TODAY',
    ];
    if (numKeys.indexOf(key) !== -1) {
      const n = Number(val);
      return isNaN(n) ? DEFAULT_CONFIG[key] : n;
    }
    return String(val).trim();
  },

  normalizeName(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/\b(inc|llc|ltd|limited|corp|corporation|pvt|private|labs|technologies|tech|ai|hq|io)\b\.?/g, '')
      .replace(/[^a-z0-9]+/g, '')
      .trim();
  },

  extractDomain(urlOrDomain) {
    if (!urlOrDomain) return '';
    let s = String(urlOrDomain).trim().toLowerCase();
    s = s.replace(/^https?:\/\//, '').replace(/^www\./, '');
    s = s.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
  },

  isTimeAlmostUp(startMs, maxSeconds) {
    const elapsedSec = (Date.now() - startMs) / 1000;
    return elapsedSec >= (maxSeconds || DEFAULT_CONFIG.MAX_RUNTIME_SECONDS);
  },
};