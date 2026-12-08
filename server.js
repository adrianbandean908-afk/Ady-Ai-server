
const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 10000;
const BUCKET = "ady-ai-videos";

const VIDEO_MODEL = process.env.REPLICATE_MODEL ||
  "minimax/video-01";

const DAILY_LIMIT = Math.max(
  1,
  Number.parseInt(process.env.DAILY_GENERATION_LIMIT || "1", 10)
);

const MAX_MINUTES = 10;
const CLIP_SECONDS = 6;
const MAX_SCENES = 100;

const {
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  REPLICATE_API_TOKEN,
  ELEVENLABS_API_KEY,
  ELEVENLABS_VOICE_ID
} = process.env;

if (
  !SUPABASE_URL ||
  !SUPABASE_SECRET_KEY ||
  !REPLICATE_API_TOKEN
) {
  throw new Error(
    "Lipsesc variabilele Supabase sau Replicate din Render."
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

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let errorOutput = "";

    child.stderr.on("data", chunk => {
      errorOutput += chunk.toString();
    });

    child.on("error", reject);

    child.on("close", code => {
      if (code === 0) return resolve();

      reject(
        new Error(
          `${command} a eșuat: ${errorOutput.slice(-2500)}`
        )
      );
    });
  });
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
    console.error("Auth error:", error);
    return sendError(res, 500, "Eroare de autentificare.");
  }
}

function utcDayStart() {
  const now = new Date();

  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate()
    )
  ).toISOString();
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

async function updateJob(id, userId, changes) {
  const { error } = await supabase
    .from("ady_ai_jobs")
    .update({
      ...changes,
      updated_at: new Date().toISOString()
    })
    .eq("id", id)
    .eq("user_id", userId);

  if (error) throw error;
}

async function replicateRequest(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${REPLICATE_API_TOKEN}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const text = await response.text();

  let body = {};

  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { detail: text };
  }

  if (!response.ok) {
    throw new Error(
      body.detail ||
      body.error ||
      `Replicate: eroare HTTP ${response.status}`
    );
  }

  return body;
}

async function createVideoPrediction(prompt) {
  const modelParts = VIDEO_MODEL.split("/");

  if (modelParts.length !== 2) {
    throw new Error("Model Replicate invalid.");
  }

  const [owner, model] = modelParts;

  return replicateRequest(
    `https://api.replicate.com/v1/models/${owner}/${model}/predictions`,
    {
      method: "POST",
      headers: { Prefer: "wait=1" },
      body: JSON.stringify({
        input: {
          prompt,
          prompt_optimizer: true
        }
      })
    }
  );
}

async function waitForPrediction(predictionId) {
  const url =
    `https://api.replicate.com/v1/predictions/${predictionId}`;

  for (let attempt = 0; attempt < 180; attempt++) {
    const prediction = await replicateRequest(url);

    if (prediction.status === "succeeded") {
      const output = prediction.output;

      const videoUrl = Array.isArray(output)
        ? output.find(item => typeof item === "string")
        : output;

      if (!videoUrl || typeof videoUrl !== "string") {
        throw new Error("Modelul nu a returnat un videoclip.");
      }

      return videoUrl;
    }

    if (
      prediction.status === "failed" ||
      prediction.status === "canceled"
    ) {
      throw new Error(
        prediction.error || "Generarea video a eșuat."
      );
    }

    await new Promise(resolve => setTimeout(resolve, 5000));
  }

  throw new Error("Generarea a depășit timpul de așteptare.");
}

async function downloadFile(url, destination) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error("Nu s-a putut descărca fișierul generat.");
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  if (buffer.length === 0) {
    throw new Error("Fișier video gol.");
  }

  await fs.promises.writeFile(destination, buffer);
}

async function createNarration(text, destination) {
  if (!ELEVENLABS_API_KEY || !ELEVENLABS_VOICE_ID) {
    throw new Error(
      "Vocea AI nu este configurată în Render."
    );
  }

  if (text.length > 5000) {
    throw new Error("Textul pentru voce este prea lung.");
  }

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_VOICE_ID)}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        Accept: "audio/mpeg"
      },
      body: JSON.stringify({
        text,
        model_id: "eleven_multilingual_v2",
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75
        }
      })
    }
  );

  if (!response.ok) {
    const errorText = await response.text();

    throw new Error(
      `Eroare voce AI: ${errorText.slice(0, 500)}`
    );
  }

  const audio = Buffer.from(await response.arrayBuffer());

  await fs.promises.writeFile(destination, audio);
}

