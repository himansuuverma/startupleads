/**
 * SheetStore.gs — Decoupled storage adapter for Queue, Done, Leads, Queries, and Logs.
 */

const SheetStore = {
  _sheet(name) {
    const s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
    if (!s) throw new Error(`Required sheet tab not found: ${name}`);
    return s;
  },

  withLock(fn, timeoutMs) {
    const lock = LockService.getScriptLock();
    const acquired = lock.tryLock(timeoutMs || 15000);
    if (!acquired) {
      this.log('System', 'WARN', '', 'Skipped run: another pipeline execution currently holds the script lock.');
      return null;
    }
    try {
      return fn();
    } finally {
      SpreadsheetApp.flush();
      lock.releaseLock();
    }
  },

  // -------------------- QUEUE --------------------

  getQueueCount() {
    const sheet = this._sheet(TABS.QUEUE);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return 0;
    const names = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    return names.filter((r) => String(r[0] || '').trim() !== '').length;
  },

  peekQueueBatch(limit) {
    const sheet = this._sheet(TABS.QUEUE);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return [];

    const values = sheet.getRange(2, 1, lastRow - 1, 4).getValues();
    const batch = [];
    for (let i = 0; i < values.length && batch.length < limit; i++) {
      const companyName = String(values[i][0] || '').trim();
      if (!companyName) continue;
      batch.push({
        rowNumber: i + 2,
        company_name: companyName,
        source: String(values[i][1] || 'manual').trim(),
        hint_url: String(values[i][2] || '').trim(),
        added_at: values[i][3] || '',
      });
    }
    return batch;
  },

  removeQueueRows(rowNumbers) {
    if (!rowNumbers || rowNumbers.length === 0) return;
    const sheet = this._sheet(TABS.QUEUE);
    const sortedDesc = rowNumbers.slice().sort((a, b) => b - a);
    sortedDesc.forEach((rowNum) => {
      if (rowNum >= 2 && rowNum <= sheet.getLastRow()) {
        sheet.deleteRow(rowNum);
      }
    });
    SpreadsheetApp.flush();
  },

  getKnownKeys() {
    const keys = new Set();

    const doneSheet = this._sheet(TABS.DONE);
    if (doneSheet.getLastRow() >= 2) {
      const doneVals = doneSheet.getRange(2, 1, doneSheet.getLastRow() - 1, 3).getValues();
      doneVals.forEach(([normKey, compName, domain]) => {
        if (normKey) keys.add(String(normKey).trim().toLowerCase());
        const n = Config.normalizeName(compName);
        if (n) keys.add(n);
        const d = Config.extractDomain(domain);
        if (d) keys.add(d);
      });
    }

    const queueSheet = this._sheet(TABS.QUEUE);
    if (queueSheet.getLastRow() >= 2) {
      const qVals = queueSheet.getRange(2, 1, queueSheet.getLastRow() - 1, 3).getValues();
      qVals.forEach(([compName, , hintUrl]) => {
        const n = Config.normalizeName(compName);
        if (n) keys.add(n);
        const d = Config.extractDomain(hintUrl);
        if (d) keys.add(d);
      });
    }

    return keys;
  },

  appendToQueue(items) {
    if (!items || items.length === 0) return 0;
    const known = this.getKnownKeys();
    const nowIso = new Date().toISOString();
    const rowsToAdd = [];

    items.forEach((item) => {
      const name = String(item.company_name || '').trim();
      if (!name) return;
      const normName = Config.normalizeName(name);
      const domain = Config.extractDomain(item.hint_url || '');
      if (!normName || known.has(normName) || (domain && known.has(domain))) return;

      known.add(normName);
      if (domain) known.add(domain);
      rowsToAdd.push([name, item.source || 'discovery', item.hint_url || '', nowIso]);
    });

    if (rowsToAdd.length === 0) return 0;
    const sheet = this._sheet(TABS.QUEUE);
    sheet.getRange(sheet.getLastRow() + 1, 1, rowsToAdd.length, 4).setValues(rowsToAdd);
    SpreadsheetApp.flush();
    return rowsToAdd.length;
  },

  // -------------------- DONE & LEADS --------------------

  appendDone(record) {
    const sheet = this._sheet(TABS.DONE);
    const domain = Config.extractDomain(record.domain || record.website_url || '');
    const normKey = domain || Config.normalizeName(record.company_name);
    const row = [
      normKey,
      record.company_name || '',
      domain,
      record.website_url || '',
      record.careers_url || '',
      record.summary || '',
      record.status || 'ENRICHED',
      Number(record.leads_found || 0),
      false,
      new Date().toISOString(),
      record.error_note || '',
    ];
    const nextRow = sheet.getLastRow() + 1;
    sheet.getRange(nextRow, 1, 1, row.length).setValues([row]);
    SpreadsheetApp.flush();
    return nextRow;
  },

  markDoneTgSent(rowNumber) {
    const sheet = this._sheet(TABS.DONE);
    sheet.getRange(rowNumber, 9).setValue(true);
    SpreadsheetApp.flush();
  },

  getUnsentDoneRecords() {
    const sheet = this._sheet(TABS.DONE);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return [];

    const vals = sheet.getRange(2, 1, lastRow - 1, 11).getValues();
    const unsent = [];
    vals.forEach((r, idx) => {
      const status = String(r[6] || '').trim();
      const tgSent = String(r[8]).toUpperCase() === 'TRUE';
      if (!tgSent && (status === 'ENRICHED' || status === 'PARTIAL')) {
        unsent.push({
          rowNumber: idx + 2,
          normalized_key: r[0],
          company_name: r[1],
          domain: r[2],
          website_url: r[3],
          careers_url: r[4],
          summary: r[5],
          status: status,
          leads_found: Number(r[7] || 0),
        });
      }
    });
    return unsent;
  },

  /**
   * Append 1-to-many contact rows (columns A:R, including generated outreach copy).
   * Stamps each lead object with `_sheetRow` so downstream workers can update status directly.
   */
  appendLeads(leads) {
    if (!leads || leads.length === 0) return 0;
    const sheet = this._sheet(TABS.LEADS);
    const nowIso = new Date().toISOString();
    const startRow = sheet.getLastRow() + 1;

    const rows = leads.map((l, idx) => {
      l._sheetRow = startRow + idx;
      return [
        l.company_name || '',
        l.domain || '',
        l.person_name || '',
        l.role || '',
        l.linkedin_url || '',
        l.x_url || '',
        l.email || '',
        l.email_status || 'NOT_FOUND',
        l.careers_url || '',
        l.outreach_status || 'NEW',
        nowIso,
        l.notes || '',
        l.email_subject || '',
        l.email_body || '',
        l.linkedin_note || '',
        l.dm_message || '',
        l.email_sent_at || '',
        l.gmail_id || '',
      ];
    });

    sheet.getRange(startRow, 1, rows.length, 18).setValues(rows);
    SpreadsheetApp.flush();
    return rows.length;
  },

  /**
   * Update outreach_status (col 10), email_sent_at (col 17), and gmail_id (col 18) for a lead row.
   */
  updateLeadEmailStatus(rowNumber, outreachStatus, sentAtIso, gmailId) {
    if (!rowNumber || rowNumber < 2) return;
    const sheet = this._sheet(TABS.LEADS);
    sheet.getRange(rowNumber, 10).setValue(outreachStatus);
    sheet.getRange(rowNumber, 17, 1, 2).setValues([[sentAtIso || '', gmailId || '']]);
    SpreadsheetApp.flush();
  },

  // -------------------- QUERIES & LOGS --------------------

  getEnabledQueries() {
    const sheet = this._sheet(TABS.QUERIES);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return [];

    const vals = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
    const active = [];
    vals.forEach((r, idx) => {
      const enabled = String(r[0]).toUpperCase() === 'TRUE';
      const queryOrUrl = String(r[2] || '').trim();
      if (enabled && queryOrUrl) {
        active.push({
          rowNumber: idx + 2,
          type: String(r[1] || 'SERP_QUERY').trim(),
          query_or_url: queryOrUrl,
          last_run_at: r[3] || '',
          notes: String(r[4] || '').trim(),
        });
      }
    });
    return active;
  },

  markQueryRun(rowNumber) {
    const sheet = this._sheet(TABS.QUERIES);
    sheet.getRange(rowNumber, 4).setValue(new Date().toISOString());
    SpreadsheetApp.flush();
  },

  log(worker, level, startup, message) {
    try {
      const sheet = this._sheet(TABS.LOGS);
      sheet.appendRow([new Date().toISOString(), worker, level, startup || '', String(message || '').slice(0, 500)]);
      if (sheet.getLastRow() > 1050) {
        sheet.deleteRows(2, 100);
      }
    } catch (e) {
      Logger.log(`[Log fallback] ${worker} ${level}: ${message} (${e})`);
    }
  },
};

