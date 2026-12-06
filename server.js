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

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const REPLICATE_TOKEN = process.env.REPLICATE_API_TOKEN;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !REPLICATE_TOKEN) {
  throw new Error("Lipsesc variabilele de mediu necesare.");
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

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Trebuie să te autentifici."
      });
    }

    const token = header.slice(7);
    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) {
      return res.status(401).json({
        error: "Sesiune invalidă. Autentifică-te din nou."
      });
    }

    req.user = data.user;
    next();
  } catch (error) {
    console.error("Authentication error:", error);
    return res.status(401).json({
      error: "Autentificare nereușită."
    });
  }
}

app.post("/api/generate", authenticate, async (req, res) => {
  let video;

  try {
    const prompt = String(req.body.prompt || "").trim();

    if (!prompt) {
      return res.status(400).json({
        error: "Scrie descrierea videoclipului."
      });
    }

    if (prompt.length > 4000) {
      return res.status(400).json({
        error: "Descrierea este prea lungă."
      });
    }

    const { data, error: dbError } = await supabase
      .from("videos")
      .insert({
        user_id: req.user.id,
        prompt,
        duration_seconds: 6,
        status: "queued"
      })
      .select()
      .single();

    if (dbError) throw dbError;

    video = data;

    const response = await fetch(
      "https://api.replicate.com/v1/models/minimax/video-01/predictions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${REPLICATE_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          input: { prompt }
        })
      }
    );

    const prediction = await response.json();

    if (!response.ok || !prediction.id) {
      await supabase
        .from("videos")
        .update({ status: "failed" })
        .eq("id", video.id);

      return res.status(502).json({
        error: prediction.detail || prediction.error ||
          "Replicate nu a pornit generarea."
      });
    }

    const { error: updateError } = await supabase
      .from("videos")
      .update({
        prediction_id: prediction.id,
        status: prediction.status || "processing"
      })
      .eq("id", video.id)
      .eq("user_id", req.user.id);

    if (updateError) throw updateError;

    return res.json({
      videoId: video.id,
      predictionId: prediction.id,
      status: prediction.status || "processing"
    });
  } catch (error) {
    console.error("Generate error:", error);

    if (video) {
      await supabase
        .from("videos")
        .update({ status: "failed" })
        .eq("id", video.id)
        .eq("user_id", req.user.id);
    }

    return res.status(500).json({
      error: "Nu s-a putut porni generarea videoclipului."
    });
  }
});

app.get("/api/status/:id", authenticate, async (req, res) => {
  try {
    const { data: video, error } = await supabase
      .from("videos")
      .select("*")
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .single();

    if (error || !video) {
      return res.status(404).json({
        error: "Videoclipul nu a fost găsi
