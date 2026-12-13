JavaScript
"use strict";

const express = require("express");
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const fs = require("fs");
const { spawn } = require("child_process");
const multer = require("multer");
const { createClient } = require("@supabase/supabase-js");

const app = express();

const PORT = process.env.PORT || 10000;
const BUCKET = "ady-ai-videos";
const DAILY_LIMIT = 3;
const MAX_MINUTES = 10;
const MAX_IMAGES = 10;
const MAX_FILE_SIZE = 15 * 1024 * 1024;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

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

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: MAX_IMAGES + 2,
    fileSize: MAX_FILE_SIZE
  },
  fileFilter: (_req, file, callback) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp",
      "audio/mpeg",
      "audio/wav",
      "audio/mp4",
      "text/plain",
      "text/vtt",
      "application/x-subrip"
    ];

    if (!allowed.includes(file.mimetype)) {
      return callback(new Error("Format de fișier neacceptat."));
    }

    callback(null, true);
  }
});

const activeJobs = new Map();

function sendError(res, status, message) {
  return res.status(status).json({
    success: false,
    error: message
  });
}

function utcDayStart() {
  const now = new Date();

  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  )).toISOString();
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
    console.error("Authentication:", error);
    return sendError(res, 500, "Eroare de autentificare.");
  }
}

async function getDailyUsage(userId) {
  const { count, error } = await supabase
    .from("ady_ai_jobs")
    .select("id", {
      count: "exact",
      head: true
    })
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

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);

    let output = "";

    child.stderr.on("data", chunk => {
      output += chunk.toString();

      if (output.length > 12000) {
        output = output.slice(-12000);
      }
    });

    child.on("error", reject);

    child.on("close", code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(output || "Procesul video a eșuat."));
      }
    });
  });
}

async function createDemoVideo(files, directory, audio, subtitles) {
  const imagePaths = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];

    const extension =
      file.mimetype === "image/png" ? "png" :
      file.mimetype === "image/webp" ? "webp" : "jpg";

    const imagePath = path.join(
      directory,
      `image-${i}.${extension}`
    );

    await fs.promises.writeFile(imagePath, file.buffer);

    imagePaths.push(imagePath);
  }

  const args = [];

  for (const imagePath of imagePaths) {
    args.push(
      "-loop", "1",
      "-t", "6",
      "-i", imagePath
    );
  }

  let audioIndex = null;

  if (audio) {
    const audioPath = path.join(directory, "audio-file");

    await fs.promises.writeFile(audioPath, audio.buffer);

    audioIndex = imagePaths.length;
    args.push("-i", audioPath);
  }

  const filters = [];

  for (let i = 0; i < imagePaths.length; i++) {
    filters.push(
      `[${i}:v]scale=1280:720:force_original_aspect_ratio=increase,` +
      `crop=1280:720,setsar=1,format=yuv420p[v${i}]`
    );
  }

  const inputs = imagePaths
    .map((_, index) => `[v${index}]`)
    .join("");

  filters.push(
    `${inputs}concat=n=${imagePaths.length}:v=1:a=0[outv]`
  );

  let videoOutput = "[outv]";

  if (subtitles) {
    const subtitlePath = path.join(directory, "subtitles.srt");

    await fs.promises.writeFile(
      subtitlePath,
      subtitles.buffer
    );

    const escaped = subtitlePath
      .replace(/\\/g, "\\\\")
      .replace(/:/g, "\\:")
      .replace(/'/g, "\\'");

    filters.push(
      `[outv]subtitles='${escaped}'[subbed]`
    );

    videoOutput = "[subbed]";
  }

  const outputPath = path.join(directory, "ady-ai-demo.mp4");

  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    videoOutput
  );

  if (audioIndex !== null) {
    args.push(
      "-map", `${audioIndex}:a`,
      "-shortest"
    );
  }

  args.push(
    "-r", "30",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    "-y",
    outputPath
  );

  await runProcess("ffmpeg", args);

  return outputPath;
}

async function updateJob(userId, jobId, values) {
  const { error } = await supabase
    .from("ady_ai_jobs")
    .update(values)
    .eq("id", jobId)
    .eq("user_id", userId);

  if (error) throw error;
}

