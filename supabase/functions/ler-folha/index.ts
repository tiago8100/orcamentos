// Orçamentos Auto — função do servidor (no Supabase chama-se "quick-processor")
// 1) Leitura das folhas: envia o pedido da app ao Gemini (segredo GEMINI_API_KEY).
//    O Groq (segredo GROQ_API_KEY, opcional) corre logo ao lado do Gemini. Se nenhum responder a tempo, lança também a Mistral (MISTRAL_API_KEY, opcional)
//    e o modelo leve do Gemini, e devolve a primeira resposta boa. Cada leitura fica registada na tabela leituras.
// 2) Gestão de utilizadores (só administradores): criar, repor password, desativar, reativar e eliminar.
// As chaves nunca chegam aos telemóveis.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: { ...cors, "Content-Type": "application/json" },
  });
const URL_SB = Deno.env.get("SUPABASE_URL")!;

// Chave de serviço (só existe no servidor)
function serviceKey(): string {
  const k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (k) return k;
  try { const all = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); return all.default ?? Object.values(all)[0] ?? ""; }
  catch { return ""; }
}
function svcHeaders(): Record<string, string> {
  const k = serviceKey();
  const h: Record<string, string> = { apikey: k, "Content-Type": "application/json" };
  if (!k.startsWith("sb_")) h.Authorization = `Bearer ${k}`;   // chave antiga (JWT)
  return h;
}

