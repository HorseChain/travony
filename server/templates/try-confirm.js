/* /try: confirm the number, then pay (rider) or take a waiting pickup (driver).
   Uses the same phone sign-in and booking endpoints as the rest of Travony. */
window.TryConfirm = (function () {
  "use strict";
  var TOKEN_KEY = "travonyWebToken", TRIP_KEY = "travonyTryTrip";

  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function read(store, key) { try { return window[store].getItem(key); } catch (e) { return null; } }
  function write(store, key, value) { try { if (value == null) window[store].removeItem(key); else window[store].setItem(key, value); } catch (e) { /* private mode */ } }
  function money(n, currency) {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: currency }).format(n); }
    catch (e) { return currency + " " + n.toFixed(2); }
  }
  function api(method, url, body) {
    var headers = { Accept: "application/json" }, token = read("localStorage", TOKEN_KEY);
    if (body) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    return fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; });
    });
  }

  /* A fresh card inside the given box. Returns helpers to fill it. */
  function card(box, title) {
    box.textContent = ""; box.hidden = false;
    var c = el("div", "tp-card"); c.appendChild(el("h2", "tp-title", title)); box.appendChild(c);
    var note = el("p", "tp-small"); note.setAttribute("role", "alert"); note.hidden = true;
    var body = el("div"); c.appendChild(body); c.appendChild(note);
    return {
      body: body,
      say: function (text) { note.textContent = text || ""; note.hidden = !text; },
      text: function (text, cls) { body.appendChild(el("p", cls, text)); },
      button: function (label, primary, run) {
        var b = el("button", "tp-btn" + (primary ? " tp-btn--primary" : ""), label); b.type = "button";
        var wrap = el("p"); wrap.appendChild(b); body.appendChild(wrap);
        b.onclick = function () { note.hidden = true; lock(true); b.classList.add("is-busy"); run().catch(failed).then(function () { lock(false); b.classList.remove("is-busy"); }); };
        function lock(on) { body.querySelectorAll("button").forEach(function (x) { x.disabled = on; }); }
        function failed() { note.textContent = "No connection. Try again."; note.hidden = false; }
        return b;
      },
      /* One-tap choices; returns the button group. */
      choices: function (label, options, pick) {
        var group = el("div", "tp-choices"); group.setAttribute("role", "radiogroup"); group.setAttribute("aria-label", label);
        options.forEach(function (o, i) {
          var c = el("button", null, o.label); c.type = "button"; c.setAttribute("role", "radio"); c.setAttribute("aria-checked", String(i === 0));
          c.onclick = function () {
            group.querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-checked", String(x === c)); });
            pick(o.value);
          };
          group.appendChild(c);
        });
        body.appendChild(group);
        pick(options[0].value);
        return group;
      },
      field: function (label, attrs) {
        var wrap = el("label", "tp-field"); wrap.appendChild(el("span", null, label));
        var input = el("input", "tp-input");
        Object.keys(attrs).forEach(function (k) { input.setAttribute(k, attrs[k]); });
        wrap.appendChild(input); body.appendChild(wrap);
        input.onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); var b = body.querySelector(".tp-btn--primary"); if (b) b.click(); } };
        return input;
      }
    };
  }

  /* The button turns into a tick for a moment before the next step. */
  function tick(button, label) {
    button.textContent = "\u2713 " + label;
    button.classList.remove("is-busy"); button.classList.add("is-done");
    return new Promise(function (resolve) { setTimeout(resolve, 600); });
  }

  /* Signed in already, or prove the mobile number by code. Calls done(phone). */
  function signIn(box, opts, done) {
    function known() {
      if (!read("localStorage", TOKEN_KEY)) return Promise.resolve(null);
      return api("GET", "/api/auth/me").then(function (r) { return r.ok && r.d.user && r.d.user.phone ? r.d.user.phone : null; }).catch(function () { return null; });
    }
    function askPhone() {
      var v = card(box, opts.title);
      if (opts.summary) v.text(opts.summary, "tp-small");
      var input = v.field("Your mobile number", { type: "tel", autocomplete: "tel", inputmode: "tel", placeholder: "+971 50 123 4567" });
      if (opts.dialCode) input.value = opts.dialCode + " ";
      v.button(opts.button, true, function () {
        var phone = input.value.replace(/[^\d+]/g, "").replace(/^00/, "+");
        if (!/^\+\d{9,15}$/.test(phone)) { v.say("Start with + and your country code, then your number."); return Promise.resolve(); }
        return api("POST", "/api/auth/send-otp", { phone: phone }).then(function (r) {
          if (!r.ok) return v.say(r.d.message || "Could not send the code. Try again.");
          if (r.d.delivered === false && !r.d.deliveryFailed) return v.say("We could not text this number. Check it and try again.");
          askCode(phone, r.d.deliveryFailed ? r.d.message : "We sent a code by text to " + phone + ".");
        });
      });
      v.text("We text you a code, so nobody can book in your name.", "tp-small");
    }
    function askCode(phone, sentText) {
      var v = card(box, "Enter the code");
      v.text(sentText, "tp-small");
      var input = v.field("6-digit code", { type: "text", autocomplete: "one-time-code", inputmode: "numeric", maxlength: "6" });
      var confirm = v.button("Confirm number", true, function () {
        return api("POST", "/api/auth/verify-otp", { phone: phone, otp: input.value.trim() }).then(function (r) {
          if (!r.ok) return v.say(r.d.message || "That code did not work.");
          var next = r.d.isNewUser
            ? api("POST", "/api/auth/complete-registration", { sessionToken: r.d.sessionToken, role: opts.role })
            : Promise.resolve(r);
          return next.then(function (s) {
            if (!s.ok || !s.d.token) return v.say(s.d.message || "Could not sign you in. Try again.");
            write("localStorage", TOKEN_KEY, s.d.token);
            return tick(confirm, "Number confirmed").then(function () { done(phone); });
          });
        });
      });
      v.button("Change the number", false, function () { askPhone(); return Promise.resolve(); });
      input.focus();
    }
    known().then(function (phone) { if (phone) done(phone); else askPhone(); });
  }

  /* ---------- rider: confirm, pay, booked ---------- */
  function ride(box, trip) {
    var fare = trip.resume || trip.fare;
    function price() { return money(fare, trip.currency); }
    function step(n) { if (trip.onStep) trip.onStep(n); }
    function start(resume) {
      step(1);
      signIn(box, {
        title: "Confirm your ride", summary: trip.label + " to " + trip.to.address + ", " + price(),
        button: "Confirm ride", role: "customer", dialCode: trip.dialCode
      }, function (phone) { if (resume) book(phone, "card"); else pay(phone, trip.message); });
    }
    function pay(phone, message) {
      step(2);
      var v = card(box, "Pay for your ride");
      v.text(trip.label + " to " + trip.to.address, "tp-small");
      v.text("Confirming as " + phone, "tp-small");
      if (message) v.say(message);
      api("GET", "/api/payments/card").then(function (r) {
        var cardOk = r.ok && r.d.available;
        var options = [{ value: "cash", label: "Cash to driver" }], method = "cash", main = null;
        if (cardOk) options.unshift({ value: "card", label: "Card" });
        else v.text("Card payment is not working yet, so you pay the driver in cash.");
        function label() { return method === "card" ? "Pay " + price() + " by card" : "Book it, pay " + price() + " cash"; }
        v.choices("How to pay", options, function (value) { method = value; if (main) main.textContent = label(); });
        main = v.button(label(), true, function () {
          return method === "card" && !r.d.card ? addCard(v) : book(phone, method, main);
        });
        v.button("Use another number", false, function () { write("localStorage", TOKEN_KEY, null); start(); return Promise.resolve(); });
      });
    }
    function addCard(v) {
      write("sessionStorage", TRIP_KEY, JSON.stringify({ from: trip.from, to: trip.to, fare: fare }));
      return api("POST", "/api/payments/card/setup", { client: "try" }).then(function (r) {
        if (!r.ok || !r.d.url) return v.say(r.d.message || "Could not open the card page.");
        location.href = r.d.url;
      });
    }
    function book(phone, method, button) {
      return api("POST", "/api/ridelink/book", {
        pickup: trip.from, dropoff: trip.to, vehicleType: trip.type,
        paymentMethod: method, expectedFare: fare, confirmToMe: true
      }).then(function (r) {
        if (r.ok) return (button ? tick(button, "Ride requested") : Promise.resolve()).then(function () { booked(phone, r.d); });
        if (r.status === 401) { write("localStorage", TOKEN_KEY, null); return start(); }
        if (r.d.code === "FARE_CHANGED") { fare = r.d.fare; return pay(phone, r.d.message); }
        if (r.d.activeRideId) return active(r.d);
        if (r.d.code === "no_card") return pay(phone, "No card is saved yet.");
        pay(phone, r.d.message || "Booking failed. Try again.");
      });
    }
    function active(d) {
      var v = card(box, "You already have a trip");
      v.text("Finish or cancel it before booking another one.");
      if (d.shareToken) { trackLink(v, d.shareToken); if (trip.onBooked) trip.onBooked(d.shareToken); }
      cancelButton(v);
    }
    function trackLink(v, token) {
      var a = el("a", "tp-btn tp-btn--primary", "Track my ride"); a.href = "/track/" + encodeURIComponent(token);
      var p = el("p"); p.appendChild(a); v.body.appendChild(p);
    }
    function cancelButton(v) {
      v.button("Cancel the ride", false, function () {
        return api("POST", "/api/ridelink/cancel", {}).then(function (r) {
          if (!r.ok) return v.say(r.d.message || "Cancel failed. Try again.");
          step(1); if (trip.onBooked) trip.onBooked(null);
          var done = card(box, "Ride cancelled");
          done.text("Nothing is charged.");
          done.button("Book again", true, function () { start(); return Promise.resolve(); });
        });
      });
    }
    function booked(phone, d) {
      write("sessionStorage", TRIP_KEY, null);
      step(4); if (trip.onBooked) trip.onBooked(d.shareToken);
      var v = card(box, d.status === "pending" ? "Ride requested. Waiting for a driver." : "Ride booked");
      var art = el("img"); art.src = "/ds/img/booked.webp"; art.alt = ""; art.width = 120; art.height = 120;
      var frame = el("div", "tp-banner"); frame.appendChild(art);
      frame.appendChild(el("p", "tp-code", String(d.otp))); frame.appendChild(el("p", "tp-small", "Pickup code"));
      v.body.appendChild(frame);
      v.text(trip.noDrivers
        ? "No driver is online near you right now. The request stays open for 20 minutes. You pay nothing if nobody takes it."
        : "The request stays open for 20 minutes. You pay nothing if nobody takes it.");
      v.text((d.paymentMethod === "card" ? "Card: " + money(d.fare, d.currency) + " is on hold and charged when the trip ends." : "Pay " + money(d.fare, d.currency) + " cash to the driver."));
      v.text(d.confirmationSent
        ? "We texted these details to " + phone + ". If nothing arrives, keep the tracking link."
        : "We could not text " + phone + ". Keep the tracking link.", "tp-small");
      trackLink(v, d.shareToken);
      cancelButton(v);
      box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    start(trip.resume);
  }

  /* ---------- driver: take one waiting pickup ---------- */
  function take(box, request) {
    signIn(box, { title: "Take this pickup", summary: request.summary, button: "Confirm my number", role: "driver", dialCode: request.dialCode }, function (phone) {
      var v = card(box, "Take this pickup");
      v.text(request.summary, "tp-small");
      v.text("Confirming as " + phone, "tp-small");
      v.button("Show the pickup and accept", true, function () {
        return api("POST", "/api/demo/take", { ref: request.ref }).then(function (r) {
          if (r.ok) { location.href = r.d.url; return; }
          v.say(r.d.message || "Could not open that request.");
          if (r.d.code === "DRIVER_SIGNUP" && !v.body.querySelector("a")) {
            var a = el("a", "tp-btn", "Finish driver sign-up"); a.href = "/drive"; v.body.appendChild(a);
          }
        });
      });
      v.button("Use another number", false, function () { write("localStorage", TOKEN_KEY, null); take(box, request); return Promise.resolve(); });
    });
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  return {
    ride: ride,
    take: take,
    /* The trip saved before leaving for the card page. */
    savedTrip: function () { try { return JSON.parse(read("sessionStorage", TRIP_KEY) || "null"); } catch (e) { return null; } }
  };
})();
