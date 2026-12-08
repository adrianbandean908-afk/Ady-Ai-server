const express = require("express");
const cors = require("cors");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(__dirname));

const PORT = process.env.PORT || 10000;
const BUCKET = "ady-ai-videos";
const DAILY_LIMIT = Math.max(
  1,
  Number.parseInt(process.env.DAILY_GENERATION_LIMIT || "3", 10) || 3
);

const {
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  REPLICATE_API_TOKEN
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !REPLICATE_API_TOKEN) {
  throw new Error(
    "Lipsesc variabilele SUPABASE_URL, SUPABASE_SECRET_KEY sau REPLICATE_API_TOKEN."
  );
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

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "online",
    app: "ADY AI",
    model: "minimax/video-01",
    clipDurationSeconds: 6,
    dailyLimit: DAILY_LIMIT
  });
});

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Trebuie să te conectezi."
      });
    }

    const { data, error } = await supabase.auth.getUser(
      header.slice(7)
    );

    if (error || !data.user) {
      return res.status(401).json({
        error: "Sesiune invalidă. Conectează-te din nou."
      });
    }

    req.user = data.user;
    next();

  } catch (error) {
    console.error("Authentication error:", error);

    return res.status(500).json({
      error: "Eroare la autentificare."
    });
  }
}

async function replicateRequest(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${REPLICATE_API_TOKEN}`,
      ...(options.headers || {})
    }
  });

  const raw = await response.text();

  let body = {};

  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { detail: raw };
  }

  if (!response.ok) {
    throw new Error(
      body.detail ||
      body.error ||
      `Replicate a răspuns cu ${response.status}.`
    );
  }

  return body;
}

function utcDayStart() {
  const d = new Date();

  return new Date(
    Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate()
    )
  ).toISOString();
}

async function getDailyUsage(userId) {
  const { count, error } = await supabase
    .from("videos")
    .select("id", {
      count: "exact",
      head: true
    })
    .eq("user_id", userId)
    .gte("created_at", utcDayStart());

  if (error) throw error;

  return count || 0;
}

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

    res.status(500).json({
      error: "Nu s-a putut verifica limita zilnică."
    });
  }
});

app.post("/api/generate", authenticate, async (req, res) => {
  let video = null;

  try {
    const prompt = String(req.body.prompt || "").trim();

    if (prompt.length < 5 || prompt.length > 4000) {
      return res.status(400).json({
        error: "Descrierea trebuie să aibă între 5 și 4000 de caractere."
      });
    }

    const used = await getDailyUsage(req.user.id);

    if (used >= DAILY_LIMIT) {
      return res.status(429).json({
        error: `Ai atins limita de ${DAILY_LIMIT} generări pentru ziua de azi.`
      });
    }

    const { data, error: insertError } = await supabase
      .from("videos")
      .insert({
        user_id: req.user.id,
        prompt,
        duration_seconds: 6,
        status: "queued"
      })
      .select()
      .single();

    if (insertError) throw insertError;

    video = data;

    const predicti
