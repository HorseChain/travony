/**
 * HTML for the builder-facing pages: /partners (keys, usage, commission, payouts,
 * voucher pools), /hub-partner (organisation hubs + QR) and the printable standee.
 * Plain server-rendered pages with a little inline JS — no build step, nothing to install.
 */

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

const CSS = `
:root{--bg:#0e1116;--panel:#171c24;--line:#283040;--text:#eef1f5;--dim:#98a2b0;--amber:#ffb020;--green:#37d67a;--red:#ff5a56}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:20px 16px 80px}
header{display:flex;align-items:center;gap:10px;margin-bottom:18px}.logo{width:34px;height:34px;border-radius:9px;background:var(--amber);color:#111;font-weight:900;display:grid;place-items:center}
h1{font-size:26px;margin:6px 0}h2{font-size:18px;margin:0 0 8px}.sub{color:var(--dim);margin:0 0 14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px;margin:14px 0}
label{display:block;font-size:13px;color:var(--dim);margin:10px 0 4px}
input,select{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--line);background:#0f131a;color:var(--text);font-size:15px}
button,.btn{background:var(--amber);color:#111;border:0;border-radius:10px;padding:11px 16px;font-weight:700;font-size:15px;cursor:pointer;text-decoration:none;display:inline-block}
button.alt,.btn.alt{background:transparent;color:var(--text);border:1px solid var(--line)}button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row>*{flex:1 1 160px}.grow0{flex:0 0 auto!important}
.err{color:var(--red);font-size:13px;margin:8px 0}.ok{color:var(--green);font-size:13px;margin:8px 0}.hidden{display:none!important}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line)}th{color:var(--dim);font-weight:600}
code,.mono{font-family:ui-monospace,Menlo,monospace;font-size:13px;background:#0f131a;padding:2px 6px;border-radius:6px;word-break:break-all}
.big{font-size:28px;font-weight:800}.pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:12px;border:1px solid var(--line);color:var(--dim)}
a{color:var(--amber)}
`;

const COMMON_JS = `
var TK="travonyWebToken";
function $(i){return document.getElementById(i)}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function money(m,c){return (m/100).toFixed(2)+" "+esc(c||"")}
function api(path,opts){opts=opts||{};opts.headers=opts.headers||{};opts.headers["Content-Type"]="application/json";var t=localStorage.getItem(TK);if(t)opts.headers["Authorization"]="Bearer "+t;
  return fetch(path,opts).then(function(r){return r.json().catch(function(){return{}}).then(function(j){return{ok:r.ok,status:r.status,body:j}})})}
function say(id,msg,good){var e=$(id);if(!e)return;e.textContent=msg||"";e.className=msg?(good?"ok":"err"):"hidden"}
var regToken=null;
function sendOtp(){say("auth-err","");var p=$("a-phone").value.trim();if(p.replace(/[^0-9]/g,"").length<8){say("auth-err","Enter your phone with country code, e.g. +9715…");return}
  api("/api/auth/send-otp",{method:"POST",body:JSON.stringify({phone:p})}).then(function(r){if(!r.ok){say("auth-err",r.body.message||"Couldn't send the code");return}
    $("a-step1").classList.add("hidden");$("a-step2").classList.remove("hidden")})}
function finishLogin(tok){localStorage.setItem(TK,tok);$("auth").classList.add("hidden");start()}
function verifyOtp(){say("auth-err","");var p=$("a-phone").value.trim(),c=$("a-code").value.trim();
  if(regToken){api("/api/auth/complete-registration",{method:"POST",body:JSON.stringify({sessionToken:regToken,name:$("a-name").value.trim()||undefined,role:"customer"})}).then(function(r){if(!r.ok){say("auth-err",r.body.message||"Couldn't finish sign-up");return}finishLogin(r.body.token)});return}
  api("/api/auth/verify-otp",{method:"POST",body:JSON.stringify({phone:p,otp:c})}).then(function(r){if(!r.ok){say("auth-err",r.body.message||"That code didn't match");return}
    if(r.body.isNewUser){regToken=r.body.sessionToken;$("a-name-box").classList.remove("hidden");$("a-go").textContent="Create account";say("auth-err","New here? Add your name and tap again.",true);return}
    finishLogin(r.body.token)})}
function boot(){var t=localStorage.getItem(TK);if(!t){$("auth").classList.remove("hidden");return}
  api("/api/auth/me").then(function(r){if(!r.ok){localStorage.removeItem(TK);$("auth").classList.remove("hidden");return}start()})}
function signOut(){localStorage.removeItem(TK);location.reload()}
`;

