/* AEC Prep — privacy-friendly, cookieless visitor analytics (GoatCounter).
 *
 * What is sent (only while online):
 *   - One visit per section opened, e.g. /aec-prep/#/practice
 *   - Anonymous usage events, e.g. mcq-answered-english, mock-completed-full
 * No cookies, no personal data, no question text, no essay content.
 *
 * count.js loads async from gc.zgo.at (see index.html) and is not loaded at
 * all on file://, localhost/private hosts, or when Do Not Track / Global
 * Privacy Control is on. Events raised before count.js is ready wait in a
 * short in-memory queue; nothing is stored in the browser. Pings are dropped
 * if the visitor is offline or blocks the script.
 *
 * Visitors can also opt out for this browser by opening  #toggle-goatcounter
 * (GoatCounter's built-in switch).
 */
(function () {
  'use strict';

  var AEC = window.AEC = window.AEC || {};
  var BASE = '/aec-prep/';
  var MAX_QUEUE = 80;
  var MAX_AGE_MS = 15000;

  var optedOut = false;
  try {
    var dnt = navigator.doNotTrack || window.doNotTrack || navigator.msDoNotTrack;
    optedOut = dnt === '1' || dnt === 'yes' || navigator.globalPrivacyControl === true;
  } catch (e) { optedOut = false; }

  var queue = [];
  var pollTimer = null;
  var pollCount = 0;
  var lastPath = null;

  function gcReady() {
    var g = window.goatcounter;
    return !!(g && typeof g.count === 'function');
  }

  function flush() {
    if (!gcReady()) return false;
    var now = Date.now();
    while (queue.length) {
      var item = queue.shift();
      if (now - item.at > MAX_AGE_MS) continue; // offline or blocked: drop stale pings
      var payload = {};
      for (var k in item) {
        if (k !== 'at' && Object.prototype.hasOwnProperty.call(item, k)) payload[k] = item[k];
      }
      try { window.goatcounter.count(payload); } catch (e) { /* analytics must never break the app */ }
    }
    return true;
  }

  function scheduleFlush() {
    if (optedOut || pollTimer) return;
    if (flush()) return;
    pollCount = 0;
    pollTimer = setInterval(function () {
      pollCount++;
      if (flush()) {
        clearInterval(pollTimer); pollTimer = null;
      } else if (pollCount > 60) { // ~15 s: count.js blocked or offline — give up on this batch
        clearInterval(pollTimer); pollTimer = null; queue.length = 0;
      }
    }, 250);
  }

  function send(payload) {
    if (optedOut) return;
    payload.at = Date.now();
    queue.push(payload);
    if (queue.length > MAX_QUEUE) queue.shift();
    scheduleFlush();
  }

  /* ---------------- page views: hash routes -> clean paths ---------------- */

  var SUBJECT_KEYS = {
    'english': 1, 'islamiat': 1, 'current-affairs': 1, 'pakistan-affairs': 1,
    'general-knowledge': 1, 'iq': 1, 'constitution': 1, 'elections-act': 1
  };

  function subjectLabel(key) {
    try { if (typeof AEC.subjectName === 'function') return AEC.subjectName(key); } catch (e) { /* ignore */ }
    return key;
  }

  function resolvePage() {
    var raw = (location.hash || '').replace(/^#\/?/, '');
    var qi = raw.indexOf('?');
    if (qi !== -1) raw = raw.slice(0, qi);
    var segs = [];
    raw.split('/').forEach(function (s) {
      if (!s) return;
      try { segs.push(decodeURIComponent(s)); } catch (e) { segs.push(s); }
    });
    var top = segs[0] || 'dashboard';
    var sub = segs[1] || '';
    var path = BASE;
    var title = 'AEC Prep — Dashboard';

    if (top === 'brief') {
      path += '#/brief'; title = 'Exam Brief';
    } else if (top === 'learn') {
      if (sub === 'tracker') { path += '#/learn/tracker'; title = 'Learn — Current affairs tracker'; }
      else if (sub === 'final') { path += '#/learn/final'; title = 'Learn — Final 48-hour revision'; }
      else if (sub && (SUBJECT_KEYS[sub] || (AEC.notes && AEC.notes.subjects && AEC.notes.subjects[sub]))) {
        path += '#/learn/' + sub; title = 'Learn — ' + subjectLabel(sub);
      } else { path += '#/learn'; title = 'Learn — High-yield notes'; }
    } else if (top === 'practice') {
      path += '#/practice'; title = 'MCQ Practice';
    } else if (top === 'mock') {
      path += '#/mock'; title = 'Mock Exam';
    } else if (top === 'group') {
      if (sub === 'take') { path += '#/group/take'; title = 'Group Test — Test paper'; }
      else if (sub === 'result') { path += '#/group/result'; title = 'Group Test — Result'; }
      else if (sub === 'board') { path += '#/group/board'; title = 'Group Test — Leaderboard'; }
      else { path += '#/group'; title = 'Group Test'; }
    } else if (top === 'essay') {
      if (sub === 'topics' || sub === 'topic') { path += '#/essay/topics'; title = 'Essay Lab — Practice topics'; }
      else if (sub === 'models' || sub === 'model') { path += '#/essay/models'; title = 'Essay Lab — Model essays'; }
      else if (sub === 'write') { path += '#/essay/write'; title = 'Essay Lab — Writing simulator'; }
      else { path += '#/essay'; title = 'Essay Lab — Guide'; }
    } else if (top === 'interview') {
      if (sub === 'bank') { path += '#/interview/bank'; title = 'Interview Room — Question bank'; }
      else if (sub === 'sets' || sub === 'set') { path += '#/interview/sets'; title = 'Interview Room — Mock boards'; }
      else { path += '#/interview'; title = 'Interview Room'; }
    } else if (top === 'progress') {
      path += '#/progress'; title = 'Progress & Data';
    }
    return { path: path, title: title };
  }

  function trackPage() {
    var page = resolvePage();
    if (page.path === lastPath) return;
    lastPath = page.path;
    send({ path: page.path, title: page.title });
  }

  /* ---------------- public API ---------------- */

  /* Track an anonymous usage event. `name` is the event label shown in the
     GoatCounter Events report; `title` is an optional friendly description. */
  AEC.track = function (name, title) {
    if (!name) return;
    send({
      path: String(name),
      title: title ? String(title) : String(name),
      event: true,
      no_session: true // count every occurrence (answers, mocks…), not just the first per visit
    });
  };

  // Expose for debugging / manual calls (not used by the app directly).
  AEC.analytics = {
    enabled: !optedOut,
    pagePath: function () { return resolvePage().path; },
    flush: flush
  };

  if (optedOut) return;

  window.addEventListener('hashchange', trackPage);
  trackPage();
})();
