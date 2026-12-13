
const express = require("express");
const cors = require("cors");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 10000;
const BUCKET = "ady-ai-videos";
const DAILY_LIMIT = Math.max(
  1,
  Number.parseInt(process.env.DAILY_GENERATION_LIMIT || "1", 10)
);

const {
  SUPABASE_URL,
  SUPABASE_SECRET_KEY
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  throw new Error("Lipsesc variabilele Supabase din Render.");
}

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return sendError(res, 401, "Trebuie să te conectezi.");
    }

    const token = header.slice(7);
    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) {
      return sendError(res, 401, "Sesiune invalidă.");
    }

    req.user = data.user;
    next();
  } catch (error) {
    console.error("Authentication error:", error);
    return sendError(res, 500, "Eroare de autentificare.");
  }
}

function utcDayStart() {
  const now = new Date();

  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  )).toISOString();
}

async function getDailyUsage(userId) {
  const { count, error } = await supabase
    .from("ady_ai_jobs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .gte("created_at", utcDayStart());

  if (error) throw error;

  return count || 0;
}

async function getWallet(userId) {
  const { data, error } = await supabase
    .from("ady_ai_wallets")
    .select("balance")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw error;

  return data ? Number(data.balance) : 0;
}

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "online",
    app: "ADY AI",
    freeGenerationReady: false,
    premiumGenerationReady: false,
    voiceConfigured: false,
    supportedMinutes: [1, 3, 5, 10]
  });
});

app.get("/api/usage", authenticate, async (req, res) => {
  try {
    const used = await getDailyUsage(req.user.id);

    res.json({
      used,
      limit: DAILY_LIMIT,
      remaining: Math.max(0, DAILY_LIMIT - used)
    });
  } catch (error) {
    console.error("Usage error:", error);
    sendError(res, 500, "Nu s-a putut verifica utilizarea.");
  }
});

app.get("/api/points", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;

    const [balance, historyResult] = await Promise.all([
      getWallet(userId),
      supabase
        .from("ady_ai_points_history")
        .select("amount, type, description, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(30)
    ]);

    if (historyResult.error) throw historyResult.error;

    res.json({
      success: true,
      balance,
      history: historyResult.data || []
    });
  } catch (error) {
    console.error("Points error:", error);
    sendError(res, 500, "Nu s-au putut încărca punctele.");
  }
});

app.get("/api/jobs", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("ady_ai_jobs")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) throw error;

    res.json({ jobs: data || [] });
  } catch (error) {
    console.error("Jobs error:", error);
    sendError(res, 500, "Nu s-a putut încărca istoricul.");
  }
});

app.get("/api/history", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("ady_ai_jobs")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) throw error;

    res.json({ videos: data || [] });
  } catch (error) {
    console.error("History error:", error);
    sendError(res, 500, "Nu s-a putut încărca istoricul.");
  }
});

app.get("/api/jobs/:id", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("ady_ai_jobs")
      .select("*")
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      return sendError(res, 404, "Proiectul nu a fost găsit.");
    }

    res.json({ job: data });
  } catch (error) {
    console.error("Job lookup error:", error);
    sendError(res, 500, "Nu s-a putut verifica proiectul.");
  }
});

// Generarea gratuită nu este activată până când
// nu există un furnizor real, fără costuri neacoperite.
app.post("/api/generate-free", authenticate, async (_req, res) => {
  return res.status(503).json({
    success: false,
    error: "Generarea FREE nu este încă disponibilă. Nu s-au consumat puncte."
  });
});

// Generarea PREMIUM rămâne protejată.
app.post("/api/generate", authenticate, async (_req, res) => {
  return res.status(503).json({
    success: false,
    error: "Generarea PREMIUM nu este activată."
  });
});

app.post("/api/jobs", authenticate, async (_req, res) => {
  return res.status(503).json({
    success: false,
    error: "Crearea proiectelor video nu este încă activată."
  });
});

app.use((error, _req, res, _next) => {
  console.error("Unexpected server error:", error);
  sendError(res, 500, "A apărut o eroare internă.");
});

app.listen(PORT, () => {
  console.log(`ADY AI server running on port ${PORT}`);
});
