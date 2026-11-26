/**
 * Providers.gs — Decoupled adapters for Search (Serper), Scraping (Jina), LLM (Gemini), and Email Resolution.
 * Swap any provider here later (e.g., Apollo, Hunter, paid scraper) without changing EnrichWorker.
 */

const NON_COMPANY_DOMAINS = [
  'linkedin.com', 'x.com', 'twitter.com', 'github.com', 'facebook.com', 'instagram.com',
  'youtube.com', 'ycombinator.com', 'workatastartup.com', 'wellfound.com', 'angel.co',
  'crunchbase.com', 'pitchbook.com', 'tracxn.com', 'cbinsights.com', 'g2.com', 'capterra.com',
  'ashbyhq.com', 'lever.co', 'greenhouse.io', 'workable.com', 'breezy.hr', 'smartrecruiters.com',
  'glassdoor.com', 'indeed.com', 'ziprecruiter.com', 'builtin.com', 'levels.fyi', 'ambitionbox.com',
  'wikipedia.org', 'techcrunch.com', 'producthunt.com', 'medium.com', 'substack.com',
  'reddit.com', 'news.ycombinator.com', 'bloomberg.com', 'forbes.com', 'reuters.com',
];

const ATS_DOMAINS = [
  'ashbyhq.com', 'lever.co', 'greenhouse.io', 'wellfound.com', 'workatastartup.com',
  'workable.com', 'breezy.hr', 'ycombinator.com/companies',
];

const SearchProvider = {
  /**
   * Run a Google search via Serper.dev with calm pacing and backoff.
   */
  search(query, num, secrets) {
    if (!secrets.SERPER_API_KEY) {
      throw new Error('SERPER_API_KEY is missing in Script Properties.');
    }

    const res = HttpClient.fetchWithBackoff(
      'https://google.serper.dev/search',
      {
        method: 'post',
        contentType: 'application/json',
        headers: { 'X-API-KEY': secrets.SERPER_API_KEY },
        payload: JSON.stringify({ q: query, num: num || 6 }),
      },
      3
    );

    // Calm pacing between search queries
    HttpClient.sleepJitter(800, 600);

    if (!res.ok || !res.json) {
      return { ok: false, error: res.error || 'Serper search failed', organic: [], knowledgeGraph: null };
    }

    return {
      ok: true,
      error: '',
      organic: Array.isArray(res.json.organic) ? res.json.organic : [],
      knowledgeGraph: res.json.knowledgeGraph || null,
    };
  },
};