async function adminAction(callerId: string, p: Record<string, unknown>) {
  if (!serviceKey()) return json({ error: { message: "Falta a chave de serviço no servidor." } }, 500);
  // quem pede tem de ser administrador ativo
  const pr = await fetch(`${URL_SB}/rest/v1/perfis?id=eq.${callerId}&select=papel,ativo`, { headers: svcHeaders() });
  const me = pr.ok ? (await pr.json())?.[0] : null;
  if (!me || me.papel !== "admin" || me.ativo === false) return json({ error: { message: "Só um administrador pode gerir utilizadores." } }, 403);

  const action = String(p.action);
  const id = p.id ? String(p.id).replace(/[^a-f0-9-]/gi, "") : "";
  if ((action === "desativar" || action === "eliminar") && id === callerId) return json({ error: { message: action === "eliminar" ? "Não te podes eliminar a ti próprio." : "Não te podes desativar a ti próprio." } }, 400);

  if (action === "criar") {
    const email = String(p.email ?? "").trim(), password = String(p.password ?? ""), nome = String(p.nome ?? "").trim();
    if (!email || password.length < 6) return json({ error: { message: "Indica o email e uma password com pelo menos 6 caracteres." } }, 400);
    const r = await fetch(`${URL_SB}/auth/v1/admin/users`, { method: "POST", headers: svcHeaders(),
      body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { nome: nome || email.split("@")[0] } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: { message: /already|exists|registered/i.test(JSON.stringify(j)) ? "Já existe um utilizador com esse email." : (j.msg || j.message || "Não foi possível criar o utilizador.") } }, r.status);
    return json({ id: j.id ?? j.user?.id });
  }
  if (!id) return json({ error: { message: "Falta o utilizador." } }, 400);
  if (action === "password") {
    const password = String(p.password ?? "");
    if (password.length < 6) return json({ error: { message: "A password tem de ter pelo menos 6 caracteres." } }, 400);
    const r = await fetch(`${URL_SB}/auth/v1/admin/users/${id}`, { method: "PUT", headers: svcHeaders(), body: JSON.stringify({ password }) });
    return r.ok ? json({ ok: true }) : json({ error: { message: "Não foi possível mudar a password." } }, r.status);
  }
  if (action === "desativar" || action === "reativar") {
    const ativo = action === "reativar";
    const r = await fetch(`${URL_SB}/auth/v1/admin/users/${id}`, { method: "PUT", headers: svcHeaders(),
      body: JSON.stringify({ ban_duration: ativo ? "none" : "876000h" }) });
    if (!r.ok) return json({ error: { message: "Não foi possível alterar o acesso." } }, r.status);
    await fetch(`${URL_SB}/rest/v1/perfis?id=eq.${id}`, { method: "PATCH", headers: svcHeaders(), body: JSON.stringify({ ativo }) });
    return json({ ok: true, ativo });
  }
  if (action === "eliminar") {
    const destino = p.destino ? String(p.destino).replace(/[^a-f0-9-]/gi, "") : null;
    // 1. orçamentos: passam para outro utilizador ou são apagados
    const r1 = await fetch(`${URL_SB}/rest/v1/rpc/eliminar_utilizador`, { method: "POST", headers: svcHeaders(),
      body: JSON.stringify({ alvo: id, destino }) });
    const res = await r1.json().catch(() => ({}));
    if (!r1.ok) return json({ error: { message: res.message || "Não foi possível tratar os orçamentos deste utilizador." } }, r1.status);
    // 2. fotos e exportações
    const fich: string[] = res.ficheiros ?? [];
    for (let i = 0; i < fich.length; i += 500) {
      await fetch(`${URL_SB}/storage/v1/object/fotos`, { method: "DELETE", headers: svcHeaders(),
        body: JSON.stringify({ prefixes: fich.slice(i, i + 500) }) });
    }
    // 3. a conta (o perfil e as partilhas saem com ela)
    const r3 = await fetch(`${URL_SB}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: svcHeaders() });
    if (!r3.ok) return json({ error: { message: "Os orçamentos foram tratados, mas não foi possível apagar a conta. Tenta outra vez." } }, r3.status);
    return json({ ok: true, orcamentos: res.orcamentos ?? 0, ficheiros: fich.length });
  }
  return json({ error: { message: "Ação desconhecida." } }, 400);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: { message: "Método não permitido" } }, 405);

  // 1. Só utilizadores com sessão iniciada
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const apikey = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  const r0 = await fetch(`${URL_SB}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey } });
  const user = r0.ok ? await r0.json() : null;
  if (!user?.id) return json({ error: { message: "Sessão inválida. Entra outra vez na app." } }, 401);

  let payload: Record<string, unknown>;
  try { payload = await req.json(); } catch { return json({ error: { message: "Pedido inválido" } }, 400); }

  // 2. Gestão de utilizadores
  if (payload.action) return adminAction(user.id, payload);

  // 3. Leitura da folha — "corrida": começa pelo Gemini; se não responder em HEDGE_MS (ou der erro passageiro),
  //    lança também a Mistral e o modelo leve do Gemini, e fica com a primeira resposta boa.
  const t0 = Date.now();
  const fornecedor = String(payload.fornecedor || "auto");
  const temMistral = !!Deno.env.get("MISTRAL_API_KEY");
  const temGroq = !!Deno.env.get("GROQ_API_KEY");
  const key = Deno.env.get("GEMINI_API_KEY");
  const body = payload.body as GemBody;
  if (fornecedor === "mistral" && !temMistral) return json({ error: { message: "Falta configurar o segredo MISTRAL_API_KEY no Supabase." } }, 500);
  if (fornecedor === "groq" && !temGroq) return json({ error: { message: "Falta configurar o segredo GROQ_API_KEY no Supabase." } }, 500);
  if (!key && !temMistral && !temGroq) return json({ error: { message: "Falta configurar o segredo GEMINI_API_KEY no Supabase." } }, 500);
  const modelo = String(payload.model || "gemini-flash-latest").replace(/^models\//, "").replace(/[^a-zA-Z0-9.\-]/g, "");
  const leve = /lite/i.test(modelo) ? "gemini-flash-latest" : "gemini-flash-lite-latest";
  const ctl = new AbortController();

  const gemini = async (m: string): Promise<Res> => {
    const t = Date.now();
    try {
      const r = await fetchLimite(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key! }, body: JSON.stringify(body ?? {}),
      }, GEMINI_MS, ctl.signal);
      return { ok: r.ok, status: r.status, text: await r.text(), fonte: m, ms: Date.now() - t };
    } catch (e) {
      const tempo = (e as Error).name === "TimeoutError";
      return { ok: false, status: tempo ? 504 : 503, text: erroTxt(tempo ? `O ${m} não respondeu em ${GEMINI_MS / 1000} s.` : "Sem ligação ao Gemini: " + e), fonte: m, ms: Date.now() - t };
    }
  };
  const mistral = async (): Promise<Res> => { const t = Date.now(); const r = await lerMistral(body, ctl.signal); return { ...r, ms: Date.now() - t }; };
  const groq = async (): Promise<Res> => { const t = Date.now(); const r = await lerOpenAI(PROVS.groq(), body, ctl.signal); return { ...r, ms: Date.now() - t }; };

  const res = await new Promise<{ ok?: Res; erros: Res[] }>((fim) => {
    const erros: Res[] = [];
    let ativos = 0, acabou = false, mistralFoi = false, leveFoi = false, groqFoi = false;
    let hedge: number | undefined;
    const termina = (ok?: Res) => { if (acabou) return; acabou = true; clearTimeout(hedge); fim({ ok, erros }); };
    const verifica = () => { if (ativos === 0 && hedge === undefined) termina(); };
    const lanca = (p: Promise<Res>) => {
      ativos++;
      p.then((r) => {
        ativos--;
        if (acabou) return;
        if (r.ok) return termina(r);
        erros.push(r);
        // erro que não é de sobrecarga no modelo principal (ex.: configuração do raciocínio): a app trata
        if (r.fonte === modelo && !passageiro(r.status) && ativos === 0) return termina();
        reserva();
        verifica();
      });
    };
    const reserva = () => {
      clearTimeout(hedge); hedge = undefined;
      if (fornecedor === "gemini" || fornecedor === "mistral" || fornecedor === "groq") return;
      if (temGroq && !groqFoi) { groqFoi = true; lanca(groq()); }
      if (temMistral && !mistralFoi) { mistralFoi = true; lanca(mistral()); }
      if (key && !leveFoi) { leveFoi = true; lanca(gemini(leve)); }
    };
    if (fornecedor === "groq") { groqFoi = true; lanca(groq()); return; }
    if (fornecedor === "mistral") { mistralFoi = true; lanca(mistral()); return; }
    if (!key) { reserva(); return; }
    lanca(gemini(modelo));
    // o Groq é muito rápido: corre logo ao lado do Gemini e fica a primeira resposta boa
    if (fornecedor === "auto" && temGroq) { groqFoi = true; lanca(groq()); }
    if (fornecedor !== "gemini") hedge = setTimeout(() => { hedge = undefined; reserva(); }, HEDGE_MS);
  });
  ctl.abort();   // cancela os pedidos que ainda estiverem a correr

  // registo da leitura (para o diagnóstico no ecrã de administração)
  const fim = res.ok ?? res.erros.find((e) => e.fonte === modelo) ?? res.erros[0];
  regista({
    utilizador: user.id, fonte: res.ok ? res.ok.fonte : null, estado: res.ok ? 200 : (fim?.status ?? 0), ms: Date.now() - t0,
    erro: res.ok ? null : resumoErro(fim?.text ?? ""),
    detalhe: [...res.erros, ...(res.ok ? [res.ok] : [])].map((r) => ({ fonte: r.fonte, estado: r.status, ms: r.ms, erro: r.ok ? undefined : resumoErro(r.text) })),
  });

  if (res.ok) return json(res.ok.text, 200);
  if (!fim) return json({ error: { message: "Sem resposta dos serviços de leitura." } }, 503);
  if (!passageiro(fim.status)) return json(fim.text, fim.status);
  const varios = res.erros.length > 1 ? "Todos os serviços de leitura estão ocupados neste momento. " : "";
  return json({ error: { message: varios + res.erros.map((e) => `${e.fonte}: ${resumoErro(e.text)}`).join(" · ") } }, fim.status);
});

