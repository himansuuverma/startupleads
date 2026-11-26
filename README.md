# Zero-Server Startup Lead & Personalized Outreach Pipeline

An automated, decoupled, **\$0/month** job-search and founder-outreach pipeline built entirely on **Google Sheets + Google Apps Script + Serper.dev + Jina Reader + Gemini + Gmail + Telegram**.

It ingests early-stage startups (2–20 person teams) from an Excel seed list or free public startup feeds, resolves official domains and careers/ATS boards, discovers Founders, CTOs, Tech Leads, and Founding Engineers via ban-free Google X-Ray search, generates role-specific outreach copy, attaches your Drive PDF resume for automated Gmail drafting/sending, and delivers **1-tap copy-paste LinkedIn & X cards** directly to Telegram every day.

![Cost](https://img.shields.io/badge/Monthly%20Cost-%240%20Free%20Tier-brightgreen)
![Infra](https://img.shields.io/badge/Infrastructure-Zero%20Servers%20(Apps%20Script)-blue)
![Outreach](https://img.shields.io/badge/Channels-Gmail%20%2B%20Telegram%20(LinkedIn%2FX)-orange)
![Secrets](https://img.shields.io/badge/Secrets%20in%20Repo-None%20(Script%20Properties)-critical)

---

## 1. Why, What & How

### Why Build This?
* **Cold applying to job portals has low signal at early-stage startups.** Teams of 2–20 people often hire directly through founders, CTOs, and Founding Engineers before posting on mainstream job boards.
* **Commercial lead-enrichment SaaS is overpriced for solo job hunting.** Tools like Clay, Apollo, or Hunter charge \$49–\$185+/month and often lag behind on brand-new pre-seed/seed startups.
* **Direct scraping gets accounts banned.** Scraping LinkedIn with browser cookies risks permanent account bans, and scraping Google or Cloudflare-protected startup sites from cloud servers hits CAPTCHAs immediately.

### What It Delivers Daily
* **20–30 enriched person leads/day** (6–9 startups/day across 3 staggered scheduled runs).
* **Per Startup:** Verified official website URL, Careers / ATS board URL (Ashby, Lever, Greenhouse, Wellfound, YC), and a 1-sentence product summary.
* **Per Contact (up to 6/startup):** Full name, role (CEO, CTO, Founder, Founding Engineer, Tech Lead, Head/VP Eng), LinkedIn profile URL, X/Twitter URL, and MX-validated email address.
* **Automated Outreach:**
  * **Gmail:** Auto-creates drafts (`DRAFT` mode) or auto-sends (`AUTO_SEND` mode) tailored 90–130 word emails with your Drive Resume PDF attached (hard-capped at 20 emails/day).
  * **Telegram:** Sends 1 overview card per startup + 1 mobile-friendly card per contact with `<pre>` **tap-to-copy** LinkedIn Connection Notes (under 200 chars), LinkedIn/X DMs, and Email status badges.
* **Self-Refilling Queue:** When your initial Excel seed list drops below 5 rows, a decoupled Discovery Worker automatically tops up the queue from free YC OSS JSON, Hacker News Show HN API, and rotating Google hiring/funding queries.

### How It Stays Fault-Proof & Free
* **Intentional Slow Pacing:** Instead of concurrent scraping, every API call pauses 0.8–4.5 seconds with random jitter. Enriching 2–3 startups takes ~2 minutes per run—well under Apps Script's 6-minute cutoff and safely below every free-tier RPM limit.
* **Zero LinkedIn Scraping:** Uses **Google X-Ray Search** (`site:linkedin.com/in ...`) via Serper.dev so you never touch LinkedIn's servers or cookies.
* **Zero-Server State & CRM:** Google Sheets acts as both the queue/archive database and your manual outreach tracker, protected by `LockService`, bottom-up row deletion, and two-phase Telegram delivery (`tg_sent` flag).

---

## 2. System Architecture

```mermaid
flowchart TB
    subgraph INPUTS["1. Seed & Auto-Discovery Sources"]
        EXCEL["Excel Startup List<br/>(400+ Manual Seed)"]
        YC["YC OSS API<br/>(hiring.json - 0 credits)"]
        HN["HN Algolia API<br/>(Show HN - 0 credits)"]
        SERP_D["Rotating SERP Queries<br/>(ATS / Funding / X Hiring)"]
    end

    subgraph SHEET["2. Google Sheets — Central State Store & CRM"]
        Q[("Queue Tab<br/>Active To-Do")]
        D[("Done Tab<br/>Archive + Dedupe + tg_sent")]
        L[("Leads Tab<br/>18-Col Contact CRM")]
        P[("Profile Tab<br/>Candidate Dossier")]
        CFG[("Config & Queries Tabs<br/>No-Code Knobs")]
        LOG[("Logs Tab<br/>Audit Trail")]
    end

    subgraph TRIGGERS["3. Google Apps Script — 3x Daily Triggers (9am / 1pm / 6pm IST)"]
        MAIN["Main.gs<br/>runDailyPipeline() + LockService + 270s Guard"]
        DISC["DiscoveryWorker.gs<br/>Refill if Queue < 5 & 24h Cooldown"]
        ENRICH["EnrichWorker.gs<br/>Peek Top 2-3 Startups"]
    end

    subgraph ADAPTERS["4. Decoupled External Adapters (HttpClient.gs Backoff + Jitter)"]
        SERPER["SearchProvider<br/>Serper.dev 4-Query X-Ray"]
        JINA["ScraperProvider<br/>Jina Reader r.jina.ai"]
        LLM_EX["LlmProvider<br/>Gemini 3.5 Flash-Lite Extract"]
        DNS["EmailProvider<br/>Google DoH MX + Pattern Guess"]
        COPY["OutreachCopy.gs<br/>1 Batched Gemini Call / Startup"]
    end

    subgraph DELIVERY["5. Outreach & Notification Layer"]
        DRIVE[("Google Drive<br/>Resume PDF")]
        GMAIL["EmailWorker.gs<br/>GmailApp DRAFT / AUTO_SEND<br/>Cap: 20/day"]
        TG["TelegramNotifier.gs<br/>HTML Header + Tap-to-Copy Cards"]
    end

    EXCEL --> Q
    YC & HN & SERP_D --> DISC
    DISC -->|Dedupe vs Done & Queue| Q

    MAIN --> ENRICH
    MAIN -.->|If Queue Low| DISC
    Q -->|Peek Top N| ENRICH
    CFG & P --> ENRICH

    ENRICH --> SERPER --> JINA --> LLM_EX --> DNS --> COPY
    COPY -->|Phase 1 Write| D
    COPY -->|Phase 1 Write| L

    L --> GMAIL
    DRIVE -->|PDF Blob| GMAIL
    GMAIL -->|Update Status + gmail_id| L
    GMAIL -->|Phase 2 Delivery| TG
    TG -->|Flip tg_sent = TRUE| D
    TG -->|Bottom-Up Row Delete| Q
    ENRICH & DISC & GMAIL --> LOG
```

### Decoupled Module Layout (`apps-script/`)

Every external service and storage operation is isolated in its own `.gs` module so any layer can be replaced independently:

| File | Responsibility | Safe to Swap Independently For |
| :--- | :--- | :--- |
| `01_Config.gs` (`Config.gs`) | Loads Script Properties (secrets), `Config` tab knobs, `Profile` dossier, normalization, runtime guard | Env vars / Secrets Manager |
| `02_HttpClient.gs` (`HttpClient.gs`) | `UrlFetchApp` wrapper with exponential backoff + jitter, `Retry-After` cap, Google DoH MX lookup | Python `httpx` / `tenacity` |
| `03_SheetStore.gs` (`SheetStore.gs`) | `LockService`, Queue peek/delete, Done/Leads/Queries/Logs CRUD, two-phase `tg_sent` recovery | SQLite / Postgres / Airtable |
| `04_Providers.gs` (`Providers.gs`) | Serper search, Jina Reader Markdown fetch, Gemini JSON extraction + regex fallback, anti-aggregator domain filter, MX email resolution | SerpApi / DataForSEO / Firecrawl / Apollo / Hunter |
| `05_OutreachCopy.gs` (`OutreachCopy.gs`) | 1 batched Gemini call per startup generating role-specific LinkedIn Note, DM, and Email copy + fallback | OpenAI / Claude / Local Ollama |
| `06_EmailWorker.gs` (`EmailWorker.gs`) | Loads Drive Resume PDF, enforces 20/day cap & global dedupe, creates Gmail drafts or auto-sends | Resend / SendGrid / Secondary Workspace SMTP |
| `07_TelegramNotifier.gs` (`TelegramNotifier.gs`) | HTML-escaped cards (`parse_mode: "HTML"`), `<pre>` 1-tap copy blocks, 3,850-char truncation, 1.3s pacing | Slack Webhook / Discord / Email Digest |
| `08_EnrichWorker.gs` (`EnrichWorker.gs`) | Orchestrates 4-query X-Ray enrichment, persistence, email step, Telegram delivery, unsent retry | Worker Queue / GitHub Actions |
| `09_DiscoveryWorker.gs` (`DiscoveryWorker.gs`) | Refills `Queue` from YC OSS JSON, HN Algolia, and rotating SERP queries with 24h cooldown | Crunchbase API / Wellfound Scraper / Paid CSV |
| `10_Main.gs` (`Main.gs`) | `runDailyPipeline()`, 3x daily trigger installer/pauser, custom `🚀 Lead Pipeline` Sheet menu | Cron / Cloud Scheduler |

---

## 3. Cost Optimizations Built In & Free Runway Math

| Optimization | What We Avoided | How We Solved It at \$0 |
| :--- | :--- | :--- |
| **Zero-Server Compute & DB** | VPS / Cloud Run / Paid Postgres (\$10–\$25/mo) | Google Apps Script (20,000 fetches/day, 90 min/day trigger quota) + Google Sheets. |
| **Ban-Free People Discovery** | LinkedIn scraping proxies / Apollo (\$49–\$185/mo) | 4 targeted Google X-Ray queries via Serper.dev (Founders + Founding Eng/Tech Leads + X/GitHub). |
| **Anti-Cloudflare Fetching** | Headless Chrome / residential proxies (\$30+/mo) | Keyless **Jina Reader** (`https://r.jina.ai/<url>`) paced at 3.2–4.0s to stay below 20 RPM. |
| **Batched LLM Extraction & Copy** | Per-contact LLM calls (6x higher token/RPM burn) | **2 Gemini calls per startup total** (1 for structured extraction, 1 batched call for all contacts' copy) using free `gemini-3.5-flash-lite`. |
| **Port-25-Safe Free Email Validation** | Paid verifiers or phone-gated signups | Public **Google DNS-over-HTTPS MX check** (`dns.google/resolve`) filters dead domains before guessing `first@domain.com`. |
| **Zero-Credit Startup Discovery** | Burning SERP credits to find startups | Free public **YC OSS JSON** (`hiring.json`) + **HN Show HN Algolia API** refill the queue at 0 search credits. |
| **Native PDF Emailing** | Cold email SaaS (Instantly/Smartlead \$37–\$97/mo) | Built-in `GmailApp` + `DriveApp` (up to 100 sends/day free; hard-capped at 20/day for deliverability). |

### Free Runway Calculation

Every component resets daily indefinitely **except Serper.dev** (2,500 one-time free credits, valid for 6 months):

| Setting (`BATCH_SIZE` in `Config`) | Startups / Day (3x Triggers) | Approx. Leads / Day | Serper Queries / Day | Free Runway |
| :--- | :--- | :--- | :--- | :--- |
| `BATCH_SIZE = 3` *(Default)* | 9 startups/day | 25–40 leads/day | 36 queries/day | **~69 days** |
| `BATCH_SIZE = 2` *(Balanced for 20 emails/day cap)* | 6 startups/day | 20–28 leads/day | 24 queries/day | **~104 days** |

---

## 4. Future Scaling & Plug-and-Play Swap Matrix

Because every external tool sits behind an adapter in `Providers.gs` or its own worker file, you can upgrade individual components without rewriting the pipeline:

| Bottleneck / Goal | Component to Swap | Paid / Free Upgrade Option | Added Cost | Code Impact |
| :--- | :--- | :--- | :--- | :--- |
| **Serper 2,500 credits expire** | `SearchProvider` (`Providers.gs`) | **Free:** SerpBase (500 free, no card) or SerpApi (250/mo).<br>**Paid:** Serper Starter Pack (50,000 credits, 6 mo) or DataForSEO (~\$0.60/1K). | \$0 (free swap) or **\$50 one-time** (lasts ~6 months) | Edit 1 function (`SearchProvider.search`) |
| **Reduce email bounce rate on guessed emails** | `EmailProvider` (`Providers.gs`) | **MillionVerifier** (10,000 non-expiring credits) or **Hunter.io** (50 free/mo; Starter \$34/mo annual). | **\$39 one-time** (lasts 3–5 months) or \$34/mo | Add HTTP verify call in `EmailProvider.resolve` |
| **Jina shared-IP 429 warnings** | `ScraperProvider` (`Providers.gs`) | Free **Jina API Key** (500 RPM + 10M starter tokens) or **Firecrawl** (\$16/mo). | **\$0** (free key in `JINA_API_KEY`) | Zero code changes (already supported) |
| **Deep contact data & direct dials** | `EnrichWorker` + `Providers.gs` | **Apollo.io API** (Basic \$49/mo annual) or **People Data Labs**. | **\$49+/mo** | Swap `SearchProvider` / `LlmProvider` |
| **Scale past 20–30 cold emails/day safely** | Gmail Account (`EmailWorker.gs`) | Custom domain (~₹900/yr) + **Google Workspace Starter** warmed over 2 weeks (raises safe ceiling to 35–50/day/inbox). | **~₹200/mo** (~\$2.50/mo) | Zero code changes (move triggers to new inbox) |
| **Automated Day-4 & Day-10 Follow-Ups** | New Worker (`FollowUpWorker.gs`) | Add a 4th daily trigger checking `Leads` where `outreach_status = EMAIL_SENT`, `email_sent_at >= 4 days`, and Gmail thread has 1 message (no reply). | **\$0** | Add 1 new `.gs` file |
| **Run outside Google Apps Script (high volume)** | Orchestrator + Store | Move to **GitHub Actions + SQLite/JSON** or **n8n self-hosted** (see `PLAN.md`). | **\$0** (GitHub Free: 2,000 min/mo) | Port `.gs` adapters to Python |

---

## 5. Complete 0-to-1 Setup Guide (Rebuild From Scratch)

Follow these 7 steps in order to spin up a brand-new working instance in ~20 minutes with zero secrets committed to Git.

### Step 1: Create the Google Sheet & 7 Tabs
Create a new Google Sheet named **`Startup Lead Pipeline`** and add the following **7 tabs** with exact header rows in Row 1:

1. **`Queue`**
   `company_name` | `source` | `hint_url` | `added_at`
2. **`Done`**
   `normalized_key` | `company_name` | `domain` | `website_url` | `careers_url` | `summary` | `status` | `leads_found` | `tg_sent` | `processed_at` | `error_note`
3. **`Leads`** *(18 columns A–R)*
   `company_name` | `domain` | `person_name` | `role` | `linkedin_url` | `x_url` | `email` | `email_status` | `careers_url` | `outreach_status` | `created_at` | `notes` | `email_subject` | `email_body` | `linkedin_note` | `dm_message` | `email_sent_at` | `gmail_id`
4. **`Queries`**
   `enabled` | `type` | `query_or_url` | `last_run_at` | `notes`
   *(Copy the 13 starter rows from `templates/Queries.csv` — includes `YC_OSS_API`, `HN_SHOW_API`, and 11 high-signal ATS/funding/founder hiring SERP queries.)*
5. **`Config`**
   `key` | `value` | `description`
   *(Copy the 16 rows from `templates/Config.csv`:)*
   * `BATCH_SIZE` = `3` *(set to `2` for ~104-day Serper runway)*
   * `MIN_QUEUE_THRESHOLD` = `5`
   * `DISCOVERY_COOLDOWN_HOURS` = `24`
   * `LAST_DISCOVERY_AT` = *(blank)*
   * `DISCOVERY_QUERY_INDEX` = `0`
   * `MAX_RUNTIME_SECONDS` = `270`
   * `SEND_TELEGRAM` = `TRUE`
   * `ENABLE_EMAIL_VERIFY` = `FALSE`
   * `ENABLE_JINA_SCRAPE` = `TRUE`
   * `GEMINI_MODEL` = `gemini-3.5-flash-lite`
   * `ENABLE_OUTREACH_COPY` = `TRUE`
   * `EMAIL_MODE` = `DRAFT` *(switch to `AUTO_SEND` once verified)*
   * `MAX_EMAILS_PER_STARTUP` = `6`
   * `MAX_EMAILS_PER_DAY` = `20`
   * `EMAILS_SENT_TODAY` = `0`
   * `EMAILS_SENT_DATE` = *(blank)*
6. **`Logs`**
   `timestamp` | `worker` | `level` | `startup` | `message`
7. **`Profile`**
   `field` | `value` | `guidance`
   *(Populate Column B for: `full_name`, `headline_pitch`, `experience_summary`, `core_tech_stack`, `proof_point_1`, `proof_point_2`, `proof_point_3`, `target_roles`, `work_preferences`, `github_or_portfolio_url`, `linkedin_url`, `resume_link`, `tone_instructions`.)*

### Step 2: Seed Startups From Excel
1. Open your Excel file of target startup names and remove any stray section headers or blank rows.
2. Paste **3–5 startups first** into `Queue` Column A (`company_name`) starting at Row 2, put `excel_seed` in Column B (`source`), and optionally paste known URLs in Column C (`hint_url`).
3. Keep the rest of your Excel list ready—paste the remaining rows into `Queue` after Step 6 passes cleanly.

### Step 3: Upload Your Resume PDF to Google Drive
1. Upload your 1-page resume PDF to Google Drive.
2. Click **Share -> Copy link** (format: `https://drive.google.com/file/d/<FILE_ID>/view?usp=sharing`).
3. Save `<FILE_ID>` for Step 4. If you set link sharing to *Anyone with the link can view*, also paste the full URL into `Profile -> resume_link`.

### Step 4: Collect Free API Keys & Create Your Telegram Bot (No Credit Card)
1. **Serper.dev (`SERPER_API_KEY`):** Sign up at [serper.dev](https://serper.dev/) (2,500 free Google queries, no card) and copy your API key.
2. **Google AI Studio (`GEMINI_API_KEY`):** Open [aistudio.google.com](https://aistudio.google.com/) -> **Get API key -> Create API key**. *(If marked Unrestricted, restrict it to the Gemini API.)*
3. **Telegram Bot (`TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID`):**
   * In Telegram, message `@BotFather` with `/newbot`, choose a display name and username ending in `bot`, and copy the bot token.
   * Open your new bot, tap **Start** (send `hi`).
   * Visit `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and copy the numeric `"id"` inside `"chat": {"id": ...}`.

### Step 5: Install Apps Script Files & Store Secrets Safely
1. In your Google Sheet, click **Extensions -> Apps Script** and rename the project to `Startup Lead Pipeline`.
2. In Apps Script **Project Settings** (gear icon):
   * Confirm **Time zone** is set to your local timezone (e.g., `(GMT+05:30) India Standard Time`).
   * Scroll to **Script Properties** -> **Add script property** and add these **5 keys** (never put them in `.gs` files or sheet cells):
     * `SERPER_API_KEY`
     * `GEMINI_API_KEY`
     * `TELEGRAM_BOT_TOKEN`
     * `TELEGRAM_CHAT_ID`
     * `RESUME_FILE_ID`
     * *(Optional later: `JINA_API_KEY`, `QEV_API_KEY`, `SERPAPI_KEY`)*
3. Copy each of the 10 `.gs` files from `apps-script/` into the Apps Script editor (using **`+` -> Script** for each file) and delete any empty default `Code.gs`. Save all (`Ctrl+S`).

### Step 6: Run Verification Tests (In Exact Order)
1. **Foundation check (0 credits):** Select `testStep3Foundation` -> click **Run** -> approve Google permissions (*Advanced -> Go to Startup Lead Pipeline -> Allow*). Verify Execution Log shows `Missing required keys: NONE`, `RESUME_FILE_ID set: YES`, and `DNS MX Test (stripe.com) -> hasMx=true`.
2. **Gmail + PDF Resume self-test (0 external emails):** Select `testStep8EmailSelfCheck` -> click **Run** -> approve Gmail & Drive permissions. Confirm a `[SELF-TEST]` draft appears in your Gmail **Drafts** with `<Your_Name>_Resume.pdf` attached.
3. **End-to-end live test on 1 startup (4 Serper credits):** Keep `Config -> EMAIL_MODE = DRAFT`, select `testStep4SingleStartup`, and click **Run**. Confirm:
   * Telegram receives 1 startup header + 1 tap-to-copy card per contact showing `[EMAIL_DRAFTED]`.
   * Gmail Drafts has tailored drafts with your PDF attached.
   * `Queue` removed the startup; `Done` has `tg_sent = TRUE`; `Leads` has all 18 columns populated.
4. **Discovery test (0 Serper credits on row 1):** Select `testStep5DiscoveryOnce` -> click **Run** and confirm new deduplicated YC startups append to `Queue`.

### Step 7: Go Live & Optional Separate Sender Gmail Setup
* **Using the same Gmail account:**
  1. Paste your remaining Excel startup names into `Queue`.
  2. Refresh the Google Sheet -> click **🚀 Lead Pipeline -> Enable 3x Daily Triggers (9am / 1pm / 6pm)**.
  3. After 1–2 days of reviewing drafts in Gmail, flip `Config -> EMAIL_MODE` from `DRAFT` to `AUTO_SEND`.
* **Sending emails from a different Gmail account (Account B):**
  1. Logged into Account A, click **🚀 Lead Pipeline -> Pause All Scheduled Triggers**.
  2. Share the Google Sheet with Account B as **Editor** (and confirm your Drive Resume PDF is readable by Account B).
  3. Open the Sheet while signed into **Account B** -> verify Apps Script timezone -> run **Test Resume PDF + Gmail Draft (Self)** to authorize Account B -> click **Enable 3x Daily Triggers (9am / 1pm / 6pm)**. *(All Script Properties carry over automatically; triggers always execute under the account that created them.)*

---

## 6. Security & Privacy Rules

* **Zero Secrets in Git:** API keys, Telegram tokens, and `RESUME_FILE_ID` live strictly in Google Apps Script `PropertiesService` (`Script Properties`).
* **No PII or Personal Resumes Committed:** Never commit populated `Leads.csv`, `Done.csv`, `Profile.csv`, or resume PDFs to a public repository. Keep only blank column templates in `templates/`.
* **LinkedIn Account Safety:** LinkedIn outreach is intentionally kept human-in-the-loop via Telegram tap-to-copy cards (cap manual invites at ~10–15/day, ~100/week) to avoid session-bot restrictions.
