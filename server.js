const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const ffmpeg = require("fluent-ffmpeg");

const app = express();

app.use(cors());
app.use(express.json({ limit: "64kb" }));

const PORT = process.env.PORT || 3000;

const OUTPUT_DIR = path.join("/tmp", "videos");
fs.ensureDirSync(OUTPUT_DIR);

app.use("/videos", express.static(OUTPUT_DIR));

function normalizeUrl(url) {
  if (!url || typeof url !== "string") return "";
  return url.trim();
}

async function downloadFile(url, outputPath) {
  const response = await axios({
    method: "GET",
    url,
    maxRedirects: 0,
    responseType: "arraybuffer",
    maxContentLength: 16777216,
    timeout: 60000,
  });

  if (!/^image\/(png|jpeg|webp)(;|$)/i.test(response.headers['content-type'] || '')) throw Error('Expected image');
  await fs.writeFile(outputPath, response.data);
}

function parseFormat(format) {
  const fallback = { width: 720, height: 1280 };

  if (!format || typeof format !== "string") return fallback;

  const match = format.match(/^(\d+)x(\d+)$/);
  if (!match) return fallback;

  return {
    width: Number(match[1]),
    height: Number(match[2]),
  };
}

function runFfmpeg(command) {
  return new Promise((resolve, reject) => {
    command
      .on("end", resolve)
      .on("error", reject)
      .run();
  });
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "truthblox-video-render",
    endpoint: "/render",
  });
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

const activeJobs = new Set();
app.post("/render", async (req, res) => {
  const expected = process.env.ASL_RENDER_SECRET;
  if (!expected || expected.length < 32 || req.get('X-ASL-Render') !== expected) return res.status(401).json({ok:false});
  const p = req.body || {};
  if (typeof p.content_id !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(p.content_id) || p.format !== '720x1280' || Number(p.duration) !== 6 || !(Number(p.cta_duration)>=1 && Number(p.cta_duration)<=30)) return res.status(400).json({ok:false});
  for(const raw of [p.frame_1_url,p.frame_2_url,p.cta_image_url]) {
    try {
      if(typeof raw !== 'string') throw Error();
      const u = new URL(raw);
      if (u.username || u.password || u.hash) throw Error();
      const legacy = ['https://nkprxttudkkwutwoeckr.supabase.co','https://ynoqigfqlvtehffhsjwf.supabase.co'].includes(u.origin) && u.pathname.startsWith('/storage/v1/object/public/');
      const slot = raw === p.frame_1_url ? '1' : raw === p.frame_2_url ? '2' : '';
      const prefix = '/storage/v1/object/sign/asl-images/'+p.content_id+'/frame_'+slot+'_';
      const signed = slot && u.origin === 'https://ynoqigfqlvtehffhsjwf.supabase.co' && u.pathname.startsWith(prefix) && /^[0-9]+[.]png$/.test(u.pathname.slice(prefix.length)) && u.searchParams.has('token') && !!u.searchParams.get('token');
      if (!legacy && !signed) throw Error();
    } catch { return res.status(400).json({ok:false}); }
  }
  if(activeJobs.size) return res.status(429).json({ok:false});
  activeJobs.add(p.content_id);
  const tempFiles = [];

  try {
    const {
      image,
      frame_1_url,
      frame_2_url,

      cta_image_url,
      cta_url,
      cta_duration = 3,

      duration = 6,
      format = "720x1280",
      content_id = "",
    } = req.body;

    const safeSingleImageUrl = normalizeUrl(image);
    const safeFrame1Url = normalizeUrl(frame_1_url);
    const safeFrame2Url = normalizeUrl(frame_2_url);
    const safeCtaUrl = normalizeUrl(cta_image_url || cta_url);

    const { width, height } = parseFormat(format);

    const mainDuration = Number(duration) || 6;
    const ctaDuration = Number(cta_duration) || 3;

    const jobId = content_id || uuidv4();

    const frame1Path = path.join("/tmp", `${jobId}_frame1.jpg`);
    const frame2Path = path.join("/tmp", `${jobId}_frame2.jpg`);
    const ctaPath = path.join("/tmp", `${jobId}_cta.jpg`);
    const listPath = path.join("/tmp", `${jobId}_list.txt`);
    const outputPath = path.join(OUTPUT_DIR, `${jobId}.mp4`);

    tempFiles.push(frame1Path, frame2Path, ctaPath, listPath);

    if (safeFrame1Url && safeFrame2Url) {
      await downloadFile(safeFrame1Url, frame1Path);
      await downloadFile(safeFrame2Url, frame2Path);
    } else if (safeSingleImageUrl) {
      await downloadFile(safeSingleImageUrl, frame1Path);
      await downloadFile(safeSingleImageUrl, frame2Path);
    } else {
      return res.status(400).json({
        ok: false,
        error: "Missing image, frame_1_url or frame_2_url",
      });
    }

    const frameDuration = mainDuration / 2;

    let listContent = "";

    listContent += `file '${frame1Path}'\n`;
    listContent += `duration ${frameDuration}\n`;

    listContent += `file '${frame2Path}'\n`;
    listContent += `duration ${frameDuration}\n`;

    if (safeCtaUrl) {
      await downloadFile(safeCtaUrl, ctaPath);

      listContent += `file '${ctaPath}'\n`;
      listContent += `duration ${ctaDuration}\n`;
      listContent += `file '${ctaPath}'\n`;
    } else {
      listContent += `file '${frame2Path}'\n`;
    }

    await fs.writeFile(listPath, listContent);

    await runFfmpeg(
      ffmpeg()
        .input(listPath)
        .inputOptions(["-f concat", "-safe 0"])
        .outputOptions([
          "-vf",
          `fps=30,scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},format=yuv420p`,
          `-t ${mainDuration + ctaDuration}`,
          "-r 30",
          "-c:v libx264",
          "-preset veryfast",
          "-movflags +faststart",
        ])
        .output(outputPath)
    );

    const baseUrl = 'https://truthblox-video-render.onrender.com';

    return res.json({
      ok: true,
      video_url: `${baseUrl}/videos/${jobId}.mp4`,
      content_id: jobId,
      used_cta: Boolean(safeCtaUrl),
      duration_seconds: safeCtaUrl ? mainDuration + ctaDuration : mainDuration,
      format: `${width}x${height}`,
    });
  } catch (error) {
    console.error("Render failed", error.code);

    return res.status(500).json({
      ok: false,
      error: "Video render failed",
    });
  } finally {
    activeJobs.delete(p.content_id);
    for (const file of tempFiles) {
      try {
        if (await fs.pathExists(file)) {
          await fs.remove(file);
        }
      } catch (e) {
        console.warn("Failed to remove temp file:", file);
      }
    }
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