/* ---------- utilitários da leitura ---------- */
type Res = { ok: boolean; status: number; text: string; fonte: string; ms?: number };
const HEDGE_MS = Number(Deno.env.get("LEITURA_HEDGE_MS")) || 12000;     // espera pelo Gemini antes de lançar a reserva
const GEMINI_MS = Number(Deno.env.get("LEITURA_GEMINI_MS")) || 50000;    // tempo máximo de cada pedido ao Gemini
const MISTRAL_MS = Number(Deno.env.get("LEITURA_MISTRAL_MS")) || 50000;
const GROQ_MS = Number(Deno.env.get("LEITURA_GROQ_MS")) || 30000;   // tempo máximo de cada pedido à Mistral
const passageiro = (st: number) => [0, 408, 429, 500, 502, 503, 504].includes(st);
const erroTxt = (m: string) => JSON.stringify({ error: { message: m } });
function resumoErro(t: string): string {
  try { const j = JSON.parse(t); return String(j.error?.message ?? j.message ?? t).slice(0, 200); } catch { return String(t).slice(0, 200); }
}
async function fetchLimite(url: string, init: RequestInit, ms: number, pai: AbortSignal): Promise<Response> {
  return await fetch(url, { ...init, signal: AbortSignal.any([pai, AbortSignal.timeout(ms)]) });
}
function regista(linha: Record<string, unknown>) {
  if (!serviceKey()) return;
  const p = fetch(`${URL_SB}/rest/v1/leituras`, { method: "POST", headers: { ...svcHeaders(), Prefer: "return=minimal" }, body: JSON.stringify(linha) })
    .then(() => {}, () => {});
  // deixa o registo terminar depois de responder à app
  (globalThis as any).EdgeRuntime?.waitUntil?.(p);
}

/* ---------- Mistral (reserva) ---------- */
type GemPart = { text?: string; inline_data?: { mime_type: string; data: string }; inlineData?: { mimeType: string; data: string } };
type GemBody = { contents?: { parts?: GemPart[] }[]; generationConfig?: { responseSchema?: unknown; temperature?: number } };

