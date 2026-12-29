/* AEC Prep — Group Test schedule config.
 *
 * Daily full mock (real AEC pattern): 100 MCQs / 100 minutes / 100 marks.
 * Daily at 10:00 PM PKT. On weekends (Saturday & Sunday) two tests: 8:00 PM and 10:00 PM PKT.
 *
 * Tests are generated deterministically (stable IDs + fixed question picks per test)
 * by js/views-group.js using this config and the question bank.
 * Leaderboard backend: see js/group-config.js (Supabase table: aec_group_results).
 */
window.AEC_GROUP_TESTS = {
  updated: "2026-12-29",
  mode: "daily",
  startDate: "2026-12-30", /* first generated day (PKT) */
  daysAhead: 21,
  daysBack: 21,
  minutes: 100,
  passPercent: 60,
  slots: {
    weekday: ["22:00"],
    weekend: ["20:00", "22:00"]
  },
  blueprint: [
    { subject: "english", count: 10 },
    { subject: "islamiat", count: 10 },
    { subject: "current-affairs", count: 10 },
    { subject: "pakistan-affairs", count: 10 },
    { subject: "general-knowledge", count: 10 },
    { subject: "iq", count: 15 },
    { subject: "constitution", count: 15 },
    { subject: "elections-act", count: 20 }
  ]
};
