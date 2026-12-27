// claude-openai-bridge : serveur MCP qui permet à Claude de consulter OpenAI.
// Aucun secret ici : OPENAI_API_KEY et MCP_ACCESS_TOKEN sont dans Cloudflare.

const MODELS = {
  eco: "gpt-6-luna", // le moins cher, utilisé par défaut
  expert: "gpt-6.2-sol", // plus fort, environ 20 fois plus cher
};
const MAX_INPUT_CHARS = 40000;
const MAX_OUTPUT_TOKENS = 6000;
const OPENAI_TIMEOUT_MS = 200000;

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const ALLOWED_ORIGINS = ["https://claude.ai", "https://claude.com"];
const SERVER_INFO = { name: "claude-openai-bridge", version: "1.0.0" };
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";

const TOOL = {
  name: "ask_openai",
  title: "Demander un avis à OpenAI",
  description:
    "Envoie une question à un modèle OpenAI et renvoie sa réponse. À utiliser quand " +
    "l'utilisateur demande un deuxième avis, une vérification ou une comparaison avec " +
    "ChatGPT/OpenAI. OpenAI ne voit pas la conversation : inclure tout le contexte utile " +
    "dans la question. Ne jamais envoyer de mot de passe, de clé ni de donnée " +
    "confidentielle. Chaque appel est payant.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "Question complète, avec le contexte nécessaire.",
      },
      niveau: {
        type: "string",
        enum: ["eco", "expert"],
        description:
          "eco (défaut) : peu coûteux. expert : seulement si l'utilisateur le demande.",
      },
    },
    required: ["question"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

function rpcError(id, code, message, status = 200, data) {
  const error = { code, message };
  if (data) error.data = data;
  return json({ jsonrpc: "2.0", id: id ?? null, error }, status);
}

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

async function isAuthorized(request, env) {
  const expected = (env.MCP_ACCESS_TOKEN || "").trim();
  if (expected.length < 32) return false; // secret absent ou trop court : tout est refusé
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
  return match ? sameSecret(match[1].trim(), expected) : false;
}

const toolText = (text, isError = false) => ({
  content: [{ type: "text", text }],
  isError,
});

async function askOpenAI(args, env) {
  const question = typeof args?.question === "string" ? args.question.trim() : "";
  const niveau = args?.niveau ?? "eco";
  if (!question) return toolText("La question est vide.", true);
  if (question.length > MAX_INPUT_CHARS) {
    return toolText(`Question trop longue (maximum ${MAX_INPUT_CHARS} caractères).`, true);
  }
  if (!Object.hasOwn(MODELS, niveau)) {
    return toolText("Niveau inconnu : utiliser eco ou expert.", true);
  }
  if (!env.OPENAI_API_KEY) {
    return toolText("Le secret OPENAI_API_KEY est absent dans Cloudflare.", true);
  }

  let response;
  let data;
  try {
    response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODELS[niveau],
        instructions:
          "Donne un deuxième avis indépendant, précis et concis, dans la langue de la " +
          "question. Signale clairement ce qui est incertain.",
        input: question,
        reasoning: { effort: "low" },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        store: false,
      }),
      signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
    });
    data = await response.json();
  } catch (e) {
    return toolText(
      e?.name === "TimeoutError"
        ? "OpenAI n'a pas répondu à temps."
        : "Impossible de joindre OpenAI.",
      true
    );
  }

  if (!response.ok) {
    const code = data?.error?.code || data?.error?.type || "inconnu";
    const hint =
      response.status === 401
        ? " Clé OpenAI invalide ou expirée."
        : response.status === 429
          ? " Crédit API épuisé ou limite atteinte : vérifier Billing sur OpenAI Platform."
          : "";
    return toolText(`Erreur OpenAI ${response.status} (${code}).${hint}`, true);
  }

  const answer = (data.output || [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content || [])
    .map((part) => (part.type === "output_text" ? part.text : part.refusal || ""))
    .join("\n")
    .trim();
  if (!answer) {
    const reason = data.incomplete_details?.reason || data.status || "inconnue";
    return toolText(`OpenAI n'a renvoyé aucun texte (raison : ${reason}).`, true);
  }

  const cut = data.status === "incomplete" ? "\n\n[Réponse coupée : limite atteinte]" : "";
  const usage = data.usage || {};
  return toolText(
    `${answer}${cut}\n\n---\nModèle : ${data.model || MODELS[niveau]} | ` +
      `jetons : ${usage.input_tokens ?? "?"} entrée, ${usage.output_tokens ?? "?"} sortie`
  );
}

function decodeHeader(value) {
  const match = /^=\?base64\?(.*)\?=$/.exec(value || "");
  if (!match) return value;
  try {
    return new TextDecoder().decode(
      Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0))
    );
  } catch {
    return null;
  }
}

async function handleMcp(request, env) {
  const origin = request.headers.get("Origin");
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return json({ error: "Origine refusée" }, 403);
  }
  if (!(await isAuthorized(request, env))) {
    return json({ error: "Non autorisé" }, 401, { "WWW-Authenticate": "Bearer" });
  }
  if (request.method !== "POST") {
    return json({ error: "Méthode non autorisée" }, 405, { Allow: "POST" });
  }

  let msg;
  try {
    msg = await request.json();
  } catch {
    return rpcError(null, -32700, "JSON invalide", 400);
  }
  if (!msg || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(null, -32600, "Requête invalide", 400);
  }
  if (msg.id === undefined) return new Response(null, { status: 202 });

  const { id, method } = msg;
  const params = msg.params || {};
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  const metaVersion = params._meta?.[VERSION_KEY];
  const modern = metaVersion !== undefined || headerVersion === MODERN;

  if (modern) {
    if (headerVersion !== metaVersion || request.headers.get("Mcp-Method") !== method) {
      return rpcError(id, -32020, "Header mismatch", 400);
    }
    if (metaVersion !== MODERN) {
      return rpcError(id, -32022, "Unsupported protocol version", 400, {
        supported: [MODERN, ...LEGACY],
        requested: metaVersion,
      });
    }
    if (
      method === "tools/call" &&
      decodeHeader(request.headers.get("Mcp-Name")) !== params.name
    ) {
      return rpcError(id, -32020, "Header mismatch: Mcp-Name", 400);
    }
  } else if (method !== "initialize" && headerVersion && !LEGACY.includes(headerVersion)) {
    return rpcError(id, -32022, "Unsupported protocol version", 400, {
      supported: [MODERN, ...LEGACY],
      requested: headerVersion,
    });
  }

  const reply = (result, cacheable = false) =>
    json({
      jsonrpc: "2.0",
      id,
      result: modern
        ? {
            resultType: "complete",
            ...result,
            ...(cacheable ? { ttlMs: 300000, cacheScope: "private" } : {}),
            _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
          }
        : result,
    });

  if (method === "server/discover" && modern) {
    return reply({ supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} } }, true);
  }
  if (method === "initialize" && !modern) {
    const wanted = params.protocolVersion;
    return reply({
      protocolVersion: LEGACY.includes(wanted) ? wanted : LEGACY[0],
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === "ping" && !modern) return reply({});
  if (method === "tools/list") return reply({ tools: [TOOL] }, true);
  if (method === "tools/call") {
    if (params.name !== TOOL.name) return rpcError(id, -32602, "Outil inconnu");
    return reply(await askOpenAI(params.arguments, env));
  }
  return rpcError(id, -32601, "Method not found", modern ? 404 : 200);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") return handleMcp(request, env);
    if (pathname === "/") return new Response("claude-openai-bridge : en ligne");
    return new Response("Introuvable", { status: 404 });
  },
};
