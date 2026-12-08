// ═══════════════════════════════════════════════════════════════════
//  FLOTTE MTN — COUCHE CLOUD v3
//  • Connexion par email + mot de passe (Supabase Auth) pour Admin et RH
//  • Chaque modification Admin est envoyée automatiquement à Supabase
//  • Les RH ne voient que les numéros de leur société
//  Ce fichier remplace les anciennes fonctions PIN / Google Sheets.
// ═══════════════════════════════════════════════════════════════════
(function () {
  // Configuration figée (on ignore les anciens réglages stockés dans le navigateur)
  DB_CONFIG.url = "https://jhqfjnstbaijmvdjwykn.supabase.co";
  DB_CONFIG.key = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImpocWZqbnN0YmFpam12ZGp3eWtuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzgwMDMwOTIsImV4cCI6MjA5MzU3OTA5Mn0.bz6X2UJxNb0c_gzDPm_LCMFEPe4-pHnkFh17eotkpLI";
  DB_CONFIG.enabled = true;
  GS_CONFIG.enabled = false;
  GS_CONFIG.url = "";
  try {
    ["flotte_db_url", "flotte_db_key", "flotte_db_enabled", "flotte_gs_url", "flotte_gs_secret",
     "flotte_gs_enabled", "flotte_pin", "flotte_rhUsers"].forEach(function (k) { localStorage.removeItem(k); });
  } catch (e) {}
})();

var SB = window.supabase.createClient(DB_CONFIG.url, DB_CONFIG.key, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: "flotte_session" },
});
var SB_TOKEN = null;
SB.auth.onAuthStateChange(function (_ev, session) { SB_TOKEN = session ? session.access_token : null; });

// Utilisé par tous les anciens appels fetch() : jeton de l'utilisateur connecté
function sbToken() { return SB_TOKEN || DB_CONFIG.key; }

// ─── Conversion lignes Supabase ⇄ objets de l'app ─────────────────
var REC_FIELDS = ["id", "msisdn", "nom", "fonction", "dotation", "societe", "zone", "mtrl", "imsi", "remarques"];
var REQ_FIELDS = ["date", "action", "msisdn", "nom", "fonction", "dotation", "societe", "zone", "imsi",
                  "motif", "rh_name", "rh_company", "status"];
var JRN_FIELDS = ["date", "type", "msisdn", "nom", "fonction", "dotation", "societe", "zone", "motif", "admin"];

function toRow(obj, fields) {
  var row = { uid: String(obj._uid) };
  fields.forEach(function (f) { row[f] = obj[f] == null ? "" : String(obj[f]); });
  return row;
}
function fromRow(row, i) {
  var o = Object.assign({}, row);
  o._uid = /^\d+$/.test(String(row.uid)) ? parseInt(row.uid, 10) : (Date.now() + i);
  o._cloudUid = String(row.uid);
  return o;
}
function rowUid(o) { return o._cloudUid || String(o._uid); }

async function sbSelectAll(table, orderCol) {
  var all = [], from = 0, size = 1000;
  for (;;) {
    var q = SB.from(table).select("*").range(from, from + size - 1);
    if (orderCol) q = q.order(orderCol, { ascending: true });
    var res = await q;
    if (res.error) throw new Error(table + " : " + res.error.message);
    all = all.concat(res.data || []);
    if (!res.data || res.data.length < size) break;
    from += size;
  }
  return all;
}

// Instantané de ce qui est dans le cloud (pour savoir quoi supprimer)
// uid -> contenu tel qu'il est sur le serveur (pour n'envoyer que ce qui a changé)
var CLOUD_SNAP = { flotte_records: new Map(), flotte_requests: new Map(), flotte_journal: new Map() };
var TABLE_FIELDS = function (t) { return t === "flotte_records" ? REC_FIELDS : t === "flotte_requests" ? REQ_FIELDS : JRN_FIELDS; };
function snapOf(table, list) {
  var f = TABLE_FIELDS(table), m = new Map();
  list.forEach(function (o) { m.set(rowUid(o), JSON.stringify(toRow(o, f))); });
  return m;
}

async function cloudLoadAll() {
  DB_STATUS = "syncing"; updateSyncIndicator();
  try {
    var isAdmin = STATE.auth && STATE.auth.role === "admin";
    var recs = await sbSelectAll("flotte_records", "uid");
    var reqs = await sbSelectAll("flotte_requests", "uid");
    var jrn  = isAdmin ? await sbSelectAll("flotte_journal", "uid") : [];

    STATE.records = recs.map(function (r, i) {
      var o = fromRow(r, i); o.msisdn = normMsisdn(o.msisdn) || o.msisdn || ""; return o;
    }).sort(function (a, b) { return (parseInt(a.id) || 0) - (parseInt(b.id) || 0); });
    STATE.requests = reqs.map(fromRow);
    STATE.journal  = jrn.map(fromRow).reverse();

    CLOUD_SNAP.flotte_records  = snapOf("flotte_records", STATE.records);
    CLOUD_SNAP.flotte_requests = snapOf("flotte_requests", STATE.requests);
    CLOUD_SNAP.flotte_journal  = snapOf("flotte_journal", STATE.journal);

    if (isAdmin) await loadRHUsers();
    _origSaveAll();
    DB_STATUS = "ok"; updateSyncIndicator();
    return true;
  } catch (e) {
    console.warn("cloudLoadAll", e);
    DB_STATUS = "error"; updateSyncIndicator();
    showToast("⚠️ Impossible de charger les données : " + e.message, "warn");
    return false;
  }
}

