/* AEC Prep - Group Test: fixed daily full mock papers, strict timer, instant scoring and a
 * Supabase-backed leaderboard for the AEC Prep WhatsApp study group.
 *
 * Routes:
 *   #/group                  lobby (daily tests, status, resume banner, weekly toppers)
 *   #/group/take/<testId>    briefing -> timed runner. Locked before opens;
 *                            after closes the same fixed paper becomes a practice paper.
 *   #/group/result/<testId>  scorecard + review (explanations unlock when the window closes)
 *   #/group/board/<testId>   public leaderboard (best attempt per name)
 *
 * Everything except the leaderboard runs offline in the browser. Only a name, email,
 * score, total and time used are sent to Supabase when a live test is submitted.
 */
(function () {
  'use strict';

  var AEC = window.AEC;
  var icon = AEC.icon, esc = AEC.esc;
  var LETTERS = ['A', 'B', 'C', 'D'];
  var TZ = 'Asia/Karachi';

  var groupTimer = null;
  var submittingGroup = false;
  var paletteOpen = true;
  var boardSeq = 0;
  var inflightSubmit = {};

  /* ============================== small helpers ============================== */

  function emptyCard(title, text, href, cta, iconName) {
    return '<div class="card"><div class="empty"><span class="card-icon">' + icon(iconName || 'compass', 24) + '</span>' +
      '<h3>' + esc(title) + '</h3><p>' + esc(text) + '</p>' +
      (href ? '<a class="btn btn-primary" href="' + href + '">' + esc(cta || 'Continue') + '</a>' : '') + '</div></div>';
  }

  function ringHtml(pct, fail) {
    var C = 2 * Math.PI * 68;
    var off = C * (1 - Math.max(0, Math.min(100, pct)) / 100);
    return '<div class="ring' + (fail ? ' is-fail' : '') + '" aria-hidden="true"><svg viewBox="0 0 164 164" width="164" height="164">' +
      '<circle class="ring-track" cx="82" cy="82" r="68" fill="none" stroke-width="12"/>' +
      '<circle class="ring-val" cx="82" cy="82" r="68" fill="none" stroke-width="12" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"/></svg>' +
      '<div class="ring-center"><b>' + pct + '%</b><span>' + (fail ? 'Below ' + (fail === true ? '60' : fail) : 'Score') + '</span></div></div>';
  }

  function diffLabel(d) { return d === 1 ? 'Easy' : d === 2 ? 'Moderate' : 'Tricky'; }
  function diffClass(d) { return d === 1 ? 'chip-green' : d === 2 ? 'chip-gold' : 'chip-red'; }

  function qMetaChips(q) {
    var col = AEC.subjectColor(q.subject);
    return '<span class="chip" style="border-color:' + col + '66;color:' + col + '"><span class="chip-dot"></span>' + esc(AEC.subjectName(q.subject)) + '</span>' +
      '<span class="chip">' + esc(q.topic) + '</span>' +
      '<span class="chip ' + diffClass(q.difficulty) + '">' + diffLabel(q.difficulty) + '</span>';
  }

  function reviewItemHtml(q, pick, index) {
    var has = pick !== null && pick !== undefined;
    var ok = has && pick === q.a;
    var cls = ok ? 'ok' : has ? 'bad' : 'skip';
    var ic = ok ? 'check' : has ? 'x' : 'alert';
    var small = ok ? 'Your answer: ' + LETTERS[pick] + ' — correct'
      : has ? 'Your answer: ' + LETTERS[pick] + ' — correct answer is ' + LETTERS[q.a]
      : 'Not attempted — correct answer is ' + LETTERS[q.a];
    var opts = q.o.map(function (o, i) {
      var c = 'review-opt';
      if (i === q.a) c += ' is-correct';
      else if (has && pick === i) c += ' is-chosen-wrong';
      return '<div class="' + c + '"><strong>' + LETTERS[i] + '.</strong><span>' + esc(o) + (i === q.a ? ' ✓' : '') + '</span></div>';
    }).join('');
    return '<details class="review-item" data-result="' + cls + '"><summary>' +
      '<span class="review-status ' + cls + '">' + icon(ic, 14) + '</span>' +
      '<span class="review-q"><b>Q' + (index + 1) + '. ' + esc(q.q) + '</b><small>' + esc(small) + ' · ' + esc(AEC.subjectName(q.subject)) + ' · ' + esc(q.topic) + '</small></span>' +
      '<span class="caret">' + icon('chevron-down', 16) + '</span></summary>' +
      '<div class="review-body"><div class="review-opts">' + opts + '</div>' +
      '<div class="explain" style="margin-top:0"><div class="explain-head">' + icon('lightbulb', 16) + ' Why</div><p>' + esc(q.e) + '</p>' +
      '<span class="ref">' + icon('book', 13) + ' ' + esc(q.ref) + '</span></div></div></details>';
  }

  /* ============================== tests data ============================== */

  function hashSeed(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function rng(seed) {
    var t = seed >>> 0;
    return function () {
      t += 0x6D2B79F5;
      var r = Math.imul(t ^ (t >>> 15), 1 | t);
      r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  }
  function pickDeterministic(arr, count, seedStr) {
    var a = arr.slice();
    var rand = rng(hashSeed(seedStr));
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rand() * (i + 1));
      var tmp = a[i]; a[i] = a[j]; a[j] = tmp;
    }
    return a.slice(0, Math.min(count, a.length));
  }
  function ymdPkt(d) {
    // d is a Date; return YYYY-MM-DD in PKT
    var p = new Date(d.getTime() + 5 * 3600000);
    return p.getUTCFullYear() + '-' + AEC.pad2(p.getUTCMonth() + 1) + '-' + AEC.pad2(p.getUTCDate());
  }
  function pktDateParts(ymd) {
    var m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(String(ymd || ''));
    if (!m) return null;
    return { y: +m[1], mo: +m[2], d: +m[3] };
  }
  function pktMidnightUtcMs(ymd) {
    var p = pktDateParts(ymd); if (!p) return NaN;
    return Date.UTC(p.y, p.mo - 1, p.d, 0, 0, 0) - 5 * 3600000; // PKT midnight in UTC ms
  }
  function dayNamePkt(ymd) {
    var ms = pktMidnightUtcMs(ymd); if (!isFinite(ms)) return '';
    var days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    return days[new Date(ms + 5 * 3600000).getUTCDay()];
  }
  function isWeekendPkt(ymd) {
    var ms = pktMidnightUtcMs(ymd); if (!isFinite(ms)) return false;
    var dow = new Date(ms + 5 * 3600000).getUTCDay();
    return dow === 0 || dow === 6;
  }
  function fmtDateLongPkt(ymd) {
    var p = pktDateParts(ymd); if (!p) return ymd;
    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return dayNamePkt(ymd) + ' ' + p.d + ' ' + months[p.mo - 1] + ' ' + p.y;
  }
  function addDaysYmd(ymd, n) {
    var ms = pktMidnightUtcMs(ymd); if (!isFinite(ms)) return ymd;
    var d = new Date(ms + n * 86400000);
    return ymdPkt(d);
  }
  function weekKeyPkt(ymd) {
    // ISO-like week key based on PKT date (Mon-start week). Returns YYYY-Www
    var ms = pktMidnightUtcMs(ymd); if (!isFinite(ms)) return ymd;
    var d = new Date(ms + 5 * 3600000);
    var day = d.getUTCDay() || 7; // Mon=1..Sun=7
    d.setUTCDate(d.getUTCDate() + 4 - day); // Thursday of this week
    var yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
    var weekNo = Math.ceil((((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - yearStart) / 86400000) + 1) / 7);
    return d.getUTCFullYear() + '-W' + AEC.pad2(weekNo);
  }
  function weekRangeLabel(weekKey) {
    // derive Mon-Sun range label from a YYYY-Www key
    var m = /^([0-9]{4})-W([0-9]{2})$/.exec(String(weekKey || ''));
    if (!m) return weekKey;
    var y = +m[1], w = +m[2];
    // find Monday of ISO week w
    var jan4 = Date.UTC(y, 0, 4);
    var jan4dow = new Date(jan4).getUTCDay() || 7;
    var monMs = jan4 - (jan4dow - 1) * 86400000 + (w - 1) * 7 * 86400000;
    var monYmd = ymdPkt(new Date(monMs));
    var sunYmd = addDaysYmd(monYmd, 6);
    var mp = pktDateParts(monYmd), sp = pktDateParts(sunYmd);
    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    if (!mp || !sp) return weekKey;
    if (mp.mo === sp.mo) return mp.d + '–' + sp.d + ' ' + months[sp.mo-1] + ' ' + sp.y;
    return mp.d + ' ' + months[mp.mo-1] + ' – ' + sp.d + ' ' + months[sp.mo-1] + ' ' + sp.y;
  }

  function buildTestsFromConfig(cfg) {
    var tests = [];
    if (!cfg || cfg.mode !== 'daily') return tests;
    var blueprint = Array.isArray(cfg.blueprint) ? cfg.blueprint : [];
    var minutes = cfg.minutes || 100;
    var passPercent = cfg.passPercent || 60;
    var slots = cfg.slots || { weekday: ['22:00'], weekend: ['20:00','22:00'] };

    // Determine date window (PKT)
    var nowPkt = new Date(Date.now() + 5 * 3600000);
    var todayYmd = nowPkt.getUTCFullYear() + '-' + AEC.pad2(nowPkt.getUTCMonth()+1) + '-' + AEC.pad2(nowPkt.getUTCDate());
    var start = cfg.startDate || todayYmd;
    var from = addDaysYmd(todayYmd, -(cfg.daysBack || 14));
    if (from < start) from = start;
    var to = addDaysYmd(todayYmd, (cfg.daysAhead || 21));

    // Build question pools by subject
    var bySub = {};
    (AEC.questions || []).forEach(function (q) {
      if (!q || !q.id || !q.subject) return;
      if (!bySub[q.subject]) bySub[q.subject] = [];
      bySub[q.subject].push(q.id);
    });
    // stable sort pools for determinism
    Object.keys(bySub).forEach(function (k) { bySub[k].sort(); });

    for (var ymd = from; ymd <= to; ymd = addDaysYmd(ymd, 1)) {
      var weekend = isWeekendPkt(ymd);
      var daySlots = weekend ? (slots.weekend || ['20:00','22:00']) : (slots.weekday || ['22:00']);
      for (var si = 0; si < daySlots.length; si++) {
        var hm = String(daySlots[si] || '22:00');
        var hmClean = hm.replace(':', '');
        var id = 'gt-' + ymd.replace(/-/g,'') + '-' + hmClean;
        var opens = ymd + 'T' + hm + ':00+05:00';
        // closes = opens + minutes
        var openMs = Date.parse(opens);
        var closeMs = openMs + minutes * 60000;
        var closeD = new Date(closeMs + 5 * 3600000);
        var closes = closeD.getUTCFullYear() + '-' + AEC.pad2(closeD.getUTCMonth()+1) + '-' + AEC.pad2(closeD.getUTCDate()) + 'T' + AEC.pad2(closeD.getUTCHours()) + ':' + AEC.pad2(closeD.getUTCMinutes()) + ':00+05:00';

        // deterministic 100-question pick by blueprint
        var ids = [];
        for (var bi = 0; bi < blueprint.length; bi++) {
          var b = blueprint[bi];
          var pool = bySub[b.subject] || [];
          var pick = pickDeterministic(pool, b.count || 0, id + '|' + b.subject);
          for (var pi = 0; pi < pick.length; pi++) ids.push(pick[pi]);
        }
        // if bank smaller than expected, fill from remaining deterministically
        if (ids.length < 100) {
          var used = {};
          ids.forEach(function(x){ used[x]=1; });
          var rest = (AEC.questions || []).map(function(q){return q.id;}).filter(function(x){return x && !used[x];}).sort();
          var extra = pickDeterministic(rest, 100 - ids.length, id + '|fill');
          ids = ids.concat(extra);
        }

        var labelTime = (hm === '20:00') ? '8:00 PM' : (hm === '22:00') ? '10:00 PM' : fmtPktTime(Date.parse(opens));
        var dayLabel = fmtDateLongPkt(ymd);
        var isWeekendSlot = weekend;
        var title = (isWeekendSlot ? 'Weekend Full Mock' : 'Daily Full Mock') + ' — ' + dayLabel + ', ' + labelTime;
        var short = (isWeekendSlot ? 'Weekend ' + labelTime : 'Daily ' + labelTime);
        tests.push({
          id: id,
          date: ymd,
          slot: hm,
          weekKey: weekKeyPkt(ymd),
          weekLabel: weekRangeLabel(weekKeyPkt(ymd)),
          title: title,
          short: short,
          subject: 'mixed',
          paper: ids.length + ' MCQs · ' + minutes + ' minutes (100 marks)',
          minutes: minutes,
          passPercent: passPercent,
          opens: opens,
          closes: closes,
          ids: ids
        });
      }
    }
    return tests;
  }

  var _testsCache = null;
  function testsData() {
    var g = window.AEC_GROUP_TESTS || {};
    if (Array.isArray(g.tests)) return g.tests;
    if (g && g.mode === 'daily') {
      // cache per render cycle is not needed; generation is cheap and deterministic
      // but avoid rebuilding repeatedly within same tick by caching on config+day
      var nowPkt = new Date(Date.now() + 5 * 3600000);
      var todayYmd = nowPkt.getUTCFullYear() + '-' + AEC.pad2(nowPkt.getUTCMonth()+1) + '-' + AEC.pad2(nowPkt.getUTCDate());
      var cacheKey = todayYmd + '|' + (AEC.questions ? AEC.questions.length : 0);
      if (_testsCache && _testsCache.key === cacheKey) return _testsCache.list;
      var list = buildTestsFromConfig(g);
      _testsCache = { key: cacheKey, list: list };
      return list;
    }
    return [];
  }

  function testById(id) {
    var list = testsData();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function testsSorted() {
    return testsData().slice().sort(function (a, b) {
      var oa = Date.parse(a.opens) || 0, ob = Date.parse(b.opens) || 0;
      return oa - ob;
    });
  }

  function passPctOf(test) { return (test && test.passPercent) || 60; }

  function winState(test, now) {
    now = now == null ? Date.now() : now;
    var o = Date.parse(test.opens), c = Date.parse(test.closes);
    if (now < o) return 'upcoming';
    if (now <= c) return 'open';
    return 'closed';
  }

  function fmtLeft(ms) {
    if (!(ms > 0)) return '0 min';
    var m = Math.ceil(ms / 60000);
    if (m < 60) return m + ' min';
    var h = Math.floor(m / 60), mm = m % 60;
    if (h < 24) return h + 'h' + (mm ? ' ' + mm + 'm' : '');
    var d = Math.floor(h / 24), hh = h % 24;
    return d + ' day' + (d === 1 ? '' : 's') + (hh ? ' ' + hh + 'h' : '');
  }

  function fmtPktDate(ts, withWeekday) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    try {
      var o = { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' };
      if (withWeekday) o.weekday = 'short';
      return new Intl.DateTimeFormat('en-GB', o).format(d).replace(/,/g, '');
    } catch (e) { return AEC.fmtDate(ts); }
  }

  function fmtPktTime(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true })
        .format(d).replace(/\s+/g, ' ').toUpperCase();
    } catch (e) {
      var loc = new Date(d.getTime() + 5 * 3600000);
      var h = loc.getUTCHours(), m = loc.getUTCMinutes();
      var ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
      return h + ':' + AEC.pad2(m) + ' ' + ap;
    }
  }

  function fmtPkt(ts, withWeekday) { return fmtPktDate(ts, withWeekday) + ', ' + fmtPktTime(ts) + ' PKT'; }

  function windowLine(test) {
    return fmtPktDate(test.opens, true) + ' · ' + fmtPktTime(test.opens) + ' – ' + fmtPktTime(test.closes) + ' PKT';
  }

  /* ============================== display names ============================== */

  function cleanName(raw) {
    return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  }

  function validateName(raw) {
    var name = cleanName(raw);
    if (name.length < 2) return { ok: false, error: 'Enter your name (at least 2 characters).' };
    var hasLetter = /[A-Za-z\u00C0-\u024F\u0600-\u06FF\u0900-\u097F]/.test(name);
    if (!hasLetter) return { ok: false, error: 'Please enter a valid name.' };
    if (/\d{7,}/.test(name.replace(/[\s-]/g, ''))) return { ok: false, error: 'Please do not use a phone number or CNIC as your name.' };
    return { ok: true, name: name };
  }

  function cleanEmail(raw) {
    return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f\s]/g, '').trim().slice(0, 254);
  }

  function validateEmail(raw) {
    var email = cleanEmail(raw);
    if (!email) return { ok: false, error: 'Enter your email address.' };
    if (email.length < 5 || email.length > 254 || email.indexOf('@') < 1 || email.indexOf('.') < 0) {
      return { ok: false, error: 'Enter a valid email address (example: name@example.com).' };
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: 'Enter a valid email address (example: name@example.com).' };
    return { ok: true, email: email };
  }

  function nameKey(name) { return cleanName(name).toLowerCase(); }

  /* ============================== leaderboard API ============================== */

  function apiCfg() {
    var c = window.AEC_GROUP_CONFIG || {};
    var url = String(c.url || '').replace(/\/+$/, '');
    var key = String(c.key || '');
    return { url: url, key: key, table: c.table || 'aec_group_results', ready: !!(url && key) };
  }

  function apiReady() { return apiCfg().ready; }

  function fetchWithTimeout(url, opts, ms) {
    opts = opts || {};
    if (typeof AbortController === 'undefined') return fetch(url, opts);
    var ctrl = new AbortController();
    opts.signal = ctrl.signal;
    var timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 12000);
    return fetch(url, opts).then(function (r) { clearTimeout(timer); return r; }, function (e) { clearTimeout(timer); throw e; });
  }

  function friendlyNetError(err) {
    if (err && err.name === 'AbortError') return 'The request timed out. Check your connection and try again.';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'You appear to be offline. Reconnect and try again.';
    return 'Could not reach the leaderboard server. Check your internet connection and try again.';
  }

  function asFriendlyNet(err) {
    var name = err && err.name;
    var msg = String((err && err.message) || '');
    if (name === 'AbortError' || name === 'TypeError' || /failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
      return new Error(friendlyNetError(err));
    }
    return err;
  }

  function apiSubmit(payload) {
    var c = apiCfg();
    if (!c.ready) return Promise.reject(new Error('The leaderboard is not connected yet.'));
    return fetchWithTimeout(c.url + '/rest/v1/' + encodeURIComponent(c.table), {
      method: 'POST',
      headers: { 'apikey': c.key, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
      body: JSON.stringify(payload),
      cache: 'no-store'
    }).then(function (r) {
      if (r.ok) return true;
      return r.text().then(function (t) {
        var msg = '';
        try { msg = JSON.parse(t).message || ''; } catch (e) { /* ignore */ }
        if (r.status === 400 || r.status === 401 || r.status === 403) {
          throw new Error('The leaderboard refused this score' + (msg ? ' (' + msg + ')' : '') + '. Please tell the group admin if it keeps happening.');
        }
        throw new Error('The leaderboard server returned an error (' + r.status + '). Try again in a moment.');
      });
    }).catch(function (err) { throw asFriendlyNet(err); });
  }

  function apiBoard(testId) {
    var c = apiCfg();
    if (!c.ready) return Promise.reject(new Error('The leaderboard is not connected yet.'));
    var q = '?test_id=eq.' + encodeURIComponent(testId) +
      '&select=name,score,total,pct,time_used_sec,created_at' +
      '&order=score.desc,time_used_sec.asc,created_at.asc&limit=1000';
    return fetchWithTimeout(c.url + '/rest/v1/' + encodeURIComponent(c.table) + q, {
      headers: { 'apikey': c.key }, cache: 'no-store'
    }).then(function (r) {
      if (!r.ok) throw new Error('The leaderboard server returned an error (' + r.status + ').');
      return r.json();
    }).catch(function (err) { throw asFriendlyNet(err); });
  }

  function apiBoardMulti(testIds) {
    var c = apiCfg();
    if (!c.ready) return Promise.reject(new Error('The leaderboard is not connected yet.'));
    var ids = (testIds || []).filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    var q = '?test_id=in.(' + ids.map(function(id){ return encodeURIComponent(id); }).join(',') + ')' +
      '&select=test_id,name,score,total,pct,time_used_sec,created_at' +
      '&order=score.desc,time_used_sec.asc,created_at.asc&limit=5000';
    return fetchWithTimeout(c.url + '/rest/v1/' + encodeURIComponent(c.table) + q, {
      headers: { 'apikey': c.key }, cache: 'no-store'
    }).then(function (r) {
      if (!r.ok) throw new Error('The leaderboard server returned an error (' + r.status + ').');
      return r.json();
    }).catch(function (err) { throw asFriendlyNet(err); });
  }

  function computeWeeklyToppers(rows, weekTestIds) {
    // Aggregate per person across the week's tests: best attempt per (name,test), then sum.
    var best = {}; // key -> {name,key,tests:{testId:{score,total,time}}, totalScore,totalMax,totalTime,testsPlayed}
    (rows || []).forEach(function (r) {
      if (!r) return;
      var name = cleanName(r.name);
      var key = name.toLowerCase();
      var score = Math.round(Number(r.score));
      var total = Math.round(Number(r.total));
      var time = Math.max(0, Math.round(Number(r.time_used_sec) || 0));
      var tid = String(r.test_id || '');
      if (!key || !tid || !isFinite(score) || !isFinite(total) || total <= 0 || score < 0 || score > total) return;
      if (!best[key]) best[key] = { name: name, key: key, byTest: {}, totalScore: 0, totalMax: 0, totalTime: 0, testsPlayed: 0 };
      var cur = best[key].byTest[tid];
      var better = !cur || score > cur.score || (score === cur.score && (time < cur.time || (time === cur.time && String(r.created_at||'') < String(cur.created_at||''))));
      if (better) best[key].byTest[tid] = { score: score, total: total, time: time, created_at: String(r.created_at || '') };
    });
    var list = Object.keys(best).map(function (k) {
      var p = best[k];
      var ts = 0, tm = 0, tt = 0, n = 0;
      Object.keys(p.byTest).forEach(function (tid) { var t = p.byTest[tid]; ts += t.score; tm += t.total; tt += t.time; n++; });
      p.totalScore = ts; p.totalMax = tm; p.totalTime = tt; p.testsPlayed = n;
      p.pct = tm ? Math.round(ts / tm * 100) : 0;
      return p;
    }).filter(function (p) { return p.testsPlayed > 0; });
    list.sort(function (a, b) {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      if (b.pct !== a.pct) return b.pct - a.pct;
      if (a.totalTime !== b.totalTime) return a.totalTime - b.totalTime;
      return b.testsPlayed - a.testsPlayed;
    });
    var prev = null;
    list.forEach(function (row, i) {
      if (prev && prev.totalScore === row.totalScore && prev.pct === row.pct && prev.totalTime === row.totalTime) row.rank = prev.rank;
      else row.rank = i + 1;
      prev = row;
    });
    return list;
  }

  /* Best attempt per name (case-insensitive); rank by score desc, then faster time. */
  function rankRows(rows, testId) {
    var best = {}, order = [];
    (rows || []).forEach(function (r) {
      if (!r || (testId && r.test_id && r.test_id !== testId)) return;
      var name = cleanName(r.name);
      var key = name.toLowerCase();
      var score = Math.round(Number(r.score)), total = Math.round(Number(r.total));
      var time = Math.max(0, Math.round(Number(r.time_used_sec) || 0));
      if (!key || !isFinite(score) || !isFinite(total) || total <= 0 || score < 0 || score > total) return;
      var row = { name: name, key: key, score: score, total: total, pct: Math.round(score / total * 100), time: time, created_at: String(r.created_at || '') };
      var cur = best[key];
      if (!cur) { best[key] = row; order.push(key); return; }
      var better = score > cur.score || (score === cur.score && (time < cur.time || (time === cur.time && row.created_at < cur.created_at)));
      if (better) best[key] = row;
    });
    var list = order.map(function (k) { return best[k]; });
    list.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (a.time !== b.time) return a.time - b.time;
      return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
    });
    var prev = null;
    list.forEach(function (row, i) {
      if (prev && prev.score === row.score && prev.time === row.time) row.rank = prev.rank;
      else row.rank = i + 1;
      prev = row;
    });
    return list;
  }

  /* ============================== state & draft ============================== */

  function ensureGroupState() {
    var st = AEC.state;
    if (!st.groupDraft || typeof st.groupDraft !== 'object') st.groupDraft = null;
    if (!st.groupResults || typeof st.groupResults !== 'object' || Array.isArray(st.groupResults)) st.groupResults = {};
    if (!st.groupSubmitted || typeof st.groupSubmitted !== 'object' || Array.isArray(st.groupSubmitted)) st.groupSubmitted = {};
    if (typeof st.groupName !== 'string') st.groupName = '';
    if (typeof st.groupEmail !== 'string') st.groupEmail = '';
  }

  function draftRemaining(d) { return Math.max(0, (d.endsAt || 0) - Date.now()); }

  function draftProgress(d) {
    var n = 0;
    (d.ids || []).forEach(function (_, i) { if (d.answers[i] !== undefined && d.answers[i] !== null) n++; });
    return n;
  }

  function isUsableDraft(d, testId) {
    return !!(d && d.testId === testId && Array.isArray(d.ids) && d.ids.length && d.answers && typeof d.endsAt === 'number');
  }

  function beginTest(test, mode, name, email) {
    var ids = (test.ids || []).filter(function (id) { return AEC.qById[id]; });
    if (!ids.length) { AEC.toast('This paper has no questions yet. Tell the group admin.', 'error'); return; }
    var go = function () {
      var now = Date.now();
      AEC.state.groupDraft = {
        testId: test.id, title: test.title, short: test.short || test.title,
        mode: mode, name: name || '', email: email || '',
        ids: ids.slice(), answers: {}, flags: {}, idx: 0,
        startedAt: now, endsAt: now + test.minutes * 60000, minutes: test.minutes,
        passPercent: passPctOf(test)
      };
      if (mode === 'live' && name) AEC.state.groupName = name;
      if (mode === 'live' && email) AEC.state.groupEmail = email;
      AEC.save();
      if (AEC.track) AEC.track('group-test-started-' + mode + '-' + test.id, 'Group test started · ' + test.title + (mode === 'practice' ? ' (practice)' : ''));
      AEC.go('#/group/take/' + test.id);
    };
    var other = AEC.state.groupDraft;
    if (other && other.testId !== test.id && !other.submitted) {
      AEC.confirm({
        title: 'Replace your unfinished test?',
        message: 'You have an unfinished paper in progress (' + (other.title || other.testId) + '). Starting this one will discard it — including its saved answers and remaining time.',
        confirmLabel: 'Discard it and start new', cancelLabel: 'Keep my unfinished paper', danger: true,
        onConfirm: go
      });
    } else go();
  }

  /* ============================== submit & sync ============================== */

  function submitPanelHtml(res) {
    if (res.mode !== 'live') {
      return '<div class="callout gr-submit-note">' + icon('info', 18) +
        '<div><span class="callout-title">Practice attempt — saved on this device only</span>Practice papers are not sent to the leaderboard. Take a paper during its live window to compete.</div></div>';
    }
    if (res.submit === 'sending') {
      return '<div class="callout gr-submit-note">' + icon('refresh', 18) +
        '<div><span class="callout-title">Posting your score to the leaderboard…</span>Name: <strong>' + esc(res.name) + '</strong> · Score: <strong>' + res.correct + ' / ' + res.total + '</strong> · Time: <strong>' + AEC.fmtClock(res.usedSec || 0) + '</strong></div></div>';
    }
    if (res.submit === 'ok') {
      return '<div class="callout gr-submit-note is-ok">' + icon('check', 18) +
        '<div><span class="callout-title">Score posted to the leaderboard</span>Posted as <strong>' + esc(res.name) + '</strong> &mdash; ' +
        res.correct + '/' + res.total + ' (' + res.pct + '%) in ' + AEC.fmtClock(res.usedSec || 0) + '. ' +
        '<a href="#/group/board/' + esc(res.testId) + '">View leaderboard</a></div></div>';
    }
    return '<div class="callout gr-submit-note is-error">' + icon('alert', 18) +
      '<div><span class="callout-title">Score not posted yet</span>' + esc(res.submitError || 'Could not reach the leaderboard.') +
      ' Your result is saved on this device. <button class="btn btn-primary btn-sm" type="button" data-retry-submit="' + esc(res.testId) + '">' + icon('refresh', 14) + ' Retry submission</button></div></div>';
  }

  function paintSubmit() {
    var panels = document.querySelectorAll('[data-submit-panel]');
    if (!panels.length) return;
    var seen = {};
    Array.prototype.forEach.call(panels, function (el) {
      var id = el.getAttribute('data-test-id');
      var res = AEC.state.groupResults[id];
      if (!res) return;
      el.innerHTML = submitPanelHtml(res);
      if (!seen[id] && res.mode === 'live' && res.submit === 'ok') { seen[id] = 1; loadRankLine(id); }
    });
  }

  function loadRankLine(testId) {
    var el = document.querySelector('[data-rank-line][data-test-id="' + testId + '"]');
    if (!el) return;
    var res = AEC.state.groupResults[testId];
    if (!res || res.mode !== 'live' || res.submit !== 'ok' || !apiReady()) { el.innerHTML = ''; return; }
    el.innerHTML = '<span class="xs muted">Checking your leaderboard rank…</span>';
    apiBoard(testId).then(function (rows) {
      var cur = AEC.state.groupResults[testId];
      var node = document.querySelector('[data-rank-line][data-test-id="' + testId + '"]');
      if (!node || !cur || cur.mode !== 'live' || cur.submit !== 'ok') return;
      var list = rankRows(rows, testId);
      var key = nameKey(cur.name);
      var mine = null;
      for (var i = 0; i < list.length; i++) if (list[i].key === key) { mine = list[i]; break; }
      node.innerHTML = mine ? '<span class="chip chip-gold">' + icon('trophy', 13) + ' Rank #' + mine.rank + ' of ' + list.length + '</span>' : '';
    }).catch(function () {
      var node2 = document.querySelector('[data-rank-line][data-test-id="' + testId + '"]');
      if (node2) node2.innerHTML = '';
    });
  }

  function sendGroupResult(testId) {
    var res = AEC.state.groupResults[testId];
    if (!res || res.mode !== 'live' || inflightSubmit[testId]) return;
    if (!apiReady()) {
      res.submit = 'error';
      res.submitError = 'The leaderboard is not connected yet.';
      AEC.save(); paintSubmit();
      return;
    }
    inflightSubmit[testId] = true;
    res.submit = 'sending'; res.submitError = '';
    AEC.save(); paintSubmit();

    var refAt = res.at;
    apiSubmit({
      test_id: testId,
      name: cleanName(res.name),
      email: cleanEmail(res.email || ''),
      score: res.correct,
      total: res.total,
      time_used_sec: res.usedSec
    }).then(function () {
      inflightSubmit[testId] = false;
      var cur = AEC.state.groupResults[testId];
      if (cur && cur.mode === 'live' && cur.at === refAt) { cur.submit = 'ok'; cur.submitError = ''; AEC.save(); }
      if (AEC.track) AEC.track('group-test-submitted-' + testId, 'Group test score posted · ' + ((cur && cur.title) || testId));
      paintSubmit();
    }).catch(function (err) {
      inflightSubmit[testId] = false;
      var cur = AEC.state.groupResults[testId];
      if (cur && cur.mode === 'live' && cur.at === refAt) {
        cur.submit = 'error';
        cur.submitError = (err && err.message) ? err.message : 'Could not reach the leaderboard.';
        AEC.save();
      }
      if (AEC.track) AEC.track('group-test-submit-failed-' + testId, 'Group test score not posted · ' + testId);
      paintSubmit();
    });
  }

  function submitGroup(auto) {
    var d = AEC.state.groupDraft;
    if (!d || submittingGroup) return;
    submittingGroup = true;
    clearInterval(groupTimer);

    var ids = d.ids.slice(), picks = [], total = ids.length, correct = 0, wrong = 0, skipped = 0;
    ids.forEach(function (id, i) {
      var q = AEC.qById[id];
      var pick = d.answers[i];
      if (!(pick === 0 || pick === 1 || pick === 2 || pick === 3)) pick = null;
      picks.push(pick);
      if (!q || pick === null) { skipped++; return; }
      var ok = AEC.recordAnswer(id, pick);
      if (ok) correct++; else wrong++;
    });

    var now = Date.now();
    var usedMs = Math.max(0, Math.min(now, d.endsAt) - d.startedAt);
    var usedSec = Math.max(0, Math.min(d.minutes * 60, Math.round(usedMs / 1000)));
    var pct = total ? Math.round(correct / total * 100) : 0;
    var passPct = d.passPercent || 60;
    var res = {
      testId: d.testId, title: d.title, mode: d.mode, name: d.name || '', email: d.email || '',
      at: now, ids: ids, picks: picks, total: total, correct: correct, wrong: wrong, skipped: skipped,
      pct: pct, pass: pct >= passPct, passPct: passPct, minutes: d.minutes, usedSec: usedSec, auto: !!auto,
      submit: d.mode === 'live' ? 'sending' : 'na', submitError: ''
    };

    AEC.state.groupResults[d.testId] = res;
    if (d.mode === 'live') {
      AEC.state.groupSubmitted[d.testId] = { at: now, name: res.name, score: correct, total: total, pct: pct, usedSec: usedSec };
    }
    AEC.state.groupDraft = null;
    AEC.markActivity(total, 'group');
    AEC.save();
    submittingGroup = false;

    if (AEC.track) {
      AEC.track('group-test-completed-' + d.mode + '-' + d.testId, 'Group test completed · ' + d.title + (d.mode === 'practice' ? ' (practice)' : ''));
    }
    if (auto) AEC.toast('Time is up — your paper was submitted automatically.', 'error');
    else AEC.toast('Paper submitted — ' + correct + '/' + total + ' (' + pct + '%)', res.pass ? 'success' : 'info');

    AEC.go('#/group/result/' + d.testId);
    if (res.mode === 'live') sendGroupResult(d.testId);
  }

  /* ============================== lobby ============================== */

  function statusChip(test, now) {
    var ws = winState(test, now);
    if (ws === 'open') return '<span class="chip chip-green gr-live"><span class="gr-live-dot"></span> Live now · closes in ' + esc(fmtLeft(Date.parse(test.closes) - now)) + '</span>';
    if (ws === 'upcoming') return '<span class="chip chip-gold">' + icon('calendar', 12) + ' Opens in ' + esc(fmtLeft(Date.parse(test.opens) - now)) + '</span>';
    return '<span class="chip">' + icon('check', 12) + ' Window closed</span>';
  }

  function testCardHtml(test, now) {
    var ws = winState(test, now);
    var mixed = test.subject === 'mixed';
    var sub = mixed ? 'Full syllabus' : AEC.subjectName(test.subject);
    var col = mixed ? '#1b6a52' : AEC.subjectColor(test.subject);
    var subjIcon = mixed ? 'layers' : ((AEC.subjectByKey[test.subject] && AEC.subjectByKey[test.subject].icon) || 'book');
    var submitted = AEC.state.groupSubmitted[test.id];
    var result = AEC.state.groupResults[test.id];
    var note = '', actions = '';
    var boardUrl = '#/group/board/' + esc(test.id);
    var takeUrl = '#/group/take/' + esc(test.id);
    var resultUrl = '#/group/result/' + esc(test.id);

    if (ws === 'upcoming') {
      note = 'The paper stays locked until the window opens, so nobody gets an early look.';
      actions = '<button class="btn btn-outline" type="button" disabled>' + icon('clock', 15) + ' Locked</button>' +
        '<a class="btn btn-ghost btn-sm" href="' + boardUrl + '">' + icon('trophy', 15) + ' Leaderboard</a>';
    } else if (ws === 'open') {
      if (submitted) {
        note = 'Submitted on this device as <strong>' + esc(submitted.name) + '</strong> — ' + submitted.score + '/' + submitted.total + ' (' + submitted.pct + '%). Live attempts are one per device.';
        actions = (result ? '<a class="btn btn-primary" href="' + resultUrl + '">' + icon('list', 15) + ' Your result</a>' : '') +
          '<a class="btn btn-outline" href="' + boardUrl + '">' + icon('trophy', 15) + ' Leaderboard</a>';
      } else {
        note = 'Live now: same paper, same clock for everyone. One live attempt — your display name, score and time join the public leaderboard.';
        actions = '<a class="btn btn-gold" href="' + takeUrl + '">' + icon('play', 15) + ' Start test</a>' +
          '<a class="btn btn-outline" href="' + boardUrl + '">' + icon('trophy', 15) + ' Leaderboard</a>';
      }
    } else if (result) {
      note = (submitted
        ? 'Live attempt submitted as <strong>' + esc(submitted.name) + '</strong> — ' + submitted.score + '/' + submitted.total + '. '
        : '') +
        (result.mode === 'practice'
          ? (submitted ? 'Latest practice on this device: ' : 'Last practice attempt on this device: ') + result.correct + '/' + result.total + ' (' + result.pct + '%). '
          : '') +
        'The window is closed, so the full review with explanations is unlocked.';
      actions = '<a class="btn btn-primary" href="' + resultUrl + '">' + icon('list', 15) + ' View result &amp; review</a>' +
        '<a class="btn btn-outline" href="' + takeUrl + '">' + icon('play', 15) + ' Practice again</a>' +
        '<a class="btn btn-ghost btn-sm" href="' + boardUrl + '">' + icon('trophy', 15) + ' Leaderboard</a>';
    } else {
      note = 'The live window has closed. Take this fixed paper as a practice paper — auto-scored with full explanations, nothing is sent to the leaderboard.';
      actions = '<a class="btn btn-primary" href="' + takeUrl + '">' + icon('play', 15) + ' Practice paper</a>' +
        '<a class="btn btn-outline" href="' + boardUrl + '">' + icon('trophy', 15) + ' Leaderboard</a>';
    }

    var dayChip = test.date ? (isWeekendPkt(test.date) ? 'Weekend' : 'Daily') : 'Test';
    var slotChip = test.slot === '20:00' ? '8:00 PM' : (test.slot === '22:00' ? '10:00 PM' : '');
    return '<article class="card gr-test-card' + (ws === 'open' ? ' is-open' : '') + '">' +
      '<div class="gr-test-top"><span class="chip chip-gold">' + icon('users', 12) + ' ' + esc(dayChip) + (slotChip ? ' · ' + esc(slotChip) : '') + '</span>' + statusChip(test, now) + '</div>' +
      '<div class="gr-test-head"><span class="subject-icon" style="color:' + col + '">' + icon(subjIcon, 20) + '</span>' +
      '<div><h3 class="gr-test-title">' + esc(test.title) + '</h3>' +
      '<p class="gr-test-subject">' + esc(sub) + ' · Pass ' + passPctOf(test) + '%</p></div></div>' +
      '<div class="gr-test-meta">' +
        '<span><b>' + test.ids.length + '</b> MCQs (100 marks)</span>' +
        '<span><b>' + test.minutes + '</b> minutes</span>' +
        '<span class="gr-test-when">' + icon('calendar', 13) + ' ' + esc(windowLine(test)) + '</span>' +
      '</div>' +
      '<p class="gr-test-note">' + note + '</p>' +
      '<div class="gr-test-actions">' + actions + '</div>' +
      '</article>';
  }

  function renderGroupHome(root) {
    AEC.setPage('Group Test', 'Daily live mock tests');
    root.onclick = null; root.onsubmit = null; root.oninput = null; root.onkeydown = null;

    var now = Date.now();
    var all = testsSorted();
    var upcoming = all.filter(function(t){ return winState(t, now) !== 'closed'; });
    var closed = all.filter(function(t){ return winState(t, now) === 'closed'; }).reverse().slice(0, 6);
    var list = upcoming.concat(closed);
    var passPct = all.length ? passPctOf(all[0]) : 60;
    var html = '<div class="page-head"><div><span class="eyebrow">' + icon('users', 15) + ' Group Test &middot; Daily live mock test</span>' +
      '<h2>Same paper. Same clock. One leaderboard.</h2>' +
      '<p class="lead">A fixed daily full mock for the AEC Prep WhatsApp group &mdash; 100 MCQs, 100 minutes (100 marks), real AEC-style pattern. Every member gets the same paper, a strict timer and instant scoring. Daily at 10:00 PM PKT; on weekends (Saturday &amp; Sunday) two tests: 8:00 PM and 10:00 PM.</p></div>' +
      '<div class="row"><span class="chip chip-gold">' + icon('clock', 13) + ' Daily 10:00 PM</span><span class="chip chip-gold">' + icon('clock', 13) + ' Weekends 8:00 &amp; 10:00 PM</span><span class="chip chip-green">100 marks</span><span class="chip">' + icon('trophy', 13) + ' Weekly toppers</span></div></div>';

    if (!list.length) {
      root.innerHTML = html + emptyCard('No group tests have been scheduled yet', 'No test is scheduled right now. Check back soon or ask in the WhatsApp group.', '#/mock', 'Try a Mock Exam paper', 'mock');
      return;
    }

    if (!apiReady()) {
      html += '<div class="callout">' + icon('info', 18) + '<div><span class="callout-title">Leaderboard not connected yet</span>Papers, the timer and explanations work right now, but scores stay on this device until the leaderboard connection is configured in <code>js/group-config.js</code>.</div></div>';
    }

    var draft = AEC.state.groupDraft;
    if (draft) {
      var dt = testById(draft.testId);
      var rem = draftRemaining(draft);
      html += '<div class="card card-gold"><div class="row between" style="align-items:flex-start">' +
        '<div class="row" style="align-items:flex-start;flex-wrap:nowrap"><span class="card-icon gold">' + icon('clock', 20) + '</span>' +
        '<div><h3 class="card-title" style="font-size:1.06rem">Unfinished group test: ' + esc(draft.title || (dt && dt.title) || draft.testId) + '</h3>' +
        '<p class="small" style="color:#5f4510;margin-top:3px">' + draftProgress(draft) + ' of ' + draft.ids.length + ' answered · ' +
        (rem > 0 ? AEC.fmtClock(rem / 1000, true) + ' left · clock running' : 'time is up — open to submit now') +
        (draft.mode === 'live' ? ' · live attempt as ' + esc(draft.name) : ' · practice paper') + '</p>' +
        '<p class="xs muted" style="margin-top:3px">The clock keeps running while you are away. Answers are saved on this device.</p></div></div>' +
        '<div class="row" style="flex:none"><a class="btn btn-primary" href="#/group/take/' + esc(draft.testId) + '">' + icon('play', 16) + ' Resume paper</a>' +
        '<button class="btn btn-outline" type="button" data-gr-discard>' + icon('trash', 15) + ' Discard</button></div></div></div>';
    }

    html += '<div id="gr-weekly-toppers" class="card gr-toppers"><div class="card-head"><div><h2 class="card-title">' + icon('trophy', 20) + ' Weekly toppers</h2><p class="card-sub">Top 3 winners of the week. Named after the week’s tests are completed.</p></div><span class="chip chip-gold" id="gr-toppers-week"></span></div><div id="gr-toppers-body"><p class="small muted">Loading weekly toppers…</p></div></div>';

    html += '<div class="grid g2 gr-tests">' + list.map(function (t) { return testCardHtml(t, now); }).join('') + '</div>';

    html += '<div class="card gr-how"><div class="card-head"><div><h2 class="card-title">' + icon('lightbulb', 20) + ' How the Group Test works</h2>' +
      '<p class="card-sub">Built for the AEC Prep WhatsApp study group &mdash; fixed paper, honest clock, fair review.</p></div></div>' +
      '<ol class="gr-rules">' +
      '<li><b>Fixed real mock.</b> Every test is a 100-MCQ, 100-minute (100 marks) AEC-style full mock. Every member gets the same questions in the same order. Upcoming papers stay locked until their window opens.</li>' +
      '<li><b>Daily schedule.</b> One test daily at 10:00 PM PKT. On weekends (Saturday &amp; Sunday) two tests: 8:00 PM and 10:00 PM PKT.</li>' +
      '<li><b>Strict clock.</b> The timer runs even if you close the tab and auto-submits at zero. One live attempt per device.</li>' +
      '<li><b>Leaderboard &amp; history.</b> Submitting in the live window posts your name, email, score and time. Best attempt per name is ranked &mdash; higher score first, then faster time. Your results are saved for the leaderboard and history.</li>' +
      '<li><b>Weekly toppers.</b> After the week&rsquo;s tests, the top 3 weekly winners are named on the site as the toppers.</li>' +
      '<li><b>Fair review.</b> The answer key and explanations unlock when the window closes, so late starters cannot peek.</li>' +
      '</ol>' +
      '<p class="xs muted mt-2"><b>Disclaimer:</b> Your name and email are saved in the database for result and leaderboard creation purposes only.</p></div>';

    root.innerHTML = html;

    // Load weekly toppers (async)
    (function loadWeeklyToppers(){
      var box = document.getElementById('gr-toppers-body');
      var wkEl = document.getElementById('gr-toppers-week');
      if (!box) return;
      if (!apiReady()) { box.innerHTML = '<p class="small muted">Leaderboard not connected yet — toppers will appear here once results are posted.</p>'; return; }
      var nowPkt = new Date(Date.now() + 5 * 3600000);
      var todayYmd = nowPkt.getUTCFullYear() + '-' + AEC.pad2(nowPkt.getUTCMonth()+1) + '-' + AEC.pad2(nowPkt.getUTCDate());
      // show last completed week if current week has no closed tests yet
      var curWeek = weekKeyPkt(todayYmd);
      var prevWeek = weekKeyPkt(addDaysYmd(todayYmd, -7));
      function testsForWeek(wk){ return all.filter(function(t){ return t.weekKey === wk; }); }
      var curTests = testsForWeek(curWeek);
      var curClosed = curTests.filter(function(t){ return winState(t, now) === 'closed'; });
      var useWeek = (curClosed.length > 0) ? curWeek : prevWeek;
      var useTests = testsForWeek(useWeek);
      var label = weekRangeLabel(useWeek);
      if (wkEl) wkEl.textContent = label;
      if (!useTests.length) { box.innerHTML = '<p class="small muted">No tests found for this week yet.</p>'; return; }
      var closed = useTests.filter(function(t){ return winState(t, now) === 'closed'; });
      var allDone = closed.length === useTests.length && useTests.length > 0;
      var ids = useTests.map(function(t){ return t.id; });
      apiBoardMulti(ids).then(function(rows){
        var b = document.getElementById('gr-toppers-body');
        if (!b) return;
        var ranked = computeWeeklyToppers(rows, ids);
        if (!ranked.length) {
          b.innerHTML = '<p class="small muted">' + (allDone ? 'No live submissions were posted for this week.' : 'No scores posted yet for this week. Toppers will appear after tests are completed.') + '</p>';
          return;
        }
        var top3 = ranked.filter(function(r){ return r.rank <= 3; }).slice(0,3);
        var statusNote = allDone ? '<span class="chip chip-green">Week completed</span>' : '<span class="chip chip-gold">Week in progress</span>';
        var htmlTop = '<div class="row mb-2" style="gap:8px;flex-wrap:wrap">' + statusNote + '<span class="xs muted">Based on ' + closed.length + ' of ' + useTests.length + ' completed test(s) this week.</span></div>';
        htmlTop += '<div class="table-wrap"><table class="table gr-board-table"><thead><tr><th>Rank</th><th>Topper</th><th class="num">Total Score</th><th class="num">Percent</th><th class="num">Tests</th></tr></thead><tbody>';
        htmlTop += top3.map(function(r){
          return '<tr><td><span class="gr-rank' + (r.rank <= 3 ? ' is-' + r.rank : '') + '">' + r.rank + '</span></td>' +
            '<td><span class="gr-name">' + esc(r.name) + '</span> <span class="chip chip-gold">Topper</span></td>' +
            '<td class="num"><strong>' + r.totalScore + '</strong> / ' + r.totalMax + '</td>' +
            '<td class="num gr-pct is-pass">' + r.pct + '%</td>' +
            '<td class="num">' + r.testsPlayed + '</td></tr>';
        }).join('');
        htmlTop += '</tbody></table></div>';
        if (!allDone) htmlTop += '<p class="xs muted mt-2">Final top 3 are confirmed after all tests in the week are completed.</p>';
        b.innerHTML = htmlTop;
      }).catch(function(err){
        var b = document.getElementById('gr-toppers-body');
        if (b) b.innerHTML = '<p class="small muted">Could not load weekly toppers right now.</p>';
      });
    })();

    root.onclick = function (e) {
      if (!e.target.closest('[data-gr-discard]')) return;
      AEC.confirm({
        title: 'Discard the unfinished group test?',
        message: 'Its answers and remaining time will be deleted. This cannot be undone.',
        confirmLabel: 'Discard test', danger: true,
        onConfirm: function () {
          AEC.state.groupDraft = null; AEC.save(); AEC.toast('Draft discarded'); renderGroupHome(root);
        }
      });
    };
  }

  /* ============================== briefing (pre-start) ============================== */

  function paperBreakdownHtml(test) {
    var counts = {};
    test.ids.forEach(function (id) {
      var q = AEC.qById[id]; if (!q) return;
      counts[q.subject] = (counts[q.subject] || 0) + 1;
    });
    var keys = Object.keys(counts);
    if (keys.length > 1) {
      return '<h4 class="gr-glance-h">Subject mix</h4><div class="gr-mix">' + AEC.subjects.map(function (s) {
        if (!counts[s.key]) return '';
        return '<div class="gr-mix-row"><span><span class="dot" style="background:' + AEC.subjectColor(s.key) + '"></span>' + esc(s.name) + '</span><b>' + counts[s.key] + '</b></div>';
      }).join('') + '</div>';
    }
    var topics = {};
    test.ids.forEach(function (id) { var q = AEC.qById[id]; if (q) topics[q.topic] = 1; });
    var tk = Object.keys(topics);
    return '<p class="small muted mt-2">Covers <b>' + tk.length + '</b> topic' + (tk.length === 1 ? '' : 's') + ' from ' + esc(test.subject === 'mixed' ? 'the full syllabus' : AEC.subjectName(test.subject)) + '.</p>';
  }

  function glossCardHtml(test) {
    return '<div class="card gr-glance"><h3 class="card-title">' + icon('target', 20) + ' Paper at a glance</h3>' +
      '<div class="gr-glance-grid">' +
        '<div><span>Questions</span><b>' + test.ids.length + '</b></div>' +
        '<div><span>Time</span><b>' + test.minutes + ' min</b></div>' +
        '<div><span>Pass mark</span><b>' + passPctOf(test) + '%</b></div>' +
        '<div><span>Negative marking</span><b>None</b></div>' +
      '</div>' + paperBreakdownHtml(test) +
      '<p class="xs muted mt-2">Blank answers score zero. You can flag questions and jump around using the question palette. Correct answers and explanations appear after you submit (live tests: once the window closes).</p></div>';
  }

  function renderBriefing(root, test) {
    AEC.setPage((test.short || 'Group Test') + ' — Group Test', 'Group Test');
    root.onclick = null; root.onsubmit = null; root.oninput = null; root.onkeydown = null;

    var now = Date.now();
    var ws = winState(test, now);
    var submitted = AEC.state.groupSubmitted[test.id];
    var weekLabel = test.weekLabel || (test.week ? ('Week ' + test.week) : (test.date ? fmtDateLongPkt(test.date) : 'Test'));
    var head = '<div class="page-head"><div><span class="eyebrow">' + icon('users', 15) + ' Group Test &middot; ' + esc(weekLabel) + '</span>' +
      '<h2>' + esc(test.title) + '</h2>' +
      '<p class="lead">' + esc(windowLine(test)) + ' · ' + test.ids.length + ' questions · ' + test.minutes + ' minutes · pass ' + passPctOf(test) + '%</p></div>' +
      '<a class="btn btn-ghost btn-sm" href="#/group">' + icon('arrow-left', 15) + ' All group tests</a></div>';

    if (ws === 'upcoming') {
      root.innerHTML = head + '<div class="card"><div class="empty">' +
        '<span class="card-icon gold">' + icon('clock', 24) + '</span>' +
        '<h3>This paper is locked</h3>' +
        '<p>It opens on <strong>' + esc(fmtPkt(test.opens, true)) + '</strong> — in ' + esc(fmtLeft(Date.parse(test.opens) - now)) + '. The questions stay hidden until then so every member starts on equal footing.</p>' +
        '<div class="row" style="justify-content:center"><a class="btn btn-primary" href="#/group">Back to Group Test</a>' +
        '<a class="btn btn-outline" href="#/group/board/' + esc(test.id) + '">' + icon('trophy', 15) + ' Leaderboard</a></div>' +
        '</div></div>';
      return;
    }

    if (ws === 'open' && submitted) {
      var prev = AEC.state.groupResults[test.id];
      root.innerHTML = head + '<div class="card"><div class="empty">' +
        '<span class="card-icon gold">' + icon('check', 24) + '</span>' +
        '<h3>You have already submitted this test</h3>' +
        '<p>On this device it was submitted as <strong>' + esc(submitted.name) + '</strong> — <strong>' + submitted.score + ' / ' + submitted.total + '</strong> (' + submitted.pct + '%). Live attempts are limited to one per device so the leaderboard stays fair.</p>' +
        '<div class="row" style="justify-content:center">' +
        (prev ? '<a class="btn btn-primary" href="#/group/result/' + esc(test.id) + '">' + icon('list', 15) + ' Your result</a>' : '') +
        '<a class="btn ' + (prev ? 'btn-outline' : 'btn-primary') + '" href="#/group/board/' + esc(test.id) + '">' + icon('trophy', 15) + ' Leaderboard</a>' +
        '<a class="btn btn-ghost" href="#/group">All group tests</a></div>' +
        '<p class="xs muted">Each member should use their own phone or browser for their live attempt.</p>' +
        '</div></div>';
      return;
    }

    var live = ws === 'open';
    var other = AEC.state.groupDraft;
    var html = head;

    if (other) {
      var ot = testById(other.testId);
      html += '<div class="callout">' + icon('info', 18) + '<div><span class="callout-title">You have an unfinished test: ' + esc(other.title || (ot && ot.title) || other.testId) + '</span>' +
        'Starting this paper will replace it. <a href="#/group/take/' + esc(other.testId) + '">Resume the unfinished test</a> instead?</div></div>';
    }

    var leftCard;
    if (live) {
      leftCard = '<div class="card gr-brief-card"><h3 class="card-title">' + icon('shield', 20) + ' Before you start</h3>' +
        '<ul class="gr-checks">' +
        '<li>' + icon('check', 16) + '<span><b>Fixed paper:</b> ' + test.ids.length + ' questions in a set order — identical for every member.</span></li>' +
        '<li>' + icon('clock', 16) + '<span><b>Strict timer:</b> ' + test.minutes + ' minutes. The clock runs even if you close the tab and auto-submits at zero.</span></li>' +
        '<li>' + icon('trophy', 16) + '<span><b>One live attempt:</b> your score joins the leaderboard, ranked by highest score then fastest time.</span></li>' +
        '<li>' + icon('list', 16) + '<span><b>Fair review:</b> answer key and explanations unlock when the window closes at ' + esc(fmtPktTime(test.closes)) + ' PKT.</span></li>' +
        '</ul>' +
        '<form id="gr-brief-form" novalidate class="gr-name-form">' +
          '<label class="gr-label" for="gr-name">Your name</label>' +
          '<input class="input" id="gr-name" name="gr-name" type="text" maxlength="40" autocomplete="name" autocapitalize="words" spellcheck="false" placeholder="Your full name" value="' + esc(AEC.state.groupName || '') + '">' +
          '<span class="gr-field-error" id="gr-name-err" role="alert" hidden></span>' +
          '<label class="gr-label mt-2" for="gr-email">Your email address</label>' +
          '<input class="input" id="gr-email" name="gr-email" type="email" maxlength="254" autocomplete="email" spellcheck="false" placeholder="name@example.com" value="' + esc(AEC.state.groupEmail || '') + '">' +
          '<span class="gr-field-error" id="gr-email-err" role="alert" hidden></span>' +
          '<p class="xs muted mt-2"><b>Disclaimer:</b> Your name and email will be saved in the database for result and leaderboard creation purposes only.</p>' +
          '<div class="row mt-3"><button class="btn btn-gold btn-lg" type="submit">' + icon('play', 18) + ' Start live test</button>' +
          '<a class="btn btn-ghost" href="#/group">Cancel</a></div>' +
        '</form></div>';
    } else {
      leftCard = '<div class="card gr-brief-card"><h3 class="card-title">' + icon('book', 20) + ' Practice paper</h3>' +
        '<p class="small muted">The live window for this test closed on <strong>' + esc(fmtPkt(test.closes, true)) + '</strong>. You can still take the exact same fixed paper at any time.</p>' +
        '<ul class="gr-checks">' +
        '<li>' + icon('check', 16) + '<span><b>Same fixed paper:</b> ' + test.ids.length + ' questions, ' + test.minutes + ' minutes, auto-submit at zero.</span></li>' +
        '<li>' + icon('lightbulb', 16) + '<span><b>Learn from it:</b> instant scorecard with the full answer key and explanations right after you submit.</span></li>' +
        '<li>' + icon('info', 16) + '<span><b>No leaderboard:</b> practice attempts stay on this device — nothing is sent.</span></li>' +
        '</ul>' +
        '<div class="row mt-3"><button class="btn btn-primary btn-lg" type="button" id="gr-start">' + icon('play', 18) + ' Start practice paper</button>' +
        '<a class="btn btn-ghost" href="#/group">Cancel</a></div></div>';
    }

    html += '<div class="grid g2 gr-brief">' + leftCard + glossCardHtml(test) + '</div>';
    root.innerHTML = html;

    function tryStart() {
      if (live) {
        if (winState(test, Date.now()) !== 'open') {
          AEC.toast('The live window has just closed — this paper is now available as a practice paper.', 'info');
          renderBriefing(root, test);
          return;
        }
        var nameInput = document.getElementById('gr-name');
        var emailInput = document.getElementById('gr-email');
        var vName = validateName(nameInput ? nameInput.value : '');
        var vEmail = validateEmail(emailInput ? emailInput.value : '');
        var nameErr = document.getElementById('gr-name-err');
        var emailErr = document.getElementById('gr-email-err');
        var ok = true;
        if (!vName.ok) {
          if (nameErr) { nameErr.textContent = vName.error; nameErr.hidden = false; }
          if (nameInput) { nameInput.classList.add('is-invalid'); if (ok) try { nameInput.focus(); } catch (e) {} }
          ok = false;
        }
        if (!vEmail.ok) {
          if (emailErr) { emailErr.textContent = vEmail.error; emailErr.hidden = false; }
          if (emailInput) { emailInput.classList.add('is-invalid'); if (ok) try { emailInput.focus(); } catch (e) {} }
          ok = false;
        }
        if (!ok) return;
        beginTest(test, 'live', vName.name, vEmail.email);
      } else {
        beginTest(test, 'practice', '', '');
      }
    }

    root.onclick = function (e) {
      var btn = e.target.closest('#gr-start');
      if (btn && !btn.closest('form')) tryStart();
    };
    root.onsubmit = function (e) {
      if (e.target && e.target.id === 'gr-brief-form') { e.preventDefault(); tryStart(); }
    };
    root.oninput = function (e) {
      if (e.target && (e.target.id === 'gr-name' || e.target.id === 'gr-email')) {
        e.target.classList.remove('is-invalid');
        var errEl = document.getElementById(e.target.id === 'gr-name' ? 'gr-name-err' : 'gr-email-err');
        if (errEl) errEl.hidden = true;
      }
    };
  }

  /* ============================== timed runner ============================== */

  function renderRun(root, test, d) {
    if (draftRemaining(d) <= 0) { submitGroup(true); return; }
    AEC.setPage((d.short || test.short || 'Group Test') + ' — Group Test', 'Group Test · ' + (d.mode === 'live' ? 'Live paper' : 'Practice paper'));
    root.onclick = null; root.onsubmit = null; root.oninput = null; root.onkeydown = null;

    var total = d.ids.length;
    var totalMs = d.minutes * 60000;
    var passPct = d.passPercent || passPctOf(test);
    paletteOpen = window.innerWidth > 1100;

    function paintTimer() {
      var el = document.getElementById('gr-timer');
      var dd = AEC.state.groupDraft;
      if (!el || !dd) return;
      var rem = draftRemaining(dd);
      el.textContent = AEC.fmtClock(rem / 1000, true);
      el.classList.toggle('is-warn', rem <= Math.min(5 * 60000, totalMs * 0.25) && rem > 60000);
      el.classList.toggle('is-danger', rem <= 60000);
    }

    function paint() {
      var dd = AEC.state.groupDraft;
      if (!dd) return;
      var i = dd.idx;
      if (i == null || i < 0 || i >= total) { i = dd.idx = 0; }
      var q = AEC.qById[dd.ids[i]];
      if (!q) return;
      var pick = dd.answers[i];
      var hasPick = pick !== undefined && pick !== null;
      var marked = !!dd.flags[i];
      var answered = draftProgress(dd);

      var pal = dd.ids.map(function (_, k) {
        var c = 'pal-btn';
        if (dd.answers[k] !== undefined && dd.answers[k] !== null) c += ' is-answered';
        if (dd.flags[k]) c += ' is-marked';
        if (k === i) c += ' is-current';
        return '<button class="' + c + '" type="button" data-jump="' + k + '" aria-label="Question ' + (k + 1) + (dd.answers[k] != null ? ', answered' : ', unanswered') + (dd.flags[k] ? ', flagged' : '') + '">' + (k + 1) + '</button>';
      }).join('');

      var subjBars = '';
      if (test.subject === 'mixed') {
        var counts = {};
        dd.ids.forEach(function (id, k) {
          var qq = AEC.qById[id]; if (!qq) return;
          var s = qq.subject;
          if (!counts[s]) counts[s] = { n: 0, a: 0 };
          counts[s].n++;
          if (dd.answers[k] !== undefined && dd.answers[k] !== null) counts[s].a++;
        });
        subjBars = '<div class="stack-sm mt-2">' + AEC.subjects.map(function (s) {
          var c = counts[s.key]; if (!c) return '';
          return '<div class="meter-row" style="margin-bottom:0"><span class="xs muted"><span class="dot" style="background:' + AEC.subjectColor(s.key) + ';margin-right:5px"></span>' + esc(s.name) + '</span><span class="xs strong">' + c.a + '/' + c.n + '</span></div>';
        }).join('') + '</div>';
      }

      var opts = q.o.map(function (o, k) {
        return '<button class="opt' + (pick === k ? ' is-selected' : '') + '" type="button" data-opt="' + k + '">' +
          '<span class="opt-letter">' + LETTERS[k] + '</span><span class="opt-text">' + esc(o) + '</span>' +
          '<span class="opt-mark">' + icon('check', 18) + '</span></button>';
      }).join('');

      root.innerHTML = '<div class="stack">' +
        '<div class="exam-bar no-print">' +
          '<div class="exam-bar-title"><strong>' + esc(dd.title) + '</strong><small>' + (dd.mode === 'live' ? 'Live group test' : 'Practice paper') + ' · ' + total + ' questions · ' + dd.minutes + ' minutes · pass ' + passPct + '%</small></div>' +
          '<div class="exam-bar-mid">' +
            '<span class="exam-timer" id="gr-timer" role="timer" aria-label="Time remaining">' + AEC.fmtClock(draftRemaining(dd) / 1000, true) + '</span>' +
            '<span class="chip chip-plain exam-answered">Answered <b>' + answered + '</b> / ' + total + '</span>' +
            (dd.mode === 'live'
              ? '<span class="chip chip-plain exam-answered">' + icon('users', 12) + ' ' + esc(dd.name) + '</span>'
              : '<span class="chip chip-plain exam-answered">' + icon('book', 12) + ' Practice</span>') +
          '</div>' +
          '<div class="row nowrap" style="gap:6px">' +
            '<button class="btn btn-outline btn-sm" id="gr-exit" type="button">' + icon('arrow-left', 14) + ' Exit</button>' +
            '<button class="btn btn-gold btn-sm" id="gr-submit-top" type="button">' + icon('flag', 14) + ' Submit</button>' +
          '</div>' +
        '</div>' +

        '<div class="mock-layout">' +
          '<div class="mock-main">' +
            '<div class="q-card">' +
              '<div class="q-meta">' + qMetaChips(q) + '<span class="chip chip-gold" style="margin-left:auto">Q' + (i + 1) + ' of ' + total + '</span></div>' +
              '<div class="q-text"><span class="qnum">Q' + (i + 1) + '.</span>' + esc(q.q) + '</div>' +
              '<div class="opts" role="group" aria-label="Answer options">' + opts + '</div>' +
              '<div class="q-toolbar">' +
                '<div class="row"><button class="btn btn-ghost btn-sm" id="gr-clear" type="button"' + (hasPick ? '' : ' disabled') + '>' + icon('x', 14) + ' Clear response</button>' +
                '<span class="form-hint">Answers save automatically. No feedback until you submit.</span></div>' +
                '<div class="row">' +
                  '<button class="btn ' + (marked ? 'btn-gold' : 'btn-outline') + ' btn-sm" id="gr-flag" type="button" aria-pressed="' + (marked ? 'true' : 'false') + '">' + icon('flag', 14) + ' ' + (marked ? 'Flagged' : 'Flag for review') + '</button>' +
                  '<button class="btn btn-outline btn-sm" id="gr-prev" type="button"' + (i === 0 ? ' disabled' : '') + '>' + icon('arrow-left', 14) + ' Prev</button>' +
                  '<button class="btn btn-primary btn-sm" id="gr-next" type="button">' + (i === total - 1 ? 'Finish &amp; submit ' : 'Next ') + icon(i === total - 1 ? 'flag' : 'arrow-right', 14) + '</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
            '<p class="xs muted center">Flag a question to come back to it. Blank answers score zero — no negative marking.' + (dd.mode === 'live' ? ' The clock keeps running if you leave this page.' : '') + '</p>' +
          '</div>' +

          '<aside class="mock-side no-print">' +
            '<div class="palette-card card' + (paletteOpen ? '' : ' is-collapsed') + '">' +
              '<div class="palette-head"><h4>Question palette</h4>' +
              '<button class="btn btn-ghost btn-sm palette-toggle" id="gr-pal-toggle" type="button">' + (paletteOpen ? 'Hide' : 'Show') + '</button></div>' +
              '<div class="palette" role="group" aria-label="Jump to question">' + pal + '</div>' +
              '<div class="pal-legend"><span><i class="pal-swatch ans"></i> Answered</span><span><i class="pal-swatch"></i> Blank</span><span><i class="pal-swatch mk"></i> Flagged</span><span><i class="pal-swatch cu"></i> Current</span></div>' +
            '</div>' +
            '<div class="card card-pad-sm"><div class="meter-row" style="margin-bottom:5px"><span class="small strong">Paper progress</span><span class="small muted">' + answered + ' / ' + total + '</span></div>' +
              '<div class="bar bar-thin"><i style="width:' + (total ? Math.round(answered / total * 100) : 0) + '%"></i></div>' + subjBars + '</div>' +
            '<button class="btn btn-primary btn-block" id="gr-submit-side" type="button">' + icon('flag', 16) + ' Submit paper</button>' +
          '</aside>' +
        '</div>' +
      '</div>';

      paintTimer();
    }

    function askSubmit() {
      var dd = AEC.state.groupDraft;
      if (!dd) return;
      var ans = draftProgress(dd), tot = dd.ids.length, rem = draftRemaining(dd);
      var msg = '<p>You have answered <strong>' + ans + ' of ' + tot + '</strong> questions; <strong>' + (tot - ans) + '</strong> are still blank. Time remaining: <strong>' + AEC.fmtClock(rem / 1000, true) + '</strong>.</p>';
      if (dd.mode === 'live') {
        msg += '<p class="small muted" style="margin-top:8px">Your score will be posted to the leaderboard as <strong>' + esc(dd.name) + '</strong> (name, email, score and time). This cannot be undone, and the answer key unlocks when the test window closes. Disclaimer: your name and email are saved for result and leaderboard creation purposes only.</p>';
      } else {
        msg += '<p class="small muted" style="margin-top:8px">Practice paper: you get the scorecard and full explanations immediately. Nothing is sent to the leaderboard. This cannot be undone.</p>';
      }
      AEC.confirm({
        title: dd.mode === 'live' ? 'Submit this live test?' : 'Submit this practice paper?',
        html: msg,
        confirmLabel: 'Submit and score', cancelLabel: 'Back to the paper',
        onConfirm: function () { submitGroup(false); }
      });
    }

    function askExit() {
      AEC.confirm({
        title: 'Leave the test for now?',
        message: 'The clock keeps running while you are away. Your answers stay saved on this device — open the Group Test page and press Resume before time runs out.',
        confirmLabel: 'Exit to Group Test', cancelLabel: 'Stay in the test',
        onConfirm: function () { clearInterval(groupTimer); AEC.go('#/group'); }
      });
    }

    root.onclick = function (e) {
      var dd = AEC.state.groupDraft;
      if (!dd) return;
      var jump = e.target.closest('[data-jump]');
      if (jump) { dd.idx = +jump.dataset.jump; AEC.save(); paint(); return; }
      var opt = e.target.closest('[data-opt]');
      if (opt) {
        var k = +opt.dataset.opt;
        if (dd.answers[dd.idx] === k) delete dd.answers[dd.idx]; else dd.answers[dd.idx] = k;
        AEC.save(); paint(); return;
      }
      if (e.target.closest('#gr-clear')) { delete dd.answers[dd.idx]; AEC.save(); paint(); return; }
      if (e.target.closest('#gr-flag')) { if (dd.flags[dd.idx]) delete dd.flags[dd.idx]; else dd.flags[dd.idx] = true; AEC.save(); paint(); return; }
      if (e.target.closest('#gr-prev')) { if (dd.idx > 0) { dd.idx--; AEC.save(); paint(); } return; }
      if (e.target.closest('#gr-next')) { if (dd.idx < total - 1) { dd.idx++; AEC.save(); paint(); } else askSubmit(); return; }
      if (e.target.closest('#gr-exit')) { askExit(); return; }
      if (e.target.closest('#gr-submit-top') || e.target.closest('#gr-submit-side')) { askSubmit(); return; }
      if (e.target.closest('#gr-pal-toggle')) {
        paletteOpen = !paletteOpen;
        var pc = root.querySelector('.palette-card'), pb = root.querySelector('#gr-pal-toggle');
        if (pc) pc.classList.toggle('is-collapsed', !paletteOpen);
        if (pb) pb.textContent = paletteOpen ? 'Hide' : 'Show';
      }
    };

    paint();

    clearInterval(groupTimer);
    groupTimer = setInterval(function () {
      var dd = AEC.state.groupDraft;
      if (!dd || dd.testId !== test.id) { clearInterval(groupTimer); return; }
      if (dd.endsAt - Date.now() <= 0) { paintTimer(); submitGroup(true); return; }
      paintTimer();
    }, 500);
    AEC.onLeave(function () { clearInterval(groupTimer); });
  }

  function renderTake(root, testId) {
    var test = testById(testId);
    if (!test) {
      AEC.setPage('Group Test', 'Daily live mock tests');
      root.onclick = null; root.onsubmit = null; root.oninput = null; root.onkeydown = null;
      root.innerHTML = emptyCard('That group test was not found', 'The link may be out of date. Open the Group Test page to see the current daily papers.', '#/group', 'Back to Group Test', 'users');
      return;
    }
    var draft = AEC.state.groupDraft;
    if (isUsableDraft(draft, test.id)) return renderRun(root, test, draft);
    renderBriefing(root, test);
  }

  /* ============================== result ============================== */

  function renderResult(root, testId) {
    AEC.setPage('Group test result', 'Group Test');
    root.onclick = null; root.onsubmit = null; root.oninput = null; root.onkeydown = null;

    var results = AEC.state.groupResults || {};
    var res = null;
    if (testId) res = results[testId] || null;
    else {
      var latest = -1;
      Object.keys(results).forEach(function (k) {
        var r = results[k];
        if (r && (r.at || 0) > latest) { latest = r.at || 0; res = r; }
      });
    }
    if (!res) {
      root.innerHTML = emptyCard('No group test result yet', 'Take a daily paper from the Group Test page and your scorecard will appear here.', '#/group', 'Go to Group Test', 'users');
      return;
    }

    var test = testById(res.testId);
    var closes = test ? Date.parse(test.closes) : NaN;
    var reviewUnlocked = res.mode === 'practice' || !isFinite(closes) || Date.now() > closes;
    var pass = !!res.pass;
    var passPct = res.passPct || passPctOf(test);
    var title = res.title || (test && test.title) || res.testId;
    var isLive = res.mode === 'live';
    var ids = res.ids || [], picks = res.picks || [];
    var wrongIds = [];
    ids.forEach(function (id, i) {
      var q = AEC.qById[id]; if (!q) return;
      var p = picks[i];
      if (p !== null && p !== undefined && p !== q.a) wrongIds.push(id);
    });
    var need = Math.max(0, Math.ceil(passPct / 100 * res.total) - res.correct);
    var passLine = pass
      ? 'You cleared the ' + passPct + '% pass mark. Keep the margin comfortable — the real screening is competitive.'
      : 'You are ' + need + ' correct answer' + (need === 1 ? '' : 's') + ' short of the ' + passPct + '% pass mark. Review the explanations below, then retry the wrong ones.';
    var modeLabel = isLive ? 'Live test' + (res.name ? ' · ' + res.name : '') : 'Practice paper';

    var html = '<div class="quiz-wrap" style="max-width:980px">' +
      '<div class="card result-hero">' + ringHtml(res.pct, pass ? false : passPct) +
      '<div><span class="eyebrow">' + icon('users', 15) + ' Group Test · ' + esc(title) + ' · ' + esc(modeLabel) + '</span>' +
      '<h2 class="result-title" style="margin-top:6px">' + (pass ? 'Pass mark cleared' : 'Not at the pass mark yet') + '</h2>' +
      '<p class="result-sub">' + esc(passLine) + '</p>' +
      '<div class="result-stats">' +
        '<span class="result-pill ' + (pass ? 'badge-pass' : 'badge-fail') + '">' + icon(pass ? 'check' : 'alert', 14) + ' ' + res.correct + ' / ' + res.total + ' correct</span>' +
        '<span class="result-pill chip">' + icon('x', 14) + ' ' + res.wrong + ' wrong</span>' +
        '<span class="result-pill chip">' + icon('clock', 14) + ' ' + res.skipped + ' blank</span>' +
        '<span class="result-pill chip">' + icon('clock', 14) + ' Used ' + AEC.fmtClock(res.usedSec || 0, true) + ' of ' + res.minutes + ':00</span>' +
        (res.auto ? '<span class="result-pill badge-fail">Auto-submitted at time-up</span>' : '') +
        '<span data-rank-line data-test-id="' + esc(res.testId) + '"></span>' +
      '</div>' +
      '<div class="mt-2" data-submit-panel data-test-id="' + esc(res.testId) + '">' + submitPanelHtml(res) + '</div>' +
      '<div class="row mt-3">' +
        '<a class="btn btn-primary" href="#/group/board/' + esc(res.testId) + '">' + icon('trophy', 16) + ' View leaderboard</a>' +
        (reviewUnlocked && wrongIds.length ? '<button class="btn btn-outline" type="button" id="gr-retry-wrong">' + icon('refresh', 16) + ' Retry the ' + wrongIds.length + ' wrong</button>' : '') +
        '<a class="btn btn-outline" href="#/group">' + icon('arrow-left', 15) + ' All group tests</a>' +
      '</div>' +
      '</div></div>';

    if (reviewUnlocked) {
      html += '<div class="section-head"><div><h2 class="section-title" style="font-size:1.2rem">' + icon('list', 20) + ' Review all ' + ids.length + ' questions</h2>' +
        '<p class="section-sub">Open any question to see the correct option, your choice, the explanation and the reference.</p></div>' +
        '<div class="row"><button class="btn btn-outline btn-sm" type="button" data-toggle-review="wrong">Show only wrong</button>' +
        '<button class="btn btn-outline btn-sm" type="button" data-toggle-review="all">Show all</button></div></div>' +
        '<div class="review-list" id="gr-review">' + ids.map(function (id, i) {
          var q = AEC.qById[id]; if (!q) return '';
          return reviewItemHtml(q, picks[i], i);
        }).join('') + '</div>';
    } else {
      html += '<div class="card"><div class="empty">' +
        '<span class="card-icon gold">' + icon('clock', 24) + '</span>' +
        '<h3>Answer key unlocks when the window closes</h3>' +
        '<p>To keep the test fair, the correct answers and explanations stay hidden until <strong>' + esc(fmtPkt(closes, true)) + '</strong> — in ' + esc(fmtLeft(closes - Date.now())) + '. Your result is saved on this device: open this page again after the window closes to review every question.</p>' +
        '<div class="row" style="justify-content:center"><a class="btn btn-primary" href="#/group/board/' + esc(res.testId) + '">' + icon('trophy', 15) + ' View leaderboard</a>' +
        '<a class="btn btn-outline" href="#/group">All group tests</a></div>' +
        '</div></div>';
    }

    html += '</div>';
    root.innerHTML = html;

    root.onclick = function (e) {
      var retry = e.target.closest('[data-retry-submit]');
      if (retry) {
        var rid = retry.getAttribute('data-retry-submit');
        var r = AEC.state.groupResults[rid];
        if (!r) return;
        AEC.toast('Trying to post your score again…', 'info');
        sendGroupResult(rid);
        return;
      }
      var tg = e.target.closest('[data-toggle-review]');
      if (tg) {
        var onlyWrong = tg.getAttribute('data-toggle-review') === 'wrong';
        root.querySelectorAll('#gr-review .review-item').forEach(function (el) {
          el.style.display = onlyWrong && el.getAttribute('data-result') === 'ok' ? 'none' : '';
        });
        root.querySelectorAll('[data-toggle-review]').forEach(function (b) { b.classList.toggle('btn-soft', b === tg); });
        return;
      }
      if (e.target.closest('#gr-retry-wrong')) {
        AEC.startPracticeWithIds(wrongIds, 'Group test corrections · ' + title);
      }
    };

    if (isLive) {
      if (res.submit === 'ok') loadRankLine(res.testId);
      else if (res.submit === 'sending' && !inflightSubmit[res.testId]) sendGroupResult(res.testId);
    }
  }

  /* ============================== leaderboard ============================== */

  function renderBoard(root, testId) {
    root.onclick = null; root.onsubmit = null; root.oninput = null; root.onkeydown = null;
    var test = testById(testId);
    if (!test) {
      AEC.setPage('Leaderboard', 'Group Test');
      root.innerHTML = emptyCard('Choose a test to see its leaderboard', 'Every group test has its own leaderboard.', '#/group', 'Back to Group Test', 'trophy');
      return;
    }
    AEC.setPage('Leaderboard', 'Group Test');

    var seq = ++boardSeq;
    var autoTimer = null;

    function boardEl() { return document.getElementById('gr-board'); }

    var loadingHtml = '<div class="empty"><span class="card-icon gold">' + icon('trophy', 24) + '</span><h3>Loading leaderboard…</h3><p>Fetching the latest scores.</p></div>';

    var weekLabel = test.weekLabel || (test.week ? ('Week ' + test.week) : (test.date ? fmtDateLongPkt(test.date) : 'Test'));
    root.innerHTML = '<div class="page-head"><div><span class="eyebrow">' + icon('trophy', 15) + ' Leaderboard &middot; ' + esc(weekLabel) + '</span>' +
      '<h2>' + esc(test.title) + '</h2>' +
      '<p class="lead">Best attempt per name. Ranked by highest score, then fastest time. ' + esc(windowLine(test)) + '.</p></div>' +
      '<div class="row"><a class="btn btn-outline btn-sm" href="#/group">' + icon('arrow-left', 14) + ' All group tests</a>' +
      '<button class="btn btn-outline btn-sm" type="button" data-board-refresh>' + icon('refresh', 14) + ' Refresh</button></div></div>' +
      '<div id="gr-board">' + loadingHtml + '</div>';

    function notConnectedHtml() {
      return '<div class="card"><div class="empty"><span class="card-icon gold">' + icon('info', 24) + '</span>' +
        '<h3>Leaderboard not connected yet</h3><p>The daily papers and timed runner still work, but scores stay on each device until the group admin connects the leaderboard backend.</p>' +
        '<a class="btn btn-primary btn-sm" href="#/group">Back to Group Test</a></div></div>';
    }

    function emptyBoardLine(ws) {
      if (ws === 'upcoming') return 'The paper opens on ' + fmtPkt(test.opens, true) + '. Scores will appear here as members submit.';
      if (ws === 'open') return 'Nobody has submitted yet. Be first — the paper takes ' + test.minutes + ' minutes.';
      return 'No live attempts were submitted in this window. You can still take the paper as a practice paper.';
    }

    function renderRows(rows, errMsg, updatedAt) {
      if (seq !== boardSeq) return;
      var el = boardEl(); if (!el) return;

      if (errMsg) {
        el.innerHTML = '<div class="card"><div class="empty"><span class="card-icon gold">' + icon('alert', 24) + '</span>' +
          '<h3>Could not load the leaderboard</h3><p>' + esc(errMsg) + '</p>' +
          '<div class="row" style="justify-content:center"><button class="btn btn-primary btn-sm" type="button" data-board-retry>' + icon('refresh', 15) + ' Try again</button>' +
          '<a class="btn btn-outline btn-sm" href="#/group">Back to Group Test</a></div></div></div>';
        return;
      }

      var ws = winState(test, Date.now());
      var list = rankRows(rows, test.id);
      var submitted = AEC.state.groupSubmitted[test.id];
      var myKey = submitted ? nameKey(submitted.name) : '';
      var mineRes = AEC.state.groupResults[test.id];
      var action = '';
      if (ws === 'open' && !submitted) action = '<a class="btn btn-gold btn-sm" href="#/group/take/' + esc(test.id) + '">' + icon('play', 14) + ' Start test</a>';
      else if (ws === 'open' && submitted) action = (mineRes ? '<a class="btn btn-primary btn-sm" href="#/group/result/' + esc(test.id) + '">' + icon('list', 14) + ' Your result</a>' : '') + '<a class="btn btn-outline btn-sm" href="#/group">Group Test</a>';
      else if (ws === 'closed') action = '<a class="btn btn-outline btn-sm" href="#/group/take/' + esc(test.id) + '">' + icon('play', 14) + ' Practice paper</a>';

      var top = '<div class="gr-board-top"><div class="row" style="gap:8px">' +
        (ws === 'open' ? '<span class="chip chip-green gr-live"><span class="gr-live-dot"></span> Live window open</span>' : '') +
        (ws === 'upcoming' ? '<span class="chip chip-gold">' + icon('calendar', 12) + ' Opens ' + esc(fmtPkt(test.opens, true)) + '</span>' : '') +
        (ws === 'closed' ? '<span class="chip">' + icon('check', 12) + ' Window closed</span>' : '') +
        '<span class="chip">' + icon('users', 13) + ' ' + list.length + ' on the board</span>' +
        '<span class="xs muted" data-board-updated>Updated ' + esc(fmtPktTime(updatedAt)) + ' PKT</span>' +
        '</div>' + action + '</div>';

      if (!list.length) {
        el.innerHTML = top + '<div class="card"><div class="empty"><span class="card-icon gold">' + icon('trophy', 24) + '</span>' +
          '<h3>No scores yet</h3><p>' + esc(emptyBoardLine(ws)) + '</p>' +
          (ws === 'open' && !submitted ? '<a class="btn btn-gold btn-sm" href="#/group/take/' + esc(test.id) + '">' + icon('play', 15) + ' Start test</a>' : '') +
          (ws === 'closed' ? '<a class="btn btn-primary btn-sm" href="#/group/take/' + esc(test.id) + '">' + icon('play', 15) + ' Take it as a practice paper</a>' : '') +
          '</div></div>';
        return;
      }

      var rowsHtml = list.map(function (r) {
        var mine = myKey && r.key === myKey;
        return '<tr' + (mine ? ' class="is-me"' : '') + '>' +
          '<td><span class="gr-rank' + (r.rank <= 3 ? ' is-' + r.rank : '') + '">' + r.rank + '</span></td>' +
          '<td><span class="gr-name">' + esc(r.name) + '</span>' + (mine ? ' <span class="chip chip-gold gr-you">You</span>' : '') + '</td>' +
          '<td class="num"><strong>' + r.score + '</strong> / ' + r.total + '</td>' +
          '<td class="num gr-pct' + (r.pct >= passPctOf(test) ? ' is-pass' : '') + '">' + r.pct + '%</td>' +
          '<td class="num">' + AEC.fmtClock(r.time) + '</td></tr>';
      }).join('');

      el.innerHTML = top +
        '<div class="table-wrap"><table class="table gr-board-table"><thead><tr><th>Rank</th><th>Name</th><th class="num">Score</th><th class="num">Percent</th><th class="num">Time</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>' +
        '<p class="xs muted">Ranked by score, then faster time. If a name was submitted more than once, only its best attempt is shown. Ties share a rank. Names are entered by members — scores rely on the honour system.</p>';
    }

    function loadBoard(silent) {
      if (seq !== boardSeq) return;
      var el = boardEl(); if (!el) return;
      if (!apiReady()) { el.innerHTML = notConnectedHtml(); return; }
      if (!silent) el.innerHTML = loadingHtml;
      apiBoard(test.id).then(function (rows) {
        if (seq !== boardSeq) return;
        renderRows(Array.isArray(rows) ? rows : [], null, Date.now());
      }).catch(function (err) {
        if (seq !== boardSeq) return;
        var e2 = boardEl(); if (!e2) return;
        if (silent && e2.querySelector('.gr-board-table')) {
          var u = e2.querySelector('[data-board-updated]');
          if (u) u.textContent = 'Auto-refresh failed — showing last loaded scores';
          return;
        }
        renderRows([], (err && err.message) ? err.message : 'Could not load the leaderboard.', Date.now());
      });
    }

    loadBoard(false);

    if (winState(test, Date.now()) === 'open') {
      autoTimer = setInterval(function () {
        if (winState(test, Date.now()) !== 'open') { clearInterval(autoTimer); autoTimer = null; return; }
        loadBoard(true);
      }, 20000);
    }

    AEC.onLeave(function () {
      boardSeq++;
      if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    });

    root.onclick = function (e) {
      if (e.target.closest('[data-board-refresh]') || e.target.closest('[data-board-retry]')) {
        e.preventDefault();
        loadBoard(false);
      }
    };
  }

  /* ============================== public toppers loader ============================== */

  AEC.loadGroupToppers = function (bodyId, weekId) {
    var box = document.getElementById(bodyId || 'gr-toppers-body');
    var wkEl = document.getElementById(weekId || 'gr-toppers-week');
    if (!box) return;
    if (!apiReady()) { box.innerHTML = '<p class="small muted">Leaderboard not connected yet — toppers will appear here once results are posted.</p>'; return; }
    var now = Date.now();
    var all = testsSorted();
    var nowPkt = new Date(now + 5 * 3600000);
    var todayYmd = nowPkt.getUTCFullYear() + '-' + AEC.pad2(nowPkt.getUTCMonth()+1) + '-' + AEC.pad2(nowPkt.getUTCDate());
    var curWeek = weekKeyPkt(todayYmd);
    var prevWeek = weekKeyPkt(addDaysYmd(todayYmd, -7));
    function testsForWeek(wk){ return all.filter(function(t){ return t.weekKey === wk; }); }
    var curTests = testsForWeek(curWeek);
    var curClosed = curTests.filter(function(t){ return winState(t, now) === 'closed'; });
    var useWeek = (curClosed.length > 0) ? curWeek : prevWeek;
    var useTests = testsForWeek(useWeek);
    var label = weekRangeLabel(useWeek);
    if (wkEl) wkEl.textContent = label;
    if (!useTests.length) { box.innerHTML = '<p class="small muted">No tests found for this week yet.</p>'; return; }
    var closed = useTests.filter(function(t){ return winState(t, now) === 'closed'; });
    var allDone = closed.length === useTests.length && useTests.length > 0;
    var ids = useTests.map(function(t){ return t.id; });
    apiBoardMulti(ids).then(function(rows){
      var b = document.getElementById(bodyId || 'gr-toppers-body');
      if (!b) return;
      var ranked = computeWeeklyToppers(rows, ids);
      if (!ranked.length) {
        b.innerHTML = '<p class="small muted">' + (allDone ? 'No live submissions were posted for this week.' : 'No scores posted yet for this week. Toppers will appear after tests are completed.') + '</p>';
        return;
      }
      var top3 = ranked.filter(function(r){ return r.rank <= 3; }).slice(0, 3);
      var statusNote = allDone ? '<span class="chip chip-green">Week completed</span>' : '<span class="chip chip-gold">Week in progress</span>';
      var htmlTop = '<div class="row mb-2" style="gap:8px;flex-wrap:wrap">' + statusNote + '<span class="xs muted">Based on ' + closed.length + ' of ' + useTests.length + ' completed test(s) this week.</span></div>';
      htmlTop += '<div class="table-wrap"><table class="table gr-board-table"><thead><tr><th>Rank</th><th>Topper</th><th class="num">Total Score</th><th class="num">Percent</th><th class="num">Tests</th></tr></thead><tbody>';
      htmlTop += top3.map(function(r){
        return '<tr><td><span class="gr-rank' + (r.rank <= 3 ? ' is-' + r.rank : '') + '">' + r.rank + '</span></td>' +
          '<td><span class="gr-name">' + esc(r.name) + '</span> <span class="chip chip-gold">Topper</span></td>' +
          '<td class="num"><strong>' + r.totalScore + '</strong> / ' + r.totalMax + '</td>' +
          '<td class="num gr-pct is-pass">' + r.pct + '%</td>' +
          '<td class="num">' + r.testsPlayed + '</td></tr>';
      }).join('');
      htmlTop += '</tbody></table></div>';
      if (!allDone) htmlTop += '<p class="xs muted mt-2">Final top 3 are confirmed after all tests in the week are completed.</p>';
      b.innerHTML = htmlTop;
    }).catch(function(){
      var b = document.getElementById(bodyId || 'gr-toppers-body');
      if (b) b.innerHTML = '<p class="small muted">Could not load weekly toppers right now.</p>';
    });
  };

  /* ============================== route ============================== */

  AEC.views.group = function (root, rest) {
    ensureGroupState();
    var sub = rest[0] || '';
    if (sub === 'take') return renderTake(root, rest[1] || '');
    if (sub === 'board') return renderBoard(root, rest[1] || '');
    if (sub === 'result') return renderResult(root, rest[1] || '');
    return renderGroupHome(root);
  };

})();
