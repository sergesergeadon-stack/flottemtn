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
var CLOUD_SNAP = { flotte_records: new Set(), flotte_requests: new Set(), flotte_journal: new Set() };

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

    CLOUD_SNAP.flotte_records  = new Set(STATE.records.map(rowUid));
    CLOUD_SNAP.flotte_requests = new Set(STATE.requests.map(rowUid));
    CLOUD_SNAP.flotte_journal  = new Set(STATE.journal.map(rowUid));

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
  var rows = list.map(function (o) { var r = toRow(o, fields); r.uid = rowUid(o); return r; });
  var current = new Set(rows.map(function (r) { return r.uid; }));
  var removed = Array.from(CLOUD_SNAP[table]).filter(function (u) { return !current.has(u); });
  await upsertChunks(table, rows, false);
  if (removed.length) await deleteChunks(table, removed);
  CLOUD_SNAP[table] = current;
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
        CLOUD_SNAP.flotte_requests.add(rowUid(fresh[i]));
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

// Rafraîchir les demandes RH côté admin toutes les 60 s
setInterval(async function () {
  if (!STATE.auth || STATE.auth.role !== "admin" || _pushTimer || _pushing) return;
  try {
    var reqs = await sbSelectAll("flotte_requests", "uid");
    if (_pushTimer || _pushing) return;
    var before = STATE.requests.map(rowUid).join(",");
    STATE.requests = reqs.map(fromRow);
    CLOUD_SNAP.flotte_requests = new Set(STATE.requests.map(rowUid));
    if (STATE.requests.map(rowUid).join(",") !== before) {
      _origSaveAll();
      try { updateStats(); buildNav(); renderPending(); } catch (e) {}
      showToast("🔔 Nouvelle(s) demande(s) RH");
    }
  } catch (e) {}
}, 60000);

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
  var ok = await cloudLoadAll();
  if (!ok) return;
  startApp();
  var btn = document.getElementById("btn-sync-now");
  if (btn && STATE.auth.role === "admin") btn.style.display = "inline-block";
}

logout = async function () {
  clearTimeout(_pushTimer);
  if (_pushTimer || _pushing) await cloudPush();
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
      return { _uid: u.user_id, name: u.name, company: u.company, login: u.email,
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
      '<span>🏢 <strong style="color:var(--purple)">' + esc(u.company) + '</strong></span>' +
      '<span>📧 <span style="color:var(--blue)">' + esc(u.login) + '</span></span>' +
      (u.createdAt ? '<span>📅 ' + esc(u.createdAt) + '</span>' : '') +
      '</div></div>' +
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
