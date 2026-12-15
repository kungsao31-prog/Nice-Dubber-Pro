const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const util = require('util');

const execFilePromise = util.promisify(execFile);
// FFmpeg/ffprobe may emit large diagnostic output for long videos.
// Node's default execFile maxBuffer is only 1 MiB, which can abort valid jobs
// with "stderr maxBuffer length exceeded" before the output MP4 is finished.
const EXEC_MAX_BUFFER = Math.max(16, Number(process.env.EXEC_MAX_BUFFER_MB || 64)) * 1024 * 1024;
const execFileAsync = (file, args, options = {}) => execFilePromise(file, args, {
  maxBuffer: EXEC_MAX_BUFFER,
  ...options
});
const app = express();
const PORT = process.env.PORT || 10000;
const MAX_VIDEO_MB = Math.max(100, Number(process.env.MAX_VIDEO_MB || 2048));
const MAX_VIDEO_DURATION_SEC = Math.max(60, Number(process.env.MAX_VIDEO_DURATION_SEC || 7200));

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const publicDir = path.join(__dirname, 'public');
const workRoot = path.join(__dirname, 'dub_files');
const jobsDir = path.join(workRoot, 'jobs_state');
if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir, { recursive: true });
if (!fs.existsSync(workRoot)) fs.mkdirSync(workRoot, { recursive: true });
if (!fs.existsSync(jobsDir)) fs.mkdirSync(jobsDir, { recursive: true });

app.use(express.static(publicDir));
app.use('/dub_files', express.static(workRoot));

const upload = multer({
  dest: workRoot,
  limits: { fileSize: MAX_VIDEO_MB * 1024 * 1024 }
});

const jobs = {};
const splitJobs = {};
const VALID_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash'];

function saveJob(jobId, data) {
  jobs[jobId] = data;
  try {
    fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), JSON.stringify(data));
  } catch (e) {}
}

function loadJob(jobId) {
  if (jobs[jobId]) return jobs[jobId];
  try {
    const p = path.join(jobsDir, `${jobId}.json`);
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      jobs[jobId] = parsed;
      return parsed;
    }
  } catch (e) {}
  return null;
}

function saveSplitJob(jobId, data) {
  splitJobs[jobId] = data;
  try {
    fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), JSON.stringify(data));
  } catch (e) {}
}

function loadSplitJob(jobId) {
  if (splitJobs[jobId]) return splitJobs[jobId];
  try {
    const p = path.join(jobsDir, `${jobId}.json`);
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed.status === 'processing') {
      parsed.status = 'error';
      parsed.error = 'Server បាន Restart ខណៈពេលកំពុងកាត់។ សូមចាប់ផ្តើមកាត់ម្តងទៀត។';
      parsed.step = 'ការកាត់ត្រូវបានផ្អាកដោយ Server Restart';
      saveSplitJob(jobId, parsed);
    } else {
      splitJobs[jobId] = parsed;
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

function sanitizeModel(m) {
  if (!m || m.includes('2.0')) return 'gemini-3.8-flash';
  return m;
}

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.status(200).json({
    ok: true,
    status: 'live',
    maxVideoMB: MAX_VIDEO_MB,
    maxDurationSeconds: MAX_VIDEO_DURATION_SEC,
    ffmpeg: 'available-at-runtime'
  });
});

// ElevenLabs voice library; keep the API key on the server.
app.get('/api/voice-library', async (req, res) => {
  const apiKey = process.env.ELEVENLABS_API_KEY || '';
  if (!apiKey) return res.status(503).json({ success:false, error:'មិនទាន់កំណត់ ELEVENLABS_API_KEY នៅ Render Environment ទេ។' });
  try {
    const response = await fetch('https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false', { headers:{ 'xi-api-key':apiKey } });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.detail?.message || data?.detail || data?.message || ('ElevenLabs HTTP ' + response.status));
    const voices = (Array.isArray(data.voices) ? data.voices : []).map(v => ({ voice_id:v.voice_id, name:v.name || 'Voice', category:v.category || '', labels:v.labels || {}, description:v.description || '', preview_url:v.preview_url || '' })).filter(v => v.voice_id);
    res.json({ success:true, voices, has_more:!!data.has_more, next_page_token:data.next_page_token || null });
  } catch (err) { res.status(502).json({ success:false, error:'មិនអាចទាញ Voice Library បាន៖ ' + (err.message || 'API error') }); }
});

app.get('/api/download/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(workRoot, safeName);
  if (safeName !== req.params.filename || !fs.existsSync(filePath)) {
    return res.status(404).type('text/plain; charset=utf-8').send('រកមិនឃើញឯកសារ MP4 ទេ។ សូមពិនិត្យថាការងារបកប្រែបានបញ្ចប់ និងសាកល្បងម្តងទៀត។');
  }
  let stat;
  try { stat = fs.statSync(filePath); } catch (err) {
    return res.status(404).send('ឯកសារ MP4 មិនអាចចូលប្រើបានទេ។');
  }
  if (!stat.isFile() || stat.size < 1000) {
    return res.status(410).type('text/plain; charset=utf-8').send('ឯកសារ MP4 មិនពេញលេញទេ។ សូមដំណើរការកង់នេះឡើងវិញ។');
  }
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('X-Content-Type-Options', 'nosniff');
  res.download(filePath, safeName, (err) => {
    if (err && !res.headersSent) {
      console.error('MP4 download failed:', safeName, err.message);
      res.status(500).send('មានបញ្ហាពេលបញ្ជូន MP4។ សូមចុចទាញយកម្តងទៀត។');
    }
  });
});

