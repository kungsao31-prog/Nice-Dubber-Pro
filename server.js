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
const VALID_MODELS = ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.7-flash', 'gemini-3.5-flash'];

function sanitizeModel(m) {
  if (!m || m.includes('2.0')) return 'gemini-3.8-flash';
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
          body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { temperature: 0.2 } })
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

// កាត់ឃ្លាខ្មែរឱ្យខ្លីៗត្រឹម ១-២ ជួរ (អតិបរមា ~42 តួអក្សរក្នុង 1 ឃ្លា) កុំឱ្យវែងបាំងមុខតួអង្គ
function splitLongKhmerBlocks(blocks) {
  const result = [];
  let newIdx = 1;
  for (const b of blocks) {
    const genderTagMatch = b.dialogue.match(/(\[F\]|\[M\])/i);
    const genderTag = genderTagMatch ? genderTagMatch[0].toUpperCase() + ' ' : '';
    const cleanText = b.dialogue.replace(/\[F\]|\[M\]/gi, '').replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;

    if (cleanText.length <= 44) {
      result.push({ idx: newIdx++, startSec: b.startSec, endSec: b.endSec, dialogue: genderTag + cleanText });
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
      const dur = Math.max(0.8, b.endSec - b.startSec);
      const midSec = b.startSec + dur * (p1.length / cleanText.length);
      result.push({ idx: newIdx++, startSec: b.startSec, endSec: midSec, dialogue: genderTag + p1 });
      result.push({ idx: newIdx++, startSec: midSec, endSec: b.endSec, dialogue: genderTag + p2 });
    } else {
      result.push({ idx: newIdx++, startSec: b.startSec, endSec: b.endSec, dialogue: genderTag + cleanText });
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

function parseSrtTimeToSec(tStr) {
  const m = tStr.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000 : 0;
}

function formatSecToAssTime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60).toString().padStart(2, '0');
  const s = Math.floor(sec % 60).toString().padStart(2, '0');
  const cs = Math.floor((sec - Math.floor(sec)) * 100).toString().padStart(2, '0');
  return `${h}:${m}:${s}.${cs}`;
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
      videoZoom: Math.min(1.2, Math.max(0.65, parseFloat(req.body.videoZoom || '0.92'))),
      autoBlur: req.body.autoBlur !== 'false',
      blurPos: Math.min(0.82, Math.max(0.55, parseFloat(req.body.blurPos || '0.72'))),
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
    jobs[jobId].step = 'កំពុងទាញយកសំឡេងចេញពីវីដេអូ...';
    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath], { timeout: 300000 });

    const chunkPattern = path.join(workDir, 'chunk_%03d.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', audioPath, '-f', 'segment', '-segment_time', '480', '-c', 'copy', chunkPattern], { timeout: 180000 });

    const chunkFiles = fs.readdirSync(workDir).filter(f => f.startsWith('chunk_') && f.endsWith('.mp3')).sort().map(f => path.join(workDir, f));
    let combinedBlocks = [];
    let globalIndex = 1;
    let detectedTitle = config.customTitle;

    for (let cIdx = 0; cIdx < chunkFiles.length; cIdx++) {
      jobs[jobId].progress = 20 + Math.round(((cIdx + 1) / chunkFiles.length) * 35);
      jobs[jobId].step = chunkFiles.length > 1 ? `កំពុងបកប្រែភាគទី ${cIdx + 1}/${chunkFiles.length} ជាភាសាខ្មែរ...` : 'កំពុងបកប្រែជាភាសាខ្មែរ...';
      const chunkBase64 = fs.readFileSync(chunkFiles[cIdx]).toString('base64');
      const offsetSec = cIdx * 480;
      const titleInstruction = (cIdx === 0 && config.autoTitle && !detectedTitle)
        ? `នៅបន្ទាត់ដំបូងបំផុត សូមសរសេរចំណងជើងរឿងខ្លីទាក់ទាញជាភាសាខ្មែរក្នុងទម្រង់៖ TITLE: [ចំណងជើងរឿង]\nបន្ទាប់មកសរសេរទម្រង់ SRT។\n`
        : '';
      const prompt = `${titleInstruction}ស្តាប់សំឡេងក្នុងឯកសារនេះ រួចបកប្រែការសន្ទនាទាំងអស់ទៅជាភាសាខ្មែរធម្មជាតិ ត្រឹមត្រូវតាមអក្ខរាវិរុទ្ធក្នុងទម្រង់ SRT។
លក្ខខណ្ឌសំខាន់ៗ៖
1. កាត់ឃ្លានីមួយៗឱ្យខ្លីត្រឹម ១ ទៅ ២ ជួរ (អតិបរមា ៤០ តួអក្សរក្នុង ១ ឃ្លា) ហាមសរសេរឃ្លាវែងៗ ៣-៤ ជួរជាប់គ្នា។
2. សម្គាល់ភេទអ្នកនិយាយនៅខាងមុខអត្ថបទនីមួយៗដោយប្រើ [F] សម្រាប់ស្រី ឬ [M] សម្រាប់ប្រុស។
3. ផ្តល់តែទម្រង់ SRT ប៉ុណ្ណោះ កុំសរសេរពាក្យពន្យល់ផ្សេងទៀត។`;

      const rawText = await callGeminiWithFallback([{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data: chunkBase64 } }], config.apiKeys, config.model);
      let cleanText = rawText.replace(/```srt|```/g, '').trim();
      const titleMatch = cleanText.match(/^TITLE:\s*(.+)/im);
      if (titleMatch) {
        if (!detectedTitle) detectedTitle = titleMatch[1].replace(/[\[\]]/g, '').trim();
        cleanText = cleanText.replace(/^TITLE:\s*.+\n?/im, '').trim();
      }
      const blocks = cleanText.split(/\n\s*\n/).filter(Boolean);
      for (const blk of blocks) {
        const lines = blk.split('\n');
        if (lines.length < 3) continue;
        const times = lines[1].split('-->');
        if (times.length !== 2) continue;
        const startSec = parseSrtTimeToSec(times[0]) + offsetSec;
        const endSec = parseSrtTimeToSec(times[1]) + offsetSec;
        const dialogue = lines.slice(2).join(' ').trim();
        if (!dialogue) continue;
        combinedBlocks.push({ idx: globalIndex++, startSec, endSec, dialogue });
      }
      if (fs.existsSync(chunkFiles[cIdx])) fs.unlinkSync(chunkFiles[cIdx]);
    }

    if (combinedBlocks.length === 0) throw new Error('មិនអាចបកប្រែសំឡេងបានទេ សូមពិនិត្យ API Key ឬសាកល្បងម្តងទៀត!');
    combinedBlocks = splitLongKhmerBlocks(combinedBlocks);
    jobs[jobId].detectedTitle = detectedTitle;

    jobs[jobId].progress = 60;
    jobs[jobId].step = `កំពុងសំយោគសំឡេងខ្មែរ (${combinedBlocks.length} ឃ្លា)...`;
    const ttsClips = [];
    for (let i = 0; i < combinedBlocks.length; i++) {
      const b = combinedBlocks[i];
      if (i % 15 === 0) jobs[jobId].progress = 60 + Math.round((i / combinedBlocks.length) * 18);
      const isMale = config.voiceMode === 'male' || (config.voiceMode === 'dual' && b.dialogue.includes('[M]'));
      const clipPath = path.join(workDir, `tts_${i}.mp3`);
      const ok = await synthesizeKhmerTTS(b.dialogue, isMale ? 'male' : 'female', clipPath, config.speedFactor);
      if (ok) ttsClips.push({ path: clipPath, startMs: Math.round(b.startSec * 1000) });
    }
    if (ttsClips.length === 0) throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ សូមព្យាយាមម្តងទៀត!');

    jobs[jobId].progress = 80;
    jobs[jobId].step = `កំពុងផ្គុំសំឡេងខ្មែរ (${ttsClips.length} ឃ្លា)...`;
    const finalAudioPath = await mergeAudioClipsLowRam(workDir, ttsClips, audioPath);

    jobs[jobId].progress = 88;
    jobs[jobId].step = 'កំពុងផលិតវីដេអូ 9:16 បិទព្រិលអក្សរចិនជិតឈឹង និងបញ្ចូលអក្សរខ្មែរ...';

    const assFilePath = path.join(workDir, 'subtitles.ass');
    const marginV = Math.max(90, Math.round((1.0 - (config.blurPos + 0.08)) * 1280));
    let assScript = `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280
WrapStyle: 2
ScaledBorderAndShadow: yes
Shaping: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TopTitle,Khmer OS Muol Light,32,&H0000F2FF,&H000000FF,&H00000000,&H99000000,1,0,0,0,100,100,0,0,1,3,1,8,30,30,45,1
Style: KhmerSub,Khmer OS Content,34,&H00FFFFFF,&H000000FF,&H00000000,&HAA000000,1,0,0,0,100,100,0,0,1,2.8,1,2,36,36,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

    if (detectedTitle) {
      const safeTitle = detectedTitle.replace(/[\r\n{}]/g, ' ');
      assScript += `Dialogue: 1,0:00:00.00,2:00:00.00,TopTitle,,0,0,0,,{\\fnNoto Sans Khmer}${safeTitle}\n`;
    }

    if (config.burnSub) {
      for (const b of combinedBlocks) {
        const cleanLine = b.dialogue.replace(/\[F\]|\[M\]/g, '').replace(/[\r\n{}]/g, ' ').trim();
        if (!cleanLine) continue;
        const stAss = formatSecToAssTime(b.startSec);
        const enAss = formatSecToAssTime(Math.max(b.endSec, b.startSec + 0.8));
        assScript += `Dialogue: 2,${stAss},${enAss},KhmerSub,,0,0,0,,{\\fnNoto Sans Khmer}${cleanLine}\n`;
      }
    }
    fs.writeFileSync(assFilePath, '\uFEFF' + assScript, 'utf8');

    const outFileName = `khmer_dub_${Date.now()}.mp4`;
    const outFullPath = path.join(workRoot, outFileName);
    const innerW = Math.round(720 * config.videoZoom);
    const innerH = Math.round(1280 * config.videoZoom);

    let filterComplex = config.videoZoom <= 1.0
      ? `[0:v]scale=${innerW}:${innerH}:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:#070b12`
      : `[0:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:#070b12,scale=${innerW}:${innerH},crop=720:1280:(iw-720)/2:(ih-1280)/2`;

    // បិទព្រិលជិតឈឹង ៣ កន្លែង៖ ខាងក្រោម (បិទជាប់រហូត), ខាងលើ (បិទកូដរឿង), និងចំហៀងឆ្វេង (0-10 វិនាទីដំបូង)
    if (config.autoBlur) {
      filterComplex += `,split=4[base][b1][b2][b3];` +
        `[b1]crop=iw*0.94:ih*0.16:iw*0.03:ih*${config.blurPos},boxblur=22:5[blurBottom];` +
        `[b2]crop=iw*0.88:ih*0.08:iw*0.06:ih*0.22,boxblur=18:5[blurTop];` +
        `[b3]crop=iw*0.14:ih*0.36:iw*0.03:ih*0.32,boxblur=18:5[blurLeft];` +
        `[base][blurBottom]overlay=W*0.03:H*${config.blurPos}[v1];` +
        `[v1][blurTop]overlay=W*0.06:H*0.22[v2];` +
        `[v2][blurLeft]overlay=W*0.03:H*0.32:enable='between(t,0,10)'`;
    }

    const escapedAss = assFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
    filterComplex += `,ass='${escapedAss}'[vout]`;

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

app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, '0.0.0.0', () => console.log(`Nice Dubber Pro running on port ${PORT}`));
                                                           
