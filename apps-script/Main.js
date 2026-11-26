/**
 * Main.gs — Scheduled entry point, one-click trigger installer, and Google Sheets toolbar menu.
 */

function runDailyPipeline() {
  const enrichResult = EnrichWorker.runBatch();
  if (!enrichResult) return;

  const cfg = Config.getAll();
  let discoveryResult = { ran: false, added: 0 };

  if (enrichResult.remainingQueue < cfg.MIN_QUEUE_THRESHOLD) {
    discoveryResult = DiscoveryWorker.runIfNeeded(false) || { ran: false, added: 0 };
  }

  SheetStore.log(
    'Pipeline',
    'INFO',
    '',
    `Run complete -> Enriched=${enrichResult.processed}, Leads=${enrichResult.leadsTotal}, QueueLeft=${enrichResult.remainingQueue}, DiscoveryAdded=${discoveryResult.added}`
  );
}

function setupDailyTriggers() {
  removeAllTriggers();

  const hours = [9, 13, 18];
  hours.forEach((hour) => {
    ScriptApp.newTrigger('runDailyPipeline')
      .timeBased()
      .everyDays(1)
      .atHour(hour)
      .create();
  });

  SheetStore.log('Triggers', 'INFO', '', 'Installed 3 daily triggers for runDailyPipeline at 9 AM, 1 PM, and 6 PM.');
  Logger.log('Installed 3 daily triggers at 9 AM, 1 PM, and 6 PM.');
}

function removeAllTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  let removed = 0;
  triggers.forEach((t) => {
    if (t.getHandlerFunction() === 'runDailyPipeline') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  if (removed > 0) {
    SheetStore.log('Triggers', 'INFO', '', `Removed ${removed} scheduled trigger(s). Pipeline paused.`);
  }
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🚀 Lead Pipeline')
    .addItem('Run 1 Startup Now', 'testStep4SingleStartup')
    .addItem('Run Full Batch Now (3 Startups)', 'runDailyPipeline')
    .addItem('Refill Queue Now (Discovery)', 'testStep5DiscoveryOnce')
    .addSeparator()
    .addItem('Test Resume PDF + Gmail Draft (Self)', 'testStep8EmailSelfCheck')
    .addSeparator()
    .addItem('Enable 3x Daily Triggers (9am / 1pm / 6pm)', 'setupDailyTriggers')
    .addItem('Pause All Scheduled Triggers', 'removeAllTriggers')
    .addToUi();
}