const AUTH_HTML = `
<div class="card hidden" id="auth">
  <h2>Sign in with your phone</h2><p class="sub">We text you a code. No password.</p>
  <div id="a-step1"><label>Phone (with country code)</label><input id="a-phone" type="tel" placeholder="+9715xxxxxxxx">
    <div style="margin-top:12px"><button onclick="sendOtp()">Text me the code</button></div></div>
  <div id="a-step2" class="hidden"><label>6-digit code</label><input id="a-code" type="tel" maxlength="6">
    <div id="a-name-box" class="hidden"><label>Your name</label><input id="a-name"></div>
    <div style="margin-top:12px"><button id="a-go" onclick="verifyOtp()">Continue</button></div></div>
  <div class="err hidden" id="auth-err"></div>
</div>`;

function shell(title: string, body: string, js: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body><div class="wrap">
<header><div class="logo">T</div><b>Travony</b><span class="pill">for builders</span></header>
${body}</div><script>${COMMON_JS}${js}</script></body></html>`;
}

// ---------------------------------------------------------------------------
// /partners
// ---------------------------------------------------------------------------

const PARTNERS_JS = `
var ME=null;
function start(){
  api("/api/partners/me").then(function(r){
    if(!r.ok){say("dash-err",r.body.error||"Couldn't load your account");return}
    ME=r.body;
    $("signup").classList.toggle("hidden",!!ME.account);
    $("dash").classList.toggle("hidden",!ME.account);
    if(ME.account)render();
  });
  if(location.search.indexOf("connect=return")>=0)api("/api/partners/connect/status").then(function(){history.replaceState(null,"","/partners");start()});
  api("/api/corridors").then(function(r){var s=$("p-corr");if(!s||!r.ok||!Array.isArray(r.body))return;
    s.innerHTML=r.body.map(function(c){return '<option value="'+esc(c.id)+'">'+esc(c.name)+'</option>'}).join("")||'<option value="">No corridors yet</option>'});
}
function signup(){say("su-err","");api("/api/partners/signup",{method:"POST",body:JSON.stringify({displayName:$("su-name").value,contactEmail:$("su-email").value})}).then(function(r){if(!r.ok){say("su-err",r.body.error);return}start()})}
function render(){
  var a=ME.account;
  $("who").textContent=a.displayName;
  // commission
  var c=ME.commission||[];
  $("comm").innerHTML=c.length?c.map(function(b){return '<div style="margin:8px 0"><span class="big">'+money(b.availableMinor,b.currency)+'</span> <span class="sub">available · earned '+money(b.earnedMinor,b.currency)+' from '+b.ridesCredited+' completed rides · paid out '+money(b.paidOutMinor,b.currency)+(b.pendingPayoutMinor?' · sending '+money(b.pendingPayoutMinor,b.currency):'')+'</span>'+
    (a.connectStatus==="enabled"?' <button class="grow0" onclick="payout(\\''+esc(b.currency)+'\\')">Request payout</button>':'')+'</div>'}).join(""):'<p class="sub">No commission yet. You earn it when a ride booked with your key is completed.</p>';
  $("comm-note").textContent=ME.commissionRule+" "+ME.payoutNote;
  var cs=a.connectStatus;
  $("connect-state").textContent=cs==="enabled"?"Payout account confirmed":cs==="pending"?"Payout account set up is in progress":"No payout account yet";
  $("connect-btn").textContent=cs==="none"?"Set up payouts with Stripe":"Continue Stripe setup";
  $("connect-btn").classList.toggle("hidden",cs==="enabled");
  // keys
  $("keys").innerHTML=(ME.keys||[]).map(function(k){var u=k.usage;
    return '<tr><td><b>'+esc(k.name)+'</b><br><span class="mono">'+esc(k.keyPrefix)+'…</span>'+(k.isActive?'':' <span class="pill">revoked</span>')+'</td>'+
      '<td>'+(u?u.callsThisPeriod+' / '+u.monthlyQuota+'<br><span class="sub">'+esc(u.plan.name||u.plan.id||"")+' plan, '+esc(u.period)+'</span>':'—')+'</td>'+
      '<td>'+((k.commission||[]).map(function(x){return money(x.earnedMinor,x.currency)+' ('+x.rides+')'}).join("<br>")||"—")+'</td>'+
      '<td>'+(k.isActive?'<button class="alt" onclick="revoke(\\''+k.id+'\\')">Revoke</button>':'')+'</td></tr>'}).join("")||'<tr><td colspan="4" class="sub">No keys yet.</td></tr>';
  // pools
  $("pools").innerHTML=(ME.pools||[]).map(function(p){return '<div class="card"><b>'+esc(p.name)+'</b> <span class="pill">'+esc(p.status)+'</span>'+
    '<div class="sub">'+money(p.discountMinor,p.currency)+' off each ride · available '+money(p.availableMinor,p.currency)+' · funded '+money(p.fundedMinor,p.currency)+' · charged so far '+money(p.spentMinor,p.currency)+' · held for booked rides '+money(p.reservedMinor,p.currency)+'</div>'+
    '<div class="sub">'+p.ridesCompleted+' completed, '+p.ridesReserved+' booked, '+p.ridesReleased+' cancelled</div>'+
    '<div class="row" style="margin-top:8px"><input id="fund-'+p.id+'" type="number" min="10" step="1" placeholder="Amount to add ('+esc(p.currency)+')"><button class="grow0" onclick="fund(\\''+p.id+'\\')">Add funds by card</button></div>'+
    '<div class="sub" style="margin-top:6px">'+esc(p.rule)+'</div></div>'}).join("")||'<p class="sub">No pools yet.</p>';
}
function genKey(){say("key-err","");var n=$("k-name").value.trim()||"My key";
  api("/api/api-keys",{method:"POST",body:JSON.stringify({name:n,scopes:ME.suggestedScopes})}).then(function(r){
    if(!r.ok){say("key-err",r.body.error||"Couldn't create the key");return}
    $("newkey").classList.remove("hidden");$("newkey-val").textContent=r.body.key;start()})}
function revoke(id){if(!confirm("Revoke this key? Anything using it stops working."))return;api("/api/api-keys/"+id,{method:"DELETE"}).then(start)}
function connect(){say("cn-err","");api("/api/partners/connect/onboard",{method:"POST",body:"{}"}).then(function(r){if(!r.ok){say("cn-err",r.body.error);return}location.href=r.body.url})}
function payout(cur){api("/api/partners/payouts",{method:"POST",body:JSON.stringify({currency:cur})}).then(function(r){say("cn-err",r.ok?"Payout sent: "+money(r.body.amountMinor,cur):r.body.error,r.ok);start()})}
function makePool(){say("pool-err","");var d=Math.round(parseFloat($("p-disc").value)*100);
  api("/api/partners/pools",{method:"POST",body:JSON.stringify({name:$("p-name").value,corridorId:$("p-corr").value,discountMinor:d})}).then(function(r){if(!r.ok){say("pool-err",r.body.error);return}start()})}
function fund(id){var v=Math.round(parseFloat($("fund-"+id).value)*100);api("/api/partners/pools/"+id+"/fund",{method:"POST",body:JSON.stringify({amountMinor:v})}).then(function(r){if(!r.ok){say("dash-err",r.body.error);return}location.href=r.body.url})}
boot();
`;

export function renderPartnersPage(): string {
  const body = `
<h1>Build on Travony</h1>
<p class="sub">Get an API key, let your app or AI agent book real rides, and earn 5% of the fare on every completed ride.</p>
${AUTH_HTML}
<div class="err hidden" id="dash-err"></div>
<div class="card hidden" id="signup"><h2>Create your partner account</h2>
  <label>Your name or company</label><input id="su-name"><label>Contact email (optional)</label><input id="su-email" type="email">
  <div style="margin-top:12px"><button onclick="signup()">Create account</button></div><div class="err hidden" id="su-err"></div></div>
<div class="hidden" id="dash">
  <div class="row" style="justify-content:space-between"><div class="grow0">Signed in as <b id="who"></b></div><div class="grow0"><a href="/hub-partner">Organisation hubs</a> · <a href="/developer">Docs</a> · <a href="#" onclick="signOut();return false">Sign out</a></div></div>
  <div class="card"><h2>Commission</h2><div id="comm"></div><p class="sub" id="comm-note"></p></div>
  <div class="card"><h2>Payout account</h2><p class="sub" id="connect-state"></p>
    <button id="connect-btn" onclick="connect()">Set up payouts with Stripe</button><div class="err hidden" id="cn-err"></div></div>
  <div class="card"><h2>API keys and usage</h2>
    <table><thead><tr><th>Key</th><th>Calls this month</th><th>Commission (rides)</th><th></th></tr></thead><tbody id="keys"></tbody></table>
    <div class="row" style="margin-top:12px"><input id="k-name" placeholder="Name this key, e.g. My travel agent"><button class="grow0" onclick="genKey()">Generate a key</button></div>
    <div class="err hidden" id="key-err"></div>
    <div class="card hidden" id="newkey"><b>Copy your key now. It is shown only once.</b><div style="margin-top:8px"><code id="newkey-val"></code></div>
      <p class="sub">Use it as <code>X-API-Key</code> on the REST API, or as the key for <code>POST /api/mcp</code>.</p></div></div>
  <div class="card"><h2>Prepaid ride vouchers (optional)</h2>
    <p class="sub">Fund a pool to give riders on a corridor a fixed discount. Riders' discounts come only from your pool. You are charged the discount plus 5%, only for rides that are completed. The pool earns no return.</p>
    <div id="pools"></div>
    <div class="row"><input id="p-name" placeholder="Pool name"><select id="p-corr"></select><input id="p-disc" type="number" min="1" step="0.5" placeholder="Discount per ride"><button class="grow0" onclick="makePool()">Create pool</button></div>
    <div class="err hidden" id="pool-err"></div></div>
</div>`;
  return shell("Travony for builders", body, PARTNERS_JS);
}

// ---------------------------------------------------------------------------
// /hub-partner
// ---------------------------------------------------------------------------

const HUB_JS = `
function start(){$("hp").classList.remove("hidden");load()}
function load(){api("/api/hub-partner/hubs").then(function(r){if(!r.ok){say("h-err",r.body.error);return}
  $("hubs").innerHTML=(r.body.hubs||[]).map(function(h){return '<div class="card"><b>'+esc(h.name)+'</b> <span class="pill">'+(h.isActive?"live":"paused")+'</span>'+
    '<div class="sub">'+esc(h.address)+'</div><div>Guest link: <a href="'+esc(h.bookingUrl)+'">'+esc(h.bookingUrl)+'</a></div>'+
    '<div class="sub">'+h.ridesBooked+' booked · '+h.ridesCompleted+' completed'+(h.pool?' · subsidy '+(h.pool.discountMinor/100).toFixed(2)+' '+esc(h.pool.currency)+' per ride, available '+(h.pool.availableMinor/100).toFixed(2):'')+'</div>'+
    '<div class="row" style="margin-top:8px"><a class="btn grow0" href="'+esc(h.standeeUrl)+'" target="_blank">Print QR standee</a>'+
    '<button class="alt grow0" onclick="dl(\\''+h.id+'\\',\\''+esc(h.slug)+'\\')">Download receipts (CSV)</button></div></div>'}).join("")||'<p class="sub">No hubs yet.</p>'})}
function mk(){say("h-err","");var d=$("h-disc").value?Math.round(parseFloat($("h-disc").value)*100):0;
  api("/api/hub-partner/hubs",{method:"POST",body:JSON.stringify({name:$("h-name").value,address:$("h-addr").value,subsidyDiscountMinor:d})}).then(function(r){
    if(!r.ok){say("h-err",r.body.error);return}
    say("h-ok","Your link is ready: "+r.body.bookingUrl+(r.body.subsidyNote?" — "+r.body.subsidyNote:""),true);load()})}
function dl(id,slug){fetch("/api/hub-partner/hubs/"+id+"/receipts?format=csv",{headers:{Authorization:"Bearer "+localStorage.getItem(TK)}}).then(function(r){return r.blob()}).then(function(b){
  var a=document.createElement("a");a.href=URL.createObjectURL(b);a.download="travony-"+slug+"-proof-of-trip.csv";a.click()})}
boot();
`;

export function renderHubPartnerPage(): string {
  const body = `
<h1>A ride link and QR code for your place</h1>
<p class="sub">Enter your address. Your guests scan the code and book a ride with no app to install.</p>
${AUTH_HTML}
<div class="hidden" id="hp">
  <div class="card"><h2>Create your hub</h2>
    <label>Organisation name</label><input id="h-name" placeholder="e.g. Palm Clinic">
    <label>Pickup address</label><input id="h-addr" placeholder="Street, area, city">
    <label>Optional: pay part of your guests' fares (amount off each guest's first ride per day)</label><input id="h-disc" type="number" min="0" step="0.5" placeholder="0 = no subsidy">
    <p class="sub">A subsidy is paid only from money you add to a prepaid pool at <a href="/partners">/partners</a>, and only for rides that are completed.</p>
    <div style="margin-top:12px"><button onclick="mk()">Create link and QR</button></div>
    <div class="err hidden" id="h-err"></div><div class="ok hidden" id="h-ok"></div></div>
  <h2>Your hubs</h2><div id="hubs"></div>
  <p class="sub">Every ride booked through a hub gets a signed Proof-of-Trip receipt. Download them as a spreadsheet for expense audits. Guest names and phone numbers are never included.</p>