// ─── Envoi automatique des modifications ───────────────────────────
var _origSaveAll = saveAll;
var _pushTimer = null, _pushing = false, _pushAgain = false;

saveAll = function () {
  _origSaveAll();
  if (!STATE.auth) return;
  clearTimeout(_pushTimer);
  _pushTimer = setTimeout(cloudPush, 600);
};

async function upsertChunks(table, rows, ignoreDuplicates) {
  for (var i = 0; i < rows.length; i += 500) {
    var res = await SB.from(table).upsert(rows.slice(i, i + 500),
      { onConflict: "uid", ignoreDuplicates: !!ignoreDuplicates });
    if (res.error) throw new Error(table + " : " + res.error.message);
  }
}
async function deleteChunks(table, uids) {
  for (var i = 0; i < uids.length; i += 200) {
    var res = await SB.from(table).delete().in("uid", uids.slice(i, i + 200));
    if (res.error) throw new Error(table + " : " + res.error.message);
  }
}
async function syncTable(table, list, fields) {
  var snap = CLOUD_SNAP[table], next = new Map(), changed = [];
  list.forEach(function (o) {
    var uid = rowUid(o), r = toRow(o, fields), j = JSON.stringify(r);
    next.set(uid, j);
    if (snap.get(uid) !== j) { r.uid = uid; changed.push(r); }
  });
  var removed = Array.from(snap.keys()).filter(function (u) { return !next.has(u); });
  if (changed.length) await upsertChunks(table, changed, false);
  if (removed.length) await deleteChunks(table, removed);
  CLOUD_SNAP[table] = next;
}

async function cloudPush() {
  if (_pushing) { _pushAgain = true; return; }
  _pushing = true; _pushTimer = null;
  DB_STATUS = "syncing"; updateSyncIndicator();
  try {
    if (STATE.auth.role === "admin") {
      STATE.journal.forEach(function (j) { if (!j.admin) j.admin = STATE.auth.name; });
      await syncTable("flotte_records", STATE.records, REC_FIELDS);
      await syncTable("flotte_requests", STATE.requests, REQ_FIELDS);
      await syncTable("flotte_journal", STATE.journal, JRN_FIELDS);
    } else {
      // RH : on envoie seulement ses nouvelles demandes
      var fresh = STATE.requests.filter(function (r) { return !CLOUD_SNAP.flotte_requests.has(rowUid(r)); });
      for (var i = 0; i < fresh.length; i++) {
        var row = toRow(fresh[i], REQ_FIELDS);
        row.rh_company = STATE.auth.company; row.rh_name = STATE.auth.name;
        var res = await SB.from("flotte_requests").insert(row);
        // 23505 = déjà enregistrée (envoyée juste avant par le formulaire)
        if (res.error && res.error.code !== "23505") throw new Error(res.error.message);
        CLOUD_SNAP.flotte_requests.set(rowUid(fresh[i]), JSON.stringify(toRow(fresh[i], REQ_FIELDS)));
      }
    }
    DB_STATUS = "ok";
  } catch (e) {
    console.warn("cloudPush", e);
    DB_STATUS = "error";
    showToast("⚠️ Enregistrement en ligne échoué : " + e.message, "warn");
  }
  updateSyncIndicator();
  _pushing = false;
  if (_pushAgain) { _pushAgain = false; cloudPush(); }
}

window.addEventListener("beforeunload", function (e) {
  if (_pushTimer || _pushing) { e.preventDefault(); e.returnValue = ""; }
});

