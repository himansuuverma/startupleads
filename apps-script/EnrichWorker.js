/**
 * EnrichWorker.gs — Worker 1: Pops startups from Queue, runs 4-query X-Ray + Jina + Gemini + MX Email Guess
 * + Personalized Outreach Copy + Optional Gmail Draft/Auto-Send + Tap-to-Copy Telegram cards.
 */

const EnrichWorker = {
  runBatch(overrideBatchSize) {
    return SheetStore.withLock(() => {
      const startMs = Date.now();
      const cfg = Config.getAll();
      const secrets = Config.getSecrets();
      const profile = Config.getProfile();
      const batchSize = overrideBatchSize || cfg.BATCH_SIZE || 3;

      // Step A: First retry any enriched records whose Telegram delivery failed previously
      if (cfg.SEND_TELEGRAM) {
        this._retryUnsentTelegram(secrets, startMs, cfg.MAX_RUNTIME_SECONDS);
      }

      const batch = SheetStore.peekQueueBatch(batchSize);
      if (batch.length === 0) {
        SheetStore.log('Enrich', 'INFO', '', 'Queue is empty. Nothing to enrich.');
        return { processed: 0, leadsTotal: 0, remainingQueue: 0 };
      }

      const doneKeys = this._getDoneKeys();
      const completedRowNumbers = [];
      let processedCount = 0;
      let totalLeads = 0;

      try {
        for (let i = 0; i < batch.length; i++) {
          if (Config.isTimeAlmostUp(startMs, cfg.MAX_RUNTIME_SECONDS)) {
            SheetStore.log('Enrich', 'WARN', '', `Hit ${cfg.MAX_RUNTIME_SECONDS}s runtime guard; stopping cleanly.`);
            break;
          }

          const item = batch[i];
          const normName = Config.normalizeName(item.company_name);
          const hintDom = Config.extractDomain(item.hint_url);

          // Safety deduplication against Done tab
          if (doneKeys.has(normName) || (hintDom && doneKeys.has(hintDom))) {
            SheetStore.log('Enrich', 'INFO', item.company_name, 'Already in Done tab; removing duplicate from Queue.');
            completedRowNumbers.push(item.rowNumber);
            continue;
          }

          const result = this.enrichSingleStartup(item, cfg, secrets, profile);

          // Phase 1 persistence: write Done (tg_sent=FALSE) + Leads (cols A:R, stamps _sheetRow)
          const doneRowNum = SheetStore.appendDone(result.doneRecord);
          if (result.leads.length > 0) {
            SheetStore.appendLeads(result.leads);
          }

          // Phase 1.5 Email automation (OFF / DRAFT / AUTO_SEND) before Telegram so cards show email status
          if (result.leads.length > 0 && result.doneRecord.status === 'ENRICHED') {
            EmailWorker.processStartupLeads(result.doneRecord, result.leads, cfg, secrets, profile, startMs);
          }

          doneKeys.add(normName);
          if (result.doneRecord.domain) doneKeys.add(result.doneRecord.domain);
          completedRowNumbers.push(item.rowNumber);
          processedCount++;
          totalLeads += result.leads.length;

          // Phase 2 delivery: send Telegram header + tap-to-copy contact cards, then flip tg_sent=TRUE
          if (cfg.SEND_TELEGRAM && (result.doneRecord.status === 'ENRICHED' || result.doneRecord.status === 'PARTIAL')) {
            const tgRes = TelegramNotifier.sendStartupCard(result.doneRecord, result.leads, secrets);
            if (tgRes.ok) {
              SheetStore.markDoneTgSent(doneRowNum);
            } else {
              SheetStore.log('Telegram', 'WARN', item.company_name, `Delivery failed (will retry next run): ${tgRes.error}`);
            }
          }

          SheetStore.log(
            'Enrich',
            'INFO',
            item.company_name,
            `Status=${result.doneRecord.status}, Domain=${result.doneRecord.domain || 'none'}, Leads=${result.leads.length}`
          );
        }
      } finally {
        if (completedRowNumbers.length > 0) {
          SheetStore.removeQueueRows(completedRowNumbers);
        }
      }

      const remaining = SheetStore.getQueueCount();
      return { processed: processedCount, leadsTotal: totalLeads, remainingQueue: remaining };
    });
  },

  enrichSingleStartup(item, cfg, secrets, profile) {
    const name = item.company_name;
    const quoted = `"${name}"`;

    const queries = [
      {
        label: 'WEBSITE_AND_CAREERS',
        q: `${quoted} (official OR homepage OR careers OR site:ycombinator.com/companies OR site:ashbyhq.com OR site:jobs.lever.co OR site:boards.greenhouse.io)`,
        num: 6,
      },
      {
        label: 'LINKEDIN_FOUNDERS',
        q: `site:linkedin.com/in ("CEO" OR "CTO" OR "Founder" OR "Co-founder" OR "Cofounder") ${quoted}`,
        num: 6,
      },
      {
        label: 'LINKEDIN_ENG_LEADS',
        q: `site:linkedin.com/in ("Founding Engineer" OR "Tech Lead" OR "Engineering Lead" OR "Head of Engineering" OR "VP Engineering" OR "Staff Engineer" OR "Member of Technical Staff") ${quoted}`,
        num: 5,
      },
      {
        label: 'X_AND_GITHUB',
        q: `(site:x.com OR site:github.com) ("founder" OR "CTO" OR "building" OR "hiring" OR "engineer") ${quoted}`,
        num: 5,
      },
    ];

    const evidenceParts = [];
    const linkedinItems = [];
    let candidateWebsite = this._isCompanyHomepage(item.hint_url, name) ? item.hint_url : '';
    let candidateCareers = '';
    let serperFailures = 0;

    queries.forEach((entry) => {
      const res = SearchProvider.search(entry.q, entry.num, secrets);
      if (!res.ok) {
        serperFailures++;
        SheetStore.log('Search', 'WARN', name, `${entry.label} failed: ${res.error}`);
        return;
      }

      if (res.knowledgeGraph && res.knowledgeGraph.website && !candidateWebsite) {
        if (this._isCompanyHomepage(res.knowledgeGraph.website, name)) {
          candidateWebsite = res.knowledgeGraph.website;
        }
      }

      evidenceParts.push(`=== ${entry.label} ===`);
      res.organic.forEach((o) => {
        evidenceParts.push(`Title: ${o.title || ''}\nURL: ${o.link || ''}\nSnippet: ${o.snippet || ''}\n`);

        const link = String(o.link || '');
        if (entry.label.indexOf('LINKEDIN') === 0 && link.toLowerCase().indexOf('linkedin.com/in/') !== -1) {
          linkedinItems.push(o);
        }
        if (entry.label === 'WEBSITE_AND_CAREERS') {
          if (!candidateWebsite && this._isCompanyHomepage(link, name)) {
            candidateWebsite = this._toHomepageRoot(link);
          }
          if (!candidateCareers && this._looksLikeCareersUrl(link)) {
            candidateCareers = link;
          }
        }
      });
    });

    if (serperFailures === queries.length) {
      return {
        doneRecord: {
          company_name: name,
          domain: Config.extractDomain(item.hint_url),
          website_url: item.hint_url || '',
          careers_url: '',
          summary: '',
          status: 'FAILED',
          leads_found: 0,
          error_note: 'All 4 Serper queries failed (check quota/key).',
        },
        leads: [],
      };
    }

    let pageMarkdown = '';
    if (cfg.ENABLE_JINA_SCRAPE && candidateWebsite) {
      pageMarkdown = ScraperProvider.fetchMarkdown(candidateWebsite, secrets);
      if (pageMarkdown) {
        evidenceParts.push('=== HOMEPAGE MARKDOWN ===\n' + pageMarkdown);
      }
    }

    const rawText = evidenceParts.join('\n');
    const scrapedEmails = this._extractEmailsFromText(rawText);

    const extracted = LlmProvider.extractStartupData(
      name,
      item.hint_url,
      { rawText, linkedinItems, candidateWebsite, candidateCareers },
      cfg,
      secrets
    );

    const domain = Config.extractDomain(extracted.website_url || item.hint_url || '');
    const mxInfo = domain ? HttpClient.checkDomainMx(domain) : { hasMx: false, provider: 'none' };

    const leads = extracted.contacts.map((c) => {
      const emailRes = EmailProvider.resolve(c, domain, mxInfo, scrapedEmails);
      return {
        company_name: name,
        domain: domain,
        person_name: c.person_name,
        role: c.role,
        linkedin_url: c.linkedin_url,
        x_url: c.x_url,
        email: emailRes.email,
        email_status: emailRes.status,
        careers_url: extracted.careers_url,
        outreach_status: 'NEW',
        notes: emailRes.note,
        email_subject: '',
        email_body: '',
        linkedin_note: '',
        dm_message: '',
        email_sent_at: '',
        gmail_id: '',
      };
    });

    const status = leads.length > 0 ? 'ENRICHED' : domain ? 'PARTIAL' : 'FAILED';
    const errorNote = status === 'FAILED' ? 'No website or contacts resolved.' : '';

    const doneRecord = {
      company_name: name,
      domain: domain,
      website_url: extracted.website_url,
      careers_url: extracted.careers_url,
      summary: extracted.summary,
      status: status,
      leads_found: leads.length,
      error_note: errorNote,
    };

    if (cfg.ENABLE_OUTREACH_COPY && leads.length > 0) {
      OutreachCopy.generateForStartup(doneRecord, leads, profile, cfg, secrets);
    }

    return { doneRecord, leads };
  },

  _retryUnsentTelegram(secrets, startMs, maxSec) {
    const unsent = SheetStore.getUnsentDoneRecords();
    if (unsent.length === 0) return;

    const leadsSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.LEADS);
    const allLeadRows =
      leadsSheet && leadsSheet.getLastRow() >= 2
        ? leadsSheet.getRange(2, 1, leadsSheet.getLastRow() - 1, 18).getValues()
        : [];

    unsent.forEach((rec) => {
      if (Config.isTimeAlmostUp(startMs, maxSec)) return;
      const matchingLeads = allLeadRows
        .filter((r) => Config.normalizeName(r[0]) === Config.normalizeName(rec.company_name))
        .map((r) => ({
          company_name: r[0],
          domain: r[1],
          person_name: r[2],
          role: r[3],
          linkedin_url: r[4],
          x_url: r[5],
          email: r[6],
          email_status: r[7],
          careers_url: r[8],
          outreach_status: r[9],
          notes: r[11],
          email_subject: r[12],
          email_body: r[13],
          linkedin_note: r[14],
          dm_message: r[15],
        }));

      const tgRes = TelegramNotifier.sendStartupCard(rec, matchingLeads, secrets);
      if (tgRes.ok) {
        SheetStore.markDoneTgSent(rec.rowNumber);
        SheetStore.log('Telegram', 'INFO', rec.company_name, 'Recovered and delivered previously unsent card.');
      }
    });
  },

  _getDoneKeys() {
    const keys = new Set();
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS.DONE);
    if (!sheet || sheet.getLastRow() < 2) return keys;
    const vals = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
    vals.forEach(([normKey, compName, domain]) => {
      if (normKey) keys.add(String(normKey).trim().toLowerCase());
      const n = Config.normalizeName(compName);
      if (n) keys.add(n);
      const d = Config.extractDomain(domain);
      if (d) keys.add(d);
    });
    return keys;
  },

  _isCompanyHomepage(url, companyName) {
    return LlmProvider._isValidCompanyUrl(url, companyName);
  },

  _toHomepageRoot(url) {
    const m = String(url || '').match(/^(https?:\/\/[^\/]+)/i);
    return m ? m[1] : url;
  },

  _looksLikeCareersUrl(url) {
    const lower = String(url || '').toLowerCase();
    if (!/^https?:\/\//.test(lower)) return false;
    if (ATS_DOMAINS.some((d) => lower.indexOf(d) !== -1)) return true;
    return /(\/careers|\/jobs|\/join|\/hiring|\/work-with-us)/i.test(lower);
  },

  _extractEmailsFromText(text) {
    const matches = String(text || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/g) || [];
    const unique = new Set();
    matches.forEach((m) => {
      const lower = m.toLowerCase();
      if (!/(example\.com|sentry\.io|wixpress\.com|png|jpg|svg)$/.test(lower)) {
        unique.add(lower);
      }
    });
    return Array.from(unique);
  },
};

function testStep4SingleStartup() {
  const result = EnrichWorker.runBatch(1);
  Logger.log('Single-Startup Test Result: ' + JSON.stringify(result));
}