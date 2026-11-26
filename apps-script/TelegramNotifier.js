/**
 * TelegramNotifier.gs — Safe HTML-escaped Telegram Bot delivery with 1-tap copy-paste blocks.
 */

const TelegramNotifier = {
  escapeHtml(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  },

  safeUrl(url) {
    const s = String(url || '').trim();
    if (!/^https?:\/\//i.test(s)) return '';
    return s.replace(/"/g, '%22');
  },

  formatStartupHeader(doneRecord, leads) {
    const lines = [];
    const name = this.escapeHtml(doneRecord.company_name);
    const webUrl = this.safeUrl(doneRecord.website_url);
    const careersUrl = this.safeUrl(doneRecord.careers_url);

    lines.push(`🚀 <b>${name}</b>`);

    const links = [];
    if (webUrl) links.push(`<a href="${webUrl}">Website</a>`);
    if (careersUrl) links.push(`<a href="${careersUrl}">Careers / Jobs</a>`);
    if (links.length > 0) {
      lines.push(`🌐 ${links.join('  •  ')}`);
    } else if (doneRecord.domain) {
      lines.push(`🌐 <code>${this.escapeHtml(doneRecord.domain)}</code>`);
    }

    if (doneRecord.summary) {
      lines.push(`<i>${this.escapeHtml(doneRecord.summary)}</i>`);
    }

    lines.push('');

    if (!leads || leads.length === 0) {
      lines.push('⚠️ No founder/engineering profiles matched via X-Ray.');
    } else {
      lines.push(`👥 <b>${leads.length} Contact(s) Found</b> <i>(tap-to-copy cards below)</i>:`);
      leads.forEach((l, idx) => {
        lines.push(`${idx + 1}. <b>${this.escapeHtml(l.person_name)}</b> — ${this.escapeHtml(l.role || 'Team')}`);
      });
    }

    return this._truncate(lines.join('\n'), 3800);
  },

  formatContactCopyCard(doneRecord, lead, idx, total) {
    const lines = [];
    const comp = this.escapeHtml(doneRecord.company_name);
    const person = this.escapeHtml(lead.person_name);
    const role = this.escapeHtml(lead.role || 'Team');
    const li = this.safeUrl(lead.linkedin_url);
    const x = this.safeUrl(lead.x_url);

    lines.push(`👤 <b>[${idx + 1}/${total}] ${person}</b> — ${role} @ <b>${comp}</b>`);

    const socials = [];
    if (li) socials.push(`<a href="${li}">LinkedIn</a>`);
    if (x) socials.push(`<a href="${x}">X / Twitter</a>`);
    if (socials.length > 0) {
      lines.push(`🔗 ${socials.join('  |  ')}`);
    }

    if (lead.email) {
      const status = this.escapeHtml(lead.email_status || '');
      lines.push(`✉️ <code>${this.escapeHtml(lead.email)}</code> <i>(${status})</i>`);
    }

    if (lead.linkedin_note) {
      lines.push('');
      lines.push(`💬 <b>LinkedIn Note</b> <i>(tap to copy)</i>:`);
      lines.push(`<pre>${this.escapeHtml(lead.linkedin_note)}</pre>`);
    }

    if (lead.dm_message) {
      lines.push('');
      lines.push(`📩 <b>LinkedIn / X DM</b> <i>(tap to copy)</i>:`);
      lines.push(`<pre>${this.escapeHtml(lead.dm_message)}</pre>`);
    }

    if (lead.email_subject || lead.email_body) {
      const emailStatusTag = lead.outreach_status && lead.outreach_status !== 'NEW'
        ? ` <i>[${this.escapeHtml(lead.outreach_status)}]</i>`
        : '';
      lines.push('');
      lines.push(`📧 <b>Email Copy</b>${emailStatusTag} <i>(tap to copy)</i>:`);
      const preview = `Subject: ${lead.email_subject || ''}\n\n${lead.email_body || ''}`;
      lines.push(`<pre>${this.escapeHtml(preview)}</pre>`);
    }

    return this._truncate(lines.join('\n'), 3850);
  },

  _truncate(msg, maxLen) {
    if (msg.length <= maxLen) return msg;
    return msg.slice(0, maxLen - 45) + '\n\n<i>...truncated (see Leads tab)</i>';
  },

  _sendHtml(html, secrets) {
    const url = `https://api.telegram.org/bot${secrets.TELEGRAM_BOT_TOKEN}/sendMessage`;
    const res = HttpClient.fetchWithBackoff(
      url,
      {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          chat_id: secrets.TELEGRAM_CHAT_ID,
          text: html,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      },
      3
    );

    // Stay safely under Telegram's 1 msg/sec single-chat limit
    HttpClient.sleepJitter(1300, 400);

    if (!res.ok || (res.json && res.json.ok === false)) {
      return { ok: false, error: res.error || (res.json && res.json.description) || 'Telegram send failed' };
    }
    return { ok: true, error: '' };
  },

  /**
   * Sends 1 startup overview header + 1 tap-to-copy card per contact.
   */
  sendStartupCard(doneRecord, leads, secrets) {
    if (!secrets.TELEGRAM_BOT_TOKEN || !secrets.TELEGRAM_CHAT_ID) {
      return { ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID' };
    }

    const headerRes = this._sendHtml(this.formatStartupHeader(doneRecord, leads), secrets);
    if (!headerRes.ok) return headerRes;

    const list = Array.isArray(leads) ? leads : [];
    for (let i = 0; i < list.length; i++) {
      const cardHtml = this.formatContactCopyCard(doneRecord, list[i], i, list.length);
      const cardRes = this._sendHtml(cardHtml, secrets);
      if (!cardRes.ok) {
        SheetStore.log('Telegram', 'WARN', doneRecord.company_name, `Contact card ${i + 1} failed: ${cardRes.error}`);
      }
    }

    return { ok: true, error: '' };
  },
};