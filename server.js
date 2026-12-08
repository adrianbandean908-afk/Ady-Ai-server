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
      headers: { Prefer: "wait=1
