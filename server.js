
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

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SECRET_KEY;
const replicateToken = process.env.REPLICATE_API_TOKEN;

if (!supabaseUrl || !supabaseKey || !replicateToken) {
  throw new Error("Lipsesc variabilele de mediu necesare.");
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false
  }
});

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
        error: "Sesiune invalidă."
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

    if (!prompt || prompt.length > 4000) {
      return res.status(400).json({
        error: "Descrierea trebuie să aibă între 1 și 4000 de caractere."
      });
    }

    const { data, error } = await supabase
      .from("videos")
      .insert({
        user_id: req.user.id,
        prompt: prompt,
        duration_seconds: 6,
        status: "queued"
      })
      .select()
      .single();

    if (error) throw error;

    video = data;

    const response = await fetch(
      "https://api.replicate.com/v1/models/minimax/video-01/predictions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${replicateToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          input: {
            prompt: prompt
          }
        })
      }
    );

    const prediction = await response.json();

    if (!response.ok || !prediction.id) {
      await supabase
        .from("videos")
        .update({ status: "failed" })
        .eq("id", video.id)
        .eq("user_id", req.user.id);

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
      error: "Nu s-a putut porni generarea."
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
        error: "Videoclipul nu a fost găsit."
      });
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
        headers: {
          Authorization: `Bearer ${replicateToken}`
        }
      }
    );

    const prediction = await response.json();

    if (!response.ok) {
      throw new Error(
        prediction.detail || "Nu s-a putut verifica generarea."
      );
    }

    if (prediction.status === "succeeded") {
      const output = Array.isArray(prediction.output)
        ? prediction.output[0]
        : prediction.output;

      if (typeof output !== "string" || !output.startsWith("https://")) {
        throw new Error("Rezultatul video nu este valid.");
      }

      const fileResponse = await fetch(output);

      if (!fileResponse.ok) {
        throw new Error("Videoclipul nu poate fi descărcat.");
      }

      const buffer = Buffer.from(await fileResponse.arrayBuffer());
      const storagePath = `${req.user.id}/${video.id}.mp4`;

      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(storagePath, buffer, {
          contentType: "video/mp4",
          upsert: true
        });

      if (uploadError) throw uploadError;

      const { error: saveError } = await supabase
        .from("videos")
        .update({
          status: "succeeded",
          storage_path: storagePath
        })
        .eq("id", video.id)
        .eq("user_id", req.user.id);

      if (saveError) throw saveError;

      const { data: signed, error: signError } = await supabase.storage
        .from(BUCKET)
        .createSignedUrl(storagePath, 3600);

      if (signError) throw signError;

      return res.json({
        status: "succeeded",
        videoUrl: signed.signedUrl
      });
    }

    if (
      prediction.status === "failed" ||
      prediction.status === "canceled"
    ) {
      await supabase
        .from("videos")
        .update({ status: "failed" })
        .eq("id", video.id)
        .eq("user_id", req.user.id);

      return res.json({ status: prediction.status });
    }

    await supabase
      .from("videos")
      .update({ status: prediction.status })
      .eq("id", video.id)
      .eq("user_id", req.user.id);

    return res.json({ status: prediction.status });

  } catch (error) {
    console.error("Status error:", error);

    return res.status(500).json({
      error: "Eroare la verificarea videoclipului."
    });
  }
});

app.get("/api/videos", authenticate, async (req, res) => {
  try {
    const { data: videos, error } = await supabase
      .from("videos")
      .select("id, prompt, duration_seconds, status, storage_path, created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    const history = await Promise.all(
      videos.map(async (video) => {
        let videoUrl = null;

        if (video.storage_path && video.status === "succeeded") {
          const { data: signed } = await supabase.storage
            .from(BUCKET)
            .createSignedUrl(video.storage_path, 3600);

          videoUrl = signed?.signedUrl || null;
        }

        return {
          ...video,
          videoUrl
        };
      })
    );

    return res.json(history);

  } catch (error) {
    console.error("History error:", error);

    return res.status(500).json({
      error: "Nu s-a putut încărca istoricul."
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("ADY AI Server started on port " + PORT);
});
