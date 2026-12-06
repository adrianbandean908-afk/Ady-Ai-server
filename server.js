const express = require("express");
const cors = require("cors");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(__dirname));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY
);

const REPLICATE_TOKEN = process.env.REPLICATE_API_TOKEN;
const BUCKET = "ady-ai-videos";

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ")
      ? header.slice(7)
      : "";

    if (!token) {
      return res.status(401).json({ error: "Trebuie să te autentifici." });
    }

    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) {
      return res.status(401).json({ error: "Sesiune invalidă." });
    }

    req.user = data.user;
    next();
  } catch (error) {
    res.status(401).json({ error: "Autentificare nereușită." });
  }
}

app.post("/api/generate", authenticate, async (req, res) => {
  try {
    const prompt = String(req.body.prompt || "").trim();

    if (!prompt) {
      return res.status(400).json({ error: "Scrie descrierea videoclipului." });
    }

    if (!REPLICATE_TOKEN) {
      return res.status(500).json({ error: "Token Replicate lipsește." });
    }

    const { data: video, error: dbError } = await supabase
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

    const response = await fetch(
      "https://api.replicate.com/v1/models/minimax/video-01/predictions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${REPLICATE_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ input: { prompt } })
      }
    );

    const prediction = await response.json();

    if (!response.ok) {
      await supabase.from("videos")
        .update({ status: "failed" })
        .eq("id", video.id);

      return res.status(response.status).json({
        error: prediction.detail || prediction.error || "Eroare Replicate"
      });
    }

    await supabase.from("videos")
      .update({ status: prediction.status || "processing" })
      .eq("id", video.id);

    res.json({
      videoId: video.id,
      predictionId: prediction.id,
      status: prediction.status
    });
  } catch (error) {
    console.error("Generate error:", error);
    res.status(500).json({ error: "Nu s-a putut porni generarea." });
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
      return res.status(404).json({ error: "Videoclipul nu a fost găsit." });
    }

    if (video.status === "succeeded" && video.storage_path) {
      const { data: signed, error: signError } = await supabase.storage
        .from(BUCKET)
        .createSignedUrl(video.storage_path, 3600);

      if (signError) throw signError;

      return res.json({
        status: "succeeded",
        videoUrl: signed.signedUrl
      });
    }

    if (!video.prediction_id) {
      return res.json({ status: video.status });
    }

    const response = await fetch(
      `https://api.replicate.com/v1/predictions/${video.prediction_id}`,
      {
        headers: { Authorization: `Bearer ${REPLICATE_TOKEN}` }
      }
    );

    const prediction = await response.json();

    if (!response.ok) {
      throw new Error(prediction.detail || "Eroare la verificarea generării.");
    }

    if (prediction.status === "succeeded") {
      const output = Array.isArray(prediction.output)
        ? prediction.output[0]
        : predi
