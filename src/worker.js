var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/worker.js
var OFFICIAL_URL = "https://studio.engfoster.com.br";
var ASAAS_URL = {
  sandbox: "https://api-sandbox.asaas.com/v3",
  production: "https://api.asaas.com/v3"
};
var PLAN_DAYS = { monthly: 31, yearly: 366 };
var PLAN_CYCLE = { monthly: "MONTHLY", yearly: "YEARLY" };
var PAID = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"];
var REVERSED = ["REFUNDED", "REFUND_REQUESTED", "REFUND_IN_PROGRESS", "CHARGEBACK_REQUESTED", "CHARGEBACK_DISPUTE", "AWAITING_CHARGEBACK_REVERSAL"];
var ABANDON_DAYS = 3;
var EXPIRE_DAYS = 15;
var CRON_BATCH = 12;
var LAUNCH_END = "2026-12-31";
var PRICES = {
  monthly: { launch: 9.9, official: 14.9 },
  yearly: { launch: 79.9, official: 119.9 },
  lifetime: { launch: 97, official: 197 }
};
var LIFETIME_INST = { count: 6, launch: 17.9, official: 35.9 };
var LIFETIME_UNTIL = "2099-12-31";
var AFF_PCT = 20;
var AFF_MONTHLY_MAX = 6;
function launchEnd(env) {
  return env.LAUNCH_END || LAUNCH_END;
}
function isLaunch(env) {
  return todayBR() <= launchEnd(env);
}
function priceOf(env, plan) {
  const p = PRICES[plan];
  return isLaunch(env) ? p.launch : p.official;
}
function instValue(env) {
  return isLaunch(env) ? LIFETIME_INST.launch : LIFETIME_INST.official;
}
var worker_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.hostname.startsWith("foster-teleprompter-pro.")) {
      return Response.redirect(OFFICIAL_URL + url.pathname + url.search, 301);
    }
    if (url.hostname.startsWith("foster-studio.") && url.hostname.endsWith(".workers.dev") && !url.pathname.startsWith("/api/") && url.pathname !== "/webhook") {
      return Response.redirect(OFFICIAL_URL + url.pathname + url.search, 301);
    }
    if (url.pathname === "/webhook" && request.method === "POST") return await webhook(request, env).catch((e) => json({ error: "Erro interno." }, 500));
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
    try {
      const route = `${request.method} ${url.pathname}`;
      switch (route) {
        case "GET /api/plans":
          return json(plans(env));
        case "POST /api/subscribe":
          return await subscribe(request, env);
        case "GET /api/status":
          return await status(request, env);
        case "POST /api/restore":
          return await restore(request, env);
        case "POST /api/ideia":
          return await ideia(request, env);
        case "POST /api/parceiro":
          return await affSignup(request, env);
        case "GET /api/parceiro":
          return await affPublic(url, env);
        case "POST /api/parceiro/painel":
          return await affPanel(request, env);
        case "POST /api/admin/parceiros":
          return await adminAff(request, env);
        case "POST /api/webhook/asaas":
          return await webhook(request, env);
        default:
          return json({ error: "Rota n\xE3o encontrada." }, 404);
      }
    } catch (err) {
      if (!err.publicMessage || (err.status || 500) >= 500) console.error("Erro na API:", err?.stack || err);
      return json({ error: err.publicMessage || "Erro interno. Tente novamente em instantes." }, err.status || 500);
    }
  },
  async scheduled(event, env, ctx) {
    if (env.WORKER_ROLE === "legacy") return;
    ctx.waitUntil(reconcileBatch(env));
  }
};
function plans(env) {
  return {
    env: env.ASAAS_ENV === "production" ? "production" : "sandbox",
    launch: isLaunch(env),
    launchEnd: launchEnd(env),
    plans: [
      { id: "monthly", name: "PRO Mensal", price: priceOf(env, "monthly"), official: PRICES.monthly.official, period: "m\xEAs" },
      { id: "yearly", name: "PRO Anual", price: priceOf(env, "yearly"), official: PRICES.yearly.official, period: "ano" },
      { id: "lifetime", name: "PRO Vital\xEDcio", price: priceOf(env, "lifetime"), official: PRICES.lifetime.official, period: "\xFAnico", installments: { count: LIFETIME_INST.count, value: instValue(env) } }
    ]
  };
}
__name(plans, "plans");
async function subscribe(request, env) {
  await rateLimit(env, request, "sub", 6, 3600);
  const body = await readJson(request);
  const name = String(body.name || "").trim().slice(0, 120);
  const email = String(body.email || "").trim().toLowerCase().slice(0, 160);
  const cpf = onlyDigits(body.cpf);
  const plan = body.plan;
  if (name.length < 3) throw publicError("Informe seu nome completo.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw publicError("Informe um e-mail v\xE1lido.");
  if (!validCpfCnpj(cpf)) throw publicError("CPF ou CNPJ inv\xE1lido.");
  if (!PLAN_CYCLE[plan] && plan !== "lifetime") throw publicError("Plano inv\xE1lido.");
  const parcel = plan === "lifetime" && body.pay === "parcelado";
  let refCode = normCode(body.ref);
  let upgradeFrom = null;
  const existingToken = await env.PAYMENTS_KV.get(`mail:${email}`);
  if (existingToken) {
    const lic2 = await getLicense(env, existingToken);
    if (lic2 && lic2.cpf === cpf && isActive(lic2, env)) {
      if (plan === "lifetime" && lic2.plan !== "lifetime") upgradeFrom = lic2.token;
      else return json({ token: lic2.token, alreadyActive: true, license: publicLicense(lic2, env) });
    }
    if (!upgradeFrom && lic2 && lic2.cpf === cpf && lic2.status === "pending" && lic2.subscriptionActive !== false) {
      if (lic2.plan === plan && lic2.invoiceUrl && (plan !== "lifetime" || !!lic2.parcel === parcel)) {
        return json({ token: lic2.token, invoiceUrl: lic2.invoiceUrl, reused: true, license: publicLicense(lic2, env) });
      }
      await cancelPending(env, lic2, "abandoned");
    }
    if (lic2 && lic2.upgradeFrom && !upgradeFrom && lic2.status !== "active") upgradeFrom = lic2.upgradeFrom;
  }
  if (!refCode && upgradeFrom) {
    const old = await getLicense(env, upgradeFrom);
    if (old && old.ref) refCode = old.ref;
  }
  const aff = refCode ? await getAff(env, refCode) : null;
  const useAff = aff && aff.status === "active" && aff.email !== email ? aff : null;
  const split = useAff && useAff.walletId ? [{ walletId: useAff.walletId, percentualValue: AFF_PCT }] : null;
  const found = await asaas(env, "GET", `/customers?cpfCnpj=${cpf}&limit=1`);
  let customerId = found?.data?.[0]?.id;
  if (!customerId) {
    const created = await asaas(env, "POST", "/customers", {
      name,
      email,
      cpfCnpj: cpf,
      notificationDisabled: false
    });
    customerId = created.id;
  }
  const token = randomToken();
  const value = priceOf(env, plan);
  if (plan === "lifetime") {
    const ref = `ftp:${token.slice(0, 16)}`;
    const payBody = parcel ? {
      customer: customerId,
      billingType: "CREDIT_CARD",
      installmentCount: LIFETIME_INST.count,
      installmentValue: instValue(env),
      dueDate: todayBR(),
      description: `Foster Studio PRO \u2014 Vital\xEDcio (${LIFETIME_INST.count}x no cart\xE3o)`,
      externalReference: ref
    } : {
      customer: customerId,
      billingType: "UNDEFINED",
      value,
      dueDate: addDays(todayBR(), 1),
      description: "Foster Studio PRO \u2014 Vital\xEDcio",
      externalReference: ref
    };
    const { data: pay, splitOk } = await createWithSplit(env, "/payments", payBody, split);
    const licL = {
      env: currentEnv(env),
      token,
      name,
      email,
      cpf,
      plan: "lifetime",
      parcel,
      customerId,
      subscriptionId: null,
      paymentId: pay.id,
      installmentId: pay.installment || null,
      upgradeFrom,
      ref: useAff ? useAff.code : null,
      refSplit: splitOk,
      status: "pending",
      paidUntil: null,
      invoiceUrl: pay.invoiceUrl || null,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    await saveLicense(env, licL);
    await env.PAYMENTS_KV.put(`pay:${pay.id}`, token);
    if (pay.installment) await env.PAYMENTS_KV.put(`inst:${pay.installment}`, token);
    await env.PAYMENTS_KV.put(`mail:${email}`, token);
    return json({ token, invoiceUrl: licL.invoiceUrl, license: publicLicense(licL, env) });
  }
  const { data: sub, splitOk: subSplitOk } = await createWithSplit(env, "/subscriptions", {
    customer: customerId,
    billingType: "UNDEFINED",
    value,
    nextDueDate: todayBR(),
    cycle: PLAN_CYCLE[plan],
    description: `Foster Studio PRO \u2014 ${plan === "monthly" ? "Mensal" : "Anual"}`,
    externalReference: `ftp:${token.slice(0, 16)}`
  }, split);
  const pays = await asaas(env, "GET", `/subscriptions/${sub.id}/payments?limit=1`);
  const invoiceUrl = pays?.data?.[0]?.invoiceUrl || null;
  const lic = {
    env: currentEnv(env),
    token,
    name,
    email,
    cpf,
    plan,
    customerId,
    subscriptionId: sub.id,
    ref: useAff ? useAff.code : null,
    refSplit: subSplitOk,
    refPaid: 0,
    status: "pending",
    paidUntil: null,
    invoiceUrl,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  await saveLicense(env, lic);
  await env.PAYMENTS_KV.put(`sub:${sub.id}`, token);
  await env.PAYMENTS_KV.put(`mail:${email}`, token);
  return json({ token, invoiceUrl, license: publicLicense(lic, env) });
}
__name(subscribe, "subscribe");
async function status(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!/^[a-f0-9]{48}$/.test(token)) return json({ pro: false, status: "none" });
  const lic = await getLicense(env, token);
  if (!lic) return json({ pro: false, status: "none" });
  await syncFromAsaas(env, lic);
  return json(publicLicense(lic, env));
}
__name(status, "status");
async function syncFromAsaas(env, lic, { force = false } = {}) {
  if (lic.plan === "lifetime") return await syncLifetime(env, lic, { force });
  if (!lic.subscriptionId || !env.ASAAS_API_KEY) return false;
  if (!force) {
    if (isActive(lic, env)) return false;
    if (lic.subscriptionActive === false && !lic.paidUntil) return false;
    if (lic.lastSyncAt && Date.now() - lic.lastSyncAt < 15e3) return false;
  }
  lic.lastSyncAt = Date.now();
  const today = todayBR();
  try {
    const res = await asaas(env, "GET", `/subscriptions/${lic.subscriptionId}/payments?limit=50`);
    const pays = (res.data || []).filter((p) => !p.deleted);
    const paid = pays.filter((p) => PAID.includes(p.status));
    const reversed = pays.filter((p) => REVERSED.includes(p.status));
    const open = pays.filter((p) => p.status === "PENDING" || p.status === "OVERDUE").sort((a, b) => a.dueDate < b.dueDate ? -1 : 1);
    const overdue = open.find((p) => p.status === "OVERDUE");
    let until = null;
    for (const p of paid) {
      const u = addDays(p.dueDate || today, PLAN_DAYS[lic.plan] || 31);
      if (!until || u > until) until = u;
    }
    lic.paidUntil = until;
    if (open[0]?.invoiceUrl) lic.invoiceUrl = open[0].invoiceUrl;
    if (force) {
      const sub = await asaas(env, "GET", `/subscriptions/${lic.subscriptionId}`);
      if (sub.deleted || sub.status === "INACTIVE" || sub.status === "EXPIRED") lic.subscriptionActive = false;
      else lic.subscriptionActive = true;
    }
    const paidValid = until && until >= today;
    if (lic.subscriptionActive === false || lic.status === "cancelled" || lic.status === "expired" || lic.status === "abandoned") {
      lic.status = until ? lic.status === "expired" ? "expired" : "cancelled" : lic.status === "expired" ? "expired" : "abandoned";
    } else if (overdue && !paidValid) lic.status = "overdue";
    else if (until) lic.status = "active";
    else if (reversed.length) lic.status = "blocked";
    else lic.status = "pending";
    if (force && lic.subscriptionActive) {
      if (!paid.length && overdue && daysBetween(overdue.dueDate, today) >= ABANDON_DAYS) {
        await removeSubscription(env, lic, "abandoned");
      } else if (lic.status === "overdue" && until && daysBetween(until, today) >= EXPIRE_DAYS) {
        await removeSubscription(env, lic, "expired");
      } else if (lic.status === "blocked") {
        await removeSubscription(env, lic, "blocked");
      }
    }
  } catch (e) {
    console.error("sync Asaas falhou", lic.subscriptionId, e?.message);
    return false;
  }
  lic.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  await saveLicense(env, lic);
  return true;
}
__name(syncFromAsaas, "syncFromAsaas");
async function removeSubscription(env, lic, newStatus) {
  try {
    await asaas(env, "DELETE", `/subscriptions/${lic.subscriptionId}`);
  } catch (e) {
    console.error("Falha ao remover assinatura", lic.subscriptionId, e?.message);
    return;
  }
  lic.subscriptionActive = false;
  lic.status = newStatus;
  lic.removedAt = (/* @__PURE__ */ new Date()).toISOString();
  lic.updatedAt = lic.removedAt;
  await saveLicense(env, lic);
  console.log("Assinatura removida no Asaas", lic.subscriptionId, newStatus);
}
__name(removeSubscription, "removeSubscription");
var AI_MODELS = ["@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];
var AI_DAILY_CAP = 150;
async function ideia(request, env) {
  if (!env.AI) throw publicError("IA indispon\xEDvel.", 503);
  await rateLimit(env, request, "ia", 15, 3600);
  const ck = `ia:${todayBR()}`;
  const used = Number(await env.PAYMENTS_KV.get(ck) || 0);
  if (used >= Number(env.AI_DAILY_CAP || AI_DAILY_CAP)) throw publicError("Limite di\xE1rio da IA atingido.", 429);
  await env.PAYMENTS_KV.put(ck, String(used + 1), { expirationTtl: 172800 });
  const b = await readJson(request);
  const clip = (v, n2) => String(v || "").replace(/[\r\n"{}]+/g, " ").trim().slice(0, n2);
  const nicho = clip(b.nicho, 60) || "neg\xF3cio local";
  const tema = clip(b.tema, 80);
  const formato = clip(b.formato, 40) || "dicas";
  const objetivo = clip(b.objetivo, 30) || "educar";
  const n = [1, 2, 3].includes(Number(b.dicas)) ? Number(b.dicas) : 2;
  const sys = "Voc\xEA \xE9 roteirista de v\xEDdeos curtos virais (Reels e TikTok) para pequenos neg\xF3cios e profissionais aut\xF4nomos no Brasil. Escreva em portugu\xEAs do Brasil, linguagem simples e direta, frases curtas. N\xE3o use palavr\xF5es, n\xE3o fa\xE7a promessas exageradas e n\xE3o invente n\xFAmeros, estat\xEDsticas, pre\xE7os ou depoimentos. Em sa\xFAde, obras, eletricidade, finan\xE7as, direito ou seguran\xE7a, d\xEA dicas gerais e prudentes e nunca substitua um profissional. Responda SOMENTE com um JSON v\xE1lido, sem nenhum texto fora dele.";
  const user = `Nicho: ${nicho}
Tema: ${tema || "(escolha um tema popular e \xFAtil desse nicho)"}
Formato do v\xEDdeo: ${formato}
Objetivo: ${objetivo}
Quantidade de dicas: ${n}

Devolva exatamente este JSON:
{"tema":"tema em poucas palavras","titulo":"t\xEDtulo chamativo, at\xE9 70 caracteres","gancho":"frase de abertura para os 3 primeiros segundos, at\xE9 110 caracteres","intro":"uma frase de contexto, at\xE9 140 caracteres","pontos":["${n} dica(s) pr\xE1tica(s) e espec\xEDfica(s) do tema, cada uma com at\xE9 120 caracteres"],"cta":"chamada final de acordo com o objetivo, at\xE9 100 caracteres","tela":"texto curto para a tela, at\xE9 40 caracteres","cenas":["4 sugest\xF5es curtas de cena para gravar"],"hashtags":["5 hashtags"]}`;
  const models = env.AI_MODEL ? [env.AI_MODEL, ...AI_MODELS] : AI_MODELS;
  for (const m of models) {
    try {
      const r = await env.AI.run(m, { messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 700, temperature: 0.8 });
      const out = parseIdea(r?.response ?? r, n);
      if (out) return json({ ok: true, model: m.split("/").pop(), ...out });
    } catch (e) {
      console.error("IA", m, e?.message);
    }
  }
  throw publicError("A IA n\xE3o respondeu agora.", 502);
}
__name(ideia, "ideia");
function parseIdea(raw, n) {
  let o = raw;
  if (typeof raw === "string") {
    const a = raw.indexOf("{"), z = raw.lastIndexOf("}");
    if (a < 0 || z < a) return null;
    try {
      o = JSON.parse(raw.slice(a, z + 1));
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== "object") return null;
  const t = (v, max) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
  const arr = (v, max, k) => Array.isArray(v) ? v.map((x) => t(String(x), max)).filter(Boolean).slice(0, k) : [];
  const res = {
    tema: t(o.tema, 60),
    titulo: t(o.titulo, 90),
    gancho: t(o.gancho, 140),
    intro: t(o.intro, 170),
    pontos: arr(o.pontos, 150, n),
    cta: t(o.cta, 120),
    tela: t(o.tela, 50).toUpperCase(),
    cenas: arr(o.cenas, 120, 5),
    hashtags: arr(o.hashtags, 30, 6).map((h) => "#" + h.replace(/^#+/, "").replace(/[^\wÀ-ú]/g, "")).filter((h) => h.length > 1)
  };
  if (!res.gancho || !res.titulo || !res.pontos.length) return null;
  return res;
}
__name(parseIdea, "parseIdea");
async function syncLifetime(env, lic, { force = false } = {}) {
  if (!lic.paymentId || !env.ASAAS_API_KEY) return false;
  if (!force) {
    if (lic.status === "active" || lic.status === "abandoned") return false;
    if (lic.lastSyncAt && Date.now() - lic.lastSyncAt < 15e3) return false;
  }
  lic.lastSyncAt = Date.now();
  const today = todayBR();
  try {
    let pays;
    if (lic.installmentId) pays = (await asaas(env, "GET", `/installments/${lic.installmentId}/payments?limit=30`)).data || [];
    else pays = [await asaas(env, "GET", `/payments/${lic.paymentId}`)];
    pays = pays.filter((p) => p && !p.deleted);
    const paid = pays.some((p) => PAID.includes(p.status));
    const reversed = pays.some((p) => REVERSED.includes(p.status));
    const open = pays.find((p) => p.status === "PENDING" || p.status === "OVERDUE");
    if (open?.invoiceUrl) lic.invoiceUrl = open.invoiceUrl;
    if (reversed) {
      lic.status = "blocked";
      lic.paidUntil = null;
    } else if (paid) {
      lic.status = "active";
      lic.paidUntil = LIFETIME_UNTIL;
      await onLifetimePaid(env, lic);
    } else if (!pays.length) {
      lic.status = "abandoned";
    } else {
      lic.status = "pending";
      const due = pays[0].dueDate || today;
      if (force && pays[0].status === "OVERDUE" && daysBetween(due, today) >= ABANDON_DAYS) {
        await cancelPending(env, lic, "abandoned");
        return true;
      }
    }
  } catch (e) {
    console.error("sync vital\xEDcio falhou", lic.paymentId, e?.message);
    return false;
  }
  lic.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  await saveLicense(env, lic);
  return true;
}
__name(syncLifetime, "syncLifetime");
async function cancelPending(env, lic, newStatus) {
  if (lic.subscriptionId) return await removeSubscription(env, lic, newStatus);
  try {
    if (lic.installmentId) await asaas(env, "DELETE", `/installments/${lic.installmentId}`);
    else if (lic.paymentId) await asaas(env, "DELETE", `/payments/${lic.paymentId}`);
  } catch (e) {
    console.error("Falha ao remover cobran\xE7a", lic.paymentId, e?.message);
  }
  lic.status = newStatus;
  lic.removedAt = (/* @__PURE__ */ new Date()).toISOString();
  lic.updatedAt = lic.removedAt;
  await saveLicense(env, lic);
}
__name(cancelPending, "cancelPending");
async function onLifetimePaid(env, lic) {
  if (!lic.upgradeFrom || lic.upgradeDone) return;
  const old = await getLicense(env, lic.upgradeFrom);
  if (old && old.subscriptionId && old.subscriptionActive !== false) await removeSubscription(env, old, "cancelled");
  lic.upgradeDone = true;
}
__name(onLifetimePaid, "onLifetimePaid");
async function reconcileBatch(env) {
  if (!env.ASAAS_API_KEY) return;
  const cursor = await env.PAYMENTS_KV.get("cron:cursor") || void 0;
  const page = await env.PAYMENTS_KV.list({ prefix: "lic:", cursor, limit: 100 });
  let checked = 0;
  const today = todayBR();
  for (const k of page.keys) {
    if (checked >= CRON_BATCH) break;
    const lic = await getLicense(env, k.name.slice(4));
    if (!lic || !lic.subscriptionId && !lic.paymentId) continue;
    if (lic.plan === "lifetime" && lic.status !== "pending") continue;
    if (lic.subscriptionActive === false && (!lic.paidUntil || lic.paidUntil < today)) continue;
    if (lic.status === "active" && lic.paidUntil && daysBetween(today, lic.paidUntil) > 3 && lic.lastSyncAt && Date.now() - lic.lastSyncAt < 3 * 864e5) continue;
    await syncFromAsaas(env, lic, { force: true });
    checked++;
  }
  if (page.list_complete && checked < CRON_BATCH) await env.PAYMENTS_KV.delete("cron:cursor");
  else if (!page.list_complete) await env.PAYMENTS_KV.put("cron:cursor", page.cursor);
  console.log(`Confer\xEAncia autom\xE1tica: ${checked} licen\xE7a(s) verificada(s).`);
}
__name(reconcileBatch, "reconcileBatch");
async function restore(request, env) {
  await rateLimit(env, request, "restore", 10, 3600);
  const body = await readJson(request);
  const email = String(body.email || "").trim().toLowerCase();
  const cpf = onlyDigits(body.cpf);
  const token = email ? await env.PAYMENTS_KV.get(`mail:${email}`) : null;
  const lic = token ? await getLicense(env, token) : null;
  if (!lic || lic.cpf !== cpf) throw publicError("N\xE3o encontramos assinatura com esses dados.", 404);
  await syncFromAsaas(env, lic);
  if (!isActive(lic, env) && lic.upgradeFrom) {
    const old = await getLicense(env, lic.upgradeFrom);
    if (old && old.cpf === cpf && isActive(old, env)) return json({ token: old.token, license: publicLicense(old, env) });
  }
  return json({ token: lic.token, license: publicLicense(lic, env) });
}
__name(restore, "restore");
async function webhook(request, env) {
  const expected = (env.ASAAS_WEBHOOK_TOKEN || "").trim();
  if (!expected) return json({ error: "Webhook n\xE3o configurado." }, 500);
  const received = (request.headers.get("asaas-access-token") || "").trim();
  if (!await safeEqual(received, expected)) return json({ error: "N\xE3o autorizado." }, 401);
  const evt = await readJson(request);
  if (evt.id) {
    if (await env.PAYMENTS_KV.get(`evt:${evt.id}`)) return json({ received: true, duplicate: true });
  }
  const subId = evt.payment?.subscription || evt.subscription?.id;
  let token = subId ? await env.PAYMENTS_KV.get(`sub:${subId}`) : null;
  if (!token && evt.payment?.installment) token = await env.PAYMENTS_KV.get(`inst:${evt.payment.installment}`);
  if (!token && evt.payment?.id) token = await env.PAYMENTS_KV.get(`pay:${evt.payment.id}`);
  const lic = token ? await getLicense(env, token) : null;
  if (lic && lic.plan === "lifetime") {
    switch (evt.event) {
      case "PAYMENT_CONFIRMED":
      case "PAYMENT_RECEIVED":
        if (lic.status !== "blocked") {
          lic.status = "active";
          lic.paidUntil = LIFETIME_UNTIL;
          await onLifetimePaid(env, lic);
        }
        await affRecordSale(env, lic, evt.payment);
        break;
      case "PAYMENT_CREATED":
      case "PAYMENT_OVERDUE":
        if (evt.payment.invoiceUrl && lic.status !== "active") lic.invoiceUrl = evt.payment.invoiceUrl;
        break;
      case "PAYMENT_REFUNDED":
      case "PAYMENT_CHARGEBACK_REQUESTED":
        lic.status = "blocked";
        lic.paidUntil = null;
        await affReverseSale(env, lic, evt.payment);
        break;
      case "PAYMENT_DELETED":
        if (lic.status === "pending") lic.status = "abandoned";
        break;
      default:
        break;
    }
    lic.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    lic.lastEvent = evt.event;
    await saveLicense(env, lic);
  } else if (lic) {
    switch (evt.event) {
      case "PAYMENT_CONFIRMED":
      case "PAYMENT_RECEIVED": {
        const base = evt.payment.dueDate || todayBR();
        const until = addDays(base, PLAN_DAYS[lic.plan] || 31);
        if (!lic.paidUntil || until > lic.paidUntil) lic.paidUntil = until;
        lic.status = "active";
        if (evt.payment.invoiceUrl) lic.invoiceUrl = evt.payment.invoiceUrl;
        await affRecordSale(env, lic, evt.payment);
        break;
      }
      case "PAYMENT_CREATED":
        if (evt.payment.invoiceUrl) lic.invoiceUrl = evt.payment.invoiceUrl;
        break;
      case "PAYMENT_OVERDUE":
        lic.status = "overdue";
        if (evt.payment.invoiceUrl) lic.invoiceUrl = evt.payment.invoiceUrl;
        break;
      case "PAYMENT_REFUNDED":
      case "PAYMENT_CHARGEBACK_REQUESTED":
        lic.status = "blocked";
        lic.paidUntil = null;
        await affReverseSale(env, lic, evt.payment);
        break;
      case "SUBSCRIPTION_DELETED":
      case "SUBSCRIPTION_INACTIVATED":
        lic.status = lic.paidUntil ? "cancelled" : "abandoned";
        lic.subscriptionActive = false;
        break;
      default:
        break;
    }
    lic.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    lic.lastEvent = evt.event;
    await saveLicense(env, lic);
  }
  if (evt.id) await env.PAYMENTS_KV.put(`evt:${evt.id}`, "1", { expirationTtl: 60 * 60 * 24 * 14 });
  return json({ received: true });
}
__name(webhook, "webhook");
function isActive(lic, env) {
  if (!lic.paidUntil) return false;
  if (lic.status === "blocked" || lic.status === "overdue" || lic.status === "abandoned") return false;
  const grace = Number(env.GRACE_DAYS || 0);
  return addDays(lic.paidUntil, grace) >= todayBR();
}
__name(isActive, "isActive");
function publicLicense(lic, env) {
  return {
    pro: isActive(lic, env),
    status: lic.status,
    plan: lic.plan,
    name: lic.name.split(" ")[0],
    email: maskEmail(lic.email),
    paidUntil: lic.paidUntil,
    invoiceUrl: lic.status === "active" ? null : lic.invoiceUrl
  };
}
__name(publicLicense, "publicLicense");
async function asaas(env, method, path, body) {
  if (!env.ASAAS_API_KEY) throw publicError("Pagamentos ainda n\xE3o configurados.", 503);
  const base = ASAAS_URL[env.ASAAS_ENV === "production" ? "production" : "sandbox"];
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "FosterStudio/0.4",
      access_token: env.ASAAS_API_KEY
    },
    body: body ? JSON.stringify(body) : void 0
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.errors?.[0]?.description;
    console.error("Asaas", method, path, res.status, JSON.stringify(data));
    throw publicError(msg ? `Asaas: ${msg}` : "Falha ao comunicar com o sistema de pagamento.", 502);
  }
  return data;
}
__name(asaas, "asaas");
function currentEnv(env) {
  return env.ASAAS_ENV === "production" ? "production" : "sandbox";
}
__name(currentEnv, "currentEnv");
async function getLicense(env, token) {
  const lic = await env.PAYMENTS_KV.get(`lic:${token}`, "json");
  if (!lic || (lic.env || "sandbox") !== currentEnv(env)) return null;
  return lic;
}
__name(getLicense, "getLicense");
async function saveLicense(env, lic) {
  await env.PAYMENTS_KV.put(`lic:${lic.token}`, JSON.stringify(lic));
}
__name(saveLicense, "saveLicense");
function json(data, status2 = 200) {
  return cors(new Response(JSON.stringify(data), {
    status: status2,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  }));
}
__name(json, "json");
function cors(res) {
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  return res;
}
__name(cors, "cors");
async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw publicError("Requisi\xE7\xE3o inv\xE1lida.");
  }
}
__name(readJson, "readJson");
function publicError(message, status2 = 400) {
  const e = new Error(message);
  e.publicMessage = message;
  e.status = status2;
  return e;
}
__name(publicError, "publicError");
function onlyDigits(v) {
  return String(v || "").replace(/\D/g, "");
}
__name(onlyDigits, "onlyDigits");
function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
__name(randomToken, "randomToken");
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b))
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
__name(safeEqual, "safeEqual");
function todayBR() {
  return new Date(Date.now() - 3 * 3600 * 1e3).toISOString().slice(0, 10);
}
__name(todayBR, "todayBR");
function addDays(ymd, days) {
  const d = /* @__PURE__ */ new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
__name(addDays, "addDays");
function daysBetween(fromYmd, toYmd) {
  return Math.round((/* @__PURE__ */ new Date(toYmd + "T12:00:00Z") - /* @__PURE__ */ new Date(fromYmd + "T12:00:00Z")) / 864e5);
}
__name(daysBetween, "daysBetween");
async function rateLimit(env, request, bucket, limit, windowSec) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const win = Math.floor(Date.now() / 1e3 / windowSec);
  const key = `rl:${bucket}:${ip}:${win}`;
  const n = Number(await env.PAYMENTS_KV.get(key) || 0);
  if (n >= limit) throw publicError("Muitas tentativas. Aguarde alguns minutos e tente novamente.", 429);
  await env.PAYMENTS_KV.put(key, String(n + 1), { expirationTtl: Math.max(60, windowSec * 2) });
}
__name(rateLimit, "rateLimit");
function maskEmail(e) {
  const [u, d] = e.split("@");
  return `${u.slice(0, 2)}***@${d}`;
}
__name(maskEmail, "maskEmail");
function validCpfCnpj(v) {
  if (v.length === 11) {
    if (/^(\d)\1+$/.test(v)) return false;
    const calc = /* @__PURE__ */ __name((n) => {
      let s = 0;
      for (let i = 0; i < n; i++) s += Number(v[i]) * (n + 1 - i);
      const r = s * 10 % 11;
      return r === 10 ? 0 : r;
    }, "calc");
    return calc(9) === Number(v[9]) && calc(10) === Number(v[10]);
  }
  if (v.length === 14) {
    if (/^(\d)\1+$/.test(v)) return false;
    const calc = /* @__PURE__ */ __name((n) => {
      const w = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
      let s = 0;
      for (let i = 0; i < n; i++) s += Number(v[i]) * w[i];
      const r = s % 11;
      return r < 2 ? 0 : 11 - r;
    }, "calc");
    return calc(12) === Number(v[12]) && calc(13) === Number(v[13]);
  }
  return false;
}
__name(validCpfCnpj, "validCpfCnpj");
export {
  worker_default as default
};

// ---------- Programa de parceiros (afiliados) ----------
function normCode(v) {
  return String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16) || null;
}
async function getAff(env, code) {
  if (!code) return null;
  return await env.PAYMENTS_KV.get(`aff:${code}`, "json");
}
async function saveAff(env, aff) {
  aff.updatedAt = new Date().toISOString();
  await env.PAYMENTS_KV.put(`aff:${aff.code}`, JSON.stringify(aff));
}
async function createWithSplit(env, path, body, split) {
  if (split) {
    try {
      return { data: await asaas(env, "POST", path, { ...body, split }), splitOk: true };
    } catch (e) {
      console.error("Split recusado, criando sem split:", e?.publicMessage || e);
    }
  }
  return { data: await asaas(env, "POST", path, body), splitOk: false };
}
async function affRecordSale(env, lic, payment) {
  try {
    if (!lic.ref || !payment?.id) return;
    const key = `affsale:${lic.ref}:${payment.id}`;
    if (await env.PAYMENTS_KV.get(key)) return;
    const aff = await getAff(env, lic.ref);
    if (!aff) return;
    if (lic.plan === "monthly" && (lic.refPaid || 0) >= AFF_MONTHLY_MAX) return;
    const value = Number(payment.value || 0);
    const net = Number(payment.netValue || value);
    const commission = Math.round(net * AFF_PCT) / 100;
    const sale = {
      code: aff.code, paymentId: payment.id, plan: lic.plan, buyer: lic.name.split(" ")[0],
      value, netValue: net, commission, auto: !!lic.refSplit, status: "pago",
      date: todayBR()
    };
    await env.PAYMENTS_KV.put(key, JSON.stringify(sale));
    aff.sales = (aff.sales || 0) + 1;
    aff.total = Math.round(((aff.total || 0) + commission) * 100) / 100;
    if (!lic.refSplit) aff.toPay = Math.round(((aff.toPay || 0) + commission) * 100) / 100;
    aff.lastSale = sale.date;
    await saveAff(env, aff);
    if (lic.plan === "monthly") {
      lic.refPaid = (lic.refPaid || 0) + 1;
      if (lic.refPaid >= AFF_MONTHLY_MAX && lic.refSplit && lic.subscriptionId) {
        await asaas(env, "PUT", `/subscriptions/${lic.subscriptionId}`, { split: [] }).catch((e) => console.error("Remover split", e));
        lic.refSplit = false;
      }
    }
  } catch (e) {
    console.error("affRecordSale", e?.stack || e);
  }
}
async function affReverseSale(env, lic, payment) {
  try {
    if (!lic.ref || !payment?.id) return;
    const key = `affsale:${lic.ref}:${payment.id}`;
    const sale = await env.PAYMENTS_KV.get(key, "json");
    if (!sale || sale.status === "estornado") return;
    sale.status = "estornado";
    await env.PAYMENTS_KV.put(key, JSON.stringify(sale));
    const aff = await getAff(env, lic.ref);
    if (!aff) return;
    aff.sales = Math.max(0, (aff.sales || 0) - 1);
    aff.total = Math.max(0, Math.round(((aff.total || 0) - sale.commission) * 100) / 100);
    if (!sale.auto) aff.toPay = Math.max(0, Math.round(((aff.toPay || 0) - sale.commission) * 100) / 100);
    await saveAff(env, aff);
  } catch (e) {
    console.error("affReverseSale", e?.stack || e);
  }
}
function affView(aff) {
  return { code: aff.code, name: aff.name, status: aff.status, sales: aff.sales || 0, total: aff.total || 0, toPay: aff.toPay || 0, auto: !!aff.walletId, link: `${OFFICIAL_URL}/?ref=${aff.code}` };
}
async function affSignup(request, env) {
  await rateLimit(env, request, "aff", 4, 3600);
  const b = await readJson(request);
  const name = String(b.name || "").trim().slice(0, 80);
  const email = String(b.email || "").trim().toLowerCase().slice(0, 160);
  const whatsapp = onlyDigits(b.whatsapp).slice(0, 15);
  const instagram = String(b.instagram || "").trim().replace(/^@/, "").slice(0, 60);
  const walletId = String(b.walletId || "").trim().slice(0, 60);
  if (name.length < 3) throw publicError("Informe seu nome.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw publicError("Informe um e-mail v\xE1lido.");
  if (whatsapp.length < 10) throw publicError("Informe seu WhatsApp com DDD.");
  if (walletId && !/^[0-9a-fA-F-]{20,60}$/.test(walletId)) throw publicError("O ID da carteira Asaas parece incorreto. Confira ou deixe em branco.");
  const existing = await env.PAYMENTS_KV.get(`affmail:${email}`);
  if (existing) {
    const a = await getAff(env, existing);
    if (a) return json({ already: true, partner: affView(a) });
  }
  const first = name.split(/\s+/)[0].normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 8) || "PARCEIRO";
  let code = null;
  for (let i = 0; i < 8; i++) {
    const c = first + String(Math.floor(10 + Math.random() * 90));
    if (!await env.PAYMENTS_KV.get(`aff:${c}`)) { code = c; break; }
  }
  if (!code) throw publicError("N\xE3o foi poss\xEDvel gerar seu cupom. Tente de novo.", 500);
  const aff = { code, name, email, whatsapp, instagram, walletId: walletId || null, status: "pending", sales: 0, total: 0, toPay: 0, createdAt: new Date().toISOString() };
  await saveAff(env, aff);
  await env.PAYMENTS_KV.put(`affmail:${email}`, code);
  return json({ partner: affView(aff) });
}
async function affPublic(url, env) {
  const aff = await getAff(env, normCode(url.searchParams.get("code")));
  if (!aff || aff.status !== "active") return json({ ok: false });
  return json({ ok: true, code: aff.code, name: aff.name.split(" ")[0] });
}
async function affPanel(request, env) {
  await rateLimit(env, request, "affp", 30, 3600);
  const b = await readJson(request);
  const aff = await getAff(env, normCode(b.code));
  if (!aff || aff.email !== String(b.email || "").trim().toLowerCase()) throw publicError("Cupom ou e-mail n\xE3o conferem.", 404);
  const list = await env.PAYMENTS_KV.list({ prefix: `affsale:${aff.code}:`, limit: 200 });
  const sales = [];
  for (const k of list.keys) { const v = await env.PAYMENTS_KV.get(k.name, "json"); if (v) sales.push({ date: v.date, plan: v.plan, commission: v.commission, status: v.status, auto: v.auto }); }
  sales.sort((x, y) => y.date < x.date ? -1 : 1);
  return json({ partner: affView(aff), sales: sales.slice(0, 50) });
}
async function adminAff(request, env) {
  await rateLimit(env, request, "adm", 60, 3600);
  const b = await readJson(request);
  const hash = (env.ADMIN_KEY_HASH || "").trim();
  if (!hash) throw publicError("Painel n\xE3o configurado.", 503);
  const got = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(b.key || "").trim())))].map((x) => x.toString(16).padStart(2, "0")).join("");
  if (!await safeEqual(got, hash)) throw publicError("Senha do painel incorreta.", 401);
  if (b.action && b.code) {
    const aff = await getAff(env, normCode(b.code));
    if (!aff) throw publicError("Parceiro n\xE3o encontrado.", 404);
    if (b.action === "approve") aff.status = "active";
    else if (b.action === "block") aff.status = "blocked";
    else if (b.action === "paid") aff.toPay = 0;
    else if (b.action === "wallet") aff.walletId = String(b.walletId || "").trim() || null;
    await saveAff(env, aff);
  }
  const list = await env.PAYMENTS_KV.list({ prefix: "aff:", limit: 500 });
  const out = [];
  for (const k of list.keys) { const a = await env.PAYMENTS_KV.get(k.name, "json"); if (a) out.push({ ...affView(a), email: a.email, whatsapp: a.whatsapp, instagram: a.instagram, walletId: a.walletId, createdAt: a.createdAt }); }
  out.sort((x, y) => (y.createdAt || "") < (x.createdAt || "") ? -1 : 1);
  return json({ partners: out, pct: AFF_PCT, monthlyMax: AFF_MONTHLY_MAX });
}
