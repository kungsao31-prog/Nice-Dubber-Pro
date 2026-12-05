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
  limits: { fileSize: 2048 * 1024 * 1024 }
});

const jobs = {};
const VALID_MODELS = ['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];

function sanitizeModel(m) {
  if (!m || m.includes('2.0')) return 'gemini-2.5-flash';
  return m;
}

app.get('/api/health', (req, res) => res.status(200).json({ ok: true, status: 'live' }));

app.get('/api/download/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(workRoot, safeName);
  if (!fs.existsSync(filePath)) return res.status(404).send('រកមិនឃើញឯកសារវីដេអូទេ សូមដំណើរការម្តងទៀត!');
  res.download(filePath, safeName);
});

async function callGeminiWithFallback(parts, apiKeys = [], requestedModel = '') {
  const validKeys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .flatMap(k => String(k || '').split(','))
    .map(k => k.trim())
    .filter(Boolean);
  if (validKeys.length === 0 && process.env.GEMINI_API_KEY) validKeys.push(process.env.GEMINI_API_KEY.trim());
  if (validKeys.length === 0) throw new Error('សូមបញ្ចូល Gemini API Key ជាមុនសិន!');

  const primary = sanitizeModel(requestedModel);
  const allModels = [...new Set([primary, ...VALID_MODELS])];
  let lastError = 'បរាជ័យក្នុងការភ្ជាប់ទៅ Gemini API';

  for (let kIdx = 0; kIdx < validKeys.length; kIdx++) {
    const key = validKeys[kIdx];
    for (const model of allModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.15 }
          })
        });
        const data = await res.json();
        if (!res.ok) {
          lastError = `Key #${kIdx + 1}: ` + (data?.error?.message || `HTTP ${res.status}`);
          if (res.status === 429 || res.status === 403 || res.status === 400) break;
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

// កាត់ឃ្លាខ្មែរឱ្យខ្លីៗត្រឹម ១-២ ជួរ (អតិបរមា ~40 តួអក្សរក្នុង 1 ឃ្លា) ដោយរក្សាទីតាំង Box ដើម
function splitShortCues(cues) {
  const result = [];
  for (const c of cues) {
    const cleanText = String(c.khmer || '').replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;

    if (cleanText.length <= 42) {
      result.push({ ...c, khmer: cleanText });
      continue;
    }

    const mid = Math.floor(cleanText.length / 2);
    let splitIdx = cleanText.indexOf(' ', mid);
    if (splitIdx === -1 || splitIdx > cleanText.length - 6) {
      splitIdx = cleanText.lastIndexOf(' ', mid);
    }

    if (splitIdx > 8) {
      const p1 = cleanText.slice(0, splitIdx).trim();
      const p2 = cleanText.slice(splitIdx + 1).trim();
      const dur = Math.max(0.8, c.end - c.start);
      const midSec = Number((c.start + dur * (p1.length / cleanText.length)).toFixed(2));
      result.push({ ...c, end: midSec, khmer: p1 });
      result.push({ ...c, start: midSec, khmer: p2 });
    } else {
      result.push({ ...c, khmer: cleanText });
    }
  }
  return result;
}

async function synthesizeKhmerTTS(text, voiceType, outPath, speed = '1.0') {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;
  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const ratePct = Math.round((parseFloat(speed || 1.0) - 1.0) * 100);
  const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';

  try {
    await execFileAsync('edge-tts', ['--voice', voice, '--rate=' + rateStr, '--text', cleanText, '--write-media', outPath], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    await execFileAsync('python3', ['-m', 'edge_tts', '--voice', voice, '--rate=' + rateStr, '--text', cleanText, '--write-media', outPath], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    const encoded = encodeURIComponent(cleanText.slice(0, 160));
    const resp = await fetch(`https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encoded}&tl=km&client=gtx`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 200) { fs.writeFileSync(outPath, buf); return true; }
    }
  } catch (e) {}
  return false;
}

async function mergeAudioClipsLowRam(workDir, ttsClips, origAudioPath) {
  const BATCH_SIZE = 10;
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
    await execFileAsync('ffmpeg', args, { timeout: 180000 });
    if (currentMerged !== origAudioPath && fs.existsSync(currentMerged)) fs.unlinkSync(currentMerged);
    batch.forEach(c => { if (fs.existsSync(c.path)) fs.unlinkSync(c.path); });
    currentMerged = nextMerged;
  }
  return currentMerged;
}

function formatSecToAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60).toString().padStart(2, '0');
  const secs = Math.floor(s % 60).toString().padStart(2, '0');
  const cs = Math.floor((s - Math.floor(s)) * 100).toString().padStart(2, '0');
  return `${h}:${m}:${secs}.${cs}`;
}