// បំបែកវីដេអូជាកង់ៗ ដើម្បីឱ្យ Frontend បកប្រែ និងបញ្ចូលសំឡេងតាមលំដាប់
app.post('/api/split', (req, res, next) => {
  upload.single('video')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `ឯកសារធំពេក។ ទំហំអតិបរមាដែល Server កំណត់គឺ ${MAX_VIDEO_MB}MB។ សូមកាត់វីដេអូដើមឱ្យតូចជាងនេះ ឬបង្កើន MAX_VIDEO_MB។`
      : (err.message || 'មិនអាច Upload វីដេអូទៅ Server បានទេ។');
    if (!res.headersSent) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success:false, error:message });
  });
}, async (req, res) => {
  const inputPath = req.file && req.file.path;
  try {
    if (!req.file) return res.status(400).json({ success:false, error:'សូមជ្រើសរើសវីដេអូជាមុនសិន!' });
    const requested = Number(req.body.chunkSeconds || 300);
    const chunkSeconds = Math.min(600, Math.max(30, Number.isFinite(requested) ? requested : 180));
    const { stdout } = await execFileAsync('ffprobe', ['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',inputPath]);
    const duration = Math.max(1, parseFloat(stdout.trim()) || 1);
    if (duration > MAX_VIDEO_DURATION_SEC) throw new Error('វីដេអូវែងជាងកំណត់អតិបរមា ' + Math.floor(MAX_VIDEO_DURATION_SEC / 60) + ' នាទី។');
    const count = Math.ceil(duration / chunkSeconds);
    if (count > 100) throw new Error('វីដេអូមានកង់ច្រើនពេក សូមជ្រើសរើសរយៈពេលក្នុងមួយកង់ឱ្យវែងជាងនេះ។');
    const jobId = 'split_' + Date.now() + '_' + require('crypto').randomBytes(4).toString('hex');
    saveSplitJob(jobId, { status:'processing', progress:3, step:'កំពុងរៀបចំកាត់វីដេអូ...', chunks:[], error:'' });
    res.json({ success:true, jobId, chunkCount:count });
    (async () => {
      const prefix = jobId;
      const pattern = path.join(workRoot, prefix + '_%03d.mp4');
      try {
        const args = ['-y','-hide_banner','-loglevel','error','-nostats','-progress','pipe:1','-threads','1','-i',inputPath,
          '-map','0:v:0','-map','0:a?','-c','copy','-f','segment','-segment_time',String(chunkSeconds),
          '-segment_time_delta','0.05','-reset_timestamps','1','-segment_format','mp4','-movflags','+faststart',pattern];
        const child = spawn('ffmpeg', args, { stdio:['ignore','pipe','pipe'] });
        let stderr = '', buffer = '', lastSavedProgress = 0;
        child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-5000); });
        child.stdout.on('data', d => {
          buffer += d.toString();
          const lines = buffer.split(/\r?\n/); buffer = lines.pop() || '';
          for (const line of lines) {
            const m = line.match(/^out_time_ms=(\d+)/);
            if (m) {
              const job = loadSplitJob(jobId);
              if (!job || job.status !== 'processing') continue;
              job.progress = Math.min(96, Math.max(3, Math.round((Number(m[1]) / 1000000 / duration) * 96)));
              if (job.progress >= lastSavedProgress + 5) {
                lastSavedProgress = job.progress;
                saveSplitJob(jobId, job);
              }
            }
          }
        });
        const code = await new Promise((resolve,reject) => {
          child.on('error', reject);
          child.on('close', resolve);
        });
        if (code !== 0) throw new Error(stderr || 'FFmpeg មិនអាចកាត់វីដេអូបានទេ');
        const chunks = [];
        for (let i=0; i<count; i++) {
          const name = prefix + '_' + String(i).padStart(3,'0') + '.mp4';
          const p = path.join(workRoot,name);
          if (!fs.existsSync(p) || fs.statSync(p).size < 1000) break;
          const estimatedDuration = Math.max(0, Math.min(chunkSeconds, duration - (i * chunkSeconds)));
          chunks.push({ name, url:'/api/download/'+name, duration:Number(estimatedDuration.toFixed(2)) });
          const currentJob = loadSplitJob(jobId) || {};
          currentJob.progress = Math.min(99, 96 + Math.round((chunks.length / count) * 3));
          currentJob.chunks = chunks;
          saveSplitJob(jobId, currentJob);
        }
        if (!chunks.length) throw new Error('មិនអាចបង្កើតកង់វីដេអូបានទេ។');
        saveSplitJob(jobId, { status:'done', progress:100, step:'កាត់រួចរាល់!', chunks, totalDuration:Number(duration.toFixed(2)), chunkSeconds, error:'' });
      } catch (err) {
        saveSplitJob(jobId, { ...(loadSplitJob(jobId) || {}), status:'error', error:err.message || 'ការកាត់វីដេអូបរាជ័យ' });
      } finally {
        if (inputPath && fs.existsSync(inputPath)) { try { fs.unlinkSync(inputPath); } catch(e) {} }
      }
    })();
  } catch (err) {
    if (inputPath && fs.existsSync(inputPath)) { try { fs.unlinkSync(inputPath); } catch(e) {} }
    res.status(400).json({ success:false, error:err.message });
  }
});

app.get('/api/split-status/:id', (req,res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  const job = loadSplitJob(req.params.id);
  if (!job) return res.status(404).json({ status:'error', error:'រកមិនឃើញការងារកាត់វីដេអូទេ។' });
  res.json(job);
});

// ភ្ជាប់លទ្ធផលកង់ដែលបានបកប្រែជាវីដេអូ MP4 តែមួយ

