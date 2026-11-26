/**
 * DiscoveryWorker.gs — Worker 2: Auto-refills Queue from enabled Queries (YC OSS API, HN Show API, SERP queries)
 * with query rotation, 24h cooldown protection, Gemini extraction + ATS URL fallback, and full deduplication.
 */

const DiscoveryWorker = {
  /**
   * Run discovery if Queue is below threshold and cooldown has elapsed.
   * Pass forceRun = true to run immediately for manual testing (ignores threshold & cooldown).
   */
  runIfNeeded(forceRun) {
    return SheetStore.withLock(() => {
      const cfg = Config.getAll();
      const secrets = Config.getSecrets();
      const queueCount = SheetStore.getQueueCount();

      if (!forceRun && queueCount >= cfg.MIN_QUEUE_THRESHOLD) {
        return { ran: false, reason: `Queue has ${queueCount} items (>= ${cfg.MIN_QUEUE_THRESHOLD}).`, added: 0 };
      }

      if (!forceRun && this._isInCooldown(cfg)) {
        SheetStore.log('Discovery', 'INFO', '', `Skipped: within ${cfg.DISCOVERY_COOLDOWN_HOURS}h cooldown window.`);
        return { ran: false, reason: 'In cooldown window', added: 0 };
      }

      const queries = SheetStore.getEnabledQueries();
      if (queries.length === 0) {
        SheetStore.log('Discovery', 'WARN', '', 'No enabled rows in Queries tab.');
        return { ran: false, reason: 'No enabled queries', added: 0 };
      }

      const targetToAdd = 15;
      const startIndex = (cfg.DISCOVERY_QUERY_INDEX || 0) % queries.length;
      const maxQueriesPerRun = Math.min(3, queries.length); // Cap spend/runtime per discovery run

      let totalAdded = 0;
      let nextIndex = startIndex;

      for (let step = 0; step < maxQueriesPerRun && totalAdded < targetToAdd; step++) {
        const idx = (startIndex + step) % queries.length;
        nextIndex = (idx + 1) % queries.length;
        const qRow = queries[idx];

        let candidates = [];
        try {
          if (qRow.type === 'YC_OSS_API') {
            candidates = this._fetchYcOss(qRow.query_or_url, targetToAdd - totalAdded);
          } else if (qRow.type === 'HN_SHOW_API') {
            candidates = this._fetchHnShow(qRow.query_or_url);
          } else {
            candidates = this._fetchSerpDiscovery(qRow.query_or_url, cfg, secrets);
          }
        } catch (err) {
          SheetStore.log('Discovery', 'WARN', '', `Query row ${qRow.rowNumber} (${qRow.type}) failed: ${err}`);
          continue;
        }

        SheetStore.markQueryRun(qRow.rowNumber);

        const remainingNeed = targetToAdd - totalAdded;
        const added = SheetStore.appendToQueue(candidates.slice(0, remainingNeed * 2));
        totalAdded += added;

        SheetStore.log(
          'Discovery',
          'INFO',
          '',
          `Source=${qRow.type} (row ${qRow.rowNumber}) -> found ${candidates.length} candidates, added ${added} new to Queue.`
        );
      }

      Config.set('DISCOVERY_QUERY_INDEX', nextIndex);
      Config.set('LAST_DISCOVERY_AT', new Date().toISOString());

      return { ran: true, added: totalAdded, nextIndex: nextIndex };
    });
  },

  _isInCooldown(cfg) {
    if (!cfg.LAST_DISCOVERY_AT) return false;
    const lastMs = Date.parse(cfg.LAST_DISCOVERY_AT);
    if (isNaN(lastMs)) return false;
    const elapsedHours = (Date.now() - lastMs) / (1000 * 60 * 60);
    return elapsedHours < (cfg.DISCOVERY_COOLDOWN_HOURS || 24);
  },

  /**
   * Free Source 1: YC OSS JSON directory — filters for active, small (2-20 person), recent-batch startups.
   */
  _fetchYcOss(url, neededCount) {
    const res = HttpClient.fetchWithBackoff(url, { method: 'get' }, 2);
    if (!res.ok || !Array.isArray(res.json)) {
      throw new Error(res.error || 'Invalid YC OSS response');
    }

    const known = SheetStore.getKnownKeys();
    const recentPattern = /(24|25|26)$/; // W24, S24, F24, W25, S25, F25, W26, S26, etc.
    const matches = [];

    for (let i = 0; i < res.json.length; i++) {
      const c = res.json[i];
      if (!c || !c.name) continue;
      if (String(c.status || '').toLowerCase() !== 'active') continue;

      const size = Number(c.team_size || 0);
      if (size > 0 && (size < 2 || size > 20)) continue;

      const batch = String(c.batch || '').trim();
      if (batch && !recentPattern.test(batch)) continue;

      const normName = Config.normalizeName(c.name);
      const dom = Config.extractDomain(c.website || '');
      if (!normName || known.has(normName) || (dom && known.has(dom))) continue;

      matches.push({
        company_name: String(c.name).trim(),
        source: `yc_oss_${batch || 'recent'}`,
        hint_url: String(c.website || '').trim(),
      });

      if (matches.length >= (neededCount || 15) * 2) break;
    }

    return matches;
  },

  /**
   * Free Source 2: Hacker News Show HN Algolia API — extracts early builder launches with external domains.
   */
  _fetchHnShow(url) {
    const res = HttpClient.fetchWithBackoff(url, { method: 'get' }, 2);
    if (!res.ok || !res.json || !Array.isArray(res.json.hits)) {
      throw new Error(res.error || 'Invalid HN Algolia response');
    }

    const items = [];
    res.json.hits.forEach((hit) => {
      const title = String(hit.title || '').trim();
      const link = String(hit.url || '').trim();
      if (!title || !link || !LlmProvider._isValidCompanyUrl(link)) return;

      // Parse typical "Show HN: Acme – Fast distributed queue" format
      const cleaned = title.replace(/^Show HN:\s*/i, '').trim();
      const namePart = cleaned.split(/\s+[-–—:|]\s+|\s*\(/)[0].trim();

      // Keep crisp product/startup names (1-4 words, <= 35 chars)
      if (namePart.length >= 2 && namePart.length <= 35 && namePart.split(/\s+/).length <= 4) {
        items.push({
          company_name: namePart,
          source: 'hn_show',
          hint_url: link,
        });
      }
    });

    return items;
  },

  /**
   * Source 3: Google SERP discovery via Serper.dev -> Gemini extraction (with ATS URL fallback).
   */
  _fetchSerpDiscovery(query, cfg, secrets) {
    const searchRes = SearchProvider.search(query, 10, secrets);
    if (!searchRes.ok || searchRes.organic.length === 0) {
      throw new Error(searchRes.error || 'No organic SERP results');
    }

    const evidence = searchRes.organic
      .map((o, i) => `${i + 1}. Title: ${o.title || ''}\n   URL: ${o.link || ''}\n   Snippet: ${o.snippet || ''}`)
      .join('\n');

    if (secrets.GEMINI_API_KEY) {
      const extracted = this._extractStartupsWithGemini(evidence, cfg, secrets);
      if (extracted.length > 0) return extracted;
    }

    return this._heuristicExtractFromSerp(searchRes.organic);
  },

  _extractStartupsWithGemini(evidence, cfg, secrets) {
    const model = cfg.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const prompt = [
      `Extract distinct early-stage tech startup names from these Google search results.`,
      `RULES:`,
      `1. Only return real startups/companies (skip job boards like Ashby/Lever/Wellfound/Greenhouse, skip news sites like TechCrunch, skip generic listicles).`,
      `2. If a URL is an ATS board (e.g. jobs.ashbyhq.com/acme/123), extract the hiring startup name ("Acme") and leave hint_url as "" unless their own domain is explicitly shown.`,
      `3. Return ONLY a JSON array of objects: [{"company_name": "string", "hint_url": "string"}]`,
      ``,
      evidence.slice(0, 12000),
    ].join('\n');

    const res = HttpClient.fetchWithBackoff(
      endpoint,
      {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': secrets.GEMINI_API_KEY },
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
        }),
      },
      2
    );

    HttpClient.sleepJitter(4200, 800);
    if (!res.ok || !res.json) return [];

    try {
      const text = res.json.candidates[0].content.parts[0].text;
      const cleaned = text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const arr = JSON.parse(cleaned);
      if (!Array.isArray(arr)) return [];

      return arr
        .filter((x) => x && x.company_name && String(x.company_name).trim().length >= 2)
        .map((x) => ({
          company_name: String(x.company_name).trim(),
          source: 'serp_discovery',
          hint_url: LlmProvider._isValidCompanyUrl(x.hint_url) ? String(x.hint_url).trim() : '',
        }));
    } catch (_) {
      return [];
    }
  },

  /**
   * Deterministic fallback: pulls company slugs from known ATS & startup directory URLs.
   */
  _heuristicExtractFromSerp(organic) {
    const slugPatterns = [
      /ashbyhq\.com\/([a-z0-9-]+)/i,
      /jobs\.lever\.co\/([a-z0-9-]+)/i,
      /boards\.greenhouse\.io\/([a-z0-9-]+)/i,
      /ycombinator\.com\/companies\/([a-z0-9-]+)/i,
      /workatastartup\.com\/companies\/([a-z0-9-]+)/i,
      /wellfound\.com\/company\/([a-z0-9-]+)/i,
      /producthunt\.com\/products\/([a-z0-9-]+)/i,
    ];

    const out = [];
    organic.forEach((o) => {
      const link = String(o.link || '');
      for (let i = 0; i < slugPatterns.length; i++) {
        const m = link.match(slugPatterns[i]);
        if (m && m[1]) {
          const pretty = m[1]
            .split('-')
            .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : ''))
            .join(' ')
            .trim();
          if (pretty.length >= 2) {
            out.push({ company_name: pretty, source: 'serp_slug', hint_url: '' });
          }
          break;
        }
      }
    });
    return out;
  },
};

/**
 * Step 5 Test: Manually runs Discovery once right now (ignores 24h cooldown and threshold)
 * so you can verify new deduplicated startups land in Queue.
 */
function testStep5DiscoveryOnce() {
  const res = DiscoveryWorker.runIfNeeded(true);
  Logger.log('Step 5 Discovery Test Result: ' + JSON.stringify(res));
}