app.post('/api/dub', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន!' });
    const jobId = 'dub_' + Date.now();
    let parsedKeys = [];
    try { parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : []; } catch (e) {}
    const config = {
      customTitle: (req.body.customTitle || '').trim(),
      autoTitle: req.body.autoTitle !== 'false',
      videoZoom: Math.min(1.2, Math.max(0.75, parseFloat(req.body.videoZoom || '1.0'))),
      autoBlur: req.body.autoBlur !== 'false',
      blurPos: parseFloat(req.body.blurPos || '0.72'),
      burnSub: req.body.burnSub !== 'false',
      voiceMode: req.body.voiceMode || 'dual',
      speedFactor: req.body.speedFactor || '1.0',
      apiKeys: parsedKeys,
      model: sanitizeModel(req.body.model)
    };
    jobs[jobId] = { status: 'processing', progress: 8, step: 'កំពុងរៀបចំវីដេអូ...', srt: '', downloadUrl: '', detectedTitle: config.customTitle, error: '' };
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
    jobs[jobId].progress = 15;
    jobs[jobId].step = 'កំពុងបង្រួមវីដេអូឱ្យ AI ស្កេនចាប់ទីតាំងតួអក្សរចិន/អង់គ្លេស...';

    // បង្កើតវីដេអូតូចទំហំ 360x640 (9:16) ដើម្បីឱ្យ Gemini AI មើលឃើញទីតាំងតួអក្សរលើអេក្រង់ច្បាស់ និងមិនអស់ RAM
    const scanVideoPath = path.join(workDir, 'scan_9x16.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-i', inputPath,
      '-vf', 'scale=360:640:force_original_aspect_ratio=increase,crop=360:640',
      '-r', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32',
      '-ac', '1', '-ar', '16000', '-b:a', '32k', scanVideoPath
    ], { timeout: 300000 });

    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath], { timeout: 300000 });

    jobs[jobId].progress = 30;
    jobs[jobId].step = 'AI កំពុងចាប់ទំហំតួអក្សរចិន/អង់គ្លេស និងបកប្រែជាខ្មែរ...';

    const videoBase64 = fs.readFileSync(scanVideoPath).toString('base64');
    if (fs.existsSync(scanVideoPath)) fs.unlinkSync(scanVideoPath);

    const prompt = `អ្នកគឺជាប្រព័ន្ធ AI ចាប់ទីតាំងតួអក្សរ (OCR Bounding Box) និងបកប្រែវីដេអូ 9:16 ទៅជាភាសាខ្មែរ។
សូមពិនិត្យមើលផ្ទាំងវីដេអូ និងស្តាប់សំឡេង រួចចាប់យករាល់អក្សរចិន ឬអង់គ្លេសដែលលោតមកលើអេក្រង់ (ទាំងអក្សរនិយាយ និងអក្សរណែនាំតួអង្គ/លេខកូដរឿង)។

សូមផ្តល់ទិន្នន័យជា JSON Object សុទ្ធតាមទម្រង់ខាងក្រោម៖
{
  "title": "ចំណងជើងរឿងខ្លីទាក់ទាញជាភាសាខ្មែរ",
  "cues": [
    {
      "start": 0.0,
      "end": 2.4,
      "gender": "F",
      "speak": true,
      "khmer": "ឃ្លាខ្មែរខ្លីៗ ១-២ ជួរ",
      "box": [0.18, 0.68, 0.64, 0.07]
    }
  ]
}

ច្បាប់តឹងរ៉ឹង៖
1. "box": គឺជា [x, y, w, h] គិតជាភាគរយពី 0.0 ដល់ 1.0 នៃអេក្រង់ 9:16 ដែលវាស់ **ប៉ុនទំហំតួអក្សរចិន ឬអង់គ្លេសនោះពិតប្រាកដ** (x=គែមឆ្វេង, y=គែមលើ, w=ទទឹងអក្សរ, h=កម្ពស់អក្សរ)។ ហាមដាក់ប្រអប់ធំពេករហូតបាំងមុខតួអង្គ!
2. "start" និង "end": គិតជាវិនាទី ត្រូវចំពេលដែលអក្សរចិន/អង់គ្លេសនោះលោតចេញ និងបាត់ទៅវិញ។
3. "speak": ដាក់ true បើជាពាក្យសន្ទនាដែលត្រូវបញ្ចូលសំឡេងខ្មែរ និងដាក់ false បើជាអក្សរណែនាំតួអង្គ ឬលេខកូដរឿង (ដូចជា 幼年贺骁骁 ឬ (番茄) 微短剧...) ដែលត្រូវការតែបិទព្រិល និងដាក់អក្សរខ្មែរជំនួស។
4. "khmer": បកប្រែជាភាសាខ្មែរធម្មជាតិ ខ្លីៗត្រឹម ១ ទៅ ២ ជួរ (អតិបរមា ៤០ តួអក្សរ)។
5. ឆ្លើយតបតែ JSON សុទ្ធប៉ុណ្ណោះ ហាមដាក់អក្សរពន្យល់ផ្សេង។`;

    const rawText = await callGeminiWithFallback(
      [{ text: prompt }, { inlineData: { mimeType: 'video/mp4', data: videoBase64 } }],
      config.apiKeys,
      config.model
    );

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('AI មិនអាចវិភាគទីតាំងតួអក្សរបានទេ សូមសាកល្បងម្តងទៀត!');
    const parsedData = JSON.parse(jsonMatch[0]);

    let detectedTitle = config.customTitle || (config.autoTitle ? (parsedData.title || '').trim() : '');
    jobs[jobId].detectedTitle = detectedTitle;

    let rawCues = Array.isArray(parsedData.cues) ? parsedData.cues : [];
    if (rawCues.length === 0) throw new Error('រកមិនឃើញតួអក្សរ ឬសំឡេងនៅក្នុងវីដេអូទេ!');

    // កាត់ឃ្លាខ្មែរឱ្យខ្លីៗ ១-២ ជួរ
    const cues = splitShortCues(rawCues);

    jobs[jobId].progress = 55;
    jobs[jobId].step = `ចាប់បាន ${cues.length} ទីតាំងអក្សរ! កំពុងបង្កើតសំឡេងខ្មែរ...`;

    const ttsClips = [];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (c.speak === false) continue; // មិនបាច់អានលេខកូដរឿង ឬឈ្មោះណែនាំតួអង្គទេ
      if (i % 10 === 0) jobs[jobId].progress = 55 + Math.round((i / cues.length) * 20);
      const isMale = config.voiceMode === 'male' || (config.voiceMode === 'dual' && String(c.gender).toUpperCase() === 'M');
      const clipPath = path.join(workDir, `tts_${i}.mp3`);
      const ok = await synthesizeKhmerTTS(c.khmer, isMale ? 'male' : 'female', clipPath, config.speedFactor);
      if (ok) ttsClips.push({ path: clipPath, startMs: Math.round(Number(c.start || 0) * 1000) });
    }

    jobs[jobId].progress = 78;
    jobs[jobId].step = 'កំពុងផ្គុំសំឡេងខ្មែរ...';
    const finalAudioPath = ttsClips.length > 0
      ? await mergeAudioClipsLowRam(workDir, ttsClips, audioPath)
      : audioPath;

    jobs[jobId].progress = 88;
    jobs[jobId].step = 'កំពុងបិទព្រិលប៉ុនទំហំតួអក្សរចិន/អង់គ្លេស និងដាក់អក្សរខ្មែរជំនួសចំពីលើ...';

    // បង្កើតឯកសារ ASS ដាក់អក្សរខ្មែរចំកណ្តាលទីតាំង box នីមួយៗ
    const assFilePath = path.join(workDir, 'subtitles.ass');
    let assScript = `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280
WrapStyle: 2
ScaledBorderAndShadow: yes
Shaping: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TopTitle,Khmer OS Muol Light,30,&H0000F2FF,&H000000FF,&H00000000,&H99000000,1,0,0,0,100,100,0,0,1,3,1,8,24,24,35,1
Style: KhmerBox,Khmer OS Content,30,&H00FFFFFF,&H000000FF,&H00000000,&HAA000000,1,0,0,0,100,100,0,0,1,2.5,1,5,20,20,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

    if (detectedTitle) {
      const safeTitle = detectedTitle.replace(/[\r\n{}]/g, ' ');
      assScript += `Dialogue: 1,0:00:00.00,2:00:00.00,TopTitle,,0,0,0,,{\\fnNoto Sans Khmer}${safeTitle}\n`;
    }

    // គណនាប្រអប់ព្រិលថាមវន្ត (Dynamic Box Blur) តាមទីតាំង box [x, y, w, h] របស់តួអក្សរនីមួយៗ
    const blurBoxes = [];
    for (const c of cues) {
      const st = Math.max(0, Number(c.start) || 0);
      const en = Math.max(st + 0.5, Number(c.end) || st + 1.5);
      const box = Array.isArray(c.box) && c.box.length === 4 ? c.box : [0.15, config.blurPos, 0.70, 0.08];

      // បន្ថែមគែមបន្តិច (Padding 1.5%) ដើម្បីឱ្យព្រិលគ្របជិតតួអក្សរចិន/អង់គ្លេស
      const bx = Math.max(0.01, Math.min(0.90, Number(box[0]) - 0.015));
      const by = Math.max(0.05, Math.min(0.92, Number(box[1]) - 0.01));
      const bw = Math.max(0.12, Math.min(0.98 - bx, Number(box[2]) + 0.03));
      const bh = Math.max(0.04, Math.min(0.96 - by, Number(box[3]) + 0.02));

      blurBoxes.push({ st, en, bx, by, bw, bh });

      if (config.burnSub && c.khmer) {
        const cleanLine = c.khmer.replace(/[\r\n{}]/g, ' ').trim();
        const centerX = Math.round((bx + bw / 2) * 720);
        const centerY = Math.round((by + bh / 2) * 1280);
        const stAss = formatSecToAssTime(st);
        const enAss = formatSecToAssTime(en);
        // ដាក់អក្សរខ្មែរជំនួសចំកណ្តាលទីតាំងអក្សរចិន/អង់គ្លេសនោះតែម្តង (\an5\pos(x,y))
        assScript += `Dialogue: 2,${stAss},${enAss},KhmerBox,,0,0,0,,{\\fnNoto Sans Khmer\\an5\\pos(${centerX},${centerY})}${cleanLine}\n`;
      }
    }

    fs.writeFileSync(assFilePath, '\uFEFF' + assScript, 'utf8');

    const outFileName = `khmer_dub_${Date.now()}.mp4`;
    const outFullPath = path.join(workRoot, outFileName);

    // ពង្រីកវីដេអូឱ្យពេញអេក្រង់ 9:16 (720x1280) ដើម្បីឱ្យទីតាំង box [0..1] របស់ AI ត្រូវចំ 100%
    let filterComplex = `[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280`;

    // បង្កើតប្រអប់ព្រិលប៉ុនទំហំតួអក្សរចិន/អង់គ្លេសនីមួយៗ ហើយបង្ហាញតែនៅចន្លោះពេល [st, en] ដែលអក្សរនោះលោតមក
    if (config.autoBlur && blurBoxes.length > 0) {
      // បង្រួមប្រអប់ដែលមានទីតាំង និងពេលវេលាប្រហាក់ប្រហែលគ្នា ដើម្បីកុំឱ្យ FFmpeg ធ្ងន់ RAM
      const maxOverlays = blurBoxes.slice(0, 45);
      let currentLabel = 'v0';
      filterComplex += `[${currentLabel}];`;

      maxOverlays.forEach((b, idx) => {
        const px = Math.round(b.bx * 720);
        const py = Math.round(b.by * 1280);
        const pw = Math.max(24, Math.round(b.bw * 720));
        const ph = Math.max(24, Math.round(b.bh * 1280));
        const nextLabel = `v${idx + 1}`;
        filterComplex += `[${currentLabel}]split[base${idx}][crop${idx}];` +
          `[crop${idx}]crop=${pw}:${ph}:${px}:${py},boxblur=16:4[blur${idx}];` +
          `[base${idx}][blur${idx}]overlay=${px}:${py}:enable='between(t,${b.st.toFixed(2)},${b.en.toFixed(2)})'[${nextLabel}];`;
        currentLabel = nextLabel;
      });

      const escapedAss = assFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      filterComplex += `[${currentLabel}]ass='${escapedAss}'[vout]`;
    } else {
      const escapedAss = assFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      filterComplex += `,ass='${escapedAss}'[vout]`;
    }

    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
      '-i', inputPath, '-i', finalAudioPath,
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
    ], { timeout: 600000 });

    jobs[jobId].progress = 100;
    jobs[jobId].status = 'done';
    jobs[jobId].step = `រួចរាល់ 100% (ចាប់បាន ${cues.length} ទីតាំងអក្សរ)!`;
    jobs[jobId].downloadUrl = `/api/download/${outFileName}`;
  } catch (err) {
    jobs[jobId].status = 'error';
    jobs[jobId].error = err.message;
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, '0.0.0.0', () => console.log(`Nice Dubber Pro running on port ${PORT}`));
