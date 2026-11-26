# Startup Lead & Outreach Pipeline — Architecture & Resilience Plan (`PLAN.md`)

## 1. System Goal & Operating Philosophy

Build a **zero-server, \$0/month, fault-tolerant** pipeline that turns a list of early-stage startups (2–20 person teams) into daily actionable outreach across **Gmail (automated)** and **LinkedIn / X (1-tap copy-paste via Telegram)**, targeting **20–30 high-signal contacts/day**.

### Why "Slow & Steady" Beats Fast Scraping
* Firing concurrent or every-second requests triggers `HTTP 429`, Cloudflare Bot Fight Mode, and free-tier RPM blocks.
* Enriching **2–3 startups per scheduled run** with deliberate 0.8–4.5s jittered pauses takes only **2–3 minutes**, staying safely under:
  * Google Apps Script's **6-minute hard runtime limit** (enforced via a **270-second soft stop guard**),
  * Jina Reader's **20 RPM** keyless limit,
  * Gemini Free Tier's **~15 RPM / 500 RPD** budget,
  * Telegram's **1 msg/sec** single-chat flood limit.
* Running **3 staggered triggers/day (9 AM, 1 PM, 6 PM IST)** delivers **6–9 startups/day** (20–35 leads/day) while consuming less than 10% of Apps Script's 90 min/day trigger quota.

---

## 2. Failure Mode Analysis & Engineering Fixes

Every major failure mode observed or anticipated in cloud/CI automation is addressed directly in the codebase:

| # | Failure Mode | Root Cause | Built-In Fix |
| :--- | :--- | :--- | :--- |
| **1** | **Website fetches return HTTP 403 / CAPTCHA** | Direct `UrlFetchApp` from Google datacenter IPs gets challenged by Cloudflare WAF. | Route homepage fetches through **Jina Reader** (`https://r.jina.ai/<url>`) with 3.2–4.0s pacing; failures are non-fatal and fall back to Serper snippets. |
| **2** | **Job aggregator blogs poison `website_url` and guessed emails** *(caught during live `Openbenchmarks` test)* | Searching `"Startup" careers OR jobs` can rank third-party job blogs (e.g., `genzcareer.in`) above a young startup's homepage, poisoning every `first@domain` email. | Query 1 prioritizes `official OR homepage`; `_isValidCompanyUrl(url, companyName)` blocks `NON_COMPANY_DOMAINS` plus job-aggregator host keywords (`career`, `jobs`, `hiring`, `fresher`, `naukri`, `instahyre`, etc.) unless the startup's own name contains that word. |
| **3** | **Apps Script 6-minute hard kill** | Enriching 8–10 startups sequentially with backoff exceeds 360 seconds. | Split into **3 runs/day x 2–3 startups** (`BATCH_SIZE`) and check `Config.isTimeAlmostUp(startMs, 270)` before every startup and email send. |
| **4** | **DIY SMTP email verification fails** | Apps Script cannot open raw TCP Port 25 sockets, and free verification APIs like QuickEmailVerification require phone verification. | Use free, keyless **Google DNS-over-HTTPS MX lookup** (`dns.google/resolve?type=MX`) to verify the domain accepts mail before generating `first@domain` guesses (plus `first.last@domain` stored in `notes`). |
| **5** | **Duplicate Telegram alerts or lost startups on crash** | Deleting a startup from `Queue` before Telegram finishes drops leads if a crash occurs mid-batch. | **Two-phase state commit:** Write `Done` (`tg_sent = FALSE`) + `Leads` -> run `EmailWorker` -> send Telegram cards -> flip `tg_sent = TRUE` -> delete processed rows from `Queue` in descending row order inside `finally`. Unsent records are recovered automatically on the next run. |
| **6** | **Telegram `MarkdownV2` HTTP 400 crashes** | Unescaped `_`, `.`, `-`, `(`, `)` in startup summaries or URLs break `MarkdownV2`. | Strictly use `parse_mode: "HTML"`, escape all text with `escapeHtml()`, validate URLs, and cap every message at 3,850 chars (API max: 4,096). |
| **7** | **Concurrent trigger collisions** | Manual menu click overlapping a scheduled trigger corrupts row numbers. | Wrap every mutating job in `SheetStore.withLock()` using `LockService.getScriptLock()`. |
| **8** | **Infinite Discovery loops** | Repeatedly triggering Discovery when `Queue < 5` if sources return only already-seen startups. | Enforce `DISCOVERY_COOLDOWN_HOURS = 24` via `LAST_DISCOVERY_AT` and rotate `DISCOVERY_QUERY_INDEX` across all 13 enabled sources in `Queries`. |
| **9** | **Sender inbox spam / duplicate emails** | Sending unlimited unpaced emails or re-emailing the same founder across reruns. | Hard cap `MAX_EMAILS_PER_DAY = 20` (auto-resets daily), `MailApp.getRemainingDailyQuota() <= 5` brake, global deduplication against `Leads`, 3.5–5.5s spacing in `AUTO_SEND`, and default `DRAFT` mode for safe verification. |