// ─── Mise à jour en temps réel entre navigateurs ─────────────────
// Dès qu'un autre poste modifie la base, on recharge la table concernée.
var _rtTimer = null, _rtTables = new Set(), _rtChannel = null;
function rerenderAll() {
  ["renderTable", "updateStats", "buildNav", "renderPending", "renderJournal", "renderPendingTable", "populateSettingsStats"]
    .forEach(function (fn) { try { if (typeof window[fn] === "function") window[fn](); } catch (e) {} });
}
async function refreshTables(tables, notify) {
  if (!STATE.auth) return;
  if (_pushTimer || _pushing) { tables.forEach(function (t) { _rtTables.add(t); }); scheduleRefresh(); return; }
  var changedAny = false, newReq = false;
  for (var i = 0; i < tables.length; i++) {
    var t = tables[i];
    try {
      var rows = await sbSelectAll(t, "uid");
      if (_pushTimer || _pushing) { _rtTables.add(t); scheduleRefresh(); return; }
      var list = rows.map(fromRow);
      if (t === "flotte_records") {
        list.forEach(function (o) { o.msisdn = normMsisdn(o.msisdn) || o.msisdn || ""; });
        list.sort(function (a, b) { return (parseInt(a.id) || 0) - (parseInt(b.id) || 0); });
      }
      var snap = snapOf(t, list), old = CLOUD_SNAP[t], same = snap.size === old.size;
      if (same) snap.forEach(function (v, k) { if (old.get(k) !== v) same = false; });
      if (same) continue;
      if (t === "flotte_requests") newReq = Array.from(snap.keys()).some(function (k) { return !old.has(k); });
      if (t === "flotte_records") STATE.records = list;
      else STATE.requests = list;
      CLOUD_SNAP[t] = snap;
      changedAny = true;
    } catch (e) { console.warn("refresh", t, e); }
  }
  if (changedAny) {
    _origSaveAll();
    rerenderAll();
    if (notify) showToast(newReq && STATE.auth.role === "admin" ? "🔔 Nouvelle(s) demande(s) RH" : "🔄 Données mises à jour");
  }
}
function scheduleRefresh() {
  clearTimeout(_rtTimer);
  _rtTimer = setTimeout(function () {
    var t = Array.from(_rtTables); _rtTables.clear();
    if (t.length) refreshTables(t, true);
  }, 800);
}
function startRealtime() {
  if (_rtChannel) return;
  try {
    _rtChannel = SB.channel("flotte-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "flotte_records" }, function () { _rtTables.add("flotte_records"); scheduleRefresh(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "flotte_requests" }, function () { _rtTables.add("flotte_requests"); scheduleRefresh(); })
      .subscribe(function (status) { window.FLOTTE_RT_STATUS = status; });
  } catch (e) { console.warn("realtime", e); }
}
function stopRealtime() {
  if (_rtChannel) { try { SB.removeChannel(_rtChannel); } catch (e) {} _rtChannel = null; }
}
// Filet de sécurité si le temps réel est bloqué par le réseau : vérification toutes les 20 s
setInterval(function () {
  if (!STATE.auth || document.hidden) return;
  if (window.FLOTTE_RT_STATUS === "SUBSCRIBED") return;
  refreshTables(["flotte_records", "flotte_requests"], true);
}, 20000);
// En revenant sur l'onglet (téléphone déverrouillé, etc.), on se remet à jour
document.addEventListener("visibilitychange", function () {
  if (!document.hidden && STATE.auth) refreshTables(["flotte_records", "flotte_requests"], true);
});

// Les anciennes fonctions de synchro pointent maintenant vers le cloud v3
gsSaveAll = async function () { clearTimeout(_pushTimer); await cloudPush(); };
gsLoadAll = async function () { return cloudLoadAll(); };
silentSync = async function () {};
saveUsersToSupabase = async function () { return true; };
startAutoSync = function () {};
pushAllToSupabase = async function () { await gsSaveAll(); showToast("✅ Données envoyées"); };
gsSyncNow = async function () {
  var ok = await cloudLoadAll();
  if (ok) { try { renderTable(); updateStats(); buildNav(); renderPending(); } catch (e) {} showToast("✅ " + STATE.records.length + " numéros chargés"); }
};
manualSync = gsSyncNow;
saveNow = async function () { await gsSaveAll(); if (DB_STATUS === "ok") showToast("✅ Tout est enregistré"); };
resetBase = async function () {
  if (!confirm("Recharger la base depuis le serveur ? Les modifications non enregistrées seront perdues.")) return;
  await gsSyncNow();
};

// ─── Connexion / déconnexion ──────────────────────────────────────
function loginError(msg) {
  var err = document.getElementById("login-err");
  err.textContent = msg; err.style.display = msg ? "block" : "none";
}
function loginBusy(on) {
  var b = document.getElementById("login-btn");
  if (b) { b.disabled = on; b.textContent = on ? "⏳ Connexion..." : "Connexion →"; }
}

async function doLogin() {
  var email = document.getElementById("login-email").value.trim().toLowerCase();
  var pass  = document.getElementById("login-pass").value;
  if (!email || !pass) { loginError("Entrez votre email et votre mot de passe"); return; }
  loginError(""); loginBusy(true);
  var res = await SB.auth.signInWithPassword({ email: email, password: pass });
  if (res.error) {
    loginBusy(false);
    loginError(/invalid/i.test(res.error.message) ? "Email ou mot de passe incorrect" : res.error.message);
    return;
  }
  await enterApp(res.data.session);
  loginBusy(false);
}
doAdminLogin = doLogin;
doRHLogin = doLogin;
switchLoginTab = function () {};

async function enterApp(session) {
  SB_TOKEN = session.access_token;
  var p = await SB.from("flotte_profiles").select("*").eq("user_id", session.user.id).maybeSingle();
  if (p.error || !p.data) {
    await SB.auth.signOut();
    loginError("Ce compte n'a pas d'accès à Flotte MTN. Contactez l'administrateur.");
    return;
  }
  STATE.auth = { role: p.data.role, name: p.data.name || session.user.email,
                 company: p.data.role === "admin" ? "" : (p.data.company || ""),
                 userId: session.user.id, email: session.user.email };
  STATE.auth.companies = p.data.role === "admin" ? [] :
    [STATE.auth.company].concat(p.data.extra_companies || []).filter(function (c, i, a) { return c && a.indexOf(c) === i; });
  var ok = await cloudLoadAll();
  if (!ok) return;
  startApp();
  applyMultiCompanies();
  startRealtime();
  var btn = document.getElementById("btn-sync-now");
  if (btn && STATE.auth.role === "admin") btn.style.display = "inline-block";
}

logout = async function () {
  clearTimeout(_pushTimer);
  if (_pushTimer || _pushing) await cloudPush();
  stopRealtime();
  await SB.auth.signOut();
  STATE.auth = null; STATE.records = []; STATE.requests = []; STATE.journal = []; STATE.rhUsers = [];
  try { ["records", "requests", "journal", "rhUsers"].forEach(function (k) { localStorage.removeItem("flotte_" + k); }); } catch (e) {}
  document.getElementById("app-screen").style.display = "none";
  document.getElementById("login-screen").style.display = "flex";
  document.getElementById("login-pass").value = "";
  loginError("");
};

// ─── Gestion des comptes RH (Admin) ──────────────────────────────
async function callRHUsers(payload) {
  var res = await SB.functions.invoke("rh-users", { body: payload });
  if (res.error) {
    var msg = res.error.message;
    try { var j = await res.error.context.json(); if (j && j.error) msg = j.error; } catch (e) {}
    throw new Error(msg);
  }
  if (res.data && res.data.error) throw new Error(res.data.error);
  return res.data;
}

async function loadRHUsers() {
  try {
    var d = await callRHUsers({ action: "list" });
    STATE.rhUsers = (d.users || []).filter(function (u) { return u.role === "rh"; }).map(function (u) {
      return { _uid: u.user_id, name: u.name, company: u.company, extra: u.extra_companies || [], login: u.email,
               createdAt: u.created_at ? new Date(u.created_at).toLocaleDateString("fr-FR") : "" };
    });
  } catch (e) { console.warn("loadRHUsers", e); }
}

function genPassword() {
  var c = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  var a = new Uint32Array(10); crypto.getRandomValues(a);
  return "Flotte-" + Array.from(a).map(function (n) { return c[n % c.length]; }).join("");
}

renderUsers = function () {
  document.getElementById("users-list-title").textContent = "👤 Comptes RH existants (" + STATE.rhUsers.length + ")";
  if (!STATE.rhUsers.length) {
    document.getElementById("users-list").innerHTML = '<div class="empty"><div class="empty-icon">🔒</div>Aucun compte RH créé</div>';
    return;
  }
  document.getElementById("users-list").innerHTML = STATE.rhUsers.map(function (u) {
    return '<div class="user-card"><div style="flex:1;min-width:0">' +
      '<div style="font-weight:700;font-size:13px">' + esc(u.name) + '</div>' +
      '<div style="font-size:11px;color:var(--muted);margin-top:3px;display:flex;flex-wrap:wrap;gap:8px">' +
      '<span>🏢 <strong style="color:var(--purple)">' + esc([u.company].concat(u.extra || []).join(" + ")) + '</strong></span>' +
      '<span>📧 <span style="color:var(--blue)">' + esc(u.login) + '</span></span>' +
      (u.createdAt ? '<span>📅 ' + esc(u.createdAt) + '</span>' : '') +
      '</div></div>' +
      '<button class="btn btn-dark btn-sm" style="flex-shrink:0" title="Sociétés gérées" onclick="editUserCompanies(\'' + u._uid + '\')">🏢</button>' +
      '<button class="btn btn-dark btn-sm" style="flex-shrink:0" title="Nouveau mot de passe" onclick="resetUserPassword(\'' + u._uid + '\')">🔑</button>' +
      '<button class="btn btn-red btn-sm" style="flex-shrink:0" onclick="deleteUser(\'' + u._uid + '\')">🗑️</button>' +
      '</div>';
  }).join("");
};

function showCredentials(name, email, password) {
  var text = "Bonjour " + name + ",\n\nVoici vos accès à l'application Flotte MTN :\n" +
    "Lien : " + location.origin + location.pathname + "\nEmail : " + email + "\nMot de passe : " + password +
    "\n\nMerci de ne pas partager ces informations.";
  var el = document.getElementById("user-msg");
  el.className = "alert-box alert-green"; el.style.display = "block";
  el.innerHTML = "✓ Compte prêt. Transmettez ces accès à la personne :<pre style='white-space:pre-wrap;margin:8px 0;font-size:12px'>" +
    esc(text) + "</pre><button class='btn btn-dark btn-sm' id='copy-cred-btn'>📋 Copier le message</button>";
  document.getElementById("copy-cred-btn").onclick = function () {
    navigator.clipboard && navigator.clipboard.writeText(text).then(function () { showToast("📋 Copié"); });
  };
}

createUser = async function () {
  var name = document.getElementById("new-user-name").value.trim();
  var company = document.getElementById("new-user-company").value;
  var email = document.getElementById("new-user-login").value.trim().toLowerCase();
  var pwInput = document.getElementById("new-user-password");
  var password = pwInput.value.trim() || genPassword();
  if (!name || !email) { showUserMsg("Nom et email obligatoires", "red"); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showUserMsg("Adresse email invalide", "red"); return; }
  if (password.length < 8) { showUserMsg("Mot de passe : 8 caractères minimum (ou laissez vide)", "red"); return; }
  try {
    await callRHUsers({ action: "create", name: name, email: email, company: company, password: password });
    await loadRHUsers(); renderUsers();
    ["new-user-name", "new-user-login", "new-user-password"].forEach(function (id) { document.getElementById(id).value = ""; });
    showCredentials(name, email, password);
  } catch (e) { showUserMsg("❌ " + e.message, "red"); }
};

deleteUser = async function (userId) {
  var u = STATE.rhUsers.find(function (x) { return x._uid === userId; });
  if (!confirm("Supprimer le compte de " + (u ? u.name : "cet utilisateur") + " ?")) return;
  try { await callRHUsers({ action: "delete", user_id: userId }); await loadRHUsers(); renderUsers(); showToast("Compte supprimé"); }
  catch (e) { showToast("❌ " + e.message, "warn"); }
};

async function resetUserPassword(userId) {
  var u = STATE.rhUsers.find(function (x) { return x._uid === userId; });
  if (!u || !confirm("Générer un nouveau mot de passe pour " + u.name + " ?")) return;
  var pw = genPassword();
  try { await callRHUsers({ action: "set_password", user_id: userId, password: pw }); showCredentials(u.name, u.login, pw); window.scrollTo(0, 0); }
  catch (e) { showToast("❌ " + e.message, "warn"); }
}

importRHUsers = function (input) {
  var file = input.files[0]; if (!file) return;
  var reader = new FileReader();
  reader.onload = async function (ev) {
    try {
      var wb = XLSX.read(ev.target.result, { type: "binary" });
      var rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
      if (rows.length < 2) { showRHImportResult("Fichier vide ou mal formaté", "red"); return; }
      var h = rows[0].map(function (x) { return String(x).toLowerCase().trim().replace(/\s+/g, "_"); });
      var idx = function (names) { for (var k = 0; k < names.length; k++) { for (var i = 0; i < h.length; i++) if (h[i].indexOf(names[k]) >= 0) return i; } return -1; };
      var iNom = idx(["nom", "name", "prenom"]), iMail = idx(["email", "mail", "login"]),
          iSoc = idx(["societe", "société", "company", "entreprise"]), iPw = idx(["mot_de_passe", "password", "mdp", "pass"]);
      if (iNom < 0 || iMail < 0 || iSoc < 0) { showRHImportResult("Colonnes NOM, EMAIL et SOCIETE obligatoires", "red"); return; }
      var lines = [], ok = 0, errs = [];
      showRHImportResult("⏳ Création des comptes en cours...", "green");
      for (var r = 1; r < rows.length; r++) {
        var row = rows[r], name = String(row[iNom] || "").trim(), email = String(row[iMail] || "").trim().toLowerCase();
        if (!name || !email) continue;
        var pw = iPw >= 0 && String(row[iPw] || "").trim().length >= 8 ? String(row[iPw]).trim() : genPassword();
        try {
          await callRHUsers({ action: "create", name: name, email: email, company: String(row[iSoc] || "").trim().toUpperCase(), password: pw });
          lines.push([name, email, String(row[iSoc] || ""), pw]); ok++;
        } catch (e) { errs.push(email + " : " + e.message); }
      }
      await loadRHUsers(); renderUsers();
      if (lines.length) {
        var ws = XLSX.utils.aoa_to_sheet([["NOM", "EMAIL", "SOCIETE", "MOT_DE_PASSE"]].concat(lines));
        var out = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(out, ws, "Acces RH");
        XLSX.writeFile(out, "Acces_RH_FlotteMTN.xlsx");
      }
      showRHImportResult("✓ " + ok + " compte(s) créé(s). Le fichier « Acces_RH_FlotteMTN.xlsx » contient les mots de passe à transmettre." +
        (errs.length ? "\n⚠️ " + errs.join(" · ") : ""), errs.length && !ok ? "red" : "green");
    } catch (e) { showRHImportResult("Erreur de lecture : " + e.message, "red"); }
    input.value = "";
  };
  reader.readAsBinaryString(file);
};
exportRHUsers = function () {
  var ws = XLSX.utils.aoa_to_sheet([["NOM", "EMAIL", "SOCIETE", "CREE LE"]].concat(
    STATE.rhUsers.map(function (u) { return [u.name, u.login, u.company, u.createdAt]; })));
  var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Comptes RH");
  XLSX.writeFile(wb, "Comptes_RH_FlotteMTN.xlsx");
};

// ─── Changer son mot de passe ─────────────────────────────────────
changePin = async function () {
  var np = document.getElementById("new-pin-input").value;
  var msgEl = document.getElementById("pin-msg");
  var show = function (t, ok) { msgEl.textContent = t; msgEl.className = "alert-box " + (ok ? "alert-green" : "alert-red"); msgEl.style.display = "block"; };
  if (np.length < 8) { show("Trop court (8 caractères minimum)", false); return; }
  var res = await SB.auth.updateUser({ password: np });
  if (res.error) { show("❌ " + res.error.message, false); return; }
  document.getElementById("new-pin-input").value = "";
  show("✓ Mot de passe modifié", true);
};
var _origPopulateSettingsStats = populateSettingsStats;
populateSettingsStats = function () {
  _origPopulateSettingsStats();
  var who = document.getElementById("current-pin-display");
  if (who && STATE.auth) who.textContent = STATE.auth.email || "";
};

// ─── Démarrage : reprendre la session si déjà connecté ───────────
(async function () {
  try {
    var s = await SB.auth.getSession();
    if (s.data && s.data.session) { loginBusy(true); await enterApp(s.data.session); loginBusy(false); }
    else { var e = document.getElementById("login-email"); if (e) e.focus(); }
  } catch (e) { console.warn(e); }
})();


// ─── RH qui gère plusieurs sociétés ──────────────────────────────
// Côté RH : afficher toutes ses sociétés et limiter le choix « Société » à celles-ci.
function applyMultiCompanies() {
  if (!STATE.auth || STATE.auth.role !== "rh" || (STATE.auth.companies || []).length < 2) return;
  var label = STATE.auth.companies.join(" + ");
  var n = document.getElementById("user-name-display");
  if (n) n.textContent = STATE.auth.name + " · " + label;
  var sub = document.getElementById("rh-submitter");
  if (sub) sub.textContent = STATE.auth.name + " — " + label;
  var sel = document.getElementById("rh-societe");
  if (sel) sel.innerHTML = STATE.auth.companies.map(function (c) { return "<option>" + esc(c) + "</option>"; }).join("");
  var f = document.getElementById("filter-soc");
  if (f) f.innerHTML = '<option value="ALL">Toutes mes sociétés</option>' +
    STATE.auth.companies.map(function (c) { return "<option>" + esc(c) + "</option>"; }).join("");
}

// Côté Admin : choisir les sociétés supplémentaires d'un compte RH
function editUserCompanies(userId) {
  var u = STATE.rhUsers.find(function (x) { return x._uid === userId; });
  if (!u) return;
  var old = document.getElementById("mc-modal"); if (old) old.remove();
  var box = document.createElement("div");
  box.id = "mc-modal";
  box.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px";
  var list = SOCIETES.filter(function (c) { return c !== u.company; }).map(function (c, i) {
    var on = (u.extra || []).indexOf(c) >= 0 ? " checked" : "";
    return '<label style="display:flex;align-items:center;gap:10px;padding:8px 4px;font-size:14px;cursor:pointer">' +
      '<input type="checkbox" value="' + esc(c) + '"' + on + ' style="width:18px;height:18px"> ' + esc(c) + '</label>';
  }).join("");
  box.innerHTML = '<div class="card" style="max-width:420px;width:100%;max-height:85vh;overflow-y:auto;margin:0">' +
    '<div style="font-weight:800;font-size:15px;margin-bottom:4px">🏢 Sociétés gérées</div>' +
    '<div style="font-size:12px;color:var(--muted);margin-bottom:12px">' + esc(u.name) +
    ' — société principale : <strong style="color:var(--purple)">' + esc(u.company) + '</strong>.<br>Cochez les autres sociétés que ce RH doit aussi gérer.</div>' +
    '<div id="mc-list">' + list + '</div>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">' +
    '<button class="btn btn-dark" id="mc-cancel">Annuler</button>' +
    '<button class="btn btn-green" id="mc-save">✓ Enregistrer</button></div></div>';
  document.body.appendChild(box);
  document.getElementById("mc-cancel").onclick = function () { box.remove(); };
  box.addEventListener("click", function (e) { if (e.target === box) box.remove(); });
  document.getElementById("mc-save").onclick = async function () {
    var extra = Array.from(box.querySelectorAll("#mc-list input:checked")).map(function (i) { return i.value; });
    this.disabled = true; this.textContent = "Enregistrement…";
    var res = await SB.from("flotte_profiles").update({ extra_companies: extra }).eq("user_id", userId).select("user_id");
    if (res.error || !res.data || !res.data.length) {
      showToast("⚠️ Échec : " + (res.error ? res.error.message : "aucune modification"), "warn");
      this.disabled = false; this.textContent = "✓ Enregistrer"; return;
    }
    u.extra = extra;
    box.remove();
    renderUsers();
    showToast("✅ " + u.name + " gère : " + [u.company].concat(extra).join(" + "));
  };
}

// ─── Facture MTN : appliquer au choix, ligne par ligne ───────────
// Rien ne change dans la base tant que l'admin n'a pas choisi.
var FACT_ARCH = new Map();           // msisdn (9 derniers chiffres) -> motif d'archivage
var FACT_HIDE_ARCH = true;           // masquer par défaut les numéros déjà retirés
function k9(m) { return String(m || "").replace(/\D/g, "").slice(-9); }

async function loadArchivedSet() {
  try {
    var rows = await sbSelectAll("flotte_archives", "uid");
    FACT_ARCH = new Map();
    rows.forEach(function (a) { if (a.msisdn) FACT_ARCH.set(k9(a.msisdn), a.motif || "Retiré"); });
  } catch (e) { console.warn("archives", e); }
}

var _origRunComparison = runComparison;
runComparison = function () {
  _origRunComparison();
  styleApplyAllButton();
  loadArchivedSet().then(function () {
    styleApplyAllButton();
    if (COMP_RESULT) try { switchFactureTab(FACTURE_TAB); } catch (e) {}
  });
};

function styleApplyAllButton() {
  var b = document.getElementById("btn-sync-base-facture");
  if (!b || !COMP_RESULT) return;
  var c = COMP_RESULT, retires = c.newNums.filter(function (r) { return FACT_ARCH.has(k9(r.msisdn)); }).length;
  b.style.background = "var(--s2)"; b.style.borderColor = "var(--brd)"; b.style.color = "var(--text)";
  b.onmouseover = null; b.onmouseout = null;
  b.innerHTML = '<div style="font-size:13px;color:var(--yellow)">👉 Rien n\'est modifié automatiquement. Choisissez ligne par ligne dans les onglets ci-dessous.</div>' +
    '<div style="font-size:11px;font-weight:400;color:var(--muted);margin-top:6px">' +
    (retires ? '📦 ' + retires + ' des « nouveaux » sont des numéros que vous avez retirés (non-répondants) — ils sont masqués par défaut.<br>' : '') +
    'Ou cliquez ici pour <u>tout appliquer d\'un coup</u> (+' + c.newNums.length + ' ajouts · ✏️ ' + c.modNums.length +
    ' dotations · 📦 ' + c.delNums.length + ' archivés)</div>';
}

// Tout appliquer : version sûre (aucune suppression brute, les absents vont aux archives)
syncBaseAvecFacture = async function () {
  if (!COMP_RESULT || !FACTURE_DATA) { showToast("Lancez d'abord la comparaison", "warn"); return; }
  var c = COMP_RESULT;
  var retires = c.newNums.filter(function (r) { return FACT_ARCH.has(k9(r.msisdn)); }).length;
  var msg = "TOUT APPLIQUER d'un coup ?\n\n" +
    "➕ " + c.newNums.length + " numéros ajoutés à la base" + (retires ? " (dont " + retires + " que vous aviez retirés !)" : "") + "\n" +
    "✏️ " + c.modNums.length + " dotations remplacées par celles de la facture\n" +
    "📦 " + c.delNums.length + " numéros absents de la facture → archivés (pas supprimés)\n\n" +
    "Pour choisir ligne par ligne, cliquez Annuler et utilisez les onglets.";
  if (!confirm(msg)) return;
  if (retires && prompt("Attention : cela remet " + retires + " numéros retirés dans la base.\nTapez OUI pour confirmer.") !== "OUI") return;
  document.querySelectorAll(".new-chk").forEach(function (x) { x.checked = true; });
  var newRows = c.newNums.map(function (r) {
    return { msisdn: r.msisdn, nom: r.nom_facture || "", fonction: "", dotation: r.dotation_facture || "", societe: "", zone: "", imsi: "", req_uid: null };
  });
  var dateF = new Date().toLocaleDateString("fr-FR");
  newRows.forEach(function (r) {
    if (STATE.records.find(function (x) { return x.msisdn === r.msisdn; })) return;
    STATE.records.push({ _uid: uid(), id: nextId(), msisdn: r.msisdn, nom: r.nom, fonction: "", dotation: r.dotation,
      societe: "", zone: "", mtrl: "", imsi: "", remarques: "Ajout via facture MTN " + dateF });
    addJournalEntry({ type: "AJOUT", date: fmtNow(), msisdn: r.msisdn, nom: r.nom, dotation: r.dotation, motif: "Facture MTN " + dateF });
  });
  c.modNums.forEach(function (r) {
    var rec = STATE.records.find(function (x) { return x.msisdn === r.msisdn; });
    if (rec && r.dotation_facture) {
      rec.dotation = r.dotation_facture;
      addJournalEntry({ type: "DOTATION", date: fmtNow(), msisdn: r.msisdn, nom: rec.nom, dotation: r.dotation_facture, motif: "Facture MTN " + dateF });
    }
  });
  var ok = await archiveNumbers(c.delNums.map(function (r) { return r.msisdn; }), "Absent de la facture MTN " + dateF);
  if (!ok) return;
  saveAll(); try { updateStats(); renderTable(); buildNav(); } catch (e) {}
  runComparison();
  showToast("✅ Facture appliquée");
};

// Archiver des numéros : copie dans les archives puis retrait de la base
async function archiveNumbers(msisdns, motif) {
  var recs = STATE.records.filter(function (r) { return msisdns.indexOf(r.msisdn) >= 0; });
  if (!recs.length) return true;
  var now = new Date(), d = now.toLocaleDateString("fr-FR") + " " + now.toTimeString().slice(0, 5);
  var rows = recs.map(function (r) {
    return { uid: rowUid(r) + "_arch_" + now.getTime(), date_retrait: d, msisdn: r.msisdn || "", nom: r.nom || "",
      fonction: r.fonction || "", dotation: r.dotation || "", societe: r.societe || "", zone: r.zone || "",
      mtrl: r.mtrl || "", imsi: r.imsi || "", motif: motif, retire_par: STATE.auth.name || "Administrateur" };
  });
  var res = await SB.from("flotte_archives").insert(rows);
  if (res.error) { showToast("⚠️ Archivage impossible : " + res.error.message + " — rien n'a été retiré", "warn"); return false; }
  var set = new Set(recs.map(rowUid));
  STATE.records = STATE.records.filter(function (r) { return !set.has(rowUid(r)); });
  recs.forEach(function (r) {
    addJournalEntry({ type: "RETRAIT", date: fmtNow(), msisdn: r.msisdn, nom: r.nom, dotation: r.dotation, societe: r.societe, motif: motif });
    FACT_ARCH.set(k9(r.msisdn), motif);
  });
  return true;
}

var _origRenderFacturePanel = renderFacturePanel;
renderFacturePanel = function (tab) {
  _origRenderFacturePanel(tab);
  if (!COMP_RESULT) return;
  var panel = document.getElementById("facture-panel-" + tab);
  if (tab === "new") decorateNewPanel(panel);
  if (tab === "del" && COMP_RESULT.delNums.length) renderDelPanel(panel);
};

function decorateNewPanel(panel) {
  var n = 0;
  panel.querySelectorAll("tr[data-msisdn]").forEach(function (tr) {
    var motif = FACT_ARCH.get(k9(tr.dataset.msisdn));
    if (!motif) return;
    n++;
    tr.dataset.retire = "1";
    var cells = tr.querySelectorAll("td");
    var last = cells[cells.length - 1];
    last.innerHTML = '<span class="badge" style="background:var(--orange)22;color:var(--orange);border:1px solid var(--orange)" title="' +
      esc(motif) + '">📦 Retiré de la flotte</span>';
    if (FACT_HIDE_ARCH) tr.style.display = "none";
  });
  if (!n) return;
  var bar = panel.firstElementChild;
  if (!bar) return;
  var lab = document.createElement("label");
  lab.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--orange);width:100%";
  lab.innerHTML = '<input type="checkbox" ' + (FACT_HIDE_ARCH ? "checked" : "") + ' style="width:14px;height:14px"> ' +
    'Masquer les ' + n + ' numéros que vous avez retirés (non-répondants) — ' +
    (panel.querySelectorAll("tr[data-msisdn]").length - n) + ' vrais nouveaux';
  lab.querySelector("input").onchange = function () { FACT_HIDE_ARCH = this.checked; renderFacturePanel("new"); };
  bar.appendChild(lab);
}
// « Tout sélectionner » ne coche que les lignes visibles
toggleAllNew = function (checked) {
  document.querySelectorAll(".new-chk").forEach(function (c) {
    var tr = c.closest("tr"); c.checked = checked && !(tr && tr.style.display === "none");
  });
  updateNewSelCount();
};