const ScraperProvider = {
  /**
   * Fetch clean Markdown for a startup homepage/careers page via Jina Reader (bypasses Cloudflare).
   * Non-fatal: returns empty string on failure so enrichment never blocks.
   */
  fetchMarkdown(url, secrets) {
    if (!url || !/^https?:\/\//i.test(url)) return '';
    const jinaUrl = 'https://r.jina.ai/' + url;
    const headers = { Accept: 'text/plain' };
    if (secrets.JINA_API_KEY) {
      headers.Authorization = 'Bearer ' + secrets.JINA_API_KEY;
    }

    const res = HttpClient.fetchWithBackoff(jinaUrl, { method: 'get', headers: headers }, 1);
    // Stay well below Jina's 20 RPM keyless limit
    HttpClient.sleepJitter(3200, 800);

    if (!res.ok || !res.text) return '';
    return res.text.slice(0, 6000);
  },
};

const LlmProvider = {
  /**
   * Use Gemini API to turn noisy X-Ray search results + optional page markdown into clean, grounded JSON.
   * Falls back to deterministic regex extraction if Gemini quota is exhausted or fails.
   */
  extractStartupData(companyName, hintUrl, contextBundle, cfg, secrets) {
    if (!secrets.GEMINI_API_KEY) {
      return this.heuristicFallback(companyName, hintUrl, contextBundle);
    }

    const model = cfg.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const prompt = [
      `You are a strict data extraction engine for an early-stage startup job search pipeline.`,
      `Target startup name: "${companyName}"`,
      hintUrl ? `Hint URL: "${hintUrl}"` : '',
      ``,
      `TASK: Extract ONLY verified facts that appear directly in the provided search results and webpage text.`,
      `RULES:`,
      `1. NEVER invent, guess, or fabricate URLs, people, or emails. If not explicitly present, return "".`,
      `2. website_url must be the startup's own official homepage (NEVER third-party job blogs, aggregators, linkedin, x.com, ycombinator, crunchbase, ashby, lever, etc.).`,
      `3. careers_url can be the startup's /careers page OR their official ATS page (ashbyhq, lever, greenhouse, wellfound, workatastartup, ycombinator/companies/.../jobs).`,
      `4. Include up to 6 key people who actually work at "${companyName}" (prioritize CEO, CTO, Founder, Co-founder, Founding Engineer, Tech Lead, Head/VP of Engineering). Exclude people from unrelated companies with similar names.`,
      `5. For each person, keep linkedin_url (must contain "linkedin.com/in/"), x_url (must contain "x.com/" or "twitter.com/"), and email_found (ONLY if explicitly visible in the text).`,
      `6. summary must be 1 concise sentence (max 22 words) describing what the startup builds.`,
      ``,
      `Return ONLY valid JSON matching this exact schema:`,
      `{`,
      `  "website_url": "string",`,
      `  "careers_url": "string",`,
      `  "summary": "string",`,
      `  "contacts": [`,
      `    {`,
      `      "person_name": "string",`,
      `      "role": "string",`,
      `      "linkedin_url": "string",`,
      `      "x_url": "string",`,
      `      "email_found": "string"`,
      `    }`,
      `  ]`,
      `}`,
      ``,
      `--- RAW EVIDENCE ---`,
      contextBundle.rawText.slice(0, 18000),
    ]
      .filter(Boolean)
      .join('\n');

    const payload = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    };

    const res = HttpClient.fetchWithBackoff(
      endpoint,
      {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': secrets.GEMINI_API_KEY },
        payload: JSON.stringify(payload),
      },
      2
    );

    // Stay comfortably under free-tier RPM limits
    HttpClient.sleepJitter(4200, 800);

    if (!res.ok || !res.json) {
      SheetStore.log('Enrich', 'WARN', companyName, `Gemini failed (${res.error}); using regex fallback.`);
      return this.heuristicFallback(companyName, hintUrl, contextBundle);
    }

    try {
      const text =
        res.json.candidates &&
        res.json.candidates[0] &&
        res.json.candidates[0].content &&
        res.json.candidates[0].content.parts &&
        res.json.candidates[0].content.parts[0] &&
        res.json.candidates[0].content.parts[0].text;

      if (!text) throw new Error('Empty Gemini response text');

      const cleaned = text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      return this._sanitizeOutput(parsed, companyName, hintUrl, contextBundle);
    } catch (err) {
      SheetStore.log('Enrich', 'WARN', companyName, `Gemini JSON parse failed (${err}); using regex fallback.`);
      return this.heuristicFallback(companyName, hintUrl, contextBundle);
    }
  },

  _sanitizeOutput(parsed, companyName, hintUrl, contextBundle) {
    const website = this._isValidCompanyUrl(parsed.website_url, companyName)
      ? parsed.website_url.trim()
      : this._isValidCompanyUrl(hintUrl, companyName)
      ? hintUrl.trim()
      : contextBundle.candidateWebsite || '';

    const careers = /^https?:\/\//i.test(String(parsed.careers_url || '').trim())
      ? parsed.careers_url.trim()
      : contextBundle.candidateCareers || '';

    const rawContacts = Array.isArray(parsed.contacts) ? parsed.contacts : [];
    const seen = new Set();
    const contacts = [];

    rawContacts.forEach((c) => {
      if (!c || !c.person_name) return;
      const name = String(c.person_name).trim();
      if (name.length < 2) return;

      const li = this._cleanSocialUrl(c.linkedin_url, ['linkedin.com/in/']);
      const x = this._cleanSocialUrl(c.x_url, ['x.com/', 'twitter.com/']);
      const dedupeKey = (li || name.toLowerCase()).replace(/\/+$/, '');
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);

      contacts.push({
        person_name: name,
        role: String(c.role || 'Team').trim(),
        linkedin_url: li,
        x_url: x,
        email_found: this._cleanEmail(c.email_found),
      });
    });

    return {
      website_url: website,
      careers_url: careers,
      summary: String(parsed.summary || '').trim().slice(0, 220),
      contacts: contacts.slice(0, 6),
    };
  },

  /**
   * Deterministic fallback if Gemini is rate-limited or unavailable.
   */
  heuristicFallback(companyName, hintUrl, contextBundle) {
    const contacts = [];
    const seen = new Set();

    (contextBundle.linkedinItems || []).forEach((item) => {
      const link = this._cleanSocialUrl(item.link, ['linkedin.com/in/']);
      if (!link || seen.has(link)) return;
      seen.add(link);

      // Typical Google title format: "Jane Doe - Co-Founder & CTO at Acme | LinkedIn"
      const title = String(item.title || '').replace(/\s*\|\s*LinkedIn.*$/i, '').trim();
      const parts = title.split(/\s+[-–—]\s+/);
      const personName = (parts[0] || '').trim();
      const role = (parts[1] || 'Founder / Eng').trim().slice(0, 80);
      if (personName.length >= 2) {
        contacts.push({
          person_name: personName,
          role: role,
          linkedin_url: link,
          x_url: '',
          email_found: '',
        });
      }
    });

    return {
      website_url: this._isValidCompanyUrl(hintUrl, companyName) ? hintUrl : contextBundle.candidateWebsite || '',
      careers_url: contextBundle.candidateCareers || '',
      summary: '',
      contacts: contacts.slice(0, 6),
    };
  },

  _isValidCompanyUrl(url, companyName) {
    if (!url || !/^https?:\/\//i.test(String(url).trim())) return false;
    const dom = Config.extractDomain(url);
    if (!dom) return false;
    if (NON_COMPANY_DOMAINS.some((blocked) => dom === blocked || dom.endsWith('.' + blocked))) {
      return false;
    }
    const normComp = Config.normalizeName(companyName || '');
    const aggregatorWords = [
      'career', 'jobs', 'hiring', 'recruit', 'fresher', 'intern', 'salary',
      'naukri', 'instahyre', 'cutshort', 'hirist', 'remotive', 'remoteok',
    ];
    const hostLabel = dom.split('.')[0];
    if (aggregatorWords.some((w) => hostLabel.indexOf(w) !== -1 && normComp.indexOf(w) === -1)) {
      return false;
    }
    return true;
  },

  _cleanSocialUrl(url, mustContainList) {
    const s = String(url || '').trim();
    if (!/^https?:\/\//i.test(s)) return '';
    const lower = s.toLowerCase();
    return mustContainList.some((m) => lower.indexOf(m) !== -1) ? s : '';
  },

  _cleanEmail(email) {
    const s = String(email || '').trim().toLowerCase();
    return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
  },
};

const EmailProvider = {
  /**
   * Resolve best email for a contact without paid/phone-gated APIs:
   * 1) Explicit email found by LLM or regex on company domain -> FOUND_ON_WEB
   * 2) Valid domain MX via Google DNS-over-HTTPS -> first@domain (GUESSED_MX_OK) + backup pattern in notes
   * 3) No MX record -> blank email (NO_MX_RECORD) to prevent bounces
   */
  resolve(contact, domain, mxInfo, scrapedEmails) {
    const cleanDomain = Config.extractDomain(domain);

    // 1. Direct email found on website/snippets
    if (contact.email_found && (!cleanDomain || contact.email_found.endsWith('@' + cleanDomain))) {
      return { email: contact.email_found, status: 'FOUND_ON_WEB', note: '' };
    }

    const nameParts = this._parseName(contact.person_name);

    // Check if any regex-scraped email matches this person's first name on the company domain
    if (cleanDomain && nameParts.first && Array.isArray(scrapedEmails)) {
      const matched = scrapedEmails.find(
        (e) => e.endsWith('@' + cleanDomain) && e.split('@')[0].indexOf(nameParts.first) !== -1
      );
      if (matched) {
        return { email: matched, status: 'FOUND_ON_WEB', note: '' };
      }
    }

    if (!cleanDomain || !nameParts.first) {
      return { email: '', status: 'NOT_FOUND', note: cleanDomain ? '' : 'No company domain resolved' };
    }

    if (!mxInfo || !mxInfo.hasMx) {
      return { email: '', status: 'NO_MX_RECORD', note: `No MX record for ${cleanDomain}` };
    }

    // Early-stage startups (2-20 people) overwhelmingly use first@domain.com
    const primaryGuess = `${nameParts.first}@${cleanDomain}`;
    const altGuess = nameParts.last ? `${nameParts.first}.${nameParts.last}@${cleanDomain}` : '';
    const note = altGuess ? `Alt pattern: ${altGuess}` : '';

    return {
      email: primaryGuess,
      status: `GUESSED_MX_OK (${mxInfo.provider})`,
      note: note,
    };
  },

  _parseName(fullName) {
    const cleaned = String(fullName || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\b(dr|mr|mrs|ms|prof)\.?\b/g, '')
      .replace(/[^a-z\s-]/g, ' ')
      .trim();

    const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 2);
    if (tokens.length === 0) return { first: '', last: '' };
    const first = tokens[0].replace(/-/g, '');
    const last = tokens.length > 1 ? tokens[tokens.length - 1].replace(/-/g, '') : '';
    return { first, last };
  },
};