async function joinVideos(files, output, listFile) {
  const list = files
    .map(file => `file '${file.replace(/'/g, "'\\''")}'`)
    .join("\n");

  await fs.promises.writeFile(listFile, list);

  await runCommand("ffmpeg", [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", listFile,
    "-c", "copy",
    output
  ]);
}

async function addNarration(video, audio, output, duration) {
  await runCommand("ffmpeg", [
    "-y",
    "-i", video,
    "-i", audio,
    "-filter_complex",
    `[1:a]apad,atrim=duration=${duration}[voice]`,
    "-map", "0:v:0",
    "-map", "[voice]",
    "-c:v", "copy",
    "-c:a", "aac",
    "-b:a", "192k",
    "-t", String(duration),
    "-movflags", "+faststart",
    output
  ]);
}

async function uploadVideo(file, userId, jobId) {
  const storagePath = `${userId}/${jobId}.mp4`;

  const buffer = await fs.promises.readFile(file);

  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(storagePath, buffer, {
      contentType: "video/mp4",
      upsert: true
    });

  if (error) throw error;

  const { data, error: signedError } = await supabase.storage
    .from(BUCKET)
    .createSignedUrl(storagePath, 60 * 60 * 24 * 7);

  if (signedError) throw signedError;

  return {
    storagePath,
    url: data.signedUrl
  };
}

async function processJob(job) {
  const userId = job.user_id;
  const jobId = job.id;

  const workDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "ady-ai-")
  );

  try {
    const minutes = Number(job.requested_minutes);
    const totalSeconds = minutes * 60;
    const sceneCount = Math.ceil(totalSeconds / CLIP_SECONDS);

    if (
      ![1, 3, 5, 10].includes(minutes) ||
      sceneCount > MAX_SCENES
    ) {
      throw new Error("Durată video invalidă.");
    }

    const input = job.input_json || {};
    const prompt = job.prompt;
    const narrationText = input.narration_text || "";

    await updateJob(jobId, userId, {
      status: "processing",
      scene_count: sceneCount,
      completed_scenes: 0,
      current_scene: 0
    });

    const clips = [];

    for (let scene = 1; scene <= sceneCount; scene++) {
      const scenePrompt =
        `${prompt}. Scene ${scene} of ${sceneCount}. ` +
        "Create a coherent cinematic scene consistent with the description.";

      const prediction = await createVideoPrediction(scenePrompt);

      if (!prediction.id) {
        throw new Error("Replicate nu a returnat ID-ul generării.");
      }

      await updateJob(jobId, userId, {
        prediction_id: prediction.id,
        current_scene: scene
      });

      const videoUrl = prediction.status === "succeeded"
        ? (
            Array.isArray(prediction.output)
              ? prediction.output.find(x => typeof x === "string")
              : prediction.output
          )
        : await waitForPrediction(prediction.id);

      if (!videoUrl) {
        throw new Error("Lipsește adresa videoclipului generat.");
      }

      const clipFile = path.join(
        workDir,
        `scene-${scene}.mp4`
      );

      await downloadFile(videoUrl, clipFile);
      clips.push(clipFile);

      await updateJob(jobId, userId, {
        completed_scenes: scene
      });
    }

    const joinedVideo = path.join(workDir, "joined.mp4");
    const listFile = path.join(workDir, "clips.txt");

    await joinVideos(clips, joinedVideo, listFile);

    let finalVideo = joinedVideo;

    if (narrationText.trim()) {
      const audioFile = path.join(workDir, "voice.mp3");
      const voicedVideo = path.join(workDir, "voiced.mp4");

      await createNarration(narrationText, audioFile);

      await addNarration(
        joinedVideo,
        audioFile,
        voicedVideo,
        totalSeconds
      );

      finalVideo = voicedVideo;
    }

    const uploaded = await uploadVideo(
      finalVideo,
      userId,
      jobId
    );

    await updateJob(jobId, userId, {
      status: "completed",
      output_path: uploaded.storagePath,
      output_url: uploaded.url,
      error_message: null
    });

  } catch (error) {
    console.error("Job failed:", jobId, error);

    try {
      await updateJob(jobId, userId, {
        status: "failed",
        error_message: String(error.message || error).slice(0, 1500)
      });
    } catch (dbError) {
      console.error("Could not update failed job:", dbError);
    }

  } finally {
    await fs.promises.rm(workDir, {
      recursive: true,
      force: true
    }).catch(() => {});
  }
}

async function createJob(req, res) {
  try {
    const prompt = String(req.body.prompt || "").trim();

    const minutes = Number(
      req.body.requested_minutes ||
      req.body.duration_minutes ||
      1
    );

    const narrationText = String(
      req.body.narration_text || ""
    ).trim();

    if (prompt.length < 5 || prompt.length > 4000) {
      return sendError(
        res,
        400,
        "Descrierea trebuie să aibă între 5 și 4000 de caractere."
      );
    }

    if (![1, 3, 5, 10].includes(minutes)) {
      return sendError(res, 400, "Durată video invalidă.");
    }

    if (narrationText.length > 5000) {
      return sendError(res, 400, "Textul pentru voce este prea lung.");
    }

    if (req.body.voice_enabled && !narrationText) {
      return sendError(
        res,
        400,
        "Introdu textul pe care dorești să-l rostească vocea AI."
      );
    }

    if (req.body.voice_enabled &&
        (!ELEVENLABS_API_KEY || !ELEVENLABS_VOICE_ID)) {
      return sendError(
        res,
        503,
        "Vocea AI nu este configurată."
      );
    }

    const used = await getDailyUsage(req.user.id);

    if (used >= DAILY_LIMIT) {
      return sendError(
        res,
        429,
        "Ai atins limita zilnică de proiecte."
      );
    }

    const { data: job, error } = await supabase
      .from("ady_ai_jobs")
      .insert({
        user_id: req.user.id,
        kind: "long_video",
        prompt,
        requested_minutes: minutes,
        status: "queued",
        scene_count: Math.ceil(minutes * 60 / CLIP_SECONDS),
        completed_scenes: 0,
        current_scene: 0,
        input_json: {
          narration_text: narrationText,
          voice_enabled: Boolean(req.body.voice_enabled)
        }
      })
      .select()
      .single();

    if (error) throw error;

    res.status(202).json({
      id: job.id,
      status: "queued",
      requested_minutes: minutes,
      message: "Proiectul a fost pus în coadă."
    });

    // Procesarea rulează în fundal.
    processJob(job).catch(error => {
      console.error("Background job error:", error);
    });

  } catch (error) {
    console.error("Create job error:", error);

    return sendError(
      res,
      500,
      "Nu s-a putut crea proiectul video."
    );
  }
}

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "online",
    app: "ADY AI",
    videoModel: VIDEO_MODEL,
    voiceConfigured: Boolean(
      ELEVENLABS_API_KEY && ELEVENLABS_VOICE_ID
    ),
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
    console.error(error);
    sendError(res, 500, "Nu s-a putut verifica utilizarea.");
  }
});

// ADY AI - AFISARE SOLD SI ISTORIC PUNCTE
// Aceasta ruta doar citeste soldul; nu cheltuie puncte si nu modifica PREMIUM.
app.get("/api/points", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;

    const { data: wallet, error: walletError } = await supabase
      .from("ady_ai_wallets")
      .select("balance")
      .eq("user_id", userId)
      .maybeSingle();

    if (walletError) throw walletError;

    const { data: history, error: historyError } = await supabase
      .from("ady_ai_points_history")
      .select("amount, type, description, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(30);

    if (historyError) throw historyError;

    res.json({
      success: true,
      balance: wallet ? wallet.balance : 0,
      history: history || []
    });

  } catch (error) {
    console.error("Points error:", error);
    return sendError(
      res,
      500,
      "Nu s-au putut încărca punctele."
    );
  }
});

app.post("/api/generate", authenticate, createJob);
app.post("/api/jobs", authenticate, createJob);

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
    console.error(error);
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
      .single();

    if (error || !data) {
      return sendError(res, 404, "Proiectul nu a fost găsit.");
    }

    res.json({ job: data });
  } catch (error) {
    console.error(error);
    sendError(res, 500, "Nu s-a putut verifica proiectul.");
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
    console.error(error);
    sendError(res, 500, "Nu s-a putut încărca istoricul.");
  }
});

app.use((error, _req, res, _next) => {
  console.error("Unexpected server error:", error);
  sendError(res, 500, "A apărut o eroare internă.");
});

app.listen(PORT, () => {
  console.log(`ADY AI server running on port ${PORT}`);

  const ffmpegCheck = spawn("ffmpeg", ["-version"]);

  ffmpegCheck.on("error", () => {
    console.error("FFMPEG NU ESTE INSTALAT!");
  });

  ffmpegCheck.on("close", code => {
    if (code === 0) {
      console.log("FFMPEG ESTE INSTALAT!");
    } else {
      console.error("FFMPEG NU FUNCȚIONEAZĂ!");
    }
  });
});