function testStep3Foundation() {
  const secrets = Config.getSecrets();
  const required = ['SERPER_API_KEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'GEMINI_API_KEY'];
  const missing = required.filter((k) => !secrets[k]);

  const cfg = Config.getAll();
  const profile = Config.getProfile();
  const queueCount = SheetStore.getQueueCount();
  const preview = SheetStore.peekQueueBatch(3).map((x) => x.company_name);
  const queriesCount = SheetStore.getEnabledQueries().length;
  const mxTest = HttpClient.checkDomainMx('stripe.com');

  const summary = [
    `Missing required keys: ${missing.length ? missing.join(', ') : 'NONE (all 4 set)'}`,
    `RESUME_FILE_ID set: ${secrets.RESUME_FILE_ID ? 'YES' : 'NO (needed for Step 8)'}`,
    `Profile loaded: ${profile.full_name || '(empty)'}`,
    `Config -> BATCH_SIZE=${cfg.BATCH_SIZE}, GEMINI_MODEL=${cfg.GEMINI_MODEL}, EMAIL_MODE=${cfg.EMAIL_MODE}`,
    `Queue -> ${queueCount} startups waiting | Next up: ${preview.join(', ') || '(empty)'}`,
    `Queries -> ${queriesCount} enabled discovery sources`,
    `DNS MX Test (stripe.com) -> hasMx=${mxTest.hasMx}, provider=${mxTest.provider}`,
  ].join('\n');

  Logger.log(summary);
  SheetStore.log('SelfTest', missing.length ? 'WARN' : 'INFO', '', 'Foundation check passed.');
}