const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);
const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const publicDir = path.join(__dirname, 'public');
const workRoot = path.join(__dirname, 'dub_files');
if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir, { recursive: true });
if (!fs.existsSync(workRoot)) fs.mkdirSync(workRoot, { recursive: true });

app.use(express.static(publicDir));
app.use('/dub_files', express.static(workRoot));

const upload = multer({
  dest: workRoot,
  limits: { fileSize: 500 * 1024 * 1024 }
});

const jobs = {};

const VALID_MODELS = [
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.7-flash',
  'gemini-3.5-flash'
];

function sanitizeModel(m) {
  if (!m || m.includes('2.0')) return 'gemini-3.8-flash';
  return m;
}

// Health check សម្រាប់ Render
app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true, status: 'live' });
});

// បង្ខំទាញយកឯកសារ MP4 ផ្ទាល់ (ការពារកុំឱ្យច្រឡំទាញយក HTML)
app.get('/api/download/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(workRoot, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('រកមិនឃើញឯកសារវីដេអូទេ (ប្រហែលជា Server ទើប Restart)។ សូមដំណើរការម្តងទៀត!');
  }
  res.download(filePath, safeName);
});

async function callGeminiWithFallback(parts, apiKeys = [], requestedModel = '') {
  const validKeys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .map(k => (k || '').trim())
    .filter(Boolean);

  if (validKeys.length === 0 && process.env.GEMINI_API_KEY) {
    validKeys.push(process.env.GEMINI_API_KEY.trim());
  }
  if (validKeys.length === 0) {
    throw new Error('សូមបញ្ចូល Gemini API Key ជាមុនសិន!');
  }

  const primary = sanitizeModel(requestedModel);
  const allModels = [...new Set([primary, ...VALID_MODELS])];
  let lastError = 'បរាជ័យក្នុងការភ្ជាប់ទៅ Gemini API';

  for (const key of validKeys) {
    for (const model of allModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.2 }
          })
        });
        const data = await res.json();
        if (!res.ok) {
          lastError = data?.error?.message || `HTTP ${res.status}`;
          continue;
        }
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text.trim()) return text.trim();
      } catch (err) {
        lastError = err.message;
      }
    }
  }
  throw new Error(lastError);
}

async function synthesizeKhmerTTS(text, voiceType, outPath, speed = '1.0') {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;

  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const ratePct = Math.round((parseFloat(speed || 1.0) - 1.0) * 100);
  const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';

  try {
    await execFileAsync('edge-tts', [
      '--voice', voice,
      '--rate=' + rateStr,
      '--text', cleanText,
      '--write-media', outPath
    ], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    await execFileAsync('python3', [
      '-m', 'edge_tts',
      '--voice', voice,
      '--rate=' + rateStr,
      '--text', cleanText,
      '--write-media', outPath
    ], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    const encoded = encodeURIComponent(cleanText.slice(0, 160));
    const ttsUrl = `https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encoded}&tl=km&client=gtx`;
    const resp = await fetch(ttsUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 200) {
        fs.writeFileSync(outPath, buf);
        return true;
      }
    }
  } catch (e) {}

  return false;
}

async function mergeAudioClipsLowRam(workDir, ttsClips, origAudioPath) {
  const BATCH_SIZE = 8;
  let currentMerged = origAudioPath;

  for (let i = 0; i < ttsClips.length; i += BATCH_SIZE) {
    const batch = ttsClips.slice(i, i + BATCH_SIZE);
    const nextMerged = path.join(workDir, `merged_${i}.mp3`);
    const args = ['-y', '-threads', '1', '-i', currentMerged];
    batch.forEach(c => args.push('-i', c.path));

    let filter = i === 0 ? `[0:a]aresample=24000,volume=0.05[base];` : `[0:a]aresample=24000,volume=1.0[base];`;
    const labels = ['[base]'];

    batch.forEach((c, idx) => {
      const lbl = `[a${idx}]`;
      filter += `[${idx + 1}:a]aresample=24000,adelay=${c.startMs}|${c.startMs},volume=2.5${lbl};`;
      labels.push(lbl);
    });

    filter += `${labels.join('')}amix=inputs=${labels.length}:duration=first:dropout_transition=0:normalize=0[aout]`;
    args.push('-filter_complex', filter, '-map', '[aout]', '-ac', '1', '-ar', '24000', '-b:a', '64k', nextMerged);

    await execFileAsync('ffmpeg', args, { timeout: 120000 });

    if (currentMerged !== origAudioPath && fs.existsSync(currentMerged)) {
      fs.unlinkSync(currentMerged);
    }
    batch.forEach(c => {
      if (fs.existsSync(c.path)) fs.unlinkSync(c.path);
    });
    currentMerged = nextMerged;
  }
  return currentMerged;
}

app.post('/api/dub', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន!' });

    const jobId = 'dub_' + Date.now();
    let parsedKeys = [];
    try {
      parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : [];
    } catch (e) {}

    const config = {
      customTitle: (req.body.customTitle || '').trim(),
      autoBlur: req.body.autoBlur !== 'false',
      blurPos: parseFloat(req.body.blurPos || '0.75'),
      blurHeight: parseFloat(req.body.blurHeight || '0.16'),
      burnSub: req.body.burnSub !== 'false',
      voiceMode: req.body.voiceMode || 'dual',
      speedFactor: req.body.speedFactor || '1.0',
      apiKeys: parsedKeys,
      model: sanitizeModel(req.body.model)
    };

    jobs[jobId] = {
      status: 'processing',
      progress: 15,
      step: 'កំពុងរៀបចំវីដេអូ...',
      srt: '',
      downloadUrl: '',
      detectedTitle: config.customTitle,
      error: ''
    };

    res.json({ success: true, jobId });
    processJob(jobId, req.file.path, config);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.json({ status: 'error', error: 'រកមិនឃើញកិច្ចការនេះទេ' });
  res.json(job);
});