function renderDelPanel(panel) {
  var data = COMP_RESULT.delNums;
  panel.innerHTML =
    '<div style="display:flex;gap:8px;padding:10px 12px;background:var(--s2);border-bottom:1px solid var(--brd);flex-wrap:wrap;align-items:center">' +
    '<label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--muted)">' +
    '<input type="checkbox" id="chk-all-del" style="cursor:pointer;width:14px;height:14px"> Tout sélectionner</label>' +
    '<span style="font-size:12px;color:var(--muted)" id="del-sel-count">(0 sélectionné)</span><div style="flex:1"></div>' +
    '<button class="btn btn-dark btn-sm" style="color:var(--red);border-color:var(--red)44;font-size:12px" id="btn-del-archive">📦 Retirer les sélectionnés (archivés)</button></div>' +
    '<div style="font-size:11px;color:var(--muted);padding:8px 12px">Ces numéros sont dans votre base mais pas sur la facture. Par défaut, ils restent dans la base. ' +
    'Cochez seulement ceux à retirer : ils iront dans les archives (récupérables).</div>' +
    '<table><thead><tr style="border-bottom:2px solid var(--red)"><th style="width:32px"></th>' +
    '<th style="color:var(--red)">MSISDN</th><th style="color:var(--red)">NOM</th><th style="color:var(--red)">FONCTION</th>' +
    '<th style="color:var(--red)">SOCIÉTÉ</th><th style="color:var(--red)">DOTATION BASE</th></tr></thead><tbody>' +
    data.map(function (r, i) {
      return '<tr style="background:' + (i % 2 === 0 ? "var(--tbl-even)" : "var(--tbl-odd)") + '">' +
        '<td style="text-align:center"><input type="checkbox" class="del-chk" data-msisdn="' + esc(r.msisdn) + '" style="cursor:pointer;width:14px;height:14px"></td>' +
        '<td class="mono">' + esc(r.msisdn) + '</td><td>' + (esc(r.nom) || "—") + '</td>' +
        '<td style="font-size:11px;color:var(--dim)">' + (esc(r.fonction) || "—") + '</td>' +
        '<td><span class="badge" style="background:var(--s2);color:var(--purple);font-size:11px">' + (esc(r.societe) || "—") + '</span></td>' +
        '<td style="color:var(--red);font-family:var(--mono);font-weight:700">' + (r.dotation ? parseInt(r.dotation).toLocaleString("fr-FR") + " FCFA" : "—") + '</td></tr>';
    }).join("") + '</tbody></table>';
  var count = function () {
    var n = panel.querySelectorAll(".del-chk:checked").length;
    document.getElementById("del-sel-count").textContent = "(" + n + " sélectionné" + (n > 1 ? "s" : "") + ")";
  };
  panel.querySelectorAll(".del-chk").forEach(function (c) { c.onchange = count; });
  document.getElementById("chk-all-del").onchange = function () {
    var on = this.checked; panel.querySelectorAll(".del-chk").forEach(function (c) { c.checked = on; }); count();
  };
  document.getElementById("btn-del-archive").onclick = async function () {
    var list = Array.from(panel.querySelectorAll(".del-chk:checked")).map(function (c) { return c.dataset.msisdn; });
    if (!list.length) { showToast("Sélectionnez au moins un numéro", "warn"); return; }
    if (!confirm("Retirer " + list.length + " numéro(s) de la base ?\nIls seront conservés dans les archives.")) return;
    var ok = await archiveNumbers(list, "Absent de la facture MTN " + new Date().toLocaleDateString("fr-FR"));
    if (!ok) return;
    saveAll(); try { updateStats(); renderTable(); buildNav(); } catch (e) {}
    runComparison();
    showToast("📦 " + list.length + " numéro(s) retiré(s) et archivé(s)");
  };
}
