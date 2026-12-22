/* /try: home cards, the driver list, and the screen a card opens into. Real data only. */
(function () {
  "use strict";
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function img(name, cls) { var i = el("img", cls); i.src = "/ds/img/" + name + ".webp"; i.alt = ""; return i; }

  var ART = { airport: "plane", mall: "mall", nature: "nature", landmark: "tower" };
  var calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  var mode = "ride", dialCode = null, famousRun = 0, driveRun = 0, sheetRun = 0, sheetFrom = null;
  var points = { from: null, to: null };

  function say(text) { var m = $("msg"); m.textContent = text || ""; m.hidden = !text; }
  function get(url) {
    return fetch(url, { headers: { Accept: "application/json" } }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.message || d.error || "This check failed. Nothing is shown rather than a guess.");
        return d;
      });
    });
  }
  function q(o) { return Object.keys(o).map(function (k) { return k + "=" + encodeURIComponent(o[k]); }).join("&"); }
  function money(n, currency) {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: currency }).format(n); }
    catch (e) { return currency + " " + n.toFixed(2); }
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function now() { return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  function kmBetween(a, b) {
    var r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 12742 * Math.asin(Math.sqrt(h));
  }
  /* The number runs up to the value the server sent, and always ends exactly on it. */
  function countUp(node, value, format) {
    node.setAttribute("aria-label", format(value));
    if (calm.matches || !value) { node.textContent = format(value); return; }
    var start = null;
    requestAnimationFrame(function step(t) {
      if (start === null) start = t;
      var k = Math.min(1, (t - start) / 700);
      node.textContent = format(k === 1 ? value : value * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(step);
    });
  }

  /* ---------- the screen a card opens into ---------- */
  function insetOf(node) {
    var r = node.getBoundingClientRect();
    var top = Math.max(0, r.top), left = Math.max(0, r.left);
    return "inset(" + top + "px " + Math.max(0, innerWidth - r.right) + "px " + Math.max(0, innerHeight - r.bottom) + "px " + left + "px round 24px)";
  }
  var FULL = "inset(0px 0px 0px 0px round 0px)";
  var moving = { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
  function openSheet(source, title) {
    var sheet = $("sheet"), wasOpen = !sheet.hidden;
    $("sheetTitle").textContent = title;
    $("sheetBody").textContent = "";
    sheetFrom = source && source.isConnected ? source : null;
    var from = sheetFrom && !calm.matches ? insetOf(sheetFrom) : null;
    sheet.hidden = false; sheet.scrollTop = 0;
    document.body.classList.add("tp-locked");
    if (!wasOpen) history.pushState({ sheet: true }, "");
    if (from && sheet.animate) sheet.animate([{ clipPath: from, opacity: .5 }, { clipPath: FULL, opacity: 1 }], moving);
    sheet.focus({ preventScroll: true });
    return ++sheetRun;
  }
  function hideSheet() {
    var sheet = $("sheet");
    if (sheet.hidden) return;
    var closing = ++sheetRun;
    function done() { if (closing !== sheetRun) return; sheet.hidden = true; $("sheetBody").textContent = ""; document.body.classList.remove("tp-locked"); }
    var to = sheetFrom && sheetFrom.isConnected && sheetFrom.offsetParent && !calm.matches ? insetOf(sheetFrom) : null;
    if (!sheet.animate || calm.matches) return done();
    var a = sheet.animate(to ? [{ clipPath: FULL, opacity: 1 }, { clipPath: to, opacity: 0 }] : [{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: moving.easing });
    a.onfinish = done;
  }
  window.addEventListener("popstate", hideSheet);
  $("back").onclick = function () { history.back(); };
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !$("sheet").hidden) history.back(); });

  /* ---------- choosing the two places: the person picks, nothing is assumed ---------- */
  function openPickup(open) {
    $("fromBox").hidden = !open;
    $("fromPill").setAttribute("aria-expanded", String(open));
  }
  function setPoint(which, p) {
    points[which] = p;
    $(which).value = p ? p.address : "";
    $(which + "Opts").hidden = true;
    if (which === "from") {
      $("fromText").textContent = p ? "From " + p.address : "Set your pickup";
      if (p) openPickup(false);
      showFamous();
    }
  }
  function choose(which, after) {
    var text = $(which).value.trim();
    if (points[which] && points[which].address === text) return Promise.resolve(true);
    points[which] = null;
    if (text.length < 2) {
      if (which === "from") openPickup(true);
      say(which === "from" ? "Add a pickup, or use where you are." : "Add where you are going.");
      $(which).focus();
      return Promise.resolve(false);
    }
    var near = which === "to" && points.from ? "&" + q({ lat: points.from.lat, lng: points.from.lng }) : "";
    return get("/api/moment/geocode?q=" + encodeURIComponent(text) + near).then(function (d) {
      var list = $(which + "Opts"); list.textContent = "";
      if (!d.places || !d.places.length) { say("No place found for \u201c" + text + "\u201d. Try a building or street name."); return false; }
      d.places.forEach(function (p) {
        var li = el("li"), b = el("button", null, p.address); b.type = "button";
        b.onclick = function () { say(""); after(p, b); };
        li.appendChild(b); list.appendChild(li);
      });
      if (which === "from") openPickup(true);
      list.hidden = false;
      say(which === "from" ? "Which pickup did you mean?" : "Which place did you mean?");
      list.querySelector("button").focus();
      return false;
    });
  }
  function pickedFrom(p) {
    setPoint("from", p);
    if (mode === "drive") showRiders(); else if ($("to").value.trim().length > 1) submit(); else $("to").focus();
  }
  function findFrom() {
    say("");
    return choose("from", pickedFrom).then(function (ok) { if (ok) pickedFrom(points.from); }).catch(function (e) { say(e.message); });
  }
  function submit() {
    say(""); $("go").disabled = true;
    choose("from", pickedFrom)
      .then(function (ok) {
        return ok && choose("to", function (p, button) { setPoint("to", p); openTrip(button.closest("form")); });
      })
      .then(function (ok) { if (ok) openTrip($("go")); })
      .catch(function (e) { say(e.message); })
      .then(function () { $("go").disabled = false; });
  }
  function locateMe(auto) {
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) return reject(new Error("This browser cannot share a location. Type your pickup instead."));
      $("fromText").textContent = "Finding where you are";
      navigator.geolocation.getCurrentPosition(function (pos) {
        var lat = pos.coords.latitude, lng = pos.coords.longitude;
        /* An automatic lookup never replaces something the person has typed. */
        if (auto && $("from").value.trim()) return resolve();
        get("/api/moment/reverse-geocode?" + q({ lat: lat, lng: lng }))
          .then(function (d) { return d.address; }).catch(function () { return "My location"; })
          .then(function (address) { setPoint("from", { lat: lat, lng: lng, address: address }); resolve(); });
      }, function () {
        $("fromText").textContent = "Set your pickup"; openPickup(true);
        reject(new Error("Location was not shared. Type your pickup instead."));
      }, { timeout: 8000, maximumAge: 60000 });
    });
  }

  /* ---------- famous places in the pickup's country: two cards, then rows ---------- */
  function showFamous() {
    var mine = ++famousRun, from = points.from;
    $("famous").hidden = true;
    if (!from) return;
    get("/api/demo/famous?" + q({ fromLat: from.lat, fromLng: from.lng })).then(function (d) {
      if (mine !== famousRun) return;
      dialCode = d.dialCode;
      var top = $("famousTop"), list = $("famousList"); top.textContent = ""; list.textContent = "";
      d.places.forEach(function (p, i) {
        var away = Math.max(1, Math.round(kmBetween(from, p))) + " km away, straight line";
        var b = el("button", i < 2 ? "tp-tile" : "tp-row"); b.type = "button";
        if (i < 2) {
          b.appendChild(el("span", "tp-arrow", "\u2197"));
          b.appendChild(el("b", null, p.name)); b.appendChild(el("small", "tp-tile__note", away));
          b.appendChild(img(ART[p.kind] || "car"));
          top.appendChild(b);
        } else {
          var words = el("span"); words.appendChild(el("b", null, p.name)); words.appendChild(el("small", null, away));
          b.appendChild(img(ART[p.kind] || "car")); b.appendChild(words); b.appendChild(el("em", null, "\u2197"));
          var li = el("li"); li.style.animationDelay = (i * 50) + "ms"; li.appendChild(b); list.appendChild(li);
        }
        b.onclick = function () { say(""); setPoint("to", { lat: p.lat, lng: p.lng, address: p.address, name: p.name, kind: p.kind }); openTrip(b); };
      });
      $("famousTitle").textContent = "Famous places in " + d.country;
      $("famous").hidden = mode !== "ride" || !d.places.length;
    }).catch(function () { /* typing still works */ });
  }

  /* ---------- the trip screen ---------- */
  function rows(box, list) {
    var ul = el("ul", "tp-rows");
    list.forEach(function (r) { var li = el("li"); li.appendChild(el("span", null, r[0])); if (r[1] != null) li.appendChild(el("b", null, r[1])); ul.appendChild(li); });
    box.appendChild(ul);
    return ul;
  }
  function tag(box, text, kind) { var p = el("p"); p.appendChild(el("span", "tp-tag" + (kind ? " tp-tag--" + kind : ""), text)); box.appendChild(p); }
  function steps(box) {
    var ol = el("ol", "tp-steps");
    ["Price", "Number", "Pay", "Booked"].forEach(function (name) { ol.appendChild(el("li", null, name)); });
    box.appendChild(ol);
    return function (done) {
      ol.querySelectorAll("li").forEach(function (li, i) { if (i < done) li.setAttribute("data-on", ""); else li.removeAttribute("data-on"); });
    };
  }
  function supplyTile(title, art) {
    var t = el("div", "tp-tile"); t.appendChild(el("b", null, title));
    var big = el("span", "tp-big", "\u2026"), note = el("small", "tp-tile__note", "Checking");
    t.appendChild(big); t.appendChild(note); t.appendChild(img(art));
    return { node: t, set: function (n, text) { countUp(big, n, function (v) { return String(Math.round(v)); }); note.textContent = text; }, fail: function (text) { big.textContent = "\u2013"; note.textContent = text; } };
  }
  function priceChart(box, parts, currency) {
    if (!parts.length) return;
    box.appendChild(el("h3", "tp-section", "What makes up this price"));
    var chart = el("div", "tp-chart"), readout = el("p", "tp-figure"), name = el("p", "tp-small"), bars = el("div", "tp-chart__bars");
    var max = Math.max.apply(null, parts.map(function (p) { return p.amount; })) || 1;
    var notes = { Base: "Base fare", Distance: "Distance, straight line", Time: "Time, estimated" };
    function pick(i) {
      bars.querySelectorAll("button").forEach(function (b, j) { b.setAttribute("aria-pressed", String(i === j)); });
      name.textContent = notes[parts[i].label] || parts[i].label;
      countUp(readout, parts[i].amount, function (v) { return money(v, currency); });
    }
    parts.forEach(function (p, i) {
      var b = el("button"); b.type = "button";
      var bar = el("i"); bar.style.height = Math.round(96 * p.amount / max) + "px";
      b.appendChild(bar); b.appendChild(el("span", null, p.label));
      b.onclick = function () { pick(i); };
      bars.appendChild(b);
    });
    chart.appendChild(name); chart.appendChild(readout); chart.appendChild(bars); box.appendChild(chart);
    var biggest = 0; parts.forEach(function (p, i) { if (p.amount > parts[biggest].amount) biggest = i; });
    pick(biggest);
  }
  function facts(box) {
    var d = el("details", "tp-fold"); d.appendChild(el("summary", null, "What is true, and what is not yet"));
    function list(cls, items) {
      var ul = el("ul", cls);
      items.forEach(function (item) {
        var li = el("li", null, item[0]);
        if (item[1]) { var a = el("a", "tp-link", item[2]); a.href = item[1]; li.appendChild(document.createTextNode(" ")); li.appendChild(a); }
        ul.appendChild(li);
      });
      d.appendChild(ul);
    }
    list("tp-facts", [
      ["You see the price before you confirm a booking."],
      ["This page names each price add-on or discount."],
      ["The driver receives 90% of the fare. The split is set by the server."],
      ["Completed rides go into a signed public record.", "/ledger", "Open the record"]
    ]);
    list("tp-facts tp-facts--not", [
      ["Driver accounts are approved automatically at sign-up. A person does not check their documents."],
      ["The distance and time in the fare are estimates from a straight line, not the road route or the real driving time."]
    ]);
    box.appendChild(d);
  }

  /* A booked ride stays on the home screen after the trip screen is closed. */
  function showBooked(token) {
    var box = $("booked"); box.textContent = ""; box.hidden = !token;
    if (!token) return;
    var a = el("a", "tp-btn tp-btn--primary", "Track your ride"); a.href = "/track/" + encodeURIComponent(token);
    box.appendChild(a);
  }

  function openTrip(source, resume, message) {
    var from = points.from, to = points.to;
    var mine = openSheet(source, "Your trip"), body = $("sheetBody");
    var live = function () { return mine === sheetRun; };
    var ends = q({ fromLat: from.lat, fromLng: from.lng, toLat: to.lat, toLng: to.lng });

    var banner = el("div", "tp-banner");
    banner.appendChild(img(ART[to.kind] || "car"));
    banner.appendChild(el("h3", null, to.name || to.address));
    var price = el("div"); price.setAttribute("aria-live", "polite"); price.appendChild(el("span", "tp-spinner"));
    price.appendChild(el("p", "tp-small", "Checking the price"));
    banner.appendChild(price); body.appendChild(banner);
    var progress = steps(body);
    var next = el("div"); next.id = "next"; next.hidden = true; body.appendChild(next);
    var details = el("div"); body.appendChild(details);

    get("/api/demo/price?" + ends).then(function (d) {
      if (!live()) return;
      price.textContent = "";
      if (!d.available) { tag(price, "No price", "none"); price.appendChild(el("p", null, d.reason)); return; }
      var best = d.cheapest;
      var figure = el("p", "tp-figure"); countUp(figure, best.fare, function (v) { return money(v, d.currency); });
      price.appendChild(figure);
      var chip = el("p"); chip.appendChild(el("span", "tp-chiplet", best.label + " \u00b7 " + d.distanceKm + " km straight line")); price.appendChild(chip);
      price.appendChild(el("p", "tp-small", "Lowest of " + plural(d.options.length, "car type", "car types") + ". Checked " + now() + "."));
      progress(1);

      details.appendChild(el("h3", "tp-section", "Your trip"));
      rows(details, [["From", null], [from.address, null], ["To", null], [to.address, null]]).className = "tp-rows";
      rows(details, [["Driver receives", money(best.driverReceives, d.currency)], ["Travony keeps", money(best.travonyKeeps, d.currency)]]);

      var bento = el("div", "tp-bento");
      var drivers = supplyTile("Drivers online now", "wheel"), shared = supplyTile("Shared cars your way", "car");
      bento.appendChild(drivers.node); bento.appendChild(shared.node); details.appendChild(bento);

      priceChart(details, best.parts || [], d.currency);
      if (best.addOnPercent !== null) {
        var pct = best.addOnPercent;
        tag(details, !best.addOns.length ? "No add-ons right now"
          : pct > 0 ? "Includes +" + pct + "% in add-ons right now"
          : pct < 0 ? "Includes a " + -pct + "% discount right now"
          : "Add-ons and discounts cancel out right now", best.addOns.length ? "estimate" : "");
        if (best.addOns.length) rows(details, best.addOns.map(function (x) { return [x.label, (x.percent > 0 ? "+" : "") + x.percent + "%"]; }));
      }
      if (best.lines.some(function (l) { return l.indexOf("minimum fare") >= 0; })) details.appendChild(el("p", "tp-small", "The minimum fare applies to this trip."));
      if (!best.trafficChecked) details.appendChild(el("p", "tp-small", "Live traffic could not be checked, so no traffic charge was added."));
      if (d.options.length > 1) {
        var more = el("details", "tp-fold"); more.appendChild(el("summary", null, "Other car types"));
        rows(more, d.options.slice(1).map(function (o) { return [o.label, money(o.fare, d.currency)]; }));
        details.appendChild(more);
      }
      tag(details, "Estimate: the fare assumes " + d.distanceKm + " km in a straight line and " + d.durationMin + " min. These are not the road distance or the real driving time.", "estimate");
      facts(details);

      function book(noDrivers) {
        if (!live()) return;
        next.hidden = false;
        TryConfirm.ride(next, {
          from: from, to: to, fare: best.fare, currency: d.currency, type: best.type, label: best.label,
          dialCode: dialCode, noDrivers: noDrivers, resume: resume, message: message,
          onStep: progress, onBooked: showBooked
        });
      }
      get("/api/demo/supply?" + ends).then(function (s) {
        if (!live()) return;
        var online = s.drivers.online, cars = s.shared.cars;
        drivers.set(online, online ? "Within 25 km. Vehicle photos checked: " + s.drivers.vehicleChecked : "None within 25 km right now");
        shared.set(cars, cars ? plural(s.shared.seats, "free seat", "free seats") + ". Ask for a seat in the chat" : "None heading there right now");
        book(!online);
      }).catch(function (e) {
        if (!live()) return;
        drivers.fail(e.message); shared.fail(e.message); book(false);
      });
    }).catch(function (e) {
      if (!live()) return;
      price.textContent = ""; tag(price, "Check failed", "none"); price.appendChild(el("p", null, e.message));
      var again = el("button", "tp-btn tp-btn--primary", "Try again"); again.type = "button";
      again.onclick = function () { openTrip(null, resume, message); };
      price.appendChild(again);
    });
  }

  /* ---------- the driver: who is waiting ---------- */
  function openRequest(source, r) {
    openSheet(source, "Waiting rider");
    var body = $("sheetBody");
    var banner = el("div", "tp-banner"); banner.setAttribute("data-tint", "amber");
    banner.appendChild(img("wheel"));
    banner.appendChild(el("h3", null, "Pickup about " + r.awayKm + " km away"));
    if (r.driverReceives != null) {
      var figure = el("p", "tp-figure"); countUp(figure, r.driverReceives, function (v) { return money(v, r.currency); });
      banner.appendChild(figure); banner.appendChild(el("p", "tp-small", "You receive"));
    }
    body.appendChild(banner);
    var waited = r.waitedMin < 1 ? "Just asked" : r.waitedMin + " min";
    rows(body, [["Trip length", r.tripKm == null ? "Not known" : r.tripKm + " km"], ["Waiting", waited]]);
    var next = el("div"); next.id = "next"; body.appendChild(next);
    var summary = "Pickup about " + r.awayKm + " km away" + (r.driverReceives == null ? "" : ", you receive " + money(r.driverReceives, r.currency));
    TryConfirm.take(next, { ref: r.ref, summary: summary + ".", dialCode: dialCode });
  }
  function showRiders() {
    var mine = ++driveRun, from = points.from, shown = null;
    var live = function () { return mine === driveRun && mode === "drive"; };
    $("riders").textContent = ""; $("count").textContent = "\u2026"; $("countNote").textContent = "Checking"; $("weekCount").textContent = "\u2026";
    get("/api/demo/area?" + q({ fromLat: from.lat, fromLng: from.lng })).then(function (area) {
      if (live()) $("weekCount").textContent = area.requestsLastWeek ? String(area.requestsLastWeek) : "Fewer than 5";
    }).catch(function () { if (live()) $("weekCount").textContent = "Check failed"; });
    (function load() {
      if (!live()) return;
      if (document.hidden) return void setTimeout(load, 20000);
      get("/api/demo/waiting?" + q({ fromLat: from.lat, fromLng: from.lng })).then(function (d) {
        if (!live()) return;
        var n = d.riders.length;
        if (n !== shown) countUp($("count"), n, function (v) { return String(Math.round(v)); });
        shown = n;
        $("countNote").textContent = (n ? (n === 1 ? "rider" : "riders") + " waiting within 25 km" : "No rider is waiting within 25 km right now") + ". Checked " + now() + ".";
        var list = $("riders"); list.textContent = "";
        d.riders.forEach(function (r) {
          var b = el("button", "tp-row"); b.type = "button";
          var words = el("span");
          words.appendChild(el("b", null, "Pickup about " + r.awayKm + " km away"));
          words.appendChild(el("small", null, (r.tripKm == null ? "" : "Trip " + r.tripKm + " km \u00b7 ") + (r.waitedMin < 1 ? "just asked" : "waiting " + r.waitedMin + " min")));
          b.appendChild(img("car")); b.appendChild(words);
          if (r.driverReceives != null) b.appendChild(el("em", null, "+" + money(r.driverReceives, r.currency)));
          b.onclick = function () { openRequest(b, r); };
          var li = el("li"); li.appendChild(b); list.appendChild(li);
        });
      }).catch(function (e) {
        if (!live()) return;
        $("riders").textContent = ""; $("count").textContent = "\u2013"; shown = null; $("countNote").textContent = e.message;
      }).then(function () { if (live()) setTimeout(load, 20000); });
    })();
  }

  /* ---------- wiring ---------- */
  function setMode(next) {
    mode = next; driveRun++;
    var drive = next === "drive";
    if (drive) { $("tabDrive").setAttribute("aria-current", "page"); $("tabRide").removeAttribute("aria-current"); }
    else { $("tabRide").setAttribute("aria-current", "page"); $("tabDrive").removeAttribute("aria-current"); }
    $("heroTitle").textContent = drive ? "Riders waiting" : "Where to?";
    $("heroArt").src = "/ds/img/" + (drive ? "wheel" : "car") + ".webp";
    $("fromLabel").textContent = drive ? "Where are you?" : "Pickup";
    ["toBlock", "rideStats"].forEach(function (id) { $(id).hidden = drive; });
    ["drive", "driverCount", "driveStats"].forEach(function (id) { $(id).hidden = !drive; });
    $("famous").hidden = drive || !points.from || !$("famousTop").firstChild;
    say("");
  }
  /* A driver needs only their own position: show the riders as soon as it is known. */
  function driverView() {
    if (points.from) return showRiders();
    $("count").textContent = "\u2013"; $("countNote").textContent = "Finding where you are";
    locateMe(true).then(function () { if (mode === "drive" && points.from) showRiders(); })
      .catch(function (e) { if (mode === "drive") { $("countNote").textContent = "Set where you are"; say(e.message); } });
  }
  function closeThen(run) { if (!$("sheet").hidden) history.back(); run(); }
  $("tabRide").onclick = function () { closeThen(function () { setMode("ride"); window.scrollTo(0, 0); }); };
  $("tabDrive").onclick = function () { closeThen(function () { setMode("drive"); window.scrollTo(0, 0); driverView(); }); };
  $("newTrip").onclick = function () {
    closeThen(function () { setMode("ride"); setPoint("to", null); window.scrollTo(0, 0); $("to").focus(); });
  };
  $("fromPill").onclick = function () { var open = $("fromBox").hidden; openPickup(open); if (open) $("from").select(); };
  $("here").onclick = function () {
    say(""); $("here").disabled = true;
    locateMe().then(function () { if (mode === "drive") showRiders(); else $("to").focus(); })
      .catch(function (e) { say(e.message); }).then(function () { $("here").disabled = false; });
  };
  $("fromGo").onclick = findFrom;
  $("from").onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); findFrom(); } };
  ["from", "to"].forEach(function (w) {
    $(w).oninput = function () {
      points[w] = null; $(w + "Opts").hidden = true; say("");
      if (w === "from") { $("fromText").textContent = "Set your pickup"; showFamous(); if (mode === "drive") driveRun++; }
    };
  });
  /* A typed pickup is confirmed on the way to the destination, so the famous places can show. */
  $("to").onfocus = function () {
    if (!points.from && $("from").value.trim().length > 2) findFrom();
  };
  $("trip").onsubmit = function (e) { e.preventDefault(); submit(); };

  var back = new URLSearchParams(location.search).get("card");
  if (back) {
    /* Returning from the card page: same trip, and carry on where the person was. */
    history.replaceState(null, "", location.pathname);
    var saved = TryConfirm.savedTrip();
    if (saved) {
      setPoint("from", saved.from); setPoint("to", saved.to);
      openTrip(null, back === "added" ? saved.fare : null, back === "added" ? null : "No card was added.");
    }
  } else if (location.hash === "#drive") {
    setMode("drive"); driverView();
  } else {
    locateMe(true).catch(function () { /* the person can type the pickup */ });
  }
})();
