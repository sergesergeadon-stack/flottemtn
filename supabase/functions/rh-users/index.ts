// Gestion des comptes RH — réservé à l'administrateur.
// Actions : list | create | delete | set_password
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  // Vérifier l'appelant
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: who, error: whoErr } = await admin.auth.getUser(token);
  if (whoErr || !who?.user) return json({ error: "Session invalide" }, 401);
  const { data: me } = await admin
    .from("flotte_profiles").select("role").eq("user_id", who.user.id).single();
  if (!me || me.role !== "admin") return json({ error: "Réservé à l'administrateur" }, 403);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return json({ error: "Requête invalide" }, 400); }
  const action = String(body.action || "");

  if (action === "list") {
    const { data, error } = await admin
      .from("flotte_profiles").select("*").order("company").order("name");
    if (error) return json({ error: error.message }, 500);
    return json({ users: data });
  }

  if (action === "create") {
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const name = String(body.name || "").trim();
    const company = String(body.company || "").trim();
    const role = body.role === "admin" ? "admin" : "rh";
    if (!email || !name || (role === "rh" && !company)) return json({ error: "Nom, email et société obligatoires" }, 400);
    if (password.length < 8) return json({ error: "Mot de passe trop court (8 caractères minimum)" }, 400);
    const { data: created, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { name, company },
    });
    if (error) {
      const msg = /already/i.test(error.message) ? "Cet email a déjà un compte" : error.message;
      return json({ error: msg }, 400);
    }
    const { error: pErr } = await admin.from("flotte_profiles").insert({
      user_id: created.user.id, email, name, company, role,
    });
    if (pErr) {
      await admin.auth.admin.deleteUser(created.user.id);
      return json({ error: pErr.message }, 500);
    }
    return json({ ok: true, user_id: created.user.id });
  }

  if (action === "delete") {
    const id = String(body.user_id || "");
    if (!id) return json({ error: "user_id manquant" }, 400);
    if (id === who.user.id) return json({ error: "Vous ne pouvez pas supprimer votre propre compte" }, 400);
    const { error } = await admin.auth.admin.deleteUser(id);
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }

  if (action === "set_password") {
    const id = String(body.user_id || "");
    const password = String(body.password || "");
    if (!id || password.length < 8) return json({ error: "Mot de passe trop court (8 caractères minimum)" }, 400);
    const { error } = await admin.auth.admin.updateUserById(id, { password });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }

  return json({ error: "Action inconnue" }, 400);
});