// Video Converter: បម្លែងទម្រង់/គុណភាព និងកាត់ដើម-ចុងវីដេអូ
const convertJobs = {};
app.post('/api/convert', upload.single('video'), async (req,res) => {
  const input = req.file && req.file.path;
  try {
    if (!req.file) return res.status(400).json({success:false,error:'សូមជ្រើសរើសវីដេអូជាមុនសិន!'});
    const format = ['mp4','webm','mp3'].includes(String(req.body.format)) ? String(req.body.format) : 'mp4';
    const quality = ['high','medium','small'].includes(String(req.body.quality)) ? String(req.body.quality) : 'medium';
    const resolution = ['original','1080','720','480'].includes(String(req.body.resolution)) ? String(req.body.resolution) : 'original';
    const start = Math.max(0,Number(req.body.trimStart)||0);
    const end = Math.max(0,Number(req.body.trimEnd)||0);
    const jobId = 'convert_' + Date.now();
    convertJobs[jobId] = {status:'processing',progress:2,step:'កំពុងរៀបចំបម្លែង...',error:'',downloadUrl:''};
    res.json({success:true,jobId});
    (async()=>{
      try {
        const {stdout} = await execFileAsync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',input]);
        const duration = Math.max(0,parseFloat(stdout.trim())||0);
        if (!duration) throw new Error('មិនអាចអានរយៈពេលវីដេអូបានទេ');
        if (end>0 && end<=start) throw new Error('ពេលបញ្ចប់ត្រូវធំជាងពេលចាប់ផ្តើម');
        const actualEnd = end>0 ? Math.min(end,duration) : duration;
        const clipDuration = actualEnd-start;
        if (clipDuration<=0) throw new Error('រយៈពេលកាត់មិនត្រឹមត្រូវ');
        const outName = jobId + '.' + format;
        const outPath = path.join(workRoot,outName);
        // Fast cut: stream copy avoids video re-encoding (very fast; cut may snap to nearby keyframe).
        const fastCut = format==='mp4' && resolution==='original';
        const args = ['-y','-hide_banner','-loglevel','error','-nostats','-progress','pipe:1','-threads','1'];
        if (fastCut) {
          args.push('-ss',String(start),'-i',input,'-t',String(clipDuration),'-map','0:v:0?','-map','0:a:0?','-c','copy','-avoid_negative_ts','make_zero','-movflags','+faststart');
        } else {
          args.push('-ss',String(start),'-i',input,'-t',String(clipDuration));
          if (format==='mp3') {
            args.push('-vn','-c:a','libmp3lame','-b:a',quality==='high'?'192k':quality==='small'?'64k':'128k');
          } else {
            if (resolution!=='original') args.push('-vf','scale=-2:'+resolution);
            if (format==='mp4') args.push('-c:v','libx264','-preset','ultrafast','-crf',quality==='high'?'20':quality==='small'?'30':'25','-c:a','aac','-b:a',quality==='high'?'192k':'128k','-pix_fmt','yuv420p','-movflags','+faststart');
            else args.push('-c:v','libvpx-vp9','-deadline','realtime','-crf',quality==='high'?'28':quality==='small'?'40':'34','-b:v','0','-c:a','libopus','-b:a','96k');
          }
        }
        args.push(outPath);
        const child=spawn('ffmpeg',args,{stdio:['ignore','pipe','pipe']});
        let buffer='',stderr='';
        child.stdout.on('data',d=>{
          buffer+=d.toString(); const lines=buffer.split(/\r?\n/); buffer=lines.pop()||'';
          for(const line of lines){const m=line.match(/^out_time_ms=(\d+)/);if(m)convertJobs[jobId].progress=Math.min(99,Math.max(2,Math.round(Number(m[1])/1000000/clipDuration*100)));}
        });
        child.stderr.on('data',d=>{stderr=(stderr+d.toString()).slice(-4000);});
        const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
        if(code!==0) throw new Error(stderr||'FFmpeg បម្លែងមិនបានជោគជ័យ');
        if(!fs.existsSync(outPath)||fs.statSync(outPath).size<500) throw new Error('ឯកសារលទ្ធផលមិនត្រឹមត្រូវ');
        convertJobs[jobId]={status:'done',progress:100,step:fastCut?'កាត់រហ័សរួចរាល់! (មិន Encode ឡើងវិញ)':'បម្លែងរួចរាល់!',downloadUrl:'/api/download/'+outName,error:''};
      } catch(err){convertJobs[jobId]={status:'error',progress:0,step:'បម្លែងបរាជ័យ',error:err.message,downloadUrl:''};}
      finally {if(input&&fs.existsSync(input)){try{fs.unlinkSync(input);}catch(e){}}}
    })();
  } catch(err) {
    if(input&&fs.existsSync(input)){try{fs.unlinkSync(input);}catch(e){}}
    res.status(400).json({success:false,error:err.message});
  }
});
app.get('/api/convert-status/:id',(req,res)=>{
  const job=convertJobs[req.params.id];
  if(!job)return res.status(404).json({status:'error',error:'រកមិនឃើញការងារបម្លែង'});
  res.json(job);
});