---

## 3. Data Contracts (Google Sheet Tabs)

### `Queue` (Active FIFO Queue)
| Column | Type | Purpose |
| :--- | :--- | :--- |
| `company_name` | String | Startup display name |
| `source` | String | `excel_seed`, `yc_oss_*`, `hn_show`, `serp_discovery`, `serp_slug` |
| `hint_url` | URL | Optional known website URL (validated before use) |
| `added_at` | ISO-8601 | Ingestion timestamp |

### `Done` (Startup Ledger & Master Deduplication Registry)
| Column | Purpose |
| :--- | :--- |
| `normalized_key` | Bare domain or normalized company name (primary dedupe key) |
| `company_name`, `domain`, `website_url`, `careers_url`, `summary` | Enriched company metadata |
| `status` | `ENRICHED` (contacts found), `PARTIAL` (domain only), or `FAILED` |
| `leads_found` | Integer count of contacts written to `Leads` |
| `tg_sent` | Two-phase delivery boolean (`FALSE` -> `TRUE`) |
| `processed_at`, `error_note` | Audit trail |

### `Leads` (1-to-Many Contact CRM — Columns `A:R`)
* **Identity & Links (`A:I`):** `company_name`, `domain`, `person_name`, `role`, `linkedin_url`, `x_url`, `email`, `email_status` (`FOUND_ON_WEB`, `GUESSED_MX_OK (provider)`, `NO_MX_RECORD`, `NOT_FOUND`), `careers_url`.
* **Workflow Tracking (`J:L`):** `outreach_status` (`NEW`, `EMAIL_DRAFTED`, `EMAIL_SENT`, `REPLIED`, etc.), `created_at`, `notes` (includes `Alt pattern: first.last@domain`).
* **Generated Copy & Email Audit (`M:R`):** `email_subject`, `email_body`, `linkedin_note` ($\le 200$ chars), `dm_message`, `email_sent_at`, `gmail_id`.

### `Profile` (Candidate Dossier for Personalized Copy)
Stores 13 bounded fields (`full_name`, `headline_pitch`, `experience_summary`, `core_tech_stack`, 3 quantified `proof_point_*` wins, `target_roles`, `work_preferences`, `github_or_portfolio_url`, `linkedin_url`, `resume_link`, `tone_instructions`) totaling ~1,500–2,000 characters so Gemini prompts remain fast and grounded.

---

## 4. Enrichment & Outreach Execution Flow

For each startup peeked from `Queue`:

1. **4-Query Early-Stage X-Ray Search (`EnrichWorker.gs` + `Providers.gs`):**
   * **Query 1 (`WEBSITE_AND_CAREERS`):** `"<Name>" (official OR homepage OR careers OR site:ycombinator.com/companies OR site:ashbyhq.com OR site:jobs.lever.co OR site:boards.greenhouse.io)`
   * **Query 2 (`LINKEDIN_FOUNDERS`):** `site:linkedin.com/in ("CEO" OR "CTO" OR "Founder" OR "Co-founder" OR "Cofounder") "<Name>"`
   * **Query 3 (`LINKEDIN_ENG_LEADS`):** `site:linkedin.com/in ("Founding Engineer" OR "Tech Lead" OR "Engineering Lead" OR "Head of Engineering" OR "VP Engineering" OR "Staff Engineer" OR "Member of Technical Staff") "<Name>"`
   * **Query 4 (`X_AND_GITHUB`):** `(site:x.com OR site:github.com) ("founder" OR "CTO" OR "building" OR "hiring" OR "engineer") "<Name>"`