async function processJob(jobId, inputPath, config) {
  const workDir = path.join(workRoot, jobId);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    jobs[jobId].progress = 25;
    jobs[jobId].step = 'កំពុងទាញយកសំឡេងចេញពីវីដេអូ...';

    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath
    ]);

    jobs[jobId].progress = 40;
    jobs[jobId].step = 'កំពុងបកប្រែជាភាសាខ្មែរ...';

    const audioBase64 = fs.readFileSync(audioPath).toString('base64');
    const prompt = `ស្តាប់សំឡេងក្នុងឯកសារនេះ រួចបកប្រែការសន្ទនាទាំងអស់ទៅជាភាសាខ្មែរធម្មជាតិ ក្នុងទម្រង់ SRT ត្រឹមត្រូវ។
សម្គាល់ភេទអ្នកនិយាយនៅខាងមុខអត្ថបទនីមួយៗដោយប្រើ [F] សម្រាប់ស្រី ឬ [M] សម្រាប់ប្រុស។
ឧទាហរណ៍៖
1
00:00:01,000 --> 00:00:03,500
[F] សួស្តី! តើបងទៅណាហ្នឹង?

2
00:00:04,000 --> 00:00:06,500
[M] បងកំពុងទៅផ្សារទិញម្ហូប។

ផ្តល់តែទម្រង់ SRT ប៉ុណ្ណោះ កុំសរសេរពាក្យពន្យល់ផ្សេងទៀត។`;

    const rawText = await callGeminiWithFallback([
      { text: prompt },
      { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }
    ], config.apiKeys, config.model);

    const cleanSrt = rawText.replace(/```srt|```/g, '').trim();
    jobs[jobId].srt = cleanSrt;

    jobs[jobId].progress = 60;
    jobs[jobId].step = 'កំពុងបង្កើតសំឡេងនិយាយខ្មែរ...';

    const blocks = cleanSrt.split(/\n\s*\n/).filter(Boolean);
    const ttsClips = [];

    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n');
      if (lines.length < 3) continue;
      const timeMatch = lines[1].match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
      if (!timeMatch) continue;

      const startSec = (+timeMatch[1]) * 3600 + (+timeMatch[2]) * 60 + (+timeMatch[3]) + (+timeMatch[4]) / 1000;
      const rawLine = lines.slice(2).join(' ');
      const isMale = config.voiceMode === 'male' || (config.voiceMode === 'dual' && rawLine.includes('[M]'));
      const clipPath = path.join(workDir, `tts_${i}.mp3`);

      const ok = await synthesizeKhmerTTS(rawLine, isMale ? 'male' : 'female', clipPath, config.speedFactor);
      if (ok) ttsClips.push({ path: clipPath, startMs: Math.round(startSec * 1000) });
    }

    if (ttsClips.length === 0) {
      throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ សូមព្យាយាមម្តងទៀត!');
    }

    jobs[jobId].progress = 78;
    jobs[jobId].step = `កំពុងផ្គុំសំឡេងខ្មែរ (${ttsClips.length} ឃ្លា)...`;

    const finalAudioPath = await mergeAudioClipsLowRam(workDir, ttsClips, audioPath);

    jobs[jobId].progress = 85;
    jobs[jobId].step = 'កំពុងផ្គុំវីដេអូ 9:16 បិទព្រិល និងសំឡេងខ្មែរ...';

    const cleanSubSrt = cleanSrt.replace(/\[F\]|\[M\]/g, '').trim();
    const srtFilePath = path.join(workDir, 'sub.srt');
    fs.writeFileSync(srtFilePath, cleanSubSrt, 'utf8');

    const outFileName = `khmer_dub_${Date.now()}.mp4`;
    const outFullPath = path.join(workRoot, outFileName);

    const ffArgs = [
      '-y', '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
      '-i', inputPath, '-i', finalAudioPath
    ];

    let filterComplex = `[0:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black`;
    if (config.autoBlur) {
      filterComplex += `,split[base][blursrc];[blursrc]crop=iw:ih*${config.blurHeight}:0:ih*${config.blurPos},boxblur=14:5[blurred];[base][blurred]overlay=0:H*${config.blurPos}`;
    }
    if (config.burnSub) {
      const escapedSrt = srtFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      filterComplex += `,subtitles='${escapedSrt}':force_style='FontName=Noto Sans Khmer,FontSize=15,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,MarginV=80'`;
    }
    filterComplex += `[vout]`;

    ffArgs.push(
      '-filter_complex', filterComplex,
      '-map', '[vout]',
      '-map', '1:a',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '26',
      '-bufsize', '1M',
      '-maxrate', '1500k',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-shortest',
      '-movflags', '+faststart',
      outFullPath
    );

    await execFileAsync('ffmpeg', ffArgs, { timeout: 240000 });

    jobs[jobId].progress = 100;
    jobs[jobId].status = 'done';
    jobs[jobId].step = `រួចរាល់ 100% (${ttsClips.length} ឃ្លា)!`;
    jobs[jobId].downloadUrl = `/api/download/${outFileName}`;
  } catch (err) {
    jobs[jobId].status = 'error';
    jobs[jobId].error = err.message;
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

app.get('/', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Nice Dubber Pro running on port ${PORT}`);
});
  