app.post('/api/merge', async (req, res) => {
  const tempDir = path.join(workRoot, 'merge_' + Date.now());
  try {
    const files = Array.isArray(req.body.files) ? req.body.files : [];
    if (files.length < 1 || files.length > 100) return res.status(400).json({ success:false, error:'បញ្ជីកង់វីដេអូមិនត្រឹមត្រូវទេ។' });
    const safeFiles = files.map(name => path.basename(String(name || '')));
    if (safeFiles.some(name => !/^khmer_dub_[a-zA-Z0-9_-]+\.mp4$/.test(name) || !fs.existsSync(path.join(workRoot,name)))) {
      return res.status(400).json({ success:false, error:'រកមិនឃើញឯកសារលទ្ធផលមួយចំនួនទេ។' });
    }
    fs.mkdirSync(tempDir, { recursive:true });
    const listPath = path.join(tempDir,'concat.txt');
    const listText = safeFiles.map(name => "file '" + path.join(workRoot,name).replace(/'/g,"'\\''") + "'").join('\n');
    fs.writeFileSync(listPath,listText,'utf8');
    const outName = 'khmer_dub_series_' + Date.now() + '.mp4';
    const outPath = path.join(workRoot,outName);
    await execFileAsync('ffmpeg', ['-y','-threads','1','-f','concat','-safe','0','-i',listPath,'-c','copy','-movflags','+faststart',outPath], { timeout:7200000 });
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1000) throw new Error('ការភ្ជាប់វីដេអូមិនបានជោគជ័យទេ។');
    res.json({ success:true, downloadUrl:'/api/download/' + outName, totalChunks:safeFiles.length });
  } catch (err) {
    res.status(500).json({ success:false, error:err.message || 'មានបញ្ហាក្នុងការភ្ជាប់វីដេអូ' });
  } finally {
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir,{recursive:true,force:true});
  }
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
          signal: AbortSignal.timeout(120000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            // Let current Gemini Flash models use their default generation settings.
          // Older custom temperature values can trigger HTTP 400 on newer model families.
          })
        });
        const data = await res.json();
        if (!res.ok) {
          lastError = `Key #${kIdx + 1}: ` + (data?.error?.message || `HTTP ${res.status}`);
          // Try another model only when this model is not available. Invalid requests
          // should not be repeated against every model; rate limits move to the next key.
          if (res.status === 401 || res.status === 403) break;
          if (res.status === 429) {
            const message = String(data?.error?.message || '').toLowerCase();
            const details = JSON.stringify(data?.error?.details || []).toLowerCase();
            // Gemini may exhaust the free-tier quota for one model only.
            // Try the next compatible model on this same key before moving to another key.
            const modelQuota = /generate_content_free_tier_requests|per_model|model.*quota|quota.*model/.test(message + ' ' + details);
            if (modelQuota) continue;
            // For a general rate limit, skip this key and try the next configured key.
            break;
          }
          // A 400 can be model-specific (for example, an unsupported generation
          // setting); try the next compatible model before giving up on this key.
          if (res.status === 400 || res.status === 404) continue;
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

// Parse model JSON safely and retry once with a text-only repair request.
function extractJsonObject(text) {
  let source = String(text || '').replace(/\uFEFF/g, '').trim();
  source = source.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const first = source.indexOf('{'), last = source.lastIndexOf('}');
  if (first < 0 || last <= first) throw new Error('AI មិនបានផ្ញើ JSON Object ត្រឹមត្រូវទេ។');
  let candidate = source.slice(first, last + 1);
  try { return JSON.parse(candidate); } catch (err) {
    candidate = candidate.replace(/,\s*([}\\]])/g, '$1');
    try { return JSON.parse(candidate); } catch (repairError) {
      throw new Error('AI JSON ខូចទម្រង់៖ ' + err.message);
    }
  }
}
async function parseAIJsonWithRepair(rawText, apiKeys, model) {
  try { return extractJsonObject(rawText); } catch (originalError) {
    const repairPrompt = 'ជួសជុល JSON ខាងក្រោមឱ្យក្លាយជា JSON Object ត្រឹមត្រូវ។ រក្សាទិន្នន័យទាំងអស់ដដែល។ ឆ្លើយតែ JSON សុទ្ធ គ្មាន Markdown ឬការពន្យល់។\n\n' + String(rawText || '').slice(0, 28000);
    const repairedText = await callGeminiWithFallback([{ text: repairPrompt }], apiKeys, model);
    try { return extractJsonObject(repairedText); } catch (repairError) { throw new Error('AI JSON ខូចទម្រង់ ហើយជួសជុលមិនបាន៖ ' + repairError.message); }
  }
}
// កាត់ឃ្លាខ្មែរឱ្យខ្លីៗត្រឹម ~34 តួអក្សរក្នុង 1 ឃ្លា ដើម្បីដាក់ពុម្ពអក្សរធំ (44px) មិនឱ្យលៀនចេញក្រៅអេក្រង់
function splitShortCues(cues) {
  const result = [];
  for (const c of cues) {
    const cleanText = String(c.khmer || '').replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;

    if (cleanText.length <= 34) {
      result.push({ ...c, khmer: cleanText });
      continue;
    }

    const mid = Math.floor(cleanText.length / 2);
    let splitIdx = cleanText.indexOf(' ', mid);
    if (splitIdx === -1 || splitIdx > cleanText.length - 5) {
      splitIdx = cleanText.lastIndexOf(' ', mid);
    }

    if (splitIdx > 6) {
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

// បង្រួមប្រអប់ព្រិលដែលមានទីតាំងប្រហាក់ប្រហែលគ្នាចូលគ្នា ដើម្បីកាត់បន្ថយ FFmpeg split/overlay កុំឱ្យអស់ RAM
function groupBlurBoxes(boxes) {
  const groups = [];
  for (const b of boxes) {
    // Only combine detections that refer to the same text line/position.
    // Keep vertically stacked subtitle lines as separate blur rectangles.
    const found = groups.find(g =>
      Math.abs(g.px - b.px) <= 10 &&
      Math.abs(g.py - b.py) <= 8 &&
      Math.abs(g.pw - b.pw) <= 18 &&
      Math.abs(g.ph - b.ph) <= 10
    );
    if (found) {
      found.intervals.push({ st: b.st, en: b.en });
    } else {
      groups.push({
        px: b.px, py: b.py, pw: b.pw, ph: b.ph,
        intervals: [{ st: b.st, en: b.en }]
      });
    }
  }
  // Do not truncate detections: each independent text row needs its own mask.
  return groups;
}

async function synthesizeKhmerTTS(text, voiceType, outPath, speed = '1.0', elevenVoiceId = '') {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;
  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const ratePct = Math.round((parseFloat(speed || 1.0) - 1.0) * 100);
  const elevenKey = process.env.ELEVENLABS_API_KEY || '';
  if (elevenKey && elevenVoiceId) {
    try {
      const response = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(elevenVoiceId) + '?output_format=mp3_44100_128', { method:'POST', headers:{ 'xi-api-key':elevenKey, 'Content-Type':'application/json' }, body:JSON.stringify({ text:cleanText, model_id:'eleven_v4', language_code:'km', voice_settings:{ stability:0.48, similarity_boost:0.78, style:0.25, speed:Math.max(0.7,Math.min(1.2,parseFloat(speed || 1) || 1)), use_speaker_boost:true } }), signal:AbortSignal.timeout(90000) });
      if (response.ok) { const audio = Buffer.from(await response.arrayBuffer()); if (audio.length > 200) { fs.writeFileSync(outPath,audio); return true; } }
      else console.warn('ElevenLabs TTS failed; using Edge TTS fallback:',response.status,(await response.text().catch(()=>'' )).slice(0,300));
    } catch(e) { console.warn('ElevenLabs unavailable; using Edge TTS fallback:',e.message); }
  }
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

// Human voice dubbing: record the user's real microphone voice and place it on the selected video.
app.post('/api/human-voice-dub', upload.fields([{ name: 'video', maxCount: 1 }, { name: 'voice', maxCount: 1 }]), async (req, res) => {
  const videoFile = req.files && req.files.video && req.files.video[0];
  const voiceFile = req.files && req.files.voice && req.files.voice[0];
  try {
    if (!videoFile || !voiceFile) return res.status(400).json({ success:false, error:'សូមជ្រើសរើសវីដេអូ និងថតសំឡេងមីក្រូហ្វូនជាមុនសិន។' });
    const startAt = Math.max(0, Math.min(7200, Number(req.body.startAt) || 0));
    const mixOriginal = req.body.mixOriginal === 'true';
    const outputName = 'nice_dubber_human_' + Date.now() + '.mp4';
    const outputPath = path.join(workRoot, outputName);
    const delay = Math.round(startAt * 1000);
    const filter = mixOriginal
      ? '[1:a]volume=1.0,adelay=' + delay + '|' + delay + '[human];[0:a][human]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]'
      : '[1:a]adelay=' + delay + '|' + delay + '[aout]';
    const args = ['-y','-threads','1','-i',videoFile.path,'-i',voiceFile.path,'-filter_complex',filter,'-map','0:v:0','-map','[aout]','-c:v','copy','-c:a','aac','-b:a','192k','-movflags','+faststart',outputPath];
    await execFileAsync('ffmpeg', args, { timeout:7200000, maxBuffer:10*1024*1024 });
    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) throw new Error('មិនអាចបង្កើតវីដេអូសំឡេងមនុស្សបានទេ។');
    res.json({ success:true, downloadUrl:'/api/download/' + outputName, fileName:outputName });
  } catch (err) {
    res.status(500).json({ success:false, error:err.message || 'ការបញ្ចូលសំឡេងមនុស្សបរាជ័យ។' });
  } finally {
    for (const file of [videoFile, voiceFile]) if (file && file.path && fs.existsSync(file.path)) { try { fs.unlinkSync(file.path); } catch(e) {} }
  }
});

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
      manualBlurX: Math.max(0, Math.min(0.90, parseFloat(req.body.manualBlurX || '0.06'))),
      manualBlurY: Math.max(0, Math.min(0.90, parseFloat(req.body.manualBlurY || '0.72'))),
      manualBlurW: Math.max(0.15, Math.min(1, parseFloat(req.body.manualBlurW || '0.88'))),
      manualBlurH: Math.max(0.03, Math.min(0.30, parseFloat(req.body.manualBlurH || '0.09'))),
      manualBlurEnabled: req.body.manualBlurEnabled === 'true',
      burnSub: req.body.burnSub !== 'false',
      voiceMode: req.body.voiceMode || 'dual',
      speedFactor: req.body.speedFactor || '1.0',
      apiKeys: parsedKeys,
      model: sanitizeModel(req.body.model),
      voiceIds: (() => { try { const x = JSON.parse(req.body.voiceIds || '{}'); return x && typeof x === 'object' ? x : {}; } catch(e) { return {}; } })()
    };
    saveJob(jobId, {
      status: 'processing',
      progress: 8,
      step: 'កំពុងរៀបចំវីដេអូ...',
      srt: '',
      downloadUrl: '',
      detectedTitle: config.customTitle,
      error: ''
    });
    res.json({ success: true, jobId });
    processJob(jobId, req.file.path, config);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.get('/api/status/:id', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  const job = loadJob(req.params.id);
  if (!job) {
    return res.json({
      status: 'error',
      error: 'រកមិនឃើញស្ថានភាពការងារនេះទេ។ Server អាចបាន Restart ឬឯកសារការងារត្រូវបានលុប។ សូមចាប់ផ្តើមម្តងទៀត។'
    });
  }
  res.json(job);
});