app.get("/", (_req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "online",
    app: "ADY AI",
    authentication: true,
    history: true,
    wallet: true,
    usage: true,
    demoGeneration: true,
    aiVideoGeneration: false,
    voiceConfigured: false,
    payments: false,
    supportedMinutes: [1, 3, 5, 10],
    freeDailyLimit: DAILY_LIMIT
  });
});

app.get("/api/me", authenticate, (req, res) => {
  res.json({
    success: true,
    user: {
      id: req.user.id,
      email: req.user.email
    }
  });
});

app.get("/api/usage", authenticate, async (req, res) => {
  try {
    const used = await getDailyUsage(req.user.id);

    res.json({
      success: true,
      used,
      limit: DAILY_LIMIT,
      remaining: Math.max(0, DAILY_LIMIT - used)
    });
  } catch (error) {
    console.error("Usage:", error);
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
        .select("amount,type,description,created_at")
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
    console.error("Points:", error);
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

    res.json({
      success: true,
      jobs: data || []
    });
  } catch (error) {
    console.error("Jobs:", error);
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

    res.json({
      success: true,
      videos: data || []
    });
  } catch (error) {
    console.error("History:", error);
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

    res.json({
      success: true,
      job: data
    });
  } catch (error) {
    console.error("Job:", error);
    sendError(res, 500, "Nu s-a putut verifica proiectul.");
  }
});

app.get("/api/jobs/:id/progress", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("ady_ai_jobs")
      .select("id,status,output_url,created_at")
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      return sendError(res, 404, "Proiectul nu a fost găsit.");
    }

    res.json({
      success: true,
      job: data,
      progress: data.status === "completed" ? 100 : 0
    });
  } catch (error) {
    console.error("Progress:", error);
    sendError(res, 500, "Nu s-a putut verifica progresul.");
  }
});

app.get("/api/generation/config", (_req, res) => {
  res.json({
    success: true,
    demoAvailable: true,
    aiAvailable: false,
    voiceAvailable: false,
    durations: [1, 3, 5, 10],
    maxImages: MAX_IMAGES,
    formats: ["mp4"]
  });
});

/* GENERARE VIDEO DEMONSTRATIV */

app.post(
  "/api/generate-demo",
  authenticate,
  upload.fields([
    { name: "images", maxCount: MAX_IMAGES },
    { name: "audio", maxCount: 1 },
    { name: "subtitles", maxCount: 1 }
  ]),
  async (req, res) => {
    const userId = req.user.id;

    if (activeJobs.has(userId)) {
      return sendError(res, 409, "Ai deja un proiect în procesare.");
    }

    const images = req.files?.images || [];

    if (!images.length) {
      return sendError(res, 400, "Încarcă cel puțin o imagine.");
    }

    let used;

    try {
      used = await getDailyUsage(userId);
    } catch (error) {
      console.error("Usage check:", error);
      return sendError(res, 500, "Nu s-a putut verifica limita zilnică.");
    }

    if (used >= DAILY_LIMIT) {
      return sendError(res, 429, "Ai atins limita de 3 proiecte pe zi.");
    }

    let jobId;
    let directory;

    try {
      const { data: job, error } = await supabase
        .from("ady_ai_jobs")
        .insert({
          user_id: userId,
          prompt: req.body.prompt || "Videoclip demonstrativ",
          status: "processing",
          requested_minutes: 1
        })
        .select("*")
        .single();

      if (error) throw error;

      jobId = job.id;
      activeJobs.set(userId, jobId);

      res.status(202).json({
        success: true,
        message: "Proiectul a fost primit.",
        jobId,
        status: "processing"
      });

      const audio = req.files?.audio?.[0] || null;
      const subtitles = req.files?.subtitles?.[0] || null;

      (async () => {
        try {
          directory = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), "ady-ai-")
          );

          const outputPath = await createDemoVideo(
            images,
            directory,
            audio,
            subtitles
          );

          const videoBuffer = await fs.promises.readFile(outputPath);

          const fileName =
            `${userId}/${crypto.randomUUID()}.mp4`;

          const { error: storageError } = await supabase.storage
            .from(BUCKET)
            .upload(fileName, videoBuffer, {
              contentType: "video/mp4",
              upsert: false
            });

          if (storageError) throw storageError;

          const { data: publicData } = supabase.storage
            .from(BUCKET)
            .getPublicUrl(fileName);

          await updateJob(userId, jobId, {
            status: "completed",
            output_url: publicData.publicUrl
          });
        } catch (error) {
          console.error("Video generation:", error);

          await updateJob(userId, jobId, {
            status: "failed"
          }).catch(console.error);
        } finally {
          if (directory) {
            await fs.promises.rm(directory, {
              recursive: true,
              force: true
            }).catch(console.error);
          }

          activeJobs.delete(userId);
        }
      })();
    } catch (error) {
      console.error("Generate demo:", error);

      activeJobs.delete(userId);

      if (!res.headersSent) {
        sendError(res, 500, "Nu s-a putut porni proiectul.");
      }
    }
  }
);

