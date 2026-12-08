// ════════════════════════════════════════════════════════════════
//  Espaces télécom : MTN (flotte mobile, Internet & LS) et Orange
//  (flotte mobile, Internet & LS, SIM GPS). La flotte mobile MTN reste
//  l'application d'origine ; les autres espaces ont chacun leur table.
// ════════════════════════════════════════════════════════════════

// ── Lecture des factures (fonctions pures, testables hors navigateur) ──
var SpaceParsers = (function () {
  var AMT = "(-?\\d{1,3}(?: \\d{3})*)(?= |$)";
  function clean(t) { return String(t || "").replace(/[  \t\r\n]+/g, " ").replace(/ {2,}/g, " ").trim(); }
  function num(s) { var n = parseInt(String(s || "").replace(/[^\d-]/g, ""), 10); return isNaN(n) ? "" : String(n); }
  function cleanName(s) {
    s = clean(s).replace(/''/g, "'").replace(/^\d(?=[A-Z])/, "");
    s = s.replace(/([A-Z])PORTEO BTP?$/, "$1").replace(/^PORTEO BTP\/DATA$/, "");
    return s.trim();
  }
  // Orange : pages « Récapitulatif » → N° | Formule | Nom | Montant HT
  function orange(pages, kind) {
    var out = [], seen = {};
    pages.forEach(function (raw) {
      var t = clean(raw), i = t.indexOf("Montant HT (FCFA)");
      if (i < 0) return;
      var seg = t.slice(i + 17);
      var cut = seg.search(/Total pour \d+ lignes|Orange Côte d|N° ORANGE Formule|Login\/N°/);
      if (cut >= 0) seg = seg.slice(0, cut);
      var re = new RegExp("(\\S+) (.+?) " + AMT, "g"), m;
      while ((m = re.exec(seg + " "))) {
        var id = m[1], mid = m[2], formule = mid, nom = "";
        if (kind === "internet") {
          var parts = mid.split(" "), last = parts[parts.length - 1];
          if (parts.length > 1 && (/^\d{10}$/.test(last) || /^[a-z0-9_.@-]+$/.test(last))) { nom = last; formule = parts.slice(0, -1).join(" "); }
        } else {
          var h = mid.search(/Hybride?\b/);
          if (h >= 0) { var e = mid.indexOf(" ", h); formule = e < 0 ? mid : mid.slice(0, e); nom = e < 0 ? "" : mid.slice(e + 1); }
          formule = formule.replace(/_Orange.*$/, "");
        }
        if (seen[id] && kind === "internet") { var n2 = 2; while (seen[id + " (" + n2 + ")"]) n2++; id = id + " (" + n2 + ")"; }
        if (seen[id]) { seen[id].montant = String((+seen[id].montant || 0) + (+num(m[3]) || 0)); continue; }
        var row = { numero: id, formule: clean(formule), titulaire: cleanName(nom), montant: num(m[3]) };
        seen[id] = row; out.push(row);
      }
    });
    return out;
  }
  // MTN : page « Etat récapitulatif » → Nom | N° | Formule | Frais fixes HT | Comm. | TS | TVA | TTC
  function mtn(pages) {
    var out = [], seen = {};
    pages.forEach(function (raw) {
      var t = clean(raw), i = t.indexOf("Etat récapitulatif des Produits et Services");
      if (i < 0) return;
      var seg = t.slice(i + 43) + " ";
      var re = new RegExp("(0\\d{9}|[\\w.-]+@mtn\\.ci) ([A-Z][A-Z_]*(?: [A-Z][A-Z_]*)*) " + AMT + " " + AMT + " " + AMT + " " + AMT + " " + AMT, "g"), m, last = 0;
      while ((m = re.exec(seg))) {
        var nom = seg.slice(last, m.index); last = re.lastIndex;
        if (seen[m[1]]) continue;
        var row = { numero: m[1], titulaire: cleanName(nom).replace(/ \.$/, ""), formule: m[2], montant: num(m[3]) };
        seen[m[1]] = row; out.push(row);
      }
    });
    return out;
  }
  return { orange: orange, mtn: mtn, clean: clean, num: num };
})();
if (typeof module !== "undefined") module.exports = SpaceParsers;