// O esquema do Gemini (OBJECT, STRING, nullable…) passa para JSON Schema normal.
function paraJsonSchema(s: any): any {
  if (!s || typeof s !== "object") return s;
  const out: any = {};
  const t = s.type ? String(s.type).toLowerCase() : undefined;
  if (t) out.type = s.nullable ? [t, "null"] : t;
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum;
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, paraJsonSchema(v)]));
  if (s.required) out.required = s.required;
  if (s.items) out.items = paraJsonSchema(s.items);
  if (t === "object") out.additionalProperties = false;
  return out;
}

type Prov = { nome: string; fonte: string; url: string; chave: string; modelos: string[]; ms: number };
const PROVS: Record<string, () => Prov> = {
  mistral: () => ({ nome: "Mistral", fonte: "mistral", url: "https://api.mistral.ai/v1/chat/completions", chave: "MISTRAL_API_KEY",
    modelos: lista(Deno.env.get("MISTRAL_MODEL") || "mistral-medium-latest,mistral-small-latest"), ms: MISTRAL_MS }),
  groq: () => ({ nome: "Groq", fonte: "groq", url: "https://api.groq.com/openai/v1/chat/completions", chave: "GROQ_API_KEY",
    modelos: lista(Deno.env.get("GROQ_MODEL") || "qwen/qwen3.6-27b,meta-models/muse-spark-open,meta-llama/llama-4-scout-17b-16e-instruct"), ms: GROQ_MS }),
};
const lista = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
const lerMistral = (body: GemBody, sinal: AbortSignal) => lerOpenAI(PROVS.mistral(), body, sinal);

async function lerOpenAI(pv: Prov, body: GemBody, sinal: AbortSignal): Promise<Res> {
  const key = Deno.env.get(pv.chave)!;
  const MISTRAL_MS = pv.ms;
  const parts = body?.contents?.[0]?.parts ?? [];
  const texto = parts.filter((p) => p.text).map((p) => p.text).join("\n");
  const imagens = parts.filter((p) => p.inline_data || p.inlineData).map((p) => {
    const d = p.inline_data ? { m: p.inline_data.mime_type, b: p.inline_data.data } : { m: p.inlineData!.mimeType, b: p.inlineData!.data };
    return { type: "image_url", image_url: `data:${d.m};base64,${d.b}` };
  });
  const schema = paraJsonSchema(body?.generationConfig?.responseSchema);
  const prompt = texto + (schema ? "\n\nResponde só com um objeto JSON que siga este esquema:\n" + JSON.stringify(schema) : "");
  const modelos = pv.modelos;
  let ult = { status: 503, text: "" };
  for (const modelo of modelos) {
    for (const rf of schema ? [{ type: "json_schema", json_schema: { name: "orcamento", schema, strict: false } }, { type: "json_object" }] : [{ type: "json_object" }]) {
      let r: Response;
      try {
        r = await fetchLimite(pv.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: modelo, temperature: 0, response_format: rf,
            messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...imagens] }] }),
        }, MISTRAL_MS, sinal);
      } catch (e) {
        const tempo = (e as Error).name === "TimeoutError";
        // sem resposta: não vale a pena tentar outro modelo da Mistral (a app está à espera)
        return { ok: false, status: tempo ? 504 : 503, fonte: pv.fonte, text: erroTxt(tempo ? `${pv.nome} não respondeu em ${MISTRAL_MS / 1000} s.` : `Sem ligação a ${pv.nome}: ` + e) };
      }
      const t = await r.text();
      if (r.ok) {
        const j = JSON.parse(t);
        let out = String(j.choices?.[0]?.message?.content ?? "");
        out = out.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
        const a = out.indexOf("{"), b = out.lastIndexOf("}");
        if (a > 0 && b > a) out = out.slice(a, b + 1);
        // devolve no mesmo formato do Gemini, para a app não ter de mudar
        return { ok: true, status: 200, fonte: pv.fonte, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] }, finishReason: j.choices?.[0]?.finish_reason }],
          modelVersion: `${j.model || modelo} (${pv.nome})`, usageMetadata: {} }) };
      }
      ult = { status: r.status, text: t };
      if (r.status === 401) return { ok: false, status: 500, fonte: pv.fonte, text: erroTxt(`A chave de ${pv.nome} (${pv.chave}) não é válida.`) };
      if (r.status === 404) break;                        // modelo não existe → tenta o modelo seguinte
      if (r.status !== 400 && r.status !== 422) break;   // formato não aceite → tenta o seguinte; outro erro → muda de modelo
    }
  }
  let msg = ult.text; try { const e = JSON.parse(ult.text); msg = e.message || e.error?.message || msg; } catch { /* texto */ }
  // 404 ou 400 de todos os modelos = configuração; para a corrida conta como passageiro (os outros continuam)
  return { ok: false, status: ult.status >= 400 && ult.status !== 404 ? ult.status : 503, fonte: pv.fonte, text: erroTxt(`${pv.nome}: ` + String(msg).slice(0, 300)) };
}