2. **Homepage Scrape:** If `ENABLE_JINA_SCRAPE = TRUE` and a valid non-aggregator website was found, fetch up to 6,000 chars of Markdown via `https://r.jina.ai/<url>`.
3. **Structured Extraction:** Send search evidence + Markdown to `gemini-3.5-flash-lite` (temperature `0.1`, JSON output) to extract official URL, careers/ATS URL, 1-sentence summary, and up to 6 verified contacts. Falls back to regex extraction on error.
4. **MX & Email Resolution:** Check domain MX via `https://dns.google/resolve`. Prioritize explicit web-scraped `@domain` emails; otherwise generate `first@domain` when MX exists and record `first.last@domain` in `notes`.
5. **Batched Role-Aware Copywriting (`OutreachCopy.gs`):** 1 Gemini call generates distinct, role-tailored copy for all contacts at the startup (product/velocity framing for CEOs; distributed systems, IaC, and AI agent tooling depth for CTOs & Founding Engineers).
6. **Persist -> Email -> Telegram -> Pop Queue:**
   * Append `Done` (`tg_sent = FALSE`) and `Leads` (`A:R`).
   * Run `EmailWorker.processStartupLeads()` (`OFF` | `DRAFT` | `AUTO_SEND`) attaching `<Full_Name>_Resume.pdf` from Google Drive (`RESUME_FILE_ID`).
   * Send 1 Telegram header card + 1 `<pre>` tap-to-copy card per contact showing email status.
   * Mark `tg_sent = TRUE` in `Done` and delete processed rows bottom-up from `Queue`.
7. **Auto-Refill Check (`Main.gs` + `DiscoveryWorker.gs`):** If remaining `Queue < 5` and 24h cooldown elapsed, pull up to 15 deduplicated startups from rotating `Queries` (`YC_OSS_API`, `HN_SHOW_API`, `SERP_QUERY`).

---

## 5. Resilience & Pacing Specifications

| External Endpoint | Base Delay + Jitter | Retries | Retryable Codes | Hard Fallback |
| :--- | :--- | :--- | :--- | :--- |
| **Serper.dev** | `800ms + 0..600ms` | 3 | `429`, `500–504`, network error | Mark startup `FAILED` if all 4 queries fail |
| **Jina Reader** | `3200ms + 0..800ms` | 1 | `429`, `500–504` | Continue using Serper snippets only |
| **Gemini API** | `4200ms + 0..800ms` | 2 | `429`, `500–504` | Regex extractor / static template copy |
| **Google DoH MX** | None (fast public DNS) | 2 | `429`, `500–504` | Mark `NO_MX_RECORD` |
| **GmailApp (`AUTO_SEND`)** | `3500ms + 0..2000ms` | 0 (no dup sends) | N/A | Log error, leave status `NEW` |
| **Telegram Bot API** | `1300ms + 0..400ms` | 3 | `429` (honors `Retry-After` up to 25s), `5xx` | Keep `tg_sent = FALSE` and retry next run |

---

## 6. Future Roadmap (Decoupled Extensions)

1. **Bounce Detector & Alt-Pattern Retry (`BounceWorker.gs`):** Daily scan of Gmail for `mailer-daemon` Delivery Status Notifications matching sent `Leads` rows; automatically marks `BOUNCED` and optionally retries `first.last@domain` once.
2. **Automated Follow-Up Worker (`FollowUpWorker.gs`):** Replies in-thread to unanswered `EMAIL_SENT` leads after 4 days with a crisp 2-sentence bump (recovers ~30–40% of total founder replies).
3. **Paid API Drop-In:** Swap `SearchProvider` (Serper Paid / DataForSEO) or `EmailProvider` (MillionVerifier \$39/10K pack) in `Providers.gs` with zero changes to Sheet schema or triggers.
