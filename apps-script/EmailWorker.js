/**
 * EmailWorker.gs — Decoupled Gmail outreach worker with Drive Resume PDF attachment,
 * daily cap (20/day), duplicate-email guard, and OFF / DRAFT / AUTO_SEND modes.
 */

const EmailWorker = {
  _cachedResumeBlob: null,

  /**
   * Process all eligible leads for a single startup (up to MAX_EMAILS_PER_STARTUP & MAX_EMAILS_PER_DAY).
   * Mutates each lead's `outreach_status`, `email_sent_at`, and `gmail_id` in memory AND persists to Leads tab.
   */
  processStartupLeads(doneRecord, leads, cfg, secrets, profile, startMs) {
    const mode = String(cfg.EMAIL_MODE || 'OFF').trim().toUpperCase();
    if (mode !== 'DRAFT' && mode !== 'AUTO_SEND') {
      return { attempted: 0, succeeded: 0, mode: 'OFF' };
    }

    if (!leads || leads.length === 0) {
      return { attempted: 0, succeeded: 0, mode: mode };
    }

    // Load & validate resume PDF from Drive (abort safely if missing so we never send resume-less emails)
    const resumeBlob = this._getResumeBlob(secrets, profile);
    if (!resumeBlob) {
      SheetStore.log('Email', 'ERROR', doneRecord.company_name, 'RESUME_FILE_ID missing or unreadable in Drive; skipping emails.');
      return { attempted: 0, succeeded: 0, mode: mode };
    }

    const todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    let sentToday = this._syncDailyCounter(cfg, todayStr);
    const maxPerDay = Number(cfg.MAX_EMAILS_PER_DAY || 20);
    const maxPerStartup = Number(cfg.MAX_EMAILS_PER_STARTUP || 6);

    if (sentToday >= maxPerDay) {
      SheetStore.log('Email', 'INFO', doneRecord.company_name, `Daily email cap reached (${sentToday}/${maxPerDay}); skipping.`);
      return { attempted: 0, succeeded: 0, mode: mode };
    }

    const alreadyEmailed = this._getAlreadyEmailedAddresses();
    const senderName = (profile && profile.full_name) ? profile.full_name : 'Himanshu Verma';

    let startupSent = 0;
    let attempted = 0;

    for (let i = 0; i < leads.length; i++) {
      if (startupSent >= maxPerStartup) break;
      if (sentToday >= maxPerDay) {
        SheetStore.log('Email', 'INFO', doneRecord.company_name, `Hit daily cap (${maxPerDay}/day) mid-startup; pausing until tomorrow.`);
        break;
      }
      if (startMs && Config.isTimeAlmostUp(startMs, cfg.MAX_RUNTIME_SECONDS)) {
        SheetStore.log('Email', 'WARN', doneRecord.company_name, 'Approaching runtime guard; stopping email loop cleanly.');
        break;
      }

      const lead = leads[i];
      if (!this._isLeadEligible(lead, alreadyEmailed)) continue;

      // Extra safety check on Gmail's consumer daily quota when auto-sending
      if (mode === 'AUTO_SEND' && MailApp.getRemainingDailyQuota() <= 5) {
        SheetStore.log('Email', 'WARN', doneRecord.company_name, 'Gmail daily quota critically low (<= 5); halting AUTO_SEND.');
        break;
      }

      attempted++;
      const recipient = String(lead.email).trim().toLowerCase();

      try {
        const draft = GmailApp.createDraft(recipient, lead.email_subject, lead.email_body, {
          attachments: [resumeBlob],
          name: senderName,
        });

        let finalStatus = 'EMAIL_DRAFTED';
        let gmailId = draft.getId();

        if (mode === 'AUTO_SEND') {
          const sentMsg = draft.send();
          finalStatus = 'EMAIL_SENT';
          gmailId = sentMsg.getId();
        }

        const nowIso = new Date().toISOString();
        lead.outreach_status = finalStatus;
        lead.email_sent_at = nowIso;
        lead.gmail_id = gmailId;

        if (lead._sheetRow) {
          SheetStore.updateLeadEmailStatus(lead._sheetRow, finalStatus, nowIso, gmailId);
        }

        alreadyEmailed.add(recipient);
        startupSent++;
        sentToday++;
        Config.set('EMAILS_SENT_TODAY', sentToday);

        // Calm spacing between outgoing messages
        if (mode === 'AUTO_SEND') {
          HttpClient.sleepJitter(3500, 2000);
        } else {
          HttpClient.sleepJitter(600, 400);
        }
      } catch (err) {
        SheetStore.log('Email', 'ERROR', doneRecord.company_name, `Failed for ${recipient}: ${err}`);
      }
    }

    if (startupSent > 0) {
      SheetStore.log(
        'Email',
        'INFO',
        doneRecord.company_name,
        `${mode}: ${startupSent} email(s) processed (Today: ${sentToday}/${maxPerDay}).`
      );
    }

    return { attempted: attempted, succeeded: startupSent, mode: mode };
  },

  _isLeadEligible(lead, alreadyEmailed) {
    if (!lead) return false;
    const status = String(lead.outreach_status || 'NEW').trim().toUpperCase();
    if (status !== 'NEW') return false;

    const email = String(lead.email || '').trim().toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return false;
    if (alreadyEmailed.has(email)) return false;

    const emailStatus = String(lead.email_status || '').toUpperCase();
    const validEmailSource =
      emailStatus.indexOf('FOUND_ON_WEB') === 0 || emailStatus.indexOf('GUESSED_MX_OK') === 0;
    if (!validEmailSource) return false;

    if (!String(lead.email_subject || '').trim() || !String(lead.email_body || '').trim()) {
      return false;
    }
    return true;
  },

  _getResumeBlob(secrets, profile) {
    if (this._cachedResumeBlob) return this._cachedResumeBlob;
    if (!secrets.RESUME_FILE_ID) return null;

    try {
      const file = DriveApp.getFileById(secrets.RESUME_FILE_ID);
      const blob = file.getAs(MimeType.PDF);
      const cleanName = String((profile && profile.full_name) || 'Resume')
        .trim()
        .replace(/[^a-zA-Z0-9]+/g, '_');
      blob.setName(`${cleanName}_Resume.pdf`);
      this._cachedResumeBlob = blob;
      return blob;
    } catch (err) {
      SheetStore.log('Email', 'ERROR', '', `Could not load RESUME_FILE_ID from Drive: ${err}`);
      return null;
    }
  },

  _syncDailyCounter(cfg, todayStr) {
    if (String(cfg.EMAILS_SENT_DATE || '').trim() !== todayStr) {
      Config.set('EMAILS_SENT_DATE', todayStr);
      Config.set('EMAILS_SENT_TODAY', 0);
      return 0;
    }
    return Number(cfg.EMAILS_SENT_TODAY || 0);
  },

  _getAlreadyEmailedAddresses() {
    const sent = new Set();
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.LEADS);
    if (!sheet || sheet.getLastRow() < 2) return sent;

    const vals = sheet.getRange(2, 7, sheet.getLastRow() - 1, 4).getValues(); // cols G (email) to J (outreach_status)
    vals.forEach((r) => {
      const email = String(r[0] || '').trim().toLowerCase();
      const status = String(r[3] || '').trim().toUpperCase();
      if (email && (status === 'EMAIL_SENT' || status === 'EMAIL_DRAFTED' || status === 'REPLIED')) {
        sent.add(email);
      }
    });
    return sent;
  },
};