async function processJob(jobId, inputPath, config) {
  const workDir = path.join(workRoot, jobId);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    saveJob(jobId, { ...loadJob(jobId), progress: 15, step: 'កំពុងវាស់រយៈពេលវីដេអូ និងបំបែកសំឡេង...' });

    const { stdout: durOut } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', inputPath
    ]);
    const totalDuration = Math.max(1, parseFloat(durOut.trim()) || 10);
    if (totalDuration > MAX_VIDEO_DURATION_SEC) {
      const maxMinutes = Math.floor(MAX_VIDEO_DURATION_SEC / 60);
      throw new Error(`វីដេអូវែងពេក! កំណត់អតិបរមា ${maxMinutes} នាទី។ សូមកាត់វីដេអូឱ្យខ្លីជាងនេះ។`);
    }

    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath], { timeout: 1800000 });

    // កាត់វីដេអូស្កេនជាកង់ៗ (១ កង់ ១៨០ វិនាទី = ៣ នាទី) ដើម្បីកុំឱ្យ Base64 ផ្ទុកពេញ RAM 512MB
    // Process OCR/translation in shorter units to reduce peak memory and retry cost.
    // Keep 2 fps and the existing 480x854 scan quality to avoid missing moving text.
    const CHUNK_SEC = 180; // 3-minute AI scan segments reduce repeated API setup overhead.
    const totalChunks = Math.ceil(totalDuration / CHUNK_SEC);
    let detectedTitle = config.customTitle;
    let rawCues = [];

    for (let cIdx = 0; cIdx < totalChunks; cIdx++) {
      const offsetSec = cIdx * CHUNK_SEC;
      const pct = 18 + Math.round((cIdx / totalChunks) * 35);
      saveJob(jobId, {
        ...loadJob(jobId),
        progress: pct,
        step: `AI កំពុងចាប់អក្សរ និងបកប្រែភាគទី ${cIdx + 1}/${totalChunks}...`
      });

      const chunkScanPath = path.join(workDir, `scan_${cIdx}.mp4`);
      await execFileAsync('ffmpeg', [
        '-y', '-threads', '1', '-ss', String(offsetSec), '-t', String(CHUNK_SEC),
        '-i', inputPath,
        '-vf', 'scale=480:854:force_original_aspect_ratio=increase,crop=480:854',
        '-r', '2', '-fps_mode', 'cfr', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '36',
        '-threads', '1', '-ac', '1', '-ar', '16000', '-b:a', '24k', chunkScanPath
      ], { timeout: 600000 });

      if (!fs.existsSync(chunkScanPath) || fs.statSync(chunkScanPath).size < 1000) continue;

      const videoBase64 = fs.readFileSync(chunkScanPath).toString('base64');
      try { fs.unlinkSync(chunkScanPath); } catch (e) {}

      const prompt = `អ្នកគឺជាប្រព័ន្ធ AI ចាប់ទីតាំងតួអក្សរ (OCR Bounding Box) និងបកប្រែវីដេអូ 9:16 ទៅជាភាសាខ្មែរ។
សូមស្កេនគ្រប់ពេលវេលា និងគ្រប់ទីតាំងក្នុងផ្ទាំងវីដេអូ។ ចាប់អក្សរចិន/អង់គ្លេសទាំងអស់ រួមទាំងអក្សររត់ (scrolling subtitles/danmaku) ដែលផ្លាស់ទីឆ្លងកាត់មុខ តួអង្គ ឬកណ្ដាលរូបភាព មិនថានៅលើ កណ្ដាល ឬក្រោមទេ។ កុំសន្មតថាអក្សរមានតែនៅខាងក្រោម។ ត្រូវតាមដានទីតាំងអក្សរនៅពេលវាផ្លាស់ទី៖ បង្កើត cue ថ្មីរាល់ពេលទីតាំង ឬពេលបង្ហាញផ្លាស់ប្តូរ ហើយប្រអប់ត្រូវព័ទ្ធជុំវិញអក្សរដែលកំពុងរត់នៅទីតាំងពិតប្រាកដ ដើម្បីឱ្យព្រិលបិទអក្សរលើមុខផងដែរ។ ចាប់ចំណងជើង អក្សរតូចជ្រុង និង watermark ផង។ អក្សរមួយជួរត្រូវមាន box មួយ; អក្សរពីរជួរត្រូវមាន box ពីរដាច់ដោយឡែក។

សូមផ្តល់ទិន្នន័យជា JSON Object សុទ្ធតាមទម្រង់ខាងក្រោម៖
{
  "title": "ចំណងជើងរឿងខ្លីទាក់ទាញជាភាសាខ្មែរ",
  "cues": [
    {
      "start": 0.0,
      "end": 2.4,
      "gender": "F",
      "age": "adult",
      "style": "normal",
      "speak": true,
      "khmer": "ឃ្លាខ្មែរខ្លីៗ",
      "box": [0.10, 0.65, 0.80, 0.09]
    }
  ]
}

ច្បាប់តឹងរ៉ឹង៖
1. "box": គឺជា [x, y, w, h] ជាភាគរយពី 0.0 ដល់ 1.0 នៃផ្ទាំង 9:16។ វាស់ប្រអប់តាមទីតាំងអក្សរដែលឃើញក្នុងស៊ុមនីមួយៗ មិនតាមទីតាំង subtitle ធម្មតាទេ។ សម្រាប់អក្សររត់ឆ្លងកាត់មុខ ត្រូវកំណត់ x,y,w,h ជុំវិញអក្សរនៅទីតាំងដែលវាបង្ហាញនៅពេលនោះ ហើយបង្កើត cue ដាច់ដោយឡែកពេលវាផ្លាស់ទីទៅទីតាំងថ្មី។ x=គែមឆ្វេង, y=គែមលើ, w=ទទឹង, h=កម្ពស់។
1.1. ចាប់អក្សរតាមចំនួនជួរពិតប្រាកដ៖ បើអក្សរមាន ១ ជួរ ត្រូវបង្កើត cue ១ និង box ១; បើមាន ២ ជួរដាច់ពីគ្នា ត្រូវបង្កើត cue ២ ដោយ box ដាច់ដោយឡែកសម្រាប់ជួរនីមួយៗ។ កុំរួម box ពីរជាន់ជាប្រអប់ធំតែមួយ។ កុំបង្កើត box ពេញទទឹងអេក្រង់ លុះត្រាតែអក្សរពិតជាពេញទទឹង។
2. "start" និង "end": គិតជាវិនាទីចាប់ពី 0.0 នៃកំណាត់វីដេអូនេះ ត្រូវចំពេលដែលអក្សរចិន/អង់គ្លេសនោះលោតចេញ និងបាត់ទៅវិញ។
3. "speak": ដាក់ true បើជាពាក្យសន្ទនាដែលត្រូវបញ្ចូលសំឡេងខ្មែរ និងដាក់ false បើជាអក្សរណែនាំតួអង្គ ចំណងជើងរឿង ឬលេខកូដរឿង។
4. "khmer": បកប្រែជាភាសាខ្មែរធម្មជាតិ ខ្លីៗ (អតិបរមា ៣៤ តួអក្សរក្នុង ១ ឃ្លា)។
5. "age": ជ្រើស child, young, adult ឬ elderly តាមអាយុសំឡេងតួអង្គ; បើមិនច្បាស់ ប្រើ adult។
6. "style": ជ្រើស comedy ឬ normal តាមស្ទីលសន្ទនា។
7. កំណត់ gender ជា M ឬ F សម្រាប់តួដែលនិយាយ ហើយរក្សាសំឡេងតួអង្គដដែលឱ្យស្ថិតស្ថេរតាមឈុត។
8. ឆ្លើយតបតែ JSON សុទ្ធប៉ុណ្ណោះ ហាមដាក់អក្សរពន្យល់ផ្សេង។`;

      const rawText = await callGeminiWithFallback(
        [{ text: prompt }, { inlineData: { mimeType: 'video/mp4', data: videoBase64 } }],
        config.apiKeys,
        config.model
      );

      const parsedData = await parseAIJsonWithRepair(rawText, config.apiKeys, config.model);
      if (!detectedTitle && config.autoTitle && parsedData.title) {
        detectedTitle = String(parsedData.title).trim();
        saveJob(jobId, { ...loadJob(jobId), detectedTitle });
      }
      if (Array.isArray(parsedData.cues)) {
        for (const item of parsedData.cues) {
          if (!item || typeof item !== 'object') continue;
          rawCues.push({ ...item, start: (Number(item.start) || 0) + offsetSec, end: (Number(item.end) || (Number(item.start) + 1.5)) + offsetSec });
        }
      } else {
        throw new Error('AI JSON មិនមាន cues ជាបញ្ជីទេ។');
      }
    }

    if (rawCues.length === 0) throw new Error('រកមិនឃើញតួអក្សរ ឬសំឡេងនៅក្នុងវីដេអូទេ!');

    const cues = splitShortCues(rawCues);

    saveJob(jobId, {
      ...loadJob(jobId),
      progress: 55,
      step: `ចាប់បាន ${cues.length} ទីតាំងអក្សរ! កំពុងបង្កើតសំឡេងខ្មែរ...`
    });

    // បង្កើត TTS បីឃ្លាក្នុងពេលតែមួយ ដើម្បីកាត់បន្ថយពេលរង់ចាំ។
    // រក្សា index និង startMs ដើម ដូច្នេះសំឡេងនៅតាមពេលវេលាត្រឹមត្រូវ។
    const ttsResults = new Array(cues.length).fill(null);
    const ttsQueue = cues.map((cue, index) => ({ cue, index })).filter(item => item.cue.speak !== false);
    let ttsCursor = 0;
    let ttsFinished = 0;
    const ttsWorker = async () => {
      while (true) {
        const itemIndex = ttsCursor++;
        if (itemIndex >= ttsQueue.length) return;
        const { cue: c, index: i } = ttsQueue[itemIndex];
        const gender = String(c.gender || '').toUpperCase();
        const age = String(c.age || '').toLowerCase();
        const style = String(c.style || '').toLowerCase();
        const slot = style.includes('comedy') || style.includes('funny') ? 'comedy' : age.includes('child') || age.includes('kid') ? 'child' : age.includes('elder') || age.includes('old') ? 'elderly' : gender === 'M' ? 'male' : 'female';
        const selectedVoiceId = config.voiceIds[slot] || config.voiceIds[gender === 'M' ? 'male' : 'female'] || '';
        const clipPath = path.join(workDir, `tts_${i}.mp3`);
        try {
          const ok = await synthesizeKhmerTTS(c.khmer, gender === 'M' ? 'male' : 'female', clipPath, config.speedFactor, selectedVoiceId);
          if (ok) ttsResults[i] = { path: clipPath, startMs: Math.round(Number(c.start || 0) * 1000) };
        } catch (ttsError) {
          console.warn('TTS cue failed:', i, ttsError.message);
        }
        ttsFinished++;
        if (ttsFinished % 4 === 0 || ttsFinished === ttsQueue.length) {
          saveJob(jobId, {
            ...loadJob(jobId),
            progress: 55 + Math.round((ttsFinished / Math.max(1, ttsQueue.length)) * 20),
            step: 'កំពុងបង្កើតសំឡេងខ្មែរ ' + ttsFinished + '/' + ttsQueue.length + '...'
          });
        }
      }
    };
    await Promise.all([ttsWorker(), ttsWorker(), ttsWorker()]);
    const ttsClips = ttsResults.filter(Boolean);

    saveJob(jobId, { ...loadJob(jobId), progress: 78, step: 'កំពុងផ្គុំសំឡេងខ្មែរ...' });
    const finalAudioPath = ttsClips.length > 0
      ? await mergeAudioClipsLowRam(workDir, ttsClips, audioPath)
      : audioPath;

    saveJob(jobId, { ...loadJob(jobId), progress: 88, step: 'កំពុងបិទព្រិលជិតឈឹង និងដាក់អក្សរខ្មែរធំច្បាស់ពីលើ...' });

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
Style: TopTitle,Khmer OS Muol Light,32,&H0000F2FF,&H000000FF,&H00000000,&H99000000,1,0,0,0,100,100,0,0,1,3,1,8,24,24,35,1
Style: KhmerBox,Khmer OS Content,44,&H00FFFFFF,&H000000FF,&H00000000,&HCC000000,1,0,0,0,100,100,0,0,1,3.5,1.5,5,24,24,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

    if (detectedTitle) {
      const safeTitle = detectedTitle.replace(/[\r\n{}]/g, ' ');
      assScript += `Dialogue: 1,0:00:00.00,2:00:00.00,TopTitle,,0,0,0,,{\\fnNoto Sans Khmer}${safeTitle}\n`;
    }

    const blurBoxes = [];
    for (const c of cues) {
      const st = Math.max(0, Number(c.start) || 0);
      const en = Math.max(st + 0.5, Number(c.end) || st + 1.5);
      const box = Array.isArray(c.box) && c.box.length === 4 ? c.box : [0.06, config.blurPos - 0.02, 0.88, 0.11];

      const fallbackBox = [
        config.manualBlurX,
        config.manualBlurY,
        config.manualBlurW,
        config.manualBlurH
      ];
      const values = box.map(Number);
      const validBox = values.length === 4 &&
        values.every(Number.isFinite) &&
        values[0] >= 0 && values[0] <= 1 &&
        values[1] >= 0 && values[1] <= 1 &&
        values[2] > 0 && values[2] <= 1 &&
        values[3] > 0 && values[3] <= 1 &&
        values[0] + values[2] <= 1.05 &&
        values[1] + values[3] <= 1.05;
      const [rawX, rawY, rawW, rawH] = validBox ? values : fallbackBox;

      // Expand horizontally to cover the full original subtitle line, including
      // OCR under-detection at the first/last Chinese characters.
      // Add a wider safety margin because low-resolution OCR can clip the
      // first/last Chinese glyphs and subtitle strokes. Keep each row separate.
      const horizontalPad = Math.max(0.09, rawW * 0.18);
      // Subtitle OCR boxes can sit slightly below the visible glyphs. Extend
      // the mask farther upward than downward to cover the top strokes without
      // creating an unnecessarily tall blur strip.
      const padUp = Math.max(0.075, rawH * 0.45);
      const padDown = Math.max(0.018, rawH * 0.12);
      const bx = Math.max(0, Math.min(0.98, rawX - horizontalPad));
      const by = Math.max(0, Math.min(0.98, rawY - padUp));
      const bw = Math.max(0.04, Math.min(1 - bx, rawW + horizontalPad * 2));
      const bh = Math.max(0.035, Math.min(1 - by, rawH + padUp + padDown));

      // Keep crop coordinates and dimensions even for yuv420p compatibility.
      const px = Math.max(0, Math.min(718, Math.floor((bx * 720) / 2) * 2));
      const py = Math.max(0, Math.min(1278, Math.floor((by * 1280) / 2) * 2));
      const pw = Math.max(32, Math.min(720 - px, Math.floor((bw * 720) / 2) * 2));
      const ph = Math.max(32, Math.min(1280 - py, Math.floor((bh * 1280) / 2) * 2));

      if (config.autoBlur) blurBoxes.push({ st, en, px, py, pw, ph });

      if (config.burnSub && c.khmer) {
        const cleanLine = c.khmer.replace(/[\r\n{}]/g, ' ').trim();
        const centerX = Math.round((bx + bw / 2) * 720);
        const centerY = Math.round((by + bh / 2) * 1280);
        const stAss = formatSecToAssTime(st);
        const enAss = formatSecToAssTime(en);
        assScript += `Dialogue: 2,${stAss},${enAss},KhmerBox,,0,0,0,,{\\fnNoto Sans Khmer\\an5\\pos(${centerX},${centerY})}${cleanLine}\n`;
      }
    }

    // Add the user's moved/resized manual mask alongside the automatic OCR masks.
    if (config.manualBlurEnabled) {
      const mw = Math.max(0.02, Math.min(1, config.manualBlurW));
      const mh = Math.max(0.02, Math.min(1, config.manualBlurH));
      const mx = Math.max(0, Math.min(1 - mw, config.manualBlurX));
      const my = Math.max(0, Math.min(1 - mh, config.manualBlurY));
      const px = Math.max(0, Math.min(718, Math.floor((mx * 720) / 2) * 2));
      const py = Math.max(0, Math.min(1278, Math.floor((my * 1280) / 2) * 2));
      const pw = Math.max(32, Math.min(720 - px, Math.floor((mw * 720) / 2) * 2));
      const ph = Math.max(32, Math.min(1280 - py, Math.floor((mh * 1280) / 2) * 2));
      blurBoxes.push({ st: 0, en: totalDuration, px, py, pw, ph });
    }

    fs.writeFileSync(assFilePath, '\uFEFF' + assScript, 'utf8');

    const outFileName = `khmer_dub_${Date.now()}.mp4`;
    const outFullPath = path.join(workRoot, outFileName);

    let filterComplex = `[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280`;

    if (blurBoxes.length > 0) {
      const groupedOverlays = groupBlurBoxes(blurBoxes);
      let currentLabel = 'v0';
      filterComplex += `[${currentLabel}];`;

      groupedOverlays.forEach((g, idx) => {
        const nextLabel = `v${idx + 1}`;
        const enableExpr = g.intervals
          .map(iv => `between(t,${iv.st.toFixed(2)},${iv.en.toFixed(2)})`)
          .join('+');
        // Small OCR boxes need a smaller blur radius; large fixed radii can
        // exceed FFmpeg's chroma-plane limit and abort the entire MP4 render.
        const blurRadius = Math.max(2, Math.min(18, Math.floor(Math.min(g.pw, g.ph) / 3)));
        filterComplex += `[${currentLabel}]split[base${idx}][crop${idx}];` +
          `[crop${idx}]crop=${g.pw}:${g.ph}:${g.px}:${g.py},boxblur=${blurRadius}:2[blur${idx}];` +
          `[base${idx}][blur${idx}]overlay=${g.px}:${g.py}:enable='${enableExpr}'[${nextLabel}];`;
        currentLabel = nextLabel;
      });

      const escapedAss = assFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      filterComplex += `[${currentLabel}]ass='${escapedAss}'[vout]`;
    } else {
      const escapedAss = assFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      filterComplex += `,ass='${escapedAss}'[vout]`;
    }

    const renderArgs = [
      '-y', '-threads', '0', '-filter_threads', '0', '-filter_complex_threads', '0',
      '-i', inputPath, '-i', finalAudioPath,
      '-filter_complex', filterComplex,
      '-map', '[vout]', '-map', '1:a',
      '-c:v', 'libx264', '-threads', '0', '-preset', 'ultrafast',
      '-crf', '27', '-bufsize', '1M', '-maxrate', '1400k',
      '-c:a', 'aac', '-b:a', '128k', '-shortest',
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats',
      outFullPath
    ];
    await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', renderArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '', buffer = '', settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          ff.kill('SIGTERM');
          finish(new Error('ការបង្កើត MP4 ចំណាយពេលលើស ២ ម៉ោង។ សូមពិនិត្យ Render Logs។'));
        }
      }, 7200000);
      const finish = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve();
      };
      ff.stdout.on('data', chunk => {
        buffer += chunk.toString();
        const lines = buffer.split(/\\r?\\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          const m = line.match(/^out_time_ms=(\\d+)/);
          if (m) {
            const pct = Math.min(99, 88 + Math.floor(Math.min(1, Number(m[1]) / 1000000 / totalDuration) * 11));
            const prev = loadJob(jobId) || {};
            if (pct > (prev.progress || 88)) saveJob(jobId, { ...prev, progress: pct, step: 'កំពុងបង្កើត MP4 ចុងក្រោយ... ' + pct + '%' });
          }
        }
      });
      ff.stderr.on('data', chunk => { if (stderr.length < 12000) stderr += chunk.toString().slice(0, 12000 - stderr.length); });
      ff.on('error', finish);
      ff.on('close', code => code === 0 ? finish() : finish(new Error('FFmpeg បង្កើត MP4 មិនបានសម្រេច (code ' + code + ')។ ' + stderr.slice(-2000))));
    });
    if (!fs.existsSync(outFullPath) || fs.statSync(outFullPath).size < 1000) {
      throw new Error('FFmpeg មិនបានបង្កើត MP4 ពេញលេញទេ។ សូមពិនិត្យទំហំផ្ទុក និង Render Logs។');
    }
    saveJob(jobId, {
      ...loadJob(jobId),
      progress: 100,
      status: 'done',
      step: `រួចរាល់ 100% (ចាប់បាន ${cues.length} ទីតាំងអក្សរ)!`,
      outputFile: outFileName,
      outputBytes: fs.statSync(outFullPath).size,
      downloadUrl: `/api/download/${outFileName}`
    });
  } catch (err) {
    saveJob(jobId, {
      ...loadJob(jobId),
      status: 'error',
      error: err.message
    });
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ success: false, error: `ឯកសារធំពេក! កំណត់អតិបរមា ${MAX_VIDEO_MB}MB។` });
  }
  console.error('Request error:', err && err.message ? err.message : err);
  return res.status(500).json({ success: false, error: 'មានបញ្ហាក្នុង Server សូមសាកល្បងម្តងទៀត។' });
});

app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, '0.0.0.0', () => console.log(`Nice Dubber Pro running on port ${PORT}`));
    
    
  
