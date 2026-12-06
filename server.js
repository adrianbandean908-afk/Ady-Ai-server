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

// Pagina principală
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Verificarea autentificării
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

// Generarea videoclipului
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

    // Creăm înregistrarea în baza de date
    const { data, error: dbError } = await supabase
      .from("videos")
      .insert({
        user_id: req.user.id,
        prompt: prompt,
        duration_seconds: 6,
        status: "queued"
      })
      .select()
      .single();

    if (dbError) throw dbError;

    video = data;

    // Trimitem cererea către Replicate
    const response = await fetch(
      "https://api.replicate.com/v1/models/minimax/video-01/predictions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${REPLICATE_TOKEN}`,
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
        .eq("id", video.id);

      return res.status(502).json({
        error: prediction.detail || prediction.error || "Replicate nu a pornit generarea."
      });
    }

    // Salvăm ID-ul predicției pentru a putea urmări generarea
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
        .eq("id", video.id);
    }

    return res.status(500).json({
      error: "Nu s-a putut porni generarea videoclipului."
    });
  }
});

// Verificarea progresului și salvarea videoclipului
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

    // Dacă videoclipul este deja salvat, generăm un link temporar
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
      return res.json({
        status: video.status
      });
    }

    // Verificăm starea în Replicate
    const response = await fetch(
      `https://api.replicate.com/v1/predictions/${video.prediction_id}`,
      {
        headers: {
          Authorization: `Bearer ${REPLICATE_TOKEN}`
        }
      }
    );

    const prediction = await response.json();

    if (!response.ok) {
      throw new Error(
        prediction.detail || "Nu s-a putut verifica generarea."
      );
    }

    // Dacă generarea s-a terminat
    if (prediction.status === "succeeded") {
      const output = Array.isArray(prediction.output)
        ? prediction.output[0]
        : prediction.output;

      if (
        typeof output !== "string" ||
        !output.startsWith("https://")
      ) {
        throw new Error("Rezultatul video nu este valid.");
      }

      // Descărcăm videoclipul de la Replicate
      const fileResponse = await fetch(output);

      if (!fileResponse.ok) {
        throw new Error("Videoclipul nu poate fi descărcat.");
      }

      const buffer = Buffer.from(
        await fileResponse.arrayBuffer()
      );

      // Îl salvăm în Supabase Storage
      const storagePath = `${req.user.id}/${video.id}.mp4`;

      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(storagePath, buffer, {
          contentType: "video/mp4",
          upsert: true
        });

      if (uploadError) throw uploadError;

      // Actualizăm baza de date
      const { error: saveError } = await supabase
        .from("videos")
        .update({
          status: "succeeded",
          storage_path: storagePath
        })
        .eq("id", video.id)
        .eq("user_id", req.user.id);

      if (saveError) throw saveError;

      // Creăm linkul temporar pentru vizionare
      const { data: signed, error: signError } = await supabase.storage
        .from(BUCKET)
        .createSignedUrl(storagePath, 3600);

      if (signError) throw signError;

      return res.json({
        status: "succeeded",
        videoUrl: signed.signedUrl
      });
    }

    // Dacă generarea a eșuat
    if (
      prediction.status === "failed" ||
      prediction.status === "canceled"
    ) {
      await supabase
        .from("videos")
        .update({ status: "failed" })
        .eq("id", video.id)
        .eq("user_id", req.user.id);

      return res.json({
        status: prediction.status
      });
    }

    // Dacă încă se procesează
    await supabase
      .from("videos")
      .update({ status: prediction.status })
      .eq("id", video.id)
      .eq("user_id", req.user.id);

    return res.json({
      status: prediction.status
    });

  } catch (error) {
    console.error("Status error:", error);

    return res.status(500).json({
      error: "Eroare la verificarea videoclipului."
    });
  }
});

// Istoricul videoclipurilor utilizatorului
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