/**
 * Step 8 Safe Self-Test:
 * Creates ONE Gmail Draft addressed to YOUR OWN email using your latest lead's copy + Drive Resume PDF.
 * Sends ZERO emails to external founders, verifies Drive + Gmail permissions, and checks PDF naming.
 */
function testStep8EmailSelfCheck() {
  const secrets = Config.getSecrets();
  const profile = Config.getProfile();
  const myEmail = Session.getActiveUser().getEmail();

  if (!myEmail) {
    throw new Error('Could not resolve your active Gmail address.');
  }

  const resumeBlob = EmailWorker._getResumeBlob(secrets, profile);
  if (!resumeBlob) {
    throw new Error('RESUME_FILE_ID is missing or unreadable in Script Properties.');
  }

  // Grab the most recent generated lead copy from Leads tab (or use a sample preview)
  let subject = `[SELF-TEST] Backend / Founding Eng — ${profile.full_name || 'Himanshu Verma'}`;
  let body = 'Self-test draft verifying Gmail + Drive Resume PDF attachment.';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.LEADS);
  if (sheet && sheet.getLastRow() >= 2) {
    const lastRow = sheet.getRange(sheet.getLastRow(), 1, 1, 16).getValues()[0];
    if (lastRow[12] && lastRow[13]) {
      subject = `[SELF-TEST] ${lastRow[12]}`;
      body = String(lastRow[13]);
    }
  }

  const draft = GmailApp.createDraft(myEmail, subject, body, {
    attachments: [resumeBlob],
    name: profile.full_name || 'Himanshu Verma',
  });

  const remaining = MailApp.getRemainingDailyQuota();
  const msg = `Self-test Gmail Draft created for ${myEmail} | Attachment: ${resumeBlob.getName()} (${resumeBlob.getBytes().length} bytes) | Remaining Gmail daily quota: ${remaining} | Draft ID: ${draft.getId()}`;
  Logger.log(msg);
  SheetStore.log('EmailSelfTest', 'INFO', '', `Created self-test draft with ${resumeBlob.getName()} (quota left: ${remaining}).`);
}