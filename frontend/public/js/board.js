(function () {
  var MARKS_KEY = 'india-gcc-board:marks';

  function loadMarks() {
    try {
      var raw = localStorage.getItem(MARKS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function saveMarks() {
    try { localStorage.setItem(MARKS_KEY, JSON.stringify(state.marks)); } catch (e) {}
  }

  var state = {
    roles: [],
    meta: {},
    coverage: { fetchedCount: 0, totalTracked: 0, manualCount: 0 },
    targeting: null,
    refreshRunning: false,  // from /api/refresh/status
    refreshProgress: null,  // the last step of the running refresh
    marks: loadMarks(),   // roleId -> status; the server keeps them (GET /api/marks), this browser keeps a copy
    query: '',
    hiddenRoles: [],      // shown only for a job id search
    grades: new Set(),
    families: new Set(),
    locations: new Set(),
    employers: new Set(),
    sort: 'career',       // default: best career-ops score first
    scoreBands: new Set(),
    coBands: new Set(),
    posted: null,         // one POSTED_BANDS id, or null for any date
    showOlder: false,     // show the roles older than targeting.max_age_days
    tab: 'open',
  };

  // Grade order mirrors config/targets.json: target grades first, then exceptions.
  var GRADE_ORDER = ['SVP', 'Director', 'Head', 'Associate Director', 'VP', 'Lead role (ungraded)', 'AVP', 'Senior Manager'];
  var FAMILY_ORDER = ['Product', 'Engineering leadership', 'AI / Data leadership', 'Delivery / Program / Transformation'];

  var SCORE_BANDS = [
    { id: 'fit75', label: '75 and above', test: function (r) { return r.score && r.score.fit >= 75; } },
    { id: 'fit50', label: '50 to 74', test: function (r) { return r.score && r.score.fit >= 50 && r.score.fit < 75; } },
    { id: 'fitlow', label: 'Below 50', test: function (r) { return r.score && r.score.fit < 50; } },
    { id: 'unscored', label: 'Not scored', test: function (r) { return !r.score; } },
  ];

  // career-ops score bands (1 to 5). At the CV threshold (cvMinScore) or
  // more the board makes a tailored resume. Waiting: RM score at the minimum, no career-ops yet.
  function coScore(r) { return r.tailor && r.tailor.score != null ? Number(r.tailor.score) : null; }
  var CO_BANDS = [
    // The top band starts at the CV threshold (3.8 since 2026-11-20).
    { id: 'cocv', label: function () { return cvMinScore() + ' and above'; }, test: function (r) { return coScore(r) != null && coScore(r) >= cvMinScore(); } },
    { id: 'co35', label: function () { return '3.5 to ' + (cvMinScore() - 0.1).toFixed(1); }, test: function (r) { return coScore(r) != null && coScore(r) >= 3.5 && coScore(r) < cvMinScore(); } },
    { id: 'co30', label: '3 to 3.4', test: function (r) { return coScore(r) != null && coScore(r) >= 3 && coScore(r) < 3.5; } },
    { id: 'colow', label: 'Below 3', test: function (r) { return coScore(r) != null && coScore(r) < 3; } },
    { id: 'copending', label: 'Waiting for career-ops', test: function (r) {
      var min = (state.targeting || {}).tailor_min_fit;
      return coScore(r) == null && min != null && !!r.score && bestFit(r) >= min && !(r.tailor_state && r.tailor_state.state === 'not_new');
    } },
  ];
  // "Within" bands include the newer ones; a role open more than a month
  // is less likely to still be hiring, so it has its own band.
  var POSTED_BANDS = [
    { id: 'd1', label: 'Within 1 day', test: function (d) { return d !== null && d <= 1; } },
    { id: 'd3', label: 'Within 3 days', test: function (d) { return d !== null && d <= 3; } },
    { id: 'd5', label: 'Within 5 days', test: function (d) { return d !== null && d <= 5; } },
    { id: 'w1', label: 'Within 1 week', test: function (d) { return d !== null && d <= 7; } },
    { id: 'w2', label: 'Within 2 weeks', test: function (d) { return d !== null && d <= 14; } },
    { id: 'm1', label: 'Within 1 month', test: function (d) { return d !== null && d <= 30; } },
    { id: 'older', label: 'More than a month', test: function (d) { return d !== null && d > 30; } },
    { id: 'unknown', label: 'Date unknown', test: function (d) { return d === null; } },
  ];
  var RESUME_LABEL = { PO: 'Product Owner', EM: 'Engineering Leader' };

  function band(n) { return n >= 75 ? 'high' : n >= 50 ? 'mid' : 'low'; }

  function orderedPresent(order, values) {
    var present = uniqueSorted(values);
    return order.filter(function (v) { return present.indexOf(v) !== -1; })
      .concat(present.filter(function (v) { return order.indexOf(v) === -1; }));
  }

  function uniqueSorted(values) {
    return Array.from(new Set(values.filter(Boolean))).sort();
  }

  function relativeTime(iso) {
    if (!iso) return 'unknown';
    var diffMs = Date.now() - new Date(iso).getTime();
    var mins = Math.round(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' min ago';
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + (hrs === 1 ? ' hour ago' : ' hours ago');
    var days = Math.round(hrs / 24);
    return days + (days === 1 ? ' day ago' : ' days ago');
  }

  // "13 Oct 2026, 6:42 PM IST" in the viewer's own time zone.
  function exactTime(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '';
    try {
      return d.toLocaleString('en-IN', {
        day: 'numeric', month: 'short', year: 'numeric',
        hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
      });
    } catch (e) { return d.toString(); }
  }

  // Whole days from the posting date to today (the viewer's calendar), or
  // null when the site gave no date.
  // The board window (targeting.max_age_days, 30): older roles are hidden,
  // except the owner's marked roles, roles with a tailored CV and jobs the
  // owner added by hand (role.manual). The age
  // is the posted date, or the day the board first found the role.
  function ageDays(role) {
    var d = role.age_date || role.posted_date;
    if (!/^\d{4}-\d{2}-\d{2}/.test(d || '')) return null;
    var now = new Date();
    var today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.max(0, Math.round((today - Date.parse(d.slice(0, 10) + 'T00:00:00Z')) / 86400000));
  }
  function isOlder(role) {
    var max = (state.targeting || {}).max_age_days;
    var d = ageDays(role);
    return max != null && d !== null && d > max;
  }
  function inWindow(role) {
    return !isOlder(role) || !!markOf(role) || !!role.manual || !!(role.tailor && role.tailor.cv);
  }
  function buildOlderChip() {
    var container = document.getElementById('facetOlder');
    container.innerHTML = '';
    var n = state.roles.filter(function (r) { return !inWindow(r); }).length;
    var max = (state.targeting || {}).max_age_days;
    if (!n || max == null) { container.parentNode.hidden = true; return; }
    container.parentNode.hidden = false;
    var btn = document.createElement('button');
    btn.className = 'chip';
    btn.textContent = 'Show roles older than ' + max + ' days (' + n + ')';
    btn.title = 'These roles are hidden: they are older than ' + max + ' days, you did not mark them, and they have no tailored resume. The board does not score them again.';
    btn.setAttribute('aria-pressed', state.showOlder ? 'true' : 'false');
    btn.addEventListener('click', function () {
      state.showOlder = !state.showOlder;
      btn.setAttribute('aria-pressed', state.showOlder ? 'true' : 'false');
      render();
    });
    container.appendChild(btn);
  }

  function postedAgeDays(role) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(role.posted_date || '')) return null;
    var now = new Date();
    var today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.max(0, Math.round((today - Date.parse(role.posted_date + 'T00:00:00Z')) / 86400000));
  }

  // One band at a time: the bands overlap, so more than one has no use.
  // A second click on the selected band removes the filter.
  function buildPostedChips() {
    var container = document.getElementById('facetPosted');
    container.innerHTML = '';
    var ages = state.roles.map(postedAgeDays);
    POSTED_BANDS.forEach(function (b) {
      var n = ages.filter(b.test).length;
      if (!n && b.id === 'unknown') return;
      var btn = document.createElement('button');
      btn.className = 'chip';
      btn.textContent = b.label + ' (' + n + ')';
      btn.setAttribute('data-posted', b.id);
      btn.setAttribute('aria-pressed', state.posted === b.id ? 'true' : 'false');
      btn.addEventListener('click', function () {
        state.posted = state.posted === b.id ? null : b.id;
        Array.prototype.forEach.call(container.querySelectorAll('.chip'), function (c) {
          c.setAttribute('aria-pressed', c.getAttribute('data-posted') === state.posted ? 'true' : 'false');
        });
        render();
      });
      container.appendChild(btn);
    });
  }

  function buildFacetChips(containerId, values, activeSet, labelFn) {
    var container = document.getElementById(containerId);
    container.innerHTML = '';
    values.forEach(function (v) {
      var btn = document.createElement('button');
      btn.className = 'chip';
      btn.textContent = labelFn ? labelFn(v) : v;
      btn.setAttribute('aria-pressed', activeSet.has(v) ? 'true' : 'false');
      btn.addEventListener('click', function () {
        if (activeSet.has(v)) activeSet.delete(v); else activeSet.add(v);
        btn.setAttribute('aria-pressed', activeSet.has(v) ? 'true' : 'false');
        render();
      });
      container.appendChild(btn);
    });
  }

  function initFacets() {
    var bandLabel = {};
    SCORE_BANDS.forEach(function (b) { bandLabel[b.id] = b.label; });
    buildFacetChips('facetScore', SCORE_BANDS.filter(function (b) { return state.roles.some(b.test); }).map(function (b) { return b.id; }), state.scoreBands, function (id) { return bandLabel[id]; });
    var coLabel = {};
    CO_BANDS.forEach(function (b) { coLabel[b.id] = typeof b.label === 'function' ? b.label() : b.label; });
    buildFacetChips('facetCareerOps', CO_BANDS.filter(function (b) { return state.roles.some(b.test); }).map(function (b) { return b.id; }), state.coBands, function (id) { return coLabel[id]; });
    buildFacetChips('facetGrade', orderedPresent(GRADE_ORDER, state.roles.map(function (r) { return r.grade; })), state.grades);
    buildFacetChips('facetFamily', orderedPresent(FAMILY_ORDER, state.roles.map(function (r) { return r.family; })), state.families);
    buildFacetChips('facetLocation', uniqueSorted(state.roles.map(function (r) { return r.location; })), state.locations);
    buildPostedChips();
    buildOlderChip();
    buildFacetChips('facetEmployer', uniqueSorted(state.roles.map(function (r) { return r.employer; })), state.employers);
  }

  // The employer's job id, letters and digits only: "R-2680072" and
  // "2680072" both find R-2680072.
  function idKey(text) { return String(text || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  // A pasted job link: the link without "http(s)://", "www.", a language
  // part such as "/en-US", the query and a "/" at the end.
  function linkKey(text) {
    return String(text || '').trim().toLowerCase()
      .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '')
      .replace(/\/[a-z]{2}-[a-z]{2}(?=\/)/, '').replace(/\/+$/, '');
  }
  function isLink(text) { return /^(https?:\/\/|www\.)\S+$/i.test(String(text || '').trim()); }

  // Query parameters that only say where the link came from.
  var TRACKING_PARAM = /^(source|src|utm_\w*|gh_src|ref|referrer|iis|iisn|mode|lang|locale|jobboard|sourcetype)$/i;
  function decodePart(text) { try { return decodeURIComponent(text); } catch (e) { return text; } }
  // The link path and the values of its query parameters (some sites put
  // the job id there: ?jobId=12345), but not the tracking parameters.
  function linkIdText(text) {
    var link = String(text || '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/#.*$/, '');
    var q = link.indexOf('?');
    var path = (q < 0 ? link : link.slice(0, q)).replace(/^[^\/]*/, '');
    var values = (q < 0 ? '' : link.slice(q + 1)).split('&').map(function (kv) { return kv.split('='); })
      .filter(function (kv) { return kv[0] && !TRACKING_PARAM.test(decodePart(kv[0])); })
      .map(function (kv) { return decodePart(kv[1] || ''); });
    return path + ' ' + values.join(' ');
  }

  // A job id or a job link: the search uses the full board, not the filters.
  function isIdSearch() {
    var raw = state.query.trim();
    return !!raw && !/\s/.test(raw) && (isLink(raw) || /\d{4}/.test(idKey(raw)));
  }

  function jobIdHit(role) {
    var raw = state.query.trim();
    if (/\s/.test(raw)) return false;
    if (isLink(raw)) {
      // The same posting link, or a link whose path has the role's job id.
      if (role.job_url && linkKey(role.job_url) === linkKey(raw)) return true;
      var id = idKey(role.job_id);
      return id.length >= 5 && /\d{4}/.test(id) && idKey(linkIdText(raw)).indexOf(id) !== -1;
    }
    var q = idKey(raw);
    return /\d{4}/.test(q) && idKey(role.job_id).indexOf(q) !== -1;
  }

  function textHit(role) {
    var q = state.query.toLowerCase();
    return role.title.toLowerCase().indexOf(q) !== -1 || role.employer.toLowerCase().indexOf(q) !== -1;
  }

  function matchesFacets(role) {
    // A job id or link search uses the full board: no filters, no window.
    if (isIdSearch()) return jobIdHit(role);
    if (!state.showOlder && state.posted !== 'older' && !inWindow(role)) return false;
    if (state.scoreBands.size && !SCORE_BANDS.some(function (b) { return state.scoreBands.has(b.id) && b.test(role); })) return false;
    if (state.coBands.size && !CO_BANDS.some(function (b) { return state.coBands.has(b.id) && b.test(role); })) return false;
    if (state.grades.size && !state.grades.has(role.grade)) return false;
    if (state.families.size && !state.families.has(role.family)) return false;
    if (state.locations.size && !state.locations.has(role.location)) return false;
    if (state.employers.size && !state.employers.has(role.employer)) return false;
    if (state.posted) {
      var postedBand = POSTED_BANDS.filter(function (b) { return b.id === state.posted; })[0];
      if (postedBand && !postedBand.test(postedAgeDays(role))) return false;
    }
    if (state.query && !textHit(role)) return false;
    return true;
  }

  function markOf(role) { return state.marks[String(role.id)] || null; }

  // Applied and rejected roles leave the Open tab; they show only in their own tab.
  var DONE_MARKS = { applied: true, rejected: true };

  var TABS = ['open', 'interested', 'applied', 'rejected', 'closed'];

  function inTab(role, tab) {
    if (tab === 'open') return !DONE_MARKS[markOf(role)];
    return markOf(role) === tab;
  }

  function matchesTab(role) { return inTab(role, state.tab); }

  // The roles that the search and the filters find, in all tabs. A job id
  // search also finds the roles the board hides (below the RM minimum).
  function searchHits() {
    var hits = state.roles.filter(matchesFacets);
    if (state.query) hits = hits.concat(state.hiddenRoles.filter(jobIdHit));
    return hits;
  }

  // The number of roles that each tab shows with the search and the filters.
  function tabCounts(hits) {
    var counts = {};
    TABS.forEach(function (t) { counts[t] = 0; });
    hits.forEach(function (r) { TABS.forEach(function (t) { if (inTab(r, t)) counts[t]++; }); });
    return counts;
  }

  function selectTab(name) {
    state.tab = name;
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.setAttribute('aria-pressed', t.getAttribute('data-tab') === name ? 'true' : 'false');
    });
  }

  // A search with no result in this tab goes to the first tab with a
  // result (a job id search for an applied role opens Applied). When the
  // search is cleared, the board goes back to the tab it was on before.
  var tabBeforeSearch = null;
  function followSearch() {
    if (!state.query.trim()) {
      if (tabBeforeSearch) selectTab(tabBeforeSearch);
      tabBeforeSearch = null;
      return;
    }
    var counts = tabCounts(searchHits());
    if (counts[state.tab]) return;
    var next = TABS.filter(function (t) { return counts[t]; })[0];
    // No tab has a result: back to the tab from before the search.
    if (!next) {
      if (tabBeforeSearch) selectTab(tabBeforeSearch);
      tabBeforeSearch = null;
      return;
    }
    if (!tabBeforeSearch) tabBeforeSearch = state.tab;
    selectTab(next);
  }

  function sortRoles(list) {
    var copy = list.slice();
    function scoreKey(r, key) { return r.score ? r.score[key] : -1; }
    // Roles with no career-ops score go after the scored ones.
    function coKey(r) { var v = coScore(r); return v == null ? -1 : v; }
    if (state.sort === 'career') copy.sort(function (a, b) { return coKey(b) - coKey(a) || scoreKey(b, 'fit') - scoreKey(a, 'fit'); });
    else if (state.sort === 'fit') copy.sort(function (a, b) { return scoreKey(b, 'fit') - scoreKey(a, 'fit') || scoreKey(b, 'ats') - scoreKey(a, 'ats'); });
    else if (state.sort === 'ats') copy.sort(function (a, b) { return scoreKey(b, 'ats') - scoreKey(a, 'ats') || scoreKey(b, 'fit') - scoreKey(a, 'fit'); });
    else if (state.sort === 'date') copy.sort(function (a, b) { return (b.posted_date || '').localeCompare(a.posted_date || ''); });
    else if (state.sort === 'employer') copy.sort(function (a, b) { return a.employer.localeCompare(b.employer); });
    else if (state.sort === 'title') copy.sort(function (a, b) { return a.title.localeCompare(b.title); });
    return copy;
  }

  function cardHtml(role) {
    var mark = markOf(role);
    var sc = role.score;
    var department = role.department && role.department !== role.employer ? role.department : null;
    var posted = role.posted_date ? 'Posted ' + relativeTime(role.posted_date + 'T00:00:00Z') : 'Posting date unknown';

    var metaParts = ['<span class="employer">' + escapeHtml(role.employer) + '</span>'];
    [role.location, role.family, department].filter(Boolean).forEach(function (m) { metaParts.push('<span>' + escapeHtml(m) + '</span>'); });
    metaParts.push('<span>' + posted + '</span>');
    if (role.job_id) metaParts.push('<span class="job-id" title="The employer\'s job id">Job ID ' + escapeHtml(role.job_id) + '</span>');

    var hiddenBadge = role.hidden
      ? '<span class="badge hidden-role" title="The board hides this role (' + escapeHtml(role.hidden) + '). It shows because you searched its job ID.">Hidden: ' + escapeHtml(role.hidden) + '</span>'
      : '';
    var manualBadge = role.manual
      ? '<span class="badge manual" title="You added this job by hand. The refresh never closes it: mark it Closed when you are done with it.">Manual</span>'
      : '';
    var exceptionBadge = role.tier === 'exception'
      ? '<span class="badge exception" title="AVP or Senior Manager grade. The board keeps it only when the RM score is 75 or more.">Exception</span>'
      : '';

    var ATS_TIP = 'ATS score: how well your resume text matches this job description, as an applicant tracking system reads it (0 to 100)';
    var RM_TIP = 'RM score (recruiter match): how a recruiter would rate your experience for this role (0 to 100)';
    var fitBlock = '<div class="scores">' + (sc
      ? '<div class="score-box ' + band(sc.ats) + '" title="' + ATS_TIP + '"><span class="num">' + sc.ats + '</span><span class="lbl">ATS score</span></div>' +
        '<div class="score-box ' + band(sc.fit) + '" title="' + RM_TIP + '"><span class="num">' + sc.fit + '</span><span class="lbl">RM score</span></div>'
      : '<div class="score-box pending" title="' + ATS_TIP + '"><span class="num">–</span><span class="lbl">ATS score</span></div>' +
        '<div class="score-box pending" title="' + RM_TIP + '"><span class="num">–</span><span class="lbl">RM score</span></div>') +
      tailorBox(role) +
      '</div>';

    function markBtn(value, label) {
      var pressed = mark === value;
      return '<button class="mark-btn ' + value + '" data-role-id="' + role.id + '" data-mark="' + value + '" aria-pressed="' + pressed + '">' + label + '</button>';
    }

    return '' +
      '<article class="card" data-card-id="' + role.id + '">' +
        fitBlock +
        '<div class="card-body">' +
        '<div class="card-head">' +
          '<h3 class="card-title">' + escapeHtml(role.title) + '</h3>' +
          '<span class="badges">' + hiddenBadge + manualBadge + exceptionBadge + '<span class="badge">' + escapeHtml(role.grade || '') + '</span></span>' +
        '</div>' +
        '<div class="card-meta">' + metaParts.join('') + '</div>' +
        scoreHtml(role) +
        '<div class="card-actions">' +
          (role.job_url ? '<a class="apply-link" href="' + escapeHtml(safeUrl(role.job_url)) + '" target="_blank" rel="noopener noreferrer">Open the posting</a>' : '') +
          tailorLinks(role) + makeCvButton(role) +
          '<div class="mark-group" role="group" aria-label="Mark this role">' +
            markBtn('interested', 'Interested') +
            markBtn('applied', 'Applied') +
            markBtn('rejected', 'Rejected') +
            markBtn('closed', 'Closed') +
          '</div>' +
        '</div>' +
        '</div>' +
      '</article>';
  }

  // career-ops (tailor.js): its score from 1 to 5. A role with a better
  // RM score at or above the minimum and no result yet is waiting.
  function coTip() {
    return 'career-ops score: how well this job fits you, from 1 to 5, from the career-ops evaluation. At ' + cvMinScore() + ' or more, the board makes a tailored Word resume and cover letter.';
  }
  function bestFit(role) {
    var v = (role.score && role.score.variants) || {};
    return Math.max((v.PO || {}).fit || 0, (v.EM || {}).fit || 0);
  }
  // The career-ops state of a role (lib/states.js TAILOR_STATES), from
  // data/roles.json: { state, next, text }. Older files have none.
  function tailorStateOf(role) { return role.tailor_state || null; }
  // The career-ops threshold for a CV (the career-ops profile); 4 when
  // the board file does not give it.
  function cvMinScore() {
    var v = (state.targeting || {}).cv_min_score;
    return v == null ? 4 : v;
  }
  // Short labels for the waiting box and the status panel.
  var TAILOR_LABEL = {
    unscored: 'not scored', not_eligible: 'RM below the minimum', outside_window: 'outside the board window', incomplete: 'empty job text', not_new: 'older, not sent (Make CV)',
    waiting: 'waiting', stale: 'to evaluate again', rerun: 'to evaluate again', retry: 'failed, to try again', given_up: 'failed, given up',
    below_gate: 'below the gate', no_cv: 'passed, no CV (too old)', evaluated: 'evaluated', ready: 'CV ready',
  };
  var TAILOR_LABEL_ORDER = ['ready', 'no_cv', 'below_gate', 'evaluated', 'waiting', 'stale', 'rerun', 'retry', 'given_up', 'incomplete', 'not_new', 'outside_window'];
  function tailorBox(role) {
    var t = role.tailor;
    var ts = tailorStateOf(role);
    if (t && t.score != null) {
      var b = t.score >= cvMinScore() ? 'high' : t.score >= 3 ? 'mid' : 'low';
      return '<div class="score-box ' + b + '" title="' + coTip() + (t.stale ? ' The job description changed after this evaluation.' : '') + '"><span class="num">' + Number(t.score).toFixed(1) + '</span><span class="lbl">career-ops</span></div>';
    }
    var min = (state.targeting || {}).tailor_min_fit;
    if (min != null && role.score && bestFit(role) >= min) {
      // The box says what career-ops does next: waiting, a retry, or given up.
      var why = ts && ts.text ? ' ' + escapeHtml(ts.text) + '.' : ' This role is waiting for career-ops.';
      var lbl = ts && (ts.state === 'retry' || ts.state === 'given_up') ? 'career-ops ' + (ts.state === 'retry' ? 'retry' : 'failed') : 'career-ops';
      return '<div class="score-box pending" title="' + coTip() + why + '"><span class="num">–</span><span class="lbl">' + lbl + '</span></div>';
    }
    return '';
  }
  function tailorLinks(role) {
    var t = role.tailor;
    if (!t) return '';
    var base = '/api/roles/' + encodeURIComponent(role.id) + '/tailored/';
    // A click opens the file in its OneDrive folder (see openTailored);
    // the href is the download for a board opened on another device.
    function link(kind, label, tip) {
      return '<a class="doc-link" data-open="' + base + kind + '/open" href="' + (kind === 'folder' ? '#' : base + kind) + '" title="' + tip + '">' + label + '</a>';
    }
    var links = '';
    if (t.cv) links += link('cv', 'Resume (Word)', 'Open the tailored resume in Word, in its OneDrive folder');
    if (t.cover) links += link('cover', 'Cover letter (Word)', 'Open the tailored cover letter in Word, in its OneDrive folder');
    if (t.cv) links += link('report', 'career-ops report', 'Open the career-ops evaluation');
    if (t.cv) links += link('folder', 'Folder', 'Open the OneDrive folder of this role in Finder');
    if (t.cv_warning) links += '<span class="flag" title="' + escapeHtml(t.cv_warning) + '. The builder cut all it is allowed to cut.">Over 3 pages</span>';
    return links;
  }

  // "Make CV anyway": a job added by hand or marked Interested that failed
  // the gate (RM below the minimum, or career-ops below cvMinScore) and has no
  // tailored resume. "Make CV": a job marked Interested that passed the
  // gate but got no resume (older than the CV age limit), or that the
  // automatic run does not evaluate (not_new: older than
  // tailoring.evaluate_max_age_days). A role that waits for career-ops
  // gets no button: the automatic run makes its CV.
  var cvRequested = {};
  function makeCvButton(role) {
    var interested = markOf(role) === 'interested';
    if (!(role.manual || interested) || !role.score || (role.tailor && role.tailor.cv)) return '';
    var min = (state.targeting || {}).tailor_min_fit;
    var t = role.tailor;
    var failed = (t && t.score != null && t.score < cvMinScore()) || (min != null && bestFit(role) < min);
    var noCv = interested && t && t.score != null;
    var ts = tailorStateOf(role);
    var notNew = interested && !failed && ts && ts.state === 'not_new';
    if (!failed && !noCv && !notNew) return '';
    var busy = cvRequested[role.id];
    var tip = (failed ? 'This job is below the score for a tailored resume. career-ops makes the resume and cover letter anyway'
      : notNew ? 'This job is older than the automatic career-ops window, so it was not evaluated. career-ops evaluates it and makes the resume and cover letter now'
      : 'This job got no tailored resume (it was older than the CV age limit). career-ops makes the resume and cover letter now') +
      ' (about 5 to 10 minutes, about $3).';
    return '<button class="make-cv" data-role-id="' + role.id + '"' + (busy ? ' disabled' : '') +
      ' title="' + tip + '">' + (busy ? 'CV requested' : failed ? 'Make CV anyway' : 'Make CV') + '</button>';
  }

  function scoreHtml(role) {
    var sc = role.score;
    if (!sc) {
      // The RM score state (lib/states.js RM_STATES) says why there is no score.
      var why = role.description_status === 'gone' ? 'The posting is closed.'
        : role.score_state === 'given_up' ? 'The scorer gave a score that the import rejected two times. The role is scored again when the job text changes.'
        : role.score_state === 'outside_window' ? 'Older than the board window: the board does not score it.'
        : 'This role is waiting for a score.';
      return '<div class="score-line"><span class="send">' + why + '</span></div>';
    }
    var flags = '';
    if (sc.stale) flags += '<span class="flag" title="The job description or the rubric changed after this score. Score the role again.">Score out of date</span>';
    if (sc.confidence === 'low') flags += '<span class="flag" title="Scored from the title only. No full job description was available.">Title only</span>';

    var kw = (sc.matched_keywords || []).map(function (k) { return '<span class="kw">' + escapeHtml(k) + '</span>'; }).join('');
    var gaps = (sc.gaps || []).map(function (g) { return '<li>' + escapeHtml(g) + '</li>'; }).join('');
    var v = sc.variants || {};
    function variantRow(key) {
      var x = v[key] || {};
      return '<tr' + (key === sc.recommended ? ' class="chosen"' : '') + '><td>' + escapeHtml(RESUME_LABEL[key] || key) + (key === sc.recommended ? ' (send this)' : '') + '</td><td>' + x.ats + '</td><td>' + x.fit + '</td></tr>';
    }
    return '' +
      '<div class="score-line">' +
        '<span class="send">Send the <strong>' + escapeHtml(RESUME_LABEL[sc.recommended] || sc.recommended) + '</strong> resume</span>' +
        flags +
      '</div>' +
      '<details class="why" data-role-id="' + role.id + '"' + (openWhy[role.id] ? ' open' : '') + '><summary>Why this score</summary><div class="why-body">' +
        '<p>' + escapeHtml(sc.reason) + '</p>' +
        (kw ? '<div><h3>Found in your resume</h3><div class="kw-list">' + kw + '</div></div>' : '') +
        (gaps ? '<div><h3>Gaps to address</h3><ul class="gap-list">' + gaps + '</ul></div>' : '') +
        tailorWhy(role) +
        '<div><h3>Both resumes</h3><table class="variant-table"><tr><th>Resume</th><th>ATS score</th><th>RM score</th></tr>' + variantRow('PO') + variantRow('EM') + '</table></div>' +
      '</div></details>';
  }

  // A gap that the owner is confirming: the form stays open over re-renders.
  var gapForm = null;  // { roleId, idx, text, busy, error }

  function tailorWhy(role) {
    var t = role.tailor;
    if (!t) return '';
    var done = {};
    (t.confirmed || []).forEach(function (c) { done[c.gap] = true; });
    var g = (t.gaps || []).map(function (x, i) {
      if (done[x]) return '';
      var open = gapForm && gapForm.roleId === role.id && gapForm.idx === i;
      var form = open
        ? '<div class="gap-form"><label for="gapText' + role.id + '_' + i + '">Where you did it, what you did and a result, in your own words. It goes into your master CV as you write it.</label>' +
          '<textarea id="gapText' + role.id + '_' + i + '" class="gap-text" data-role-id="' + role.id + '" data-idx="' + i + '" rows="3" maxlength="800">' + escapeHtml(gapForm.text || '') + '</textarea>' +
          (gapForm.error ? '<p class="gap-error">' + escapeHtml(gapForm.error) + '</p>' : '') +
          '<div class="gap-actions"><button class="gap-save" data-role-id="' + role.id + '" data-idx="' + i + '"' + (gapForm.busy ? ' disabled' : '') + '>' + (gapForm.busy ? 'Saving…' : 'Add to my master CV') + '</button>' +
          '<button class="gap-cancel">Cancel</button></div></div>'
        : '<button class="gap-confirm" data-role-id="' + role.id + '" data-idx="' + i + '">I have done this</button>';
      return '<li><span>' + escapeHtml(x) + '</span> ' + form + '</li>';
    }).join('');
    var c = (t.confirmed || []).map(function (x) {
      return '<li><strong>' + escapeHtml(x.gap) + ':</strong> ' + escapeHtml(x.answer) + '</li>';
    }).join('');
    // The sentence names the state (lib/states.js TAILOR_STATES): a role
    // can pass the gate and still get no CV (too old), or wait for a new
    // evaluation after the text changed.
    var ts = tailorStateOf(role);
    var line = t.cv ? 'A tailored Word resume' + (t.cover ? ' and cover letter are' : ' is') + ' ready.'
      : ts && ts.text ? ts.text.charAt(0).toUpperCase() + ts.text.slice(1) + '.'
      : 'Below the score for a tailored resume (' + cvMinScore() + ' of 5).';
    if (t.cv && ts && (ts.state === 'stale' || ts.state === 'rerun')) line += ' ' + ts.text.charAt(0).toUpperCase() + ts.text.slice(1) + '.';
    return '<div><h3>career-ops: ' + Number(t.score).toFixed(1) + ' of 5' + (t.decision ? ' (' + escapeHtml(t.decision) + ')' : '') + '</h3>' +
      '<p>' + escapeHtml(line) + '</p>' +
      (t.cv_warning ? '<p class="gap-error">' + escapeHtml(t.cv_warning) + '.</p>' : '') +
      (g ? '<h3>Not in your master CV (left off the resume)</h3><p>If you have done one of these, click <em>I have done this</em> and write it in your own words. The board adds it to your master CV, and career-ops makes this resume again.</p><ul class="gap-list">' + g + '</ul>' : '') +
      (c ? '<h3>Added to your master CV</h3><ul class="gap-list confirmed">' + c + '</ul>' : '') +
      '</div>';
  }

  function roleById(id) {
    return state.roles.filter(function (r) { return String(r.id) === String(id); })[0];
  }

  document.addEventListener('input', function (e) {
    if (e.target.classList && e.target.classList.contains('gap-text') && gapForm) gapForm.text = e.target.value;
  });
  document.addEventListener('click', function (e) {
    var el = e.target;
    if (!el.classList) return;
    if (el.classList.contains('gap-confirm')) {
      gapForm = { roleId: Number(el.getAttribute('data-role-id')), idx: Number(el.getAttribute('data-idx')), text: '' };
      render();
      var ta = document.querySelector('.gap-text');
      if (ta) ta.focus();
    } else if (el.classList.contains('gap-cancel')) {
      gapForm = null;
      render();
    } else if (el.classList.contains('gap-save') && gapForm && !gapForm.busy) {
      var role = roleById(gapForm.roleId);
      var gap = role && role.tailor && role.tailor.gaps[gapForm.idx];
      gapForm.busy = true; gapForm.error = null;
      render();
      fetch('/api/roles/' + encodeURIComponent(gapForm.roleId) + '/gaps', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ gap: gap, answer: gapForm.text }),
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          if (!r.ok) throw new Error(body.error || 'error ' + r.status);
          gapForm = null;
          refreshStatusEl.textContent = 'Added to your master CV. career-ops makes this resume again ' + (body.retailoring === 'now' ? 'now (about 3 minutes).' : 'in the next run.');
          loadRoles();
          pollRefreshStatus();
        });
      }).catch(function (err) {
        if (gapForm) { gapForm.busy = false; gapForm.error = err.message; }
        render();
      });
    }
  });

  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('button.make-cv');
    if (!btn || btn.disabled) return;
    var id = btn.getAttribute('data-role-id');
    cvRequested[id] = true;
    render();
    fetch('/api/roles/' + encodeURIComponent(id) + '/make-cv', { method: 'POST' }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok) throw new Error(body.error || 'error ' + r.status);
        refreshStatusEl.textContent = body.next + '.';
        if (body.started) pollRefreshStatus();
      });
    }).catch(function (err) {
      delete cvRequested[id];
      refreshStatusEl.textContent = 'The CV did not start: ' + err.message.replace(/\.$/, '') + '.';
      render();
    });
  });

  // Opens a tailored file on the Mac that runs the board. On another
  // device the server says no (403): then download it, or for the folder
  // say why nothing opened.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a.doc-link[data-open]');
    if (!a) return;
    e.preventDefault();
    fetch(a.getAttribute('data-open'), { method: 'POST' }).then(function (r) {
      if (r.ok) return;
      if (r.status === 403 && a.getAttribute('href') !== '#') { window.location.href = a.getAttribute('href'); return; }
      return r.json().catch(function () { return {}; }).then(function (body) {
        window.alert(body.error || 'The file did not open (error ' + r.status + ').');
      });
    }).catch(function () { window.alert('The file did not open: the board server did not answer.'); });
  });

  // The last career-ops run (tailor.js): each role's score, RM score and
  // result, highest score first. Hidden until a run has a summary.
  function loadCareerOpsSummary() {
    fetch('/api/careerops/summary').then(function (r) { return r.json(); }).then(function (s) {
      var panel = document.getElementById('coSummary');
      if (!s || !s.roles || !s.roles.length) { panel.hidden = true; return; }
      var cvs = s.roles.filter(function (r) { return r.outcome === 'ready'; }).length;
      var failed = s.roles.filter(function (r) { return r.outcome === 'failed'; }).length;
      document.getElementById('coSummaryMeta').textContent = relativeTime(s.finished_at) + ': ' + s.roles.length + ' roles, '
        + cvs + ' Word CV' + (cvs === 1 ? '' : 's') + (failed ? ', ' + failed + ' failed' : '');
      document.getElementById('coSummaryRows').innerHTML = s.roles.map(function (r) {
        var cls = r.outcome === 'ready' ? 'co-ready' : r.outcome === 'failed' ? 'co-failed' : r.outcome === 'too_old' ? 'co-old' : 'co-below';
        return '<tr class="' + cls + '"><td class="co-num">' + (typeof r.score === 'number' ? r.score.toFixed(1) + '/5' : '–') + '</td>'
          + '<td class="co-num">' + (r.rm != null ? escapeHtml(r.rm) : '–') + '</td>'
          + '<td><span class="co-result">' + escapeHtml(r.result) + '</span></td>'
          + '<td><strong>' + escapeHtml(r.employer) + '</strong>, ' + escapeHtml(r.title) + ' <span class="co-id">' + escapeHtml(r.id) + '</span></td></tr>';
      }).join('');
      panel.hidden = false;
    }).catch(function () {});
  }

  function safeUrl(url) {
    return /^https?:\/\//i.test(url || '') ? url : '#';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function flashStat(el, newValue) {
    var next = String(newValue);
    if (el.textContent === next) return;
    el.textContent = next;
    if (prefersReducedMotion) return;
    el.classList.remove('pulse');
    void el.offsetWidth;
    el.classList.add('pulse');
  }

  // Open "Why this score" panels survive re-renders (e.g. clicking a mark).
  var openWhy = {};
  document.addEventListener('toggle', function (e) {
    var el = e.target;
    if (el.classList && el.classList.contains('why')) {
      var id = el.getAttribute('data-role-id');
      if (el.open) openWhy[id] = true; else delete openWhy[id];
    }
  }, true);

  function applyRender() {
    var hits = searchHits();
    var sorted = sortRoles(hits.filter(matchesTab));

    document.getElementById('cards').innerHTML = sorted.map(cardHtml).join('');
    // Set through the DOM, not a style attribute, so the CSP needs no 'unsafe-inline'.
    document.querySelectorAll('#cards .card').forEach(function (el) { el.style.viewTransitionName = 'role-' + el.getAttribute('data-card-id'); });
    document.getElementById('emptyState').hidden = sorted.length !== 0;
    var meta = document.getElementById('resultsMeta');
    meta.textContent = 'Showing ' + sorted.length + ' of ' + state.roles.filter(matchesTab).length;
    var idSearch = isIdSearch();
    document.getElementById('filters').classList.toggle('paused', idSearch);
    document.getElementById('filtersPausedNote').hidden = !idSearch;
    // A word search keeps the filters, but tells when they hide matches.
    if (state.query.trim() && !idSearch) {
      var outside = state.roles.filter(function (r) { return matchesTab(r) && textHit(r) && !matchesFacets(r); }).length;
      if (outside) {
        meta.appendChild(document.createTextNode('. ' + outside + ' more outside your filters: '));
        var show = document.createElement('button');
        show.className = 'text-btn';
        show.textContent = 'show them';
        show.addEventListener('click', function () { resetFacets(true); });
        meta.appendChild(show);
      }
    }

    // The tab numbers follow the search and the filters: each is the number
    // of roles that the tab shows.
    var counts = tabCounts(hits);
    flashStat(document.getElementById('tabOpenN'), counts.open);
    flashStat(document.getElementById('tabInterestedN'), counts.interested);
    flashStat(document.getElementById('tabAppliedN'), counts.applied);
    flashStat(document.getElementById('tabRejectedN'), counts.rejected);
    flashStat(document.getElementById('tabClosedN'), counts.closed);

    Array.prototype.forEach.call(document.querySelectorAll('.mark-btn'), function (btn) {
      btn.addEventListener('click', function () { toggleMark(btn.getAttribute('data-role-id'), btn.getAttribute('data-mark')); });
    });
  }

  var activeTransition = null;

  function render() {
    if (prefersReducedMotion || !document.startViewTransition || activeTransition) {
      applyRender();
      return;
    }
    var transition = document.startViewTransition(applyRender);
    activeTransition = transition;
    transition.finished.catch(function () {}).then(function () {
      if (activeTransition === transition) activeTransition = null;
    });
  }

  function putMark(roleId, status) {
    return fetch('/api/roles/' + encodeURIComponent(roleId) + '/mark', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: status }),
    }).then(function (r) { if (!r.ok) throw new Error('error ' + r.status); });
  }

  function toggleMark(roleId, value) {
    var current = state.marks[roleId];
    var next = current === value ? null : value;
    if (next) state.marks[roleId] = next; else delete state.marks[roleId];
    saveMarks();
    render();
    putMark(roleId, next).catch(function (err) {
      window.alert('The mark was not saved on the server (' + err.message + '). It stays in this browser only.');
    });
  }

  // The server keeps the marks. One time in each browser, the marks that
  // only this browser has (from before the server kept them) go to the
  // server; after that, the server's marks win.
  var COPIED_KEY = 'india-gcc-board:marks-copied-to-server';
  function loadServerMarks() {
    fetch('/api/marks').then(function (r) { return r.ok ? r.json() : null; }).then(function (body) {
      if (!body) return;
      var server = body.marks || {};
      var copied = false;
      try { copied = localStorage.getItem(COPIED_KEY) === 'yes'; } catch (e) {}
      if (!copied) {
        var local = state.marks;
        var uploads = Object.keys(local).filter(function (id) { return !server[id]; });
        Promise.all(uploads.map(function (id) { return putMark(id, local[id]).then(function () { server[id] = local[id]; }); }))
          .then(function () {
            try { localStorage.setItem(COPIED_KEY, 'yes'); } catch (e) {}
            state.marks = server; saveMarks(); render();
          })
          // Not all copied: keep this browser's marks; the next load tries again.
          .catch(function () {});
        return;
      }
      state.marks = server;
      saveMarks();
      render();
    }).catch(function () {});
  }

  // "Refreshing: 14 of 56 employers done (now: Nomura, Intuit)" from
  // lib/progress.js messages; several employers run at once.
  function progressText(p) {
    if (!p) return 'Refreshing: starting';
    if (p.stage === 'scrape') return 'Refreshing: ' + p.done + ' of ' + p.total + ' employers done' + (p.item ? ' (now: ' + p.item + ')' : '');
    if (p.stage === 'descriptions') return 'Refreshing: job description ' + p.done + ' of ' + p.total + ' (' + p.item + ')';
    if (p.stage === 'classify') return 'Refreshing: classifying roles';
    if (p.stage === 'publish') return 'Refreshing: publishing roles';
    return 'Refreshing';
  }

  // The refresh status panel on "Updated …": what is done and what is
  // pending (lib/checkpoint.js). "Updated" is always the last complete run.
  function refreshSummary() {
    var r = state.meta.refresh;
    var t = state.targeting || {};
    var last = state.meta.last_refresh ? exactTime(state.meta.last_refresh) : 'unknown';
    var rows = [];
    var heading;
    var note = '';
    if (state.refreshRunning) {
      var p = state.refreshProgress;
      heading = 'Refresh running';
      rows.push(['Now', progressText(p).replace(/^Refreshing: /, '')]);
      if (r && !r.complete) {
        rows.push(['Done', r.refreshed + ' of ' + r.total + ' employers saved']);
        rows.push(['Pending', (r.total - r.refreshed) + ' employers']);
      }
      rows.push(['Last complete', last]);
      note = 'Until the refresh finishes, some roles are from the last complete refresh.';
    } else if (!r) {
      heading = 'Complete';
      rows.push(['Last refresh', last]);
    } else if (r.complete) {
      heading = 'Complete';
      rows.push(['Done', r.refreshed + ' of ' + r.total + ' employers']);
      rows.push(['Finished', exactTime(r.completed_at)]);
      rows.push(['Failed', r.failed.length ? r.failed.join(', ') : 'none']);
      if (r.failed.length) note = 'Failed employers show roles from an earlier refresh. The next refresh tries them again.';
    } else {
      heading = 'Partial: the last refresh stopped before the end';
      rows.push(['Done', r.refreshed + ' of ' + r.total + ' employers']);
      rows.push(['Pending', (r.total - r.refreshed) + ' employers, with roles from ' + last]);
      rows.push(['Started', exactTime(r.started_at)]);
      if (r.failed.length) rows.push(['Failed', r.failed.join(', ')]);
      note = 'A scheduled or automatic run in the 12 hours after the start continues from where this run stopped. Refresh now starts a full refresh.';
    }
    if (t.scored != null) {
      rows.push(['Scores', t.scored + ' scored' + (t.unscored ? ', ' + t.unscored + ' waiting' : '') + (state.refreshScoring ? ' (scoring now)' : '')]);
    }
    // The roles in each career-ops state (lib/states.js TAILOR_STATES).
    if (t.tailor_states) {
      var parts = TAILOR_LABEL_ORDER.filter(function (s) { return t.tailor_states[s]; })
        .map(function (s) { return t.tailor_states[s] + ' ' + TAILOR_LABEL[s]; });
      if (parts.length) rows.push(['career-ops', parts.join(', ') + (state.refreshTailoring ? ' (running now)' : '')]);
    }
    return { heading: heading, rows: rows, note: note };
  }

  function renderRefreshCompleteness() {
    var r = state.meta.refresh;
    var summary = refreshSummary();
    var tip = document.getElementById('freshTip');
    tip.textContent = '';
    var h = document.createElement('h4');
    h.textContent = summary.heading;
    tip.appendChild(h);
    var dl = document.createElement('dl');
    summary.rows.forEach(function (row) {
      var dt = document.createElement('dt');
      dt.textContent = row[0];
      var dd = document.createElement('dd');
      dd.textContent = row[1];
      dl.appendChild(dt);
      dl.appendChild(dd);
    });
    tip.appendChild(dl);
    if (summary.note) {
      var note = document.createElement('p');
      note.textContent = summary.note;
      tip.appendChild(note);
    }
    var tag = document.getElementById('freshPartial');
    var p = state.refreshProgress;
    tag.textContent = !state.refreshRunning ? 'Partial'
      : (p && p.stage === 'scrape' ? 'Refreshing ' + p.done + ' of ' + p.total : 'Refreshing');
    tag.hidden = !state.refreshRunning && !(r && !r.complete);
  }

  // A tap opens or closes the panel (no hover on a phone); Escape and a
  // tap outside close it.
  (function () {
    var el = document.getElementById('freshStatus');
    // Keyboard focus opens the panel; a tap toggles it (focus stays on
    // the item after a tap, so focus alone cannot be the open state).
    el.addEventListener('focus', function () { el.classList.add('open'); });
    el.addEventListener('blur', function () { el.classList.remove('open'); });
    el.addEventListener('click', function (e) {
      if (e.target.closest('.fresh-tip')) return;
      if (el.classList.contains('open') && el.dataset.justFocused !== '1') { el.classList.remove('open'); el.blur(); }
      else el.classList.add('open');
      el.dataset.justFocused = '';
    });
    el.addEventListener('pointerdown', function () { el.dataset.justFocused = document.activeElement === el ? '' : '1'; });
    document.addEventListener('click', function (e) {
      if (!el.contains(e.target)) el.classList.remove('open');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { el.classList.remove('open'); el.blur(); }
    });
  })();

  function renderFreshbar() {
    document.getElementById('freshTime').textContent = state.meta.last_refresh ? relativeTime(state.meta.last_refresh) : 'unknown';
    document.getElementById('freshTimeExact').textContent = state.meta.last_refresh
      ? ' (' + exactTime(state.meta.last_refresh) + ')'
      : '';
    renderRefreshCompleteness();
    flashStat(document.getElementById('freshCount'), state.roles.length);
    var t = state.targeting;
    var scoringEl = document.getElementById('freshScoring');
    if (t && t.scored != null) {
      var text = '<strong>' + t.scored + '</strong>scored';
      var notes = [];
      if (t.unscored) notes.push(t.unscored + ' waiting for a score');
      if (t.exceptions_hidden) notes.push(t.exceptions_hidden + ' AVP or Senior Manager roles hidden (RM score below ' + t.exception_min_fit + ')');
      if (t.employer_floor_hidden) notes.push(t.employer_floor_hidden + ' Amazon roles hidden (RM score below ' + ((t.employer_min_fit || {}).amazon || '') + ')');
      if (notes.length) text += ', ' + notes.join(', ');
      scoringEl.innerHTML = text;
    } else {
      scoringEl.textContent = '';
    }
    document.getElementById('freshTargetDetail').textContent = t
      ? ' (' + t.target + ' target, ' + (t.exception_shown != null ? t.exception_shown : t.exception) + ' exception, from ' + t.scanned + ' open roles)'
      : '';

    // Count employers over every scraped role, not just the shortlist.
    var withResults = state.coverage.withRoles != null
      ? state.coverage.withRoles
      : uniqueSorted(state.roles.map(function (r) { return r.employer; })).length;
    var fetched = state.coverage.fetchedCount;
    var total = state.coverage.totalTracked;
    var noResults = Math.max(fetched - withResults, 0);

    flashStat(document.getElementById('freshEmployers'), fetched + ' of ' + total);

    var detail = withResults + ' with roles';
    if (noResults > 0) detail += ', ' + noResults + ' with none this time';
    detail += ', ' + state.coverage.manualCount + ' checked by hand';
    document.getElementById('freshEmployersDetail').textContent = ' (' + detail + ')';
  }

  document.getElementById('search').addEventListener('input', function (e) { state.query = e.target.value; followSearch(); render(); });
  document.getElementById('sort').addEventListener('change', function (e) { state.sort = e.target.value; render(); });
  document.getElementById('clearFilters').addEventListener('click', function () { resetFacets(); });
  document.getElementById('emptyClear').addEventListener('click', function () { resetFacets(); });

  // keepQuery: clear only the filters (the "show them" link of a word
  // search); the older roles show too when a match is an older role.
  function resetFacets(keepQuery) {
    var keep = keepQuery === true;
    var olderMatch = keep && state.roles.some(function (r) { return matchesTab(r) && textHit(r) && !inWindow(r); });
    state.scoreBands.clear(); state.coBands.clear(); state.grades.clear(); state.families.clear(); state.locations.clear(); state.employers.clear();
    state.posted = null;
    state.showOlder = olderMatch;
    if (!keep) { state.query = ''; document.getElementById('search').value = ''; }
    followSearch();
    Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (c) { c.setAttribute('aria-pressed', 'false'); });
    if (state.showOlder) buildOlderChip();
    render();
  }

  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
    tab.addEventListener('click', function () {
      tabBeforeSearch = null;
      selectTab(tab.getAttribute('data-tab'));
      render();
    });
  });

  // The filter panel is a disclosure on narrow screens; keep it open on wide ones.
  var filtersEl = document.getElementById('filters');
  var wide = window.matchMedia('(min-width: 961px)');
  function syncFilters() { if (wide.matches) filtersEl.open = true; else filtersEl.open = false; }
  syncFilters();
  if (wide.addEventListener) wide.addEventListener('change', syncFilters);

  // --- data: fetched from this server's own API, no external dependency ---
  function loadRoles() {
    fetch('/api/roles').then(function (r) {
      if (!r.ok) return r.json().then(function (body) { throw new Error(body.error || 'The board could not load the roles.'); });
      return r.json();
    }).then(function (payload) {
      state.roles = payload.roles || [];
      state.hiddenRoles = payload.hidden_roles || [];
      state.meta = payload.meta || {};
      state.coverage = payload.coverage || state.coverage;
      state.targeting = payload.targeting || null;
      document.getElementById('syncStatus').textContent = 'Served from this computer by server.js.';
      document.querySelector('.fresh-dot').classList.add('live');
      initFacets();
      renderFreshbar();
      render();
      loadCareerOpsSummary();
    }).catch(function (err) {
      document.getElementById('syncStatus').textContent = err.message || 'No roles yet. Click Refresh now to collect them.';
    });
  }

  // --- on-demand refresh, polling the same server ---
  var refreshBtn = document.getElementById('refreshBtn');
  var refreshStatusEl = document.getElementById('refreshStatus');
  var pollTimer = null;
  var wasRunning = false;
  var wasScoring = false;
  var wasTailoringDone = null;
  var lastLiveReload = Date.now();  // loadRoles() runs at page load
  var reloadedAt = null;            // progress key of the last live reload

  // Claude Code login (lib/claude-login.js): scoring and career-ops stop
  // when it expires, so warn before the time limit and after a failure.
  var loginWarningEl = document.getElementById('claudeLoginWarning');
  var loginTextEl = document.getElementById('claudeLoginText');
  var loginCheckBtn = document.getElementById('claudeLoginCheck');
  function renderLoginWarning(login, s) {
    var text = '';
    var run = ' Run <code>claude auth login</code> in Terminal';
    if (login && login.state === 'expired') {
      text = 'The Claude Code login has expired. Scoring and career-ops stop until you sign in again.' + run + ', then click Check again.';
    } else if (login && login.state === 'expiring') {
      var left = login.daysLeft < 1 ? 'in less than 1 day' : 'in ' + login.daysLeft + (login.daysLeft === 1 ? ' day' : ' days');
      text = 'The Claude Code login expires ' + left + ' (' + new Date(login.expiresAt).toLocaleString() + ').' + run + ' before then.';
    } else if (s && !s.scoring && s.scoringError) {
      text = 'The last scoring failed: ' + escapeHtml(s.scoringError) + '.';
    }
    loginTextEl.innerHTML = text;
    loginWarningEl.hidden = !text;
  }
  loginCheckBtn.addEventListener('click', function () {
    loginCheckBtn.disabled = true;
    fetch('/api/claude-login/check', { method: 'POST' }).then(function (r) { return r.json(); })
      .then(function (login) { renderLoginWarning(login, null); })
      .catch(function () {})
      .then(function () { loginCheckBtn.disabled = false; });
  });

  function pollRefreshStatus() {
    fetch('/api/refresh/status').then(function (r) { return r.json(); }).then(function (s) {
      renderLoginWarning(s.claudeLogin, s);
      state.refreshRunning = Boolean(s.running);
      state.refreshScoring = Boolean(s.scoring);
      state.refreshTailoring = Boolean(s.tailoring);
      state.refreshProgress = s.running ? (s.progress || null) : null;
      renderRefreshCompleteness();
      if (s.running) {
        wasRunning = true;
        refreshBtn.disabled = true;
        refreshBtn.textContent = 'Refreshing…';
        refreshStatusEl.textContent = progressText(s.progress) + '. The refresh started ' + relativeTime(s.lastStartedAt) + '.';
        // Each finished employer is already on the board: reload the roles
        // when the employer count (or the stage) moved since the last
        // reload, at most once a minute.
        var p = s.progress;
        var key = p ? p.stage + ':' + (p.stage === 'scrape' ? p.done : '') : null;
        if (key && reloadedAt === null) reloadedAt = key;
        if (key && key !== reloadedAt && Date.now() - lastLiveReload > 60000) {
          lastLiveReload = Date.now();
          reloadedAt = key;
          loadRoles();
        }
        if (!pollTimer) pollTimer = setInterval(pollRefreshStatus, 15000);
      } else {
        refreshBtn.disabled = false;
        refreshBtn.textContent = 'Refresh now';
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (wasRunning) { wasRunning = false; loadRoles(); }
        // autoscore.js runs after a successful refresh; keep polling until
        // it ends, then load the new scores.
        if (s.scoring) {
          wasScoring = true;
          var sp = s.scoringProgress;
          refreshStatusEl.textContent = sp && sp.total
            ? 'Scoring the new roles with Claude Code: ' + sp.done + ' of ' + sp.total + ' done, ' + sp.scored + ' scored, '
              + sp.rejected + ' rejected, ' + Math.max(0, sp.total - sp.done) + ' left' + (sp.model ? ' (' + sp.model + ').' : '.')
            : 'Scoring the new roles with Claude Code…';
          if (!pollTimer) pollTimer = setInterval(pollRefreshStatus, 15000);
          return;
        }
        if (wasScoring) { wasScoring = false; loadRoles(); }
        // tailor.js runs after the scoring: one role takes about 3 minutes,
        // so reload the roles after each finished role.
        if (s.tailoring) {
          var tp = s.tailoringProgress;
          refreshStatusEl.textContent = tp && tp.total
            ? 'Making tailored resumes with career-ops: ' + tp.done + ' of ' + tp.total + ' roles done, ' + tp.ready + ' Word resumes made'
              + (tp.failed ? ', ' + tp.failed + ' failed' : '') + '.'
            : 'Making tailored resumes with career-ops…';
          if (tp && tp.done !== wasTailoringDone) { wasTailoringDone = tp.done; loadRoles(); }
          if (!pollTimer) pollTimer = setInterval(pollRefreshStatus, 15000);
          return;
        }
        if (wasTailoringDone !== null) { wasTailoringDone = null; loadRoles(); }
        if (s.paused) {
          refreshStatusEl.textContent = 'Refresh paused: ' + s.paused + '.';
          return;
        }
        refreshStatusEl.textContent = s.lastFinishedAt
          ? 'Last refresh finished ' + relativeTime(s.lastFinishedAt) + (s.lastExitCode ? ' with exit code ' + s.lastExitCode + '.' : '.')
          : '';
      }
    }).catch(function () {});
  }

  refreshBtn.addEventListener('click', function () {
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Starting…';
    fetch('/api/refresh', { method: 'POST' }).then(function (r) {
      // 202: started; 409: a refresh already runs. Other answers (for
      // example 403 from the Host or Origin check) show their reason.
      if (r.ok || r.status === 409) { pollRefreshStatus(); return; }
      return r.json().catch(function () { return {}; }).then(function (body) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = 'Refresh now';
        refreshStatusEl.textContent = 'The refresh did not start: ' + String(body.error || 'error ' + r.status).replace(/\.$/, '') + '.';
      });
    }).catch(function () {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Refresh now';
      refreshStatusEl.textContent = 'The refresh did not start: the server did not answer.';
    });
  });

  // --- refresh schedule: daily at a time, or on demand only ---
  var scheduleMode = document.getElementById('scheduleMode');
  var scheduleTime = document.getElementById('scheduleTime');
  var scheduleNote = document.getElementById('scheduleNote');

  function showSchedule(s) {
    scheduleMode.value = s.mode;
    scheduleTime.value = s.time;
    scheduleTime.hidden = s.mode !== 'daily';
    scheduleNote.textContent = s.mode === 'daily' ? '(' + s.timezone + ')' : '';
  }

  var saveSeq = 0;
  function saveSchedule() {
    var seq = ++saveSeq;
    scheduleTime.hidden = scheduleMode.value !== 'daily';
    scheduleNote.textContent = 'Saving…';
    fetch('/api/schedule', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: scheduleMode.value, time: scheduleTime.value || '06:00' }),
    }).then(function (r) {
      return r.json().then(function (body) { if (!r.ok) throw new Error(body.error || 'The schedule was not saved.'); return body; });
    }).then(function (s) {
      if (seq !== saveSeq) return; // a newer change is on its way
      showSchedule(s);
      scheduleNote.textContent = 'Saved';
      // Only the note changes back; never redraw an older setting.
      setTimeout(function () { if (seq === saveSeq) showSchedule(s); }, 1500);
    }).catch(function (err) { if (seq === saveSeq) scheduleNote.textContent = err.message; });
  }

  fetch('/api/schedule').then(function (r) { return r.json(); }).then(showSchedule).catch(function () {
    scheduleNote.textContent = 'Schedule not available';
  });
  scheduleMode.addEventListener('change', saveSchedule);
  scheduleTime.addEventListener('change', saveSchedule);

  // --- "Add a job": a link, the job text, or both (POST /api/manual-jobs) ---
  var addJobDialog = document.getElementById('addJobDialog');
  var addJobForm = document.getElementById('addJobForm');
  var addJobError = document.getElementById('addJobError');
  var addJobSubmit = document.getElementById('addJobSubmit');
  function addJobField(name) { return addJobForm.elements[name]; }
  function showAddJobError(text) {
    addJobError.textContent = text || '';
    addJobError.hidden = !text;
  }
  document.getElementById('addJobBtn').addEventListener('click', function () {
    showAddJobError('');
    addJobDialog.showModal();
    addJobField('url').focus();
  });
  document.getElementById('addJobCancel').addEventListener('click', function () { addJobDialog.close(); });
  addJobForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var body = {};
    ['url', 'text', 'company', 'title', 'location'].forEach(function (k) { body[k] = addJobField(k).value.trim(); });
    if (!body.url && !body.text) { showAddJobError('Paste a link to the job or the job description.'); return; }
    showAddJobError('');
    addJobSubmit.disabled = true;
    addJobSubmit.textContent = body.url && !body.text ? 'Reading the link…' : 'Adding…';
    fetch('/api/manual-jobs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (res) {
        if (r.status === 422) {
          // Keep what the link gave, so the owner adds only what is missing.
          var found = res.found || {};
          ['company', 'title', 'location'].forEach(function (k) { if (!addJobField(k).value && found[k]) addJobField(k).value = found[k]; });
          showAddJobError(res.error + '.');
          (res.needText ? addJobField('text') : addJobField(res.needFields && res.needFields[0] === 'job title' ? 'title' : 'company')).focus();
          return;
        }
        if (!r.ok) throw new Error(res.error || 'error ' + r.status);
        addJobForm.reset();
        addJobDialog.close();
        refreshStatusEl.textContent = (res.created ? 'Job added (role ' + res.roleId + '). ' : 'The board already has this job (role ' + res.roleId + '). ') + (res.next ? res.next + '.' : '');
        loadRoles();
        // The status line then shows the scoring; else keep the message.
        if (res.started) pollRefreshStatus();
      });
    }).catch(function (err) {
      showAddJobError('The job was not added: ' + err.message.replace(/\.$/, '') + '.');
    }).then(function () {
      addJobSubmit.disabled = false;
      addJobSubmit.textContent = 'Add the job';
    });
  });

  pollRefreshStatus();
  loadRoles();
  loadServerMarks();
})();