(function () {
if (typeof document === "undefined") return;

// ── Thème clair et sobre par défaut ──
try { if (!localStorage.getItem("flotte_theme")) { localStorage.setItem("flotte_theme", "light"); document.documentElement.classList.add("light"); } } catch (e) {}
document.title = "Gestion Télécom – PORTEO GROUP";
function tidyChrome() {
  document.querySelectorAll(".logo-title").forEach(function (e) { e.textContent = "Gestion Télécom"; });
  var lt = document.querySelector(".login-title"); if (lt) lt.textContent = "Gestion Télécom";
  document.querySelectorAll(".stat-lbl").forEach(function (e) { e.textContent = e.textContent.replace(/^[^A-Za-zÀ-ÿ]+/, ""); });
  var t = document.getElementById("theme-toggle");
  if (t) t.textContent = document.documentElement.classList.contains("light") ? "Mode sombre" : "Mode clair";
}
tidyChrome();
var _origUpdateThemeBtn = typeof updateThemeBtn === "function" ? updateThemeBtn : null;
updateThemeBtn = function (isLight) { if (_origUpdateThemeBtn) try { _origUpdateThemeBtn(isLight); } catch (e) {} tidyChrome(); };

// Onglets de la flotte mobile MTN, sans émojis
buildNav = function () {
  var isAdmin = STATE.auth && STATE.auth.role === "admin", isRH = STATE.auth && STATE.auth.role === "rh";
  var s = stats();
  var items = [["db", "Base de données"], ["missing", "Incomplets (" + s.missing + ")"]]
    .concat(isAdmin ? [["add", "Ajouter"]] : [])
    .concat(isRH ? [["rh", "Demande RH"]] : [])
    .concat(isAdmin ? [["pending", "Demandes (" + s.pending + ")"], ["journal", "Journal"], ["facture", "Facture"], ["users", "Utilisateurs RH"], ["settings", "Paramètres"]] : []);
  var c = document.getElementById("nav-tabs");
  var cur = (c.querySelector(".active") || {}).dataset ? c.querySelector(".active").dataset.view : "db";
  c.innerHTML = items.map(function (it) {
    return '<button data-view="' + it[0] + '" onclick="showView(\'' + it[0] + '\')" class="' + (cur === it[0] ? "active" : "") + '">' + it[1] + "</button>";
  }).join("");
};

// ── Définition des espaces ──
var F = {
  numero: "Numéro", titulaire: "Titulaire", fonction: "Fonction", societe: "Société", site: "Site / chantier",
  formule: "Formule", montant: "Montant HT / mois", compte: "Compte", sim: "N° SIM", statut: "Statut", remarques: "Remarques"
};
var SPACES = {
  mtn_mobile:      { op: "MTN", label: "Flotte mobile", builtin: true, rh: true },
  mtn_internet:    { op: "MTN", label: "Internet & LS", table: "mtn_internet", parser: "mtn", cols: ["numero", "titulaire", "formule", "site", "montant"], labels: { numero: "Ligne / identifiant", titulaire: "Abonné" } },
  orange_mobile:   { op: "Orange", label: "Flotte mobile", table: "orange_mobile", parser: "orange", rh: true, cols: ["numero", "titulaire", "fonction", "societe", "site", "formule", "montant"] },
  orange_internet: { op: "Orange", label: "Internet & LS", table: "orange_internet", parser: "orange_internet", cols: ["numero", "titulaire", "formule", "site", "montant"], labels: { numero: "Login / N° ADSL", titulaire: "N° ou login associé" } },
  orange_gps:      { op: "Orange", label: "SIM GPS", table: "orange_gps", parser: "orange", cols: ["numero", "titulaire", "site", "formule", "montant"], labels: { titulaire: "Véhicule / engin", site: "Site / chantier" } }
};
var ORDER = [["MTN", ["mtn_mobile", "mtn_internet"]], ["Orange", ["orange_mobile", "orange_internet", "orange_gps"]]];
var OP_COLOR = { MTN: "var(--mtn)", Orange: "var(--orange-op)" };
var DATA = {};      // key -> {rows, loaded, loading}
var UI = {};        // key -> {tab, q, soc, limit, cmp, cmpTab}
var CUR = "mtn_mobile";
var esc2 = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
var fmtN = function (n) { n = parseInt(n, 10); return isNaN(n) ? "—" : n.toLocaleString("fr-FR"); };
var keyOf = function (n) { var s = String(n || "").trim(); return /^\+?\d[\d\s.-]{7,}$/.test(s) ? s.replace(/\D/g, "").slice(-9) : s.toLowerCase(); };
function label(sp, c) { return (sp.labels && sp.labels[c]) || F[c]; }
function isAdmin() { return STATE.auth && STATE.auth.role === "admin"; }
function visibleSpaces() { return Object.keys(SPACES).filter(function (k) { return isAdmin() || SPACES[k].rh; }); }

// ── Barre des espaces dans l'en-tête ──
function buildSpaceBar() {
  var bar = document.getElementById("space-bar");
  if (!bar) {
    bar = document.createElement("div"); bar.id = "space-bar";
    var nav = document.getElementById("nav-tabs"); nav.parentNode.insertBefore(bar, nav);
  }
  var vis = visibleSpaces();
  bar.innerHTML = ORDER.map(function (g, gi) {
    var keys = g[1].filter(function (k) { return vis.indexOf(k) >= 0; });
    if (!keys.length) return "";
    return (gi ? '<span class="sp-sep"></span>' : "") + '<div class="sp-group"><span class="sp-op"><span class="sp-dot" style="background:' + OP_COLOR[g[0]] + '"></span>' + g[0] + "</span>" +
      keys.map(function (k) { return '<button class="sp-btn' + (k === CUR ? " active" : "") + '" data-sp="' + k + '">' + SPACES[k].label + "</button>"; }).join("") + "</div>";
  }).join("");
  bar.querySelectorAll(".sp-btn").forEach(function (b) { b.onclick = function () { switchSpace(b.dataset.sp); }; });
}

function switchSpace(k) {
  CUR = k;
  try { localStorage.setItem("flotte_space", k); } catch (e) {}
  buildSpaceBar();
  var builtin = !!SPACES[k].builtin;
  document.getElementById("nav-tabs").style.display = builtin ? "" : "none";
  document.getElementById("main").style.display = builtin ? "" : "none";
  var st = document.querySelector("#app-header .stats-bar"); if (st) st.style.display = builtin ? "" : "none";
  var sm = ensureMain(); sm.style.display = builtin ? "none" : "block";
  if (!builtin) { if (!DATA[k] || !DATA[k].loaded) loadSpace(k); renderSpace(); }
  window.scrollTo(0, 0);
}

function ensureMain() {
  var sm = document.getElementById("space-main");
  if (!sm) { sm = document.createElement("div"); sm.id = "space-main"; var m = document.getElementById("main"); m.parentNode.insertBefore(sm, m.nextSibling); }
  return sm;
}

// ── Données ──
async function loadSpace(k) {
  var sp = SPACES[k]; DATA[k] = DATA[k] || { rows: [], loaded: false };
  DATA[k].loading = true; if (k === CUR) renderSpace();
  try {
    var rows = await sbSelectAll(sp.table, "uid");
    rows.sort(function (a, b) { return String(a.titulaire || a.numero).localeCompare(String(b.titulaire || b.numero)); });
    DATA[k].rows = rows; DATA[k].loaded = true; DATA[k].error = null;
  } catch (e) { DATA[k].error = e.message || String(e); }
  DATA[k].loading = false;
  if (k === CUR) renderSpace();
}
function newUid() { return "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function rowFor(sp, o) {
  var r = { uid: o.uid || newUid(), updated_at: new Date().toISOString() };
  ["numero", "titulaire", "fonction", "societe", "site", "formule", "montant", "compte", "sim", "statut", "remarques"].forEach(function (c) { r[c] = o[c] == null ? "" : String(o[c]); });
  if (!r.statut) r.statut = "Actif";
  return r;
}
async function saveRows(k, rows) {
  var sp = SPACES[k];
  for (var i = 0; i < rows.length; i += 500) {
    var res = await SB.from(sp.table).upsert(rows.slice(i, i + 500), { onConflict: "uid" });
    if (res.error) throw new Error(res.error.message);
  }
  var map = {}; DATA[k].rows.forEach(function (r) { map[r.uid] = r; });
  rows.forEach(function (r) { map[r.uid] = r; });
  DATA[k].rows = Object.keys(map).map(function (u) { return map[u]; });
}
async function archiveRows(k, rows, motif) {
  var sp = SPACES[k], now = new Date(), d = now.toLocaleDateString("fr-FR") + " " + now.toTimeString().slice(0, 5);
  var arch = rows.map(function (r) {
    return { uid: r.uid + "_" + now.getTime(), espace: k, date_retrait: d, numero: r.numero, titulaire: r.titulaire, societe: r.societe, formule: r.formule, montant: r.montant, motif: motif, retire_par: STATE.auth.name || "Administrateur", data: r };
  });
  for (var i = 0; i < arch.length; i += 500) {
    var a = await SB.from("telecom_archives").insert(arch.slice(i, i + 500));
    if (a.error) throw new Error("Archivage : " + a.error.message);
  }
  var uids = rows.map(function (r) { return r.uid; });
  for (var j = 0; j < uids.length; j += 200) {
    var del = await SB.from(sp.table).delete().in("uid", uids.slice(j, j + 200));
    if (del.error) throw new Error(del.error.message);
  }
  var set = {}; uids.forEach(function (u) { set[u] = 1; });
  DATA[k].rows = DATA[k].rows.filter(function (r) { return !set[r.uid]; });
}

// Temps réel : un autre navigateur modifie un espace → on recharge
var _spCh = null, _spTimers = {};
function startSpaceRealtime() {
  if (_spCh || typeof SB === "undefined") return;
  _spCh = SB.channel("espaces-live");
  visibleSpaces().forEach(function (k) {
    var sp = SPACES[k]; if (sp.builtin) return;
    _spCh.on("postgres_changes", { event: "*", schema: "public", table: sp.table }, function () {
      if (!DATA[k] || !DATA[k].loaded || DATA[k].busy) return;
      clearTimeout(_spTimers[k]); _spTimers[k] = setTimeout(function () { loadSpace(k); }, 900);
    });
  });
  _spCh.subscribe();
}

// ── Affichage d'un espace ──
function ui(k) { return UI[k] = UI[k] || { tab: "lignes", q: "", soc: "ALL", limit: 200, cmpTab: "new" }; }
function renderSpace() {
  var k = CUR, sp = SPACES[k]; if (sp.builtin) return;
  var sm = ensureMain(), d = DATA[k] || { rows: [] }, u = ui(k), admin = isAdmin();
  var total = d.rows.reduce(function (s, r) { return s + (parseInt(r.montant, 10) || 0); }, 0);
  var socs = {}; d.rows.forEach(function (r) { if (r.societe) socs[r.societe] = 1; });
  var tabs = [["lignes", "Lignes"]].concat(admin ? [["facture", "Importer une facture"], ["archives", "Archives"]] : []);
  sm.innerHTML =
    '<div class="sp-head"><div><div class="sp-title"><span class="sp-dot" style="background:' + OP_COLOR[sp.op] + ';width:10px;height:10px"></span>' + sp.op + " · " + sp.label + "</div>" +
    '<div class="sp-sub">' + (d.loading ? "Chargement…" : d.error ? '<span style="color:var(--red)">Erreur : ' + esc2(d.error) + "</span>" : "Base séparée, mise à jour en direct") + "</div></div>" +
    '<div class="sp-kpis"><div class="sp-kpi"><b>' + fmtN(d.rows.length) + '</b><span>Lignes</span></div><div class="sp-kpi"><b>' + fmtN(total) + '</b><span>FCFA HT / mois</span></div>' +
    (sp.cols.indexOf("societe") >= 0 ? '<div class="sp-kpi"><b>' + Object.keys(socs).length + "</b><span>Sociétés</span></div>" : "") + "</div></div>" +
    '<div class="sp-tabs">' + tabs.map(function (t) { return '<button data-t="' + t[0] + '" class="' + (u.tab === t[0] ? "active" : "") + '">' + t[1] + "</button>"; }).join("") + "</div>" +
    '<div id="sp-body"></div>';
  sm.querySelectorAll(".sp-tabs button").forEach(function (b) { b.onclick = function () { u.tab = b.dataset.t; renderSpace(); }; });
  if (u.tab === "lignes") renderLines(k);
  else if (u.tab === "facture") renderFacture(k);
  else if (u.tab === "archives") renderArchives(k);
}

function filtered(k) {
  var u = ui(k), q = u.q.toLowerCase(), rows = (DATA[k] || { rows: [] }).rows;
  return rows.filter(function (r) {
    if (u.soc !== "ALL" && r.societe !== u.soc) return false;
    if (!q) return true;
    return ["numero", "titulaire", "fonction", "societe", "site", "formule", "sim", "remarques"].some(function (c) { return String(r[c] || "").toLowerCase().indexOf(q) >= 0; });
  });
}

function renderLines(k) {
  var sp = SPACES[k], u = ui(k), admin = isAdmin(), body = document.getElementById("sp-body"), d = DATA[k] || { rows: [] };
  var socs = {}; d.rows.forEach(function (r) { if (r.societe) socs[r.societe] = 1; });
  var rows = filtered(k), shown = rows.slice(0, u.limit);
  body.innerHTML =
    '<div class="sp-toolbar"><input type="search" id="sp-q" placeholder="Rechercher un numéro, un nom, une formule…" value="' + esc2(u.q) + '">' +
    (sp.cols.indexOf("societe") >= 0 ? '<select id="sp-soc"><option value="ALL">Toutes les sociétés</option>' + Object.keys(socs).sort().map(function (s) { return "<option" + (u.soc === s ? " selected" : "") + ">" + esc2(s) + "</option>"; }).join("") + "</select>" : "") +
    (admin ? '<button class="btn btn-yellow" id="sp-add">Ajouter une ligne</button><button class="btn btn-dark" id="sp-imp">Importer Excel</button>' : "") +
    '<button class="btn btn-dark" id="sp-exp">Exporter Excel</button></div>' +
    '<div class="result-count">' + fmtN(rows.length) + " ligne(s)" + (rows.length !== d.rows.length ? " sur " + fmtN(d.rows.length) : "") + "</div>" +
    (d.rows.length ? '<div class="tbl-wrap"><table><thead><tr>' + sp.cols.map(function (c) { return "<th" + (c === "montant" ? ' class="num"' : "") + ">" + label(sp, c) + "</th>"; }).join("") + "</tr></thead><tbody>" +
      shown.map(function (r) {
        return '<tr class="' + (admin ? "sp-row-click" : "") + '" data-uid="' + esc2(r.uid) + '">' + sp.cols.map(function (c) {
          if (c === "numero") return '<td class="mono">' + esc2(r.numero) + "</td>";
          if (c === "montant") return '<td class="num">' + (r.montant ? fmtN(r.montant) : "—") + "</td>";
          return "<td>" + (esc2(r[c]) || '<span style="color:var(--muted)">—</span>') + "</td>";
        }).join("") + "</tr>";
      }).join("") + "</tbody></table></div>" +
      (rows.length > shown.length ? '<div class="sp-more"><button class="btn btn-dark" id="sp-more">Afficher plus (' + fmtN(rows.length - shown.length) + " restantes)</button></div>" : "")
      : '<div class="sp-empty">' + (d.loading ? "Chargement…" : "Aucune ligne pour l'instant." + (admin ? "<br>Importez la dernière facture (onglet « Importer une facture ») ou un fichier Excel." : "")) + "</div>") +
    '<input type="file" id="sp-file-xl" accept=".xlsx,.xls,.csv" style="display:none">';
  var qEl = document.getElementById("sp-q"), t;
  qEl.oninput = function () { clearTimeout(t); t = setTimeout(function () { u.q = qEl.value; u.limit = 200; renderLines(k); var n = document.getElementById("sp-q"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }, 200); };
  var sEl = document.getElementById("sp-soc"); if (sEl) sEl.onchange = function () { u.soc = sEl.value; renderLines(k); };
  var more = document.getElementById("sp-more"); if (more) more.onclick = function () { u.limit += 500; renderLines(k); };
  document.getElementById("sp-exp").onclick = function () { exportExcel(k, rows); };
  if (admin) {
    document.getElementById("sp-add").onclick = function () { openEdit(k, null); };
    var fx = document.getElementById("sp-file-xl");
    document.getElementById("sp-imp").onclick = function () { fx.click(); };
    fx.onchange = function () { if (fx.files[0]) importExcel(k, fx.files[0]); };
    body.querySelectorAll("tr[data-uid]").forEach(function (tr) { tr.onclick = function () { openEdit(k, tr.dataset.uid); }; });
  }
}

function exportExcel(k, rows) {
  var sp = SPACES[k];
  var aoa = [sp.cols.map(function (c) { return label(sp, c); })].concat(rows.map(function (r) { return sp.cols.map(function (c) { return c === "montant" ? (parseInt(r.montant, 10) || "") : r[c]; }); }));
  var wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), sp.label.slice(0, 30));
  XLSX.writeFile(wb, (sp.op + " " + sp.label).replace(/[^A-Za-z0-9 ]/g, "").replace(/ +/g, "_") + "_" + new Date().toISOString().slice(0, 10) + ".xlsx");
}

// ── Fiche d'une ligne (ajout / modification / retrait) ──
function openEdit(k, uid) {
  var sp = SPACES[k], r = uid ? (DATA[k].rows.find(function (x) { return x.uid === uid; }) || {}) : {};
  var fields = sp.cols.concat(["sim", "compte", "remarques"].filter(function (c) { return sp.cols.indexOf(c) < 0; }));
  var bg = document.createElement("div"); bg.className = "modal-bg open";
  bg.innerHTML = '<div class="modal"><div class="modal-header"><div class="modal-title">' + (uid ? "Modifier la ligne" : "Nouvelle ligne") + " · " + sp.op + " " + sp.label + '</div><button class="btn btn-dark btn-sm" data-x>Fermer</button></div>' +
    '<div class="grid-2">' + fields.map(function (c) {
      return '<div class="field' + (c === "remarques" ? " col-2" : "") + '"><div class="lbl">' + label(sp, c) + (c === "numero" ? ' <span class="lbl-req">*</span>' : "") + '</div><input data-f="' + c + '" value="' + esc2(r[c]) + '"' + (c === "montant" ? ' inputmode="numeric"' : "") + "></div>";
    }).join("") + "</div>" +
    '<div style="display:flex;gap:8px;justify-content:space-between;flex-wrap:wrap;margin-top:8px">' +
    (uid ? '<button class="btn btn-red" data-del>Retirer (archiver)</button>' : "<span></span>") +
    '<button class="btn btn-yellow" data-save>Enregistrer</button></div></div>';
  document.body.appendChild(bg);
  var close = function () { bg.remove(); };
  bg.querySelector("[data-x]").onclick = close;
  bg.addEventListener("click", function (e) { if (e.target === bg) close(); });
  bg.querySelector("[data-save]").onclick = async function () {
    var o = Object.assign({}, r);
    bg.querySelectorAll("[data-f]").forEach(function (i) { o[i.dataset.f] = i.value.trim(); });
    if (!o.numero) { showToast("Le numéro est obligatoire", "warn"); return; }
    o.montant = SpaceParsers.num(o.montant);
    var dup = DATA[k].rows.find(function (x) { return x.uid !== r.uid && keyOf(x.numero) === keyOf(o.numero); });
    if (dup) { showToast("Ce numéro existe déjà dans cet espace", "warn"); return; }
    this.disabled = true;
    try { DATA[k].busy = true; await saveRows(k, [rowFor(sp, o)]); close(); showToast("Ligne enregistrée"); renderSpace(); }
    catch (e) { this.disabled = false; showToast("Échec : " + e.message, "warn"); }
    DATA[k].busy = false;
  };
  var del = bg.querySelector("[data-del]");
  if (del) del.onclick = async function () {
    var motif = prompt("Motif du retrait (la ligne sera conservée dans les archives) :", "Ligne résiliée");
    if (motif === null) return;
    this.disabled = true;
    try { DATA[k].busy = true; await archiveRows(k, [r], motif || "Retrait"); close(); showToast("Ligne retirée et archivée"); renderSpace(); }
    catch (e) { this.disabled = false; showToast("Échec : " + e.message, "warn"); }
    DATA[k].busy = false;
  };
}

// ── Import Excel (ajoute ou met à jour, ne supprime jamais) ──
function importExcel(k, file) {
  var sp = SPACES[k], reader = new FileReader();
  reader.onload = async function (ev) {
    try {
      var wb = XLSX.read(ev.target.result, { type: "array" });
      var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
      var hi = aoa.findIndex(function (row) { return row.some(function (c) { return /num|msisdn|login|ligne|adsl/i.test(String(c)); }); });
      if (hi < 0) { showToast("Colonne « Numéro » introuvable dans le fichier", "warn"); return; }
      var h = aoa[hi].map(function (c) { return String(c).toLowerCase(); });
      var find = function (re) { return h.findIndex(function (c) { return re.test(c); }); };
      var idx = { numero: find(/num|msisdn|login|ligne|adsl/), titulaire: find(/nom|titulaire|utilisateur|abonn|v[ée]hicule|engin/), fonction: find(/fonction|poste/), societe: find(/soci|entit|filiale/), site: find(/site|zone|chantier|localisation/), formule: find(/formule|offre|forfait|abonnement/), montant: find(/montant|prix|co[uû]t|dotation/), sim: find(/sim|iccid/), remarques: find(/remarque|commentaire|note/) };
      if (idx.titulaire === idx.numero) idx.titulaire = -1;
      var byKey = {}; DATA[k].rows.forEach(function (r) { byKey[keyOf(r.numero)] = r; });
      var up = [], added = 0, changed = 0;
      aoa.slice(hi + 1).forEach(function (row) {
        var n = String(row[idx.numero] || "").trim(); if (!n) return;
        if (/^\d{9}$/.test(n)) n = "0" + n;
        var ex = byKey[keyOf(n)], o = Object.assign({}, ex || {}, { numero: ex ? ex.numero : n });
        Object.keys(idx).forEach(function (c) { if (c !== "numero" && idx[c] >= 0 && String(row[idx[c]]).trim() !== "") o[c] = c === "montant" ? SpaceParsers.num(row[idx[c]]) : String(row[idx[c]]).trim(); });
        ex ? changed++ : added++;
        var nr = rowFor(sp, o); byKey[keyOf(n)] = nr; up.push(nr);
      });
      if (!up.length) { showToast("Aucune ligne trouvée dans le fichier", "warn"); return; }
      if (!confirm("Importer ce fichier ?\n\n" + added + " nouvelle(s) ligne(s)\n" + changed + " ligne(s) existante(s) mise(s) à jour\n\nRien ne sera supprimé.")) return;
      DATA[k].busy = true; await saveRows(k, up); DATA[k].busy = false;
      showToast(added + " ajoutée(s), " + changed + " mise(s) à jour"); renderSpace();
    } catch (e) { DATA[k].busy = false; showToast("Import impossible : " + e.message, "warn"); }
  };
  reader.readAsArrayBuffer(file);
}

// ── Import de facture : comparer puis choisir ligne par ligne ──
async function readInvoice(k, file) {
  var sp = SPACES[k];
  if (/\.(xlsx|xls|csv)$/i.test(file.name)) {
    var wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
    var hi = aoa.findIndex(function (row) { return row.some(function (c) { return /num|msisdn|login|ligne|adsl/i.test(String(c)); }); });
    if (hi < 0) throw new Error("Colonne « Numéro » introuvable");
    var h = aoa[hi].map(function (c) { return String(c).toLowerCase(); });
    var f = function (re) { return h.findIndex(function (c) { return re.test(c); }); };
    var iN = f(/num|msisdn|login|ligne|adsl/), iT = f(/nom|utilisateur|abonn/), iF = f(/formule|offre|forfait/), iM = f(/montant|ht|prix/);
    return aoa.slice(hi + 1).filter(function (r) { return String(r[iN]).trim(); }).map(function (r) {
      return { numero: String(r[iN]).trim(), titulaire: iT >= 0 ? String(r[iT]).trim() : "", formule: iF >= 0 ? String(r[iF]).trim() : "", montant: iM >= 0 ? SpaceParsers.num(r[iM]) : "" };
    });
  }
  if (typeof pdfjsLib === "undefined") throw new Error("Lecteur PDF non chargé");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  var pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise, pages = [];
  var status = document.getElementById("sp-inv-status");
  for (var p = 1; p <= pdf.numPages; p++) {
    var page = await pdf.getPage(p), tc = await page.getTextContent();
    var txt = tc.items.map(function (it) { return it.str; }).join(" ");
    // les factures Orange ne listent les lignes que dans le récapitulatif : on s'arrête aux annexes
    if (/Annexe à la facture/.test(txt) && pages.some(function (t) { return /Total pour \d+ lignes/.test(t); })) break;
    pages.push(txt);
    if (status && p % 10 === 0) status.textContent = "Lecture de la page " + p + " / " + pdf.numPages + "…";
  }
  return sp.parser === "mtn" ? SpaceParsers.mtn(pages) : SpaceParsers.orange(pages, sp.parser === "orange_internet" ? "internet" : "mobile");
}

function compare(k, inv) {
  var base = DATA[k].rows, bm = {}, im = {};
  base.forEach(function (r) { bm[keyOf(r.numero)] = r; });
  inv.forEach(function (r) { im[keyOf(r.numero)] = r; });
  var res = { new: [], gone: [], diff: [], same: [] };
  inv.forEach(function (r) {
    var b = bm[keyOf(r.numero)];
    if (!b) res.new.push({ inv: r });
    else if (r.montant && b.montant && String(r.montant) !== String(b.montant)) res.diff.push({ inv: r, base: b });
    else res.same.push({ inv: r, base: b });
  });
  base.forEach(function (b) { if (!im[keyOf(b.numero)]) res.gone.push({ base: b }); });
  return res;
}

function renderFacture(k) {
  var sp = SPACES[k], u = ui(k), body = document.getElementById("sp-body");
  var c = u.cmp;
  body.innerHTML =
    '<div class="card" style="margin-bottom:14px"><div class="card-title">Importer la facture ' + sp.op + " · " + sp.label + "</div>" +
    '<div class="sp-note">PDF de l\'opérateur ou export Excel. Rien n\'est modifié automatiquement : vous choisissez ensuite ligne par ligne.</div>' +
    '<label class="upload-zone" style="display:block"><div class="upload-label">Choisir la facture</div><div class="upload-hint">PDF, Excel ou CSV</div><input type="file" id="sp-inv" accept=".pdf,.xlsx,.xls,.csv" style="display:none"></label>' +
    '<div id="sp-inv-status" class="sp-note" style="margin-top:10px">' + (c ? esc2(c.file) + " — " + fmtN(c.count) + " lignes lues, " + fmtN(c.total) + " FCFA HT" : "") + "</div></div>" +
    '<div id="sp-cmp"></div>';
  var inp = document.getElementById("sp-inv");
  inp.onchange = async function () {
    var file = inp.files[0]; if (!file) return;
    var st = document.getElementById("sp-inv-status"); st.textContent = "Lecture de la facture…";
    try {
      if (!DATA[k].loaded) await loadSpace(k);
      var inv = await readInvoice(k, file);
      if (!inv.length) { st.innerHTML = '<span style="color:var(--red)">Aucune ligne reconnue dans ce fichier. Vérifiez qu\'il s\'agit bien d\'une facture ' + sp.op + " " + sp.label + ", ou utilisez l'export Excel de l'opérateur.</span>"; return; }
      var total = inv.reduce(function (s, r) { return s + (parseInt(r.montant, 10) || 0); }, 0);
      u.cmp = { file: file.name, count: inv.length, total: total, res: compare(k, inv) };
      u.cmpTab = u.cmp.res.new.length ? "new" : u.cmp.res.gone.length ? "gone" : u.cmp.res.diff.length ? "diff" : "same";
      renderFacture(k);
    } catch (e) { st.innerHTML = '<span style="color:var(--red)">Lecture impossible : ' + esc2(e.message) + "</span>"; }
  };
  if (c) renderCompare(k);
}

function renderCompare(k) {
  var sp = SPACES[k], u = ui(k), res = u.cmp.res, box = document.getElementById("sp-cmp");
  var cards = [["new", "Nouvelles", "sur la facture, absentes de la base", "var(--green)"], ["gone", "Absentes", "dans la base, pas sur la facture", "var(--red)"], ["diff", "Montant différent", "", "var(--orange)"], ["same", "Identiques", "", "var(--blue)"]];
  var list = res[u.cmpTab];
  var actions = { new: "Ajouter à la base", gone: "Retirer (archiver)", diff: "Prendre le montant de la facture" };
  box.innerHTML = '<div class="sp-cmp-cards">' + cards.map(function (c) {
    return '<button class="sp-cmp-card' + (u.cmpTab === c[0] ? " active" : "") + '" data-c="' + c[0] + '"><b style="color:' + c[3] + '">' + res[c[0]].length + "</b><span>" + c[1] + (c[2] ? "<br>" + c[2] : "") + "</span></button>";
  }).join("") + "</div>" +
    (u.cmpTab === "gone" ? '<div class="sp-note">Ces lignes restent dans la base tant que vous ne les retirez pas. Retirées, elles sont conservées dans les archives.</div>' : "") +
    (actions[u.cmpTab] && list.length ? '<div class="sp-toolbar"><label style="display:flex;gap:6px;align-items:center;font-size:13px;color:var(--muted)"><input type="checkbox" id="sp-all" style="width:16px;height:16px"> Tout sélectionner</label><span id="sp-sel" class="sp-note" style="margin:0">0 sélectionnée</span><span style="flex:1"></span><button class="btn btn-yellow" id="sp-apply">' + actions[u.cmpTab] + "</button></div>" : "") +
    (list.length ? '<div class="tbl-wrap"><table><thead><tr>' + (actions[u.cmpTab] ? "<th></th>" : "") + "<th>" + label(sp, "numero") + "</th><th>" + label(sp, "titulaire") + "</th><th>Formule</th>" +
      (u.cmpTab === "diff" ? '<th class="num">Base</th><th class="num">Facture</th>' : '<th class="num">Montant HT</th>') + "</tr></thead><tbody>" +
      list.slice(0, 1500).map(function (it, i) {
        var r = it.inv || it.base, b = it.base || {};
        return "<tr>" + (actions[u.cmpTab] ? '<td><input type="checkbox" class="sp-chk" data-i="' + i + '" style="width:16px;height:16px"></td>' : "") +
          '<td class="mono">' + esc2(r.numero) + "</td><td>" + (esc2(b.titulaire || r.titulaire) || "—") + "</td><td>" + (esc2(r.formule || b.formule) || "—") + "</td>" +
          (u.cmpTab === "diff" ? '<td class="num">' + fmtN(b.montant) + '</td><td class="num"><b>' + fmtN(it.inv.montant) + "</b></td>" : '<td class="num">' + fmtN(r.montant) + "</td>") + "</tr>";
      }).join("") + "</tbody></table></div>" + (list.length > 1500 ? '<div class="sp-note">Affichage limité aux 1 500 premières lignes ; « Tout sélectionner » les inclut toutes.</div>' : "")
      : '<div class="sp-empty">Rien dans cette catégorie.</div>');
  box.querySelectorAll(".sp-cmp-card").forEach(function (b) { b.onclick = function () { u.cmpTab = b.dataset.c; renderCompare(k); }; });
  var all = document.getElementById("sp-all"), sel = document.getElementById("sp-sel");
  var count = function () { var n = all && all.checked ? list.length : box.querySelectorAll(".sp-chk:checked").length; if (sel) sel.textContent = n + " sélectionnée" + (n > 1 ? "s" : ""); };
  if (all) all.onchange = function () { box.querySelectorAll(".sp-chk").forEach(function (c) { c.checked = all.checked; }); count(); };
  box.querySelectorAll(".sp-chk").forEach(function (c) { c.onchange = function () { if (!c.checked && all) all.checked = false; count(); }; });
  var ap = document.getElementById("sp-apply");
  if (ap) ap.onclick = async function () {
    var picked = all && all.checked ? list.slice() : Array.from(box.querySelectorAll(".sp-chk:checked")).map(function (c) { return list[+c.dataset.i]; });
    if (!picked.length) { showToast("Sélectionnez au moins une ligne", "warn"); return; }
    if (!confirm(actions[u.cmpTab] + " : " + picked.length + " ligne(s) ?")) return;
    ap.disabled = true; DATA[k].busy = true;
    try {
      if (u.cmpTab === "new") await saveRows(k, picked.map(function (it) { return rowFor(sp, Object.assign({}, it.inv, { remarques: "Ajoutée depuis la facture " + u.cmp.file })); }));
      if (u.cmpTab === "diff") await saveRows(k, picked.map(function (it) { return rowFor(sp, Object.assign({}, it.base, { montant: it.inv.montant, formule: it.inv.formule || it.base.formule })); }));
      if (u.cmpTab === "gone") await archiveRows(k, picked.map(function (it) { return it.base; }), "Absente de la facture " + u.cmp.file);
      var set = new Set(picked);
      res[u.cmpTab] = list.filter(function (it) { return !set.has(it); });
      if (u.cmpTab !== "gone") picked.forEach(function (it) { res.same.push({ inv: it.inv, base: it.base || it.inv }); });
      showToast(picked.length + " ligne(s) traitée(s)");
      renderSpace();
    } catch (e) { ap.disabled = false; showToast("Échec : " + e.message, "warn"); }
    DATA[k].busy = false;
  };
}

async function renderArchives(k) {
  var sp = SPACES[k], body = document.getElementById("sp-body");
  body.innerHTML = '<div class="sp-empty">Chargement des archives…</div>';
  var r = await SB.from("telecom_archives").select("*").eq("espace", k).order("uid", { ascending: false }).limit(1000);
  if (ui(k).tab !== "archives" || CUR !== k) return;
  if (r.error) { body.innerHTML = '<div class="sp-empty">Erreur : ' + esc2(r.error.message) + "</div>"; return; }
  var rows = r.data || [];
  body.innerHTML = rows.length ? '<div class="result-count">' + rows.length + ' ligne(s) retirée(s)</div><div class="tbl-wrap"><table><thead><tr><th>Date</th><th>' + label(sp, "numero") + "</th><th>" + label(sp, "titulaire") + '</th><th>Formule</th><th class="num">Montant HT</th><th>Motif</th><th></th></tr></thead><tbody>' +
    rows.map(function (a, i) { return '<tr><td>' + esc2(a.date_retrait) + '</td><td class="mono">' + esc2(a.numero) + "</td><td>" + (esc2(a.titulaire) || "—") + "</td><td>" + (esc2(a.formule) || "—") + '</td><td class="num">' + fmtN(a.montant) + "</td><td>" + esc2(a.motif) + '</td><td><button class="btn btn-dark btn-sm" data-r="' + i + '">Remettre</button></td></tr>'; }).join("") + "</tbody></table></div>"
    : '<div class="sp-empty">Aucune ligne archivée dans cet espace.</div>';
  body.querySelectorAll("[data-r]").forEach(function (b) {
    b.onclick = async function () {
      var a = rows[+b.dataset.r], o = Object.assign({}, a.data || {}, { numero: a.numero });
      if (DATA[k].rows.some(function (x) { return keyOf(x.numero) === keyOf(a.numero); })) { showToast("Ce numéro est déjà dans la base", "warn"); return; }
      b.disabled = true;
      try { await saveRows(k, [rowFor(sp, o)]); await SB.from("telecom_archives").delete().eq("uid", a.uid); showToast("Ligne remise dans la base"); renderArchives(k); }
      catch (e) { b.disabled = false; showToast("Échec : " + e.message, "warn"); }
    };
  });
}

// ── Branchement sur l'application ──
var _origStartApp = startApp;
startApp = function () {
  _origStartApp.apply(this, arguments);
  tidyChrome(); buildNav();
  var saved = null; try { saved = localStorage.getItem("flotte_space"); } catch (e) {}
  CUR = saved && SPACES[saved] && visibleSpaces().indexOf(saved) >= 0 ? saved : "mtn_mobile";
  buildSpaceBar(); switchSpace(CUR);
  startSpaceRealtime();
};
var _origLogout = logout;
logout = async function () {
  if (_spCh) { try { SB.removeChannel(_spCh); } catch (e) {} _spCh = null; }
  DATA = {}; UI = {}; CUR = "mtn_mobile";
  var sm = document.getElementById("space-main"); if (sm) { sm.style.display = "none"; sm.innerHTML = ""; }
  document.getElementById("nav-tabs").style.display = ""; document.getElementById("main").style.display = "";
  var st = document.querySelector("#app-header .stats-bar"); if (st) st.style.display = "";
  return _origLogout.apply(this, arguments);
};
window.FlotteSpaces = { switchSpace: switchSpace, SPACES: SPACES, DATA: DATA };
})();