/* GENERARE AI REALĂ - NEACTIVATĂ */

app.post("/api/generate-free", authenticate, (_req, res) => {
  sendError(
    res,
    503,
    "Generarea AI gratuită nu este configurată încă."
  );
});

app.post("/api/generate", authenticate, (_req, res) => {
  sendError(
    res,
    503,
    "Generarea AI externă nu este configurată încă."
  );
});

app.post("/api/jobs", authenticate, (_req, res) => {
  sendError(
    res,
    503,
    "Generarea AI nu este configurată încă."
  );
});

/* DESCĂRCARE */

app.get("/api/jobs/:id/download", authenticate, async (req, res) => {
  try {
    const { data: job, error } = await supabase
      .from("ady_ai_jobs")
      .select("output_url,status")
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) throw error;

    if (!job) {
      return sendError(res, 404, "Proiectul nu a fost găsit.");
    }

    if (job.status !== "completed" || !job.output_url) {
      return sendError(res, 409, "Videoclipul nu este disponibil.");
    }

    const marker = `/${BUCKET}/`;
    const position = job.output_url.indexOf(marker);

    if (position === -1) {
      return sendError(res, 500, "Adresa videoclipului nu este validă.");
    }

    const fileName = decodeURIComponent(
      job.output_url.slice(position + marker.length).split("?")[0]
    );

    const { data, error: signedError } = await supabase.storage
      .from(BUCKET)
      .createSignedUrl(fileName, 300);

    if (signedError) throw signedError;

    res.json({
      success: true,
      url: data.signedUrl,
      expiresIn: 300
    });
  } catch (error) {
    console.error("Download:", error);
    sendError(res, 500, "Nu s-a putut crea linkul.");
  }
});

/* ȘTERGERE PROIECT PROPRIU */

app.delete("/api/jobs/:id", authenticate, async (req, res) => {
  try {
    const { data: job, error } = await supabase
      .from("ady_ai_jobs")
      .select("id,output_url,status")
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) throw error;

    if (!job) {
      return sendError(res, 404, "Proiectul nu a fost găsit.");
    }

    if (job.status === "processing") {
      return sendError(res, 409, "Proiectul este încă în procesare.");
    }

    if (job.output_url) {
      const marker = `/${BUCKET}/`;
      const position = job.output_url.indexOf(marker);

      if (position !== -1) {
        const fileName = decodeURIComponent(
          job.output_url.slice(position + marker.length).split("?")[0]
        );

        if (!fileName.startsWith(`${req.user.id}/`)) {
          return sendError(res, 403, "Acces interzis.");
        }

        const { error: removeError } = await supabase.storage
          .from(BUCKET)
          .remove([fileName]);

        if (removeError) throw removeError;
      }
    }

    const { error: deleteError } = await supabase
      .from("ady_ai_jobs")
      .delete()
      .eq("id", job.id)
      .eq("user_id", req.user.id);

    if (deleteError) throw deleteError;

    res.json({
      success: true,
      message: "Proiectul a fost șters."
    });
  } catch (error) {
    console.error("Delete:", error);
    sendError(res, 500, "Nu s-a putut șterge proiectul.");
  }
});

/* ERORI */

app.use((error, _req, res, _next) => {
  console.error("Server error:", error);

  if (error instanceof multer.MulterError) {
    return sendError(
      res,
      400,
      "Fișierele încărcate depășesc limitele permise."
    );
  }

  sendError(
    res,
    500,
    error.message || "A apărut o eroare internă."
  );
});

app.listen(PORT, () => {
  console.log(`ADY AI server running on port ${PORT}`);
});