</div>`;
  return shell("Travony hub for organisations", body, HUB_JS);
}

// ---------------------------------------------------------------------------
// Printable standee (A5-friendly, prints cleanly)
// ---------------------------------------------------------------------------

export function renderStandeePage(o: { name: string; address: string; url: string; qrSvg: string }): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ride standee: ${esc(o.name)}</title>
<style>
@page{size:A5 portrait;margin:10mm}
body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#fff;color:#111;text-align:center}
.sheet{max-width:520px;margin:0 auto;padding:28px 20px}
.badge{display:inline-block;background:#ffb020;color:#111;font-weight:900;border-radius:12px;padding:6px 14px;font-size:20px}
h1{font-size:34px;line-height:1.1;margin:18px 0 6px}.org{font-size:20px;font-weight:700;margin:6px 0}
.qr{width:100%;max-width:380px;margin:14px auto}.qr svg{width:100%;height:auto;display:block}
.url{font:600 16px ui-monospace,Menlo,monospace;word-break:break-all}.small{color:#555;font-size:14px;margin-top:10px}
.noprint{margin:20px}@media print{.noprint{display:none}}
</style></head><body><div class="sheet">
<span class="badge">T</span>
<h1>Scan to book a ride</h1>
<div class="org">${esc(o.name)}</div>
<div class="qr">${o.qrSvg}</div>
<div class="url">${esc(o.url)}</div>
<div class="small">No app needed. Live price before you book. Pickup: ${esc(o.address)}</div>
<div class="noprint"><button onclick="window.print()" style="padding:12px 20px;font-size:16px;font-weight:700;border-radius:10px;border:0;background:#ffb020;cursor:pointer">Print</button></div>
</div></body></html>`;
}
