/**
 * OutreachCopy.gs — Generates tailored, role-specific LinkedIn Notes, LinkedIn/X DMs,
 * and cold emails for all contacts at a startup in ONE batched Gemini call.
 */

const OutreachCopy = {
  /**
   * Mutates each lead in `leads` to attach:
   *   email_subject, email_body, linkedin_note, dm_message
   */
  generateForStartup(doneRecord, leads, profile, cfg, secrets) {
    if (!leads || leads.length === 0) return leads;

    if (!secrets.GEMINI_API_KEY || !profile || !profile.full_name) {
      SheetStore.log('OutreachCopy', 'WARN', doneRecord.company_name, 'Missing GEMINI_API_KEY or Profile; using template fallback.');
      return this._applyFallback(doneRecord, leads, profile || {});
    }

    const model = cfg.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const contactsPayload = leads.map((l, idx) => ({
      index: idx,
      first_name: this._firstName(l.person_name),
      person_name: l.person_name,
      role: l.role || 'Team',
    }));

    const prompt = [
      `You are writing sharp, builder-to-builder job outreach messages for a backend engineer reaching out directly to early-stage startup founders and engineering leads.`,
      ``,
      `=== CANDIDATE PROFILE ===`,
      `Name: ${profile.full_name || ''}`,
      `Headline: ${profile.headline_pitch || ''}`,
      `Experience: ${profile.experience_summary || ''}`,
      `Core Stack: ${profile.core_tech_stack || ''}`,
      `Proof Point 1 (Backend/Scale): ${profile.proof_point_1 || ''}`,
      `Proof Point 2 (Infra/Reliability): ${profile.proof_point_2 || ''}`,
      `Proof Point 3 (AI/Agent Tooling): ${profile.proof_point_3 || ''}`,
      `Target Roles: ${profile.target_roles || ''}`,
      `Work Preferences: ${profile.work_preferences || ''}`,
      `GitHub: ${profile.github_or_portfolio_url || ''}`,
      `LinkedIn: ${profile.linkedin_url || ''}`,
      `Resume Link: ${profile.resume_link || ''}`,
      `Tone Rules: ${profile.tone_instructions || 'Concise, builder-to-builder, zero fluff.'}`,
      ``,
      `=== TARGET STARTUP ===`,
      `Company: ${doneRecord.company_name}`,
      `Website: ${doneRecord.website_url || doneRecord.domain || ''}`,
      `Careers URL: ${doneRecord.careers_url || 'Not listed'}`,
      `What they build: ${doneRecord.summary || 'Early-stage technology startup'}`,
      ``,
      `=== CONTACTS AT THIS STARTUP ===`,
      JSON.stringify(contactsPayload, null, 2),
      ``,
      `=== STRICT WRITING RULES ===`,
      `1. Generate one tailored message bundle for EVERY contact index above.`,
      `2. Vary the phrasing and which 1-2 proof points you emphasize across teammates at the same startup so emails never look identical.`,
      `   - For CEO / Founder: emphasize end-to-end 0-to-1 ownership, shipping speed, reliability, and business/product fit.`,
      `   - For CTO / VP Eng / Head of Eng / Founding Engineer / Tech Lead: emphasize technical depth (50ms hot path, IaC/CI-CD, or LLM agent harness if they build AI/agents).`,
      `3. NEVER invent facts about the startup beyond "What they build". NEVER use cliches ("Hope this finds you well", "I am writing to express my interest", "thrilled", "synergy", "rockstar").`,
      `4. NEVER use placeholders like [Your Name] or [Company]. Every message must be 100% ready to send as-is.`,
      `5. Output formats per contact:`,
      `   - linkedin_note: STRICTLY <= 190 characters. Plain text, warm, direct, mentions their company and 1 hook.`,
      `   - dm_message: 50 to 80 words for LinkedIn or X DM. Plain text, short paragraphs, mentions 1-2 relevant metrics, ends with a low-friction question.`,
      `   - email_subject: 4 to 7 words, lowercase-friendly, natural (e.g., "Backend / Founding Eng — Himanshu (Amazon)" or "Building on AWS / agents — quick note").`,
      `   - email_body: 90 to 130 words, plain text (no markdown bolding/asterisks). Greet by first name, 1 sharp line connecting to what they build, 2 concise proof points with numbers, mention remote/US-overlap fit naturally, mention "Attached my 1-page resume", end with a simple 15-min chat ask, and sign off with:`,
      `     ${profile.full_name}`,
      `     LinkedIn: ${profile.linkedin_url || ''}`,
      `     GitHub: ${profile.github_or_portfolio_url || ''}`,
      ``,
      `Return ONLY valid JSON matching this schema:`,
      `{`,
      `  "messages": [`,
      `    {`,
      `      "index": 0,`,
      `      "linkedin_note": "string",`,
      `      "dm_message": "string",`,
      `      "email_subject": "string",`,
      `      "email_body": "string"`,
      `    }`,
      `  ]`,
      `}`,
    ].join('\n');

    const res = HttpClient.fetchWithBackoff(
      endpoint,
      {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': secrets.GEMINI_API_KEY },
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.45,
            responseMimeType: 'application/json',
          },
        }),
      },
      2
    );

    // Respect free-tier Gemini RPM limits
    HttpClient.sleepJitter(4200, 800);

    if (!res.ok || !res.json) {
      SheetStore.log('OutreachCopy', 'WARN', doneRecord.company_name, `Gemini copy failed (${res.error}); using fallback.`);
      return this._applyFallback(doneRecord, leads, profile);
    }

    try {
      const text =
        res.json.candidates &&
        res.json.candidates[0] &&
        res.json.candidates[0].content &&
        res.json.candidates[0].content.parts &&
        res.json.candidates[0].content.parts[0] &&
        res.json.candidates[0].content.parts[0].text;

      if (!text) throw new Error('Empty Gemini copy response');

      const cleaned = text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.messages) ? parsed.messages : [];
      const byIndex = {};
      list.forEach((m) => {
        if (m && typeof m.index === 'number') byIndex[m.index] = m;
      });

      leads.forEach((lead, idx) => {
        const m = byIndex[idx];
        if (!m) {
          this._fillSingleFallback(doneRecord, lead, profile);
          return;
        }
        lead.linkedin_note = this._clampLinkedinNote(m.linkedin_note);
        lead.dm_message = String(m.dm_message || '').trim();
        lead.email_subject = String(m.email_subject || '').trim().slice(0, 100);
        lead.email_body = String(m.email_body || '').trim();
      });

      return leads;
    } catch (err) {
      SheetStore.log('OutreachCopy', 'WARN', doneRecord.company_name, `Gemini copy JSON parse failed (${err}); using fallback.`);
      return this._applyFallback(doneRecord, leads, profile);
    }
  },

  _applyFallback(doneRecord, leads, profile) {
    leads.forEach((lead) => this._fillSingleFallback(doneRecord, lead, profile));
    return leads;
  },

  _fillSingleFallback(doneRecord, lead, profile) {
    const first = this._firstName(lead.person_name);
    const comp = doneRecord.company_name;
    const myName = profile.full_name || 'Himanshu Verma';
    const proof = profile.proof_point_1 || 'Built low-latency distributed backend systems on AWS.';
    const proof2 = profile.proof_point_3 || profile.proof_point_2 || '';

    lead.linkedin_note = this._clampLinkedinNote(
      `Hi ${first}, backend engineer at Amazon (AWS distributed systems & LLM tooling). Really like what you're building at ${comp} — would love to connect.`
    );

    lead.dm_message = [
      `Hi ${first} — saw what you're building at ${comp}.`,
      `I'm a backend SDE at Amazon (Java/Python/TS on AWS). ${proof}`,
      `Looking to join an early-stage team remotely (used to US overlap). Are you adding backend engineers anytime soon?`,
    ].join('\n\n');

    lead.email_subject = `Backend / Founding Eng — ${myName} (Amazon)`;
    lead.email_body = [
      `Hi ${first},`,
      ``,
      `Came across ${comp}${doneRecord.summary ? ` — ${doneRecord.summary.replace(/\.$/, '')}` : ''}. I'm looking to build 0-to-1 with a small team.`,
      ``,
      `I've spent 3 years at Amazon owning AWS distributed systems end-to-end:`,
      `- ${proof}`,
      proof2 ? `- ${proof2}` : '',
      ``,
      `I work remotely from Bengaluru with regular US-hour overlap and have attached my 1-page resume. Open to a quick 15-min chat if you're hiring backend engineers?`,
      ``,
      `${myName}`,
      profile.linkedin_url ? `LinkedIn: ${profile.linkedin_url}` : '',
      profile.github_or_portfolio_url ? `GitHub: ${profile.github_or_portfolio_url}` : '',
    ]
      .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
      .join('\n')
      .trim();
  },

  _firstName(fullName) {
    const first = String(fullName || '').trim().split(/\s+/)[0];
    return first || 'there';
  },

  _clampLinkedinNote(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= 200) return clean;
    return clean.slice(0, 197).trim() + '...';
  },
};