/* IELTS with Tahmid - saves test results and activity to the teacher's Google Sheet.
   The only line that ever needs changing is the web app address below. */
(function () {
  "use strict";

  var WEB_APP_URL = "https://script.google.com/macros/s/AKfycbw3gbikKKbGQrz_mUWd6yOcC6g1j0_lE5nton3A3JfGMzk7CwGxZEvGjbX8k0bW-JNq/exec";

  if (!/^https?:\/\//.test(WEB_APP_URL) || window.__studentTracker) return;
  window.__studentTracker = true;

  var USER_KEY = "iwtStudent";
  var GUEST_KEY = "iwtGuest";
  var ITEM_PREFIX = "iwtItem_";
  var TRY_PREFIX = "iwtTry_";
  var SEND_EVERY_MS = 30000;

  var RESULT_BOXES = ["resultsBody", "resbody", "resultTableBody", "result-details", "results-details"];

  var student = null;
  var test = null;
  var startedAt = Date.now();
  var leftCount = 0;
  var leftAt = 0;
  var hasAnswered = false;
  var hasPlayed = false;
  var lastAnswers = "";
  var currentPart = null;
  var sending = false;
  var retryDelay = 3000;
  var waitingForResult = false;
  var chip = null;

  /* ---------- small helpers ---------- */

  function el(id) { return document.getElementById(id); }

  function textOf(node) { return node ? node.textContent.replace(/\s+/g, " ").trim() : ""; }

  function newId() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10); }

  function load(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
  }

  function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }

  /* ---------- which test is this? ---------- */

  function describeTest() {
    var file = decodeURIComponent(location.pathname.split("/").pop() || "").replace(/\.html$/i, "");
    var match = file.match(/^test-(\d+)$/i);
    if (match) {
      return { skill: "Listening", name: "Listening Section " + Math.ceil(Number(match[1]) / 20) + " - Test " + match[1] };
    }
    var skill = /listening/i.test(file) ? "Listening" : /reading/i.test(file) ? "Reading" : "Vocabulary";
    return { skill: skill, name: file.replace(/_/g, " ") };
  }

  /* ---------- reading the result that the page shows ---------- */

  function readRows() {
    var rows = [];
    RESULT_BOXES.forEach(function (id) {
      var box = el(id);
      if (!box || rows.length) return;

      box.querySelectorAll("tr").forEach(function (tr) {
        var td = tr.querySelectorAll("td");
        if (td.length >= 4) rows.push([textOf(td[0]), textOf(td[1]), textOf(td[2]), textOf(td[3])]);
      });

      box.querySelectorAll(".result-row").forEach(function (row) {
        var cells = row.children;
        if (cells.length >= 4) rows.push([textOf(cells[0]), textOf(cells[1]), textOf(cells[2]), textOf(cells[3])]);
      });
    });

    return rows.map(function (r) {
      var blank = /^(no answer|not answered|—|-|)$/i.test(r[1]);
      var part = r[3].match(/^(\d+)\s*\/\s*(\d+)/);
      var verdict;
      if (part) verdict = part[1] === part[2] ? "Correct" : part[1] + " of " + part[2] + " correct";
      else if (/incorrect|wrong|skipped|unanswered/i.test(r[3])) verdict = "Wrong";
      else verdict = "Correct";
      if (blank && verdict !== "Correct") verdict = "No answer";
      return { q: r[0], a: blank ? "" : r[1], c: r[2], r: verdict };
    });
  }

  function readScore(rows) {
    var ids = ["scoreBox", "score", "score-summary", "scoreLabel"];
    for (var i = 0; i < ids.length; i++) {
      var match = textOf(el(ids[i])).match(/(\d+)\s*(?:out of|\/)\s*(\d+)/i);
      if (match) {
        var band = textOf(el(ids[i])).match(/band\s*([\d.]+)/i);
        return { score: Number(match[1]), total: Number(match[2]), band: band ? band[1] : "" };
      }
    }
    var plain = textOf(el("results-score")).match(/^\d+/);
    if (plain) {
      var bandMatch = textOf(el("results-band")).match(/[\d.]+/);
      return { score: Number(plain[0]), total: rows.length, band: bandMatch ? bandMatch[0] : "" };
    }
    return null;
  }

  function countAnswered() {
    var seen = {};
    document.querySelectorAll("input, select, textarea").forEach(function (input) {
      var key = input.type === "radio" || input.type === "checkbox" ? input.name : input.id;
      if (!/^q[\d-]+$/i.test(key || "")) return;
      if (input.type === "radio" || input.type === "checkbox" ? input.checked : input.value.trim()) seen[key] = true;
    });
    document.querySelectorAll(".drop-zone .drag-item, .summary-drop-zone .drag-item").forEach(function (item, i) {
      seen["drop" + i] = true;
    });
    return Object.keys(seen).length;
  }

  function checkForResult() {
    var rows = readRows();
    if (!rows.length) return;
    var score = readScore(rows);
    if (!score) return;

    var answers = JSON.stringify(rows);
    if (answers === lastAnswers) return;
    lastAnswers = answers;

    var tryKey = TRY_PREFIX + student.name.toLowerCase() + "_" + test.name;
    var tryNumber = (load(tryKey) || 0) + 1;
    store(tryKey, tryNumber);

    waitingForResult = true;
    queue({
      kind: "result", tryNo: tryNumber, score: score.score, total: score.total, band: score.band,
      start: startedAt, left: leftCount, answers: rows
    });
    activity("Submitted", score.score + " out of " + score.total);
    startedAt = Date.now();
    leftCount = 0;
    send();
  }

  /* ---------- the waiting list: kept on the device until Google confirms ---------- */

  function queue(item) {
    item.id = newId();
    item.t = Date.now();
    item.name = student.name;
    item.test = test.name;
    item.skill = test.skill;
    store(ITEM_PREFIX + item.id, item);
  }

  function activity(what, detail) {
    if (student) queue({ kind: "activity", what: what, detail: detail || "" });
  }

  function waitingItems() {
    var items = [];
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (key && key.indexOf(ITEM_PREFIX) === 0) {
        var item = load(key);
        if (item) items.push(item);
      }
    }
    // Results go first, so that a score is never stuck behind activity notes.
    items.sort(function (a, b) {
      return (a.kind === "result" ? 0 : 1) - (b.kind === "result" ? 0 : 1) || a.t - b.t;
    });
    return items.slice(0, 40);
  }

  function post(body, leaving) {
    return fetch(WEB_APP_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
      credentials: "omit",
      keepalive: Boolean(leaving)
    }).then(function (response) { return response.json(); });
  }

  function send(leaving) {
    if (!student || (sending && !leaving)) return;
    var items = waitingItems();
    if (!items.length) return;

    sending = true;
    if (waitingForResult) showChip("Saving your result…", "wait");

    post({ code: student.code, now: Date.now(), items: items }, leaving).then(function (reply) {
      sending = false;
      if (reply.ok) {
        items.forEach(function (item) { localStorage.removeItem(ITEM_PREFIX + item.id); });
        retryDelay = 3000;
        if (waitingForResult) {
          waitingForResult = false;
          showChip("✓ Result saved for your teacher", "good");
          setTimeout(showName, 8000);
        }
        if (waitingItems().length) send();
      } else if (reply.error === "bad_code") {
        askWho("The class code is not correct. Please ask your teacher.");
      } else {
        tryLater();
      }
    }).catch(function () {
      sending = false;
      tryLater();
    });
  }

  function tryLater() {
    if (waitingForResult) showChip("Not saved yet. Keep this page open, trying again…", "bad");
    setTimeout(send, retryDelay + Math.random() * 3000);
    retryDelay = Math.min(retryDelay * 2, 60000);
  }

  /* ---------- what the student sees ---------- */

  function addStyles() {
    var style = document.createElement("style");
    style.textContent =
      "#iwt-chip{position:fixed;left:10px;bottom:84px;z-index:99998;font:600 12px/1.4 system-ui,sans-serif;padding:6px 12px;border-radius:16px;border:0;background:#1f2937;color:#fff;opacity:.85;cursor:pointer;max-width:75vw;text-align:left}" +
      "#iwt-chip.good{background:#15803d;opacity:1;font-size:14px}#iwt-chip.bad{background:#b91c1c;opacity:1;font-size:14px}#iwt-chip.wait{background:#a16207;opacity:1;font-size:14px}" +
      "#iwt-ask{position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.94);display:flex;align-items:center;justify-content:center;padding:16px;font:16px/1.5 system-ui,sans-serif}" +
      "#iwt-ask form{background:#fff;color:#111827;border-radius:14px;padding:24px;width:100%;max-width:380px;box-sizing:border-box}" +
      "#iwt-ask h2{margin:0 0 6px;font-size:21px;color:#111827}#iwt-ask p{margin:0 0 14px;font-size:14px;color:#4b5563}" +
      "#iwt-ask label{display:block;font-weight:600;font-size:14px;margin-bottom:12px;color:#111827}" +
      "#iwt-ask input{display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:11px;font-size:16px;border:1px solid #9ca3af;border-radius:8px;background:#fff;color:#111827}" +
      "#iwt-ask .iwt-go{width:100%;padding:12px;border:0;border-radius:8px;background:#1d4ed8;color:#fff;font-size:16px;font-weight:700;cursor:pointer}" +
      "#iwt-ask .iwt-go:disabled{opacity:.6}#iwt-ask .iwt-guest{display:block;margin:14px auto 0;border:0;background:none;color:#4b5563;text-decoration:underline;font-size:13px;cursor:pointer}" +
      "#iwt-ask .iwt-error{color:#b91c1c;font-weight:600;min-height:0}";
    document.head.appendChild(style);
  }

  function showChip(message, look) {
    if (!chip) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.id = "iwt-chip";
      chip.addEventListener("click", function () { if (!waitingForResult) askWho(""); });
      document.body.appendChild(chip);
    }
    chip.textContent = message;
    chip.className = look || "";
  }

  function showName() { if (student && !waitingForResult) showChip(student.name + " · Not you?"); }

  function askWho(problem) {
    if (el("iwt-ask")) return;
    var box = document.createElement("div");
    box.id = "iwt-ask";
    box.innerHTML =
      '<form><h2>Before you start</h2>' +
      '<p>Your answers, score and activity on this test will be saved for your teacher.</p>' +
      '<p class="iwt-error" role="alert"></p>' +
      '<label>Your full name<input name="who" maxlength="60" autocomplete="name" required></label>' +
      '<label>Class code<input name="code" maxlength="30" autocomplete="off" required></label>' +
      '<button class="iwt-go" type="submit">Continue</button>' +
      '<button class="iwt-guest" type="button">I am not in this class. Practise without saving.</button></form>';
    document.body.appendChild(box);

    var form = box.querySelector("form");
    var error = box.querySelector(".iwt-error");
    var button = box.querySelector(".iwt-go");
    error.textContent = problem || "";
    if (student) form.elements.who.value = student.name;

    // Typing here must not trigger the test page's own keyboard shortcuts.
    ["keydown", "keyup", "keypress", "input", "change", "click"].forEach(function (type) {
      box.addEventListener(type, function (event) { event.stopPropagation(); });
    });

    box.querySelector(".iwt-guest").addEventListener("click", function () {
      localStorage.removeItem(USER_KEY);
      try { sessionStorage.setItem(GUEST_KEY, "1"); } catch (e) { /* private mode */ }
      student = null;
      waitingForResult = false;
      if (chip) { chip.remove(); chip = null; }
      box.remove();
    });

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var name = form.elements.who.value.replace(/\s+/g, " ").trim();
      var code = form.elements.code.value.trim();
      if (!name || !code) return;
      button.disabled = true;
      button.textContent = "Checking…";
      error.textContent = "";

      var finish = function () {
        var changed = !student || student.name !== name;
        store(USER_KEY, { name: name, code: code });
        // A new student gets a fresh page, so the test timer starts from the full time.
        if (changed && !waitingForResult) { location.reload(); return; }
        student = { name: name, code: code };
        box.remove();
        showName();
        send();
      };

      post({ code: code, now: Date.now(), items: [] }).then(function (reply) {
        if (reply.ok || reply.error !== "bad_code") { finish(); return; }
        button.disabled = false;
        button.textContent = "Continue";
        error.textContent = "The class code is not correct. Please check it with your teacher.";
      }).catch(finish); // Google cannot be reached: never stop a student from taking the test.
    });
  }

  /* ---------- watching what happens ---------- */

  function watch() {
    activity("Opened the test");

    var timer = null;
    var observer = new MutationObserver(function () {
      clearTimeout(timer);
      timer = setTimeout(function () { if (student) checkForResult(); }, 500);
    });
    RESULT_BOXES.forEach(function (id) {
      if (el(id)) observer.observe(el(id), { childList: true, subtree: true });
    });

    ["input", "change"].forEach(function (type) {
      document.addEventListener(type, function (event) {
        if (hasAnswered || !event.isTrusted || !event.target.matches("input:not([type=range]), select, textarea")) return;
        hasAnswered = true;
        activity("Started answering");
      }, true);
    });

    document.addEventListener("play", function () {
      if (hasPlayed) return;
      hasPlayed = true;
      activity("Started the audio");
    }, true);

    if (typeof window.switchToPart === "function") {
      var original = window.switchToPart;
      window.switchToPart = function (part) {
        if (part !== currentPart) { currentPart = part; activity("Went to part " + part); }
        return original.apply(this, arguments);
      };
    }

    document.addEventListener("visibilitychange", function () {
      if (!student) return;
      if (document.visibilityState === "hidden") {
        leftAt = Date.now();
        leftCount++;
        activity("Left the page", "Questions answered so far: " + countAnswered());
        send(true);
      } else if (leftAt) {
        var seconds = Math.round((Date.now() - leftAt) / 1000);
        activity("Came back", "Away for " + (seconds < 90 ? seconds + " seconds" : Math.round(seconds / 60) + " minutes"));
        leftAt = 0;
      }
    });

    window.addEventListener("online", function () { send(); });
    setInterval(function () { send(); }, SEND_EVERY_MS);
    setTimeout(function () { send(); }, 2000);
  }

  function begin() {
    if (!RESULT_BOXES.some(el)) return;
    test = describeTest();
    addStyles();
    student = load(USER_KEY);
    if (student && student.name) {
      showName();
      watch();
      return;
    }
    student = null;
    var guest = null;
    try { guest = sessionStorage.getItem(GUEST_KEY); } catch (e) { /* private mode */ }
    if (!guest) askWho("");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", begin);
  else begin();
})();
