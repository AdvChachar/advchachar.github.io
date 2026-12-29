/* AEC Prep — Group Test leaderboard backend (Supabase).
 *
 * The key below is a PUBLISHABLE (anon) key. It is designed to be visible in client-side
 * code: Row Level Security on the table `aec_group_results` allows only:
 *   - INSERT of (test_id, name, score, total, time_used_sec) for participants, with range checks
 *   - SELECT of the public leaderboard columns (name, score, total, pct, time_used_sec, created_at)
 * It cannot read, update or delete anything else, and never exposes any other table.
 *
 * Leave `url` and `key` empty strings to run the Group Test in local-only mode
 * (papers, timer, scoring and explanations still work; no leaderboard).
 */
window.AEC_GROUP_CONFIG = {
  url: 'https://chrsfnahbnthksuamngi.supabase.co',
  key: 'sb_publishable_lmUfugThqRnJYRmFFdJt5Q_ILOCxcrO',
  table: 'aec_group_results'
};
