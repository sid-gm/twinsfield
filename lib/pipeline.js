// Render pipeline (one pass, video-to-video): template clip + persona → hybrid meme.
//
// The model sees the WHOLE source video plus identity references and re-renders it with the main
// character turned into a hybrid: the persona's head (and, for animals, furry arms + paws) on the
// character's body, clothes, props and motion. Same mechanism as Higgsfield Genjutsu "replace"
// and the Seedance-based "Cat Human" template.
//
// The reference is the approved HYBRID STILL (frame 1 already transformed), never the raw pet photos:
// given a whole cat as reference, edit models paste the whole cat.
//   kling     fal-ai/kling-video/o3/pro/video-to-video/edit   hybrid → @Image1
//   seedance  bytedance/seedance-2.5/reference-to-video        hybrid → [Image1], face close-up → [Image2], clip → [Video1]
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fal, MOCK, uploadFile, download, falError } from './fal.js';
import { ensureAudio, ensureEditableClip } from './media.js';
import { personaUrl } from './persona.js';
import { stillUrls, bestFacePath, animalWord, targetAnimal } from './hybrid.js';
import { findRegion, compositeRegion } from './protect.js';
import { checkSwap } from './swapcheck.js';

export { MOCK };
export const API_VERSION = 7;
// 'render:done' / 'render:failed' (render id) — the room layer refunds failed renders.
export const events = new EventEmitter(); // the page warns if the running server is older than this

const SEEDANCE_RES = process.env.SEEDANCE_RESOLUTION === '720p' ? '720p' : '480p';
export const ENGINES = {
  kling: { id: 'fal-ai/kling-video/o3/pro/video-to-video/edit', name: 'Kling O3' },
  seedance: { id: 'bytedance/seedance-2.5/reference-to-video', name: 'Seedance 2.5' },
};
// fal list prices (Nov 2026). Seedance with a video reference bills (input + output seconds).
const PRICE = { kling: 0.168, seedance: { '480p': 0.1323, '720p': 0.2838 } };

export function estimateCost(t, engine) {
  const s = t.duration_s;
  const usd = engine === 'seedance' ? PRICE.seedance[SEEDANCE_RES] * s * 2 : PRICE.kling * s;
  return Math.round(usd * 100) / 100;
}

export function settings() {
  return { mock: MOCK, has_key: !!process.env.FAL_KEY, seedance_resolution: SEEDANCE_RES, engines: ENGINES, api_version: API_VERSION };
}

async function templateUrl(db, t, key, file) {
  const c = t.fal_urls?.[key];
  if (c && Date.now() - c.at < 20 * 3600 * 1000) return c.url;
  const url = await uploadFile(file);
  db.update('templates', t.id, { fal_urls: { ...(db.get('templates', t.id).fal_urls || {}), [key]: { url, at: Date.now() } } });
  return url;
}

// ---------- prompt ----------

/**
 * @param hyb    how the model names the hybrid still: '@Image1' (Kling) or '[Image1]' (Seedance)
 * @param face   optional name of a face close-up reference (Seedance '[Image2]')
 * @param video  how the model names the source clip: '@Video1'
 * @param element optional character element holding the new person/pet (Kling '@Element1')
 */
export function buildPrompt({ persona, brief, direction, hyb, face, video, element }) {
  const hybs = [].concat(hyb || []).filter(Boolean);
  hyb = hybs[0] || null;
  const many = hybs.length > 1;
  const stillsList = many ? `${hybs.slice(0, -1).join(', ')} and ${hybs[hybs.length - 1]}` : hyb;
  const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
  const animal = animalWord(persona);
  const tAnimal = !animal && targetAnimal(brief);
  const look = animal
    ? `a human–${animal} hybrid: ${animal} head and face, fur-covered arms and paws for hands, human body and clothes`
    : tAnimal ? `a ${tAnimal} with a human head and face, ${tAnimal} body, fur and paws unchanged`
    : 'the same person with a different head and face';
  const keep = (brief?.keep || []).length ? ` Keep unchanged: ${brief.keep.join(', ')}.` : '';
  const ref = element || face;
  const swap = animal
    ? `Replace ${who} in ${video} with a human–${animal} hybrid made from ${ref || hyb}: ${ref ? `${ref}'s` : `the ${animal}'s`} head, face and fur on ${who}'s human body, with furry ${animal} paws for hands.`
    : tAnimal ? `Replace the head of ${who} in ${video} with the human head and face of ${ref || hyb}, keeping the ${tAnimal}'s body.`
    : `Replace ${who} in ${video} with ${ref || 'the person in ' + hyb}: give ${who} ${ref ? `${ref}'s` : 'that'} exact head, face, hair or baldness, facial hair, and skin tone, clearly recognizable in every frame.`;
  const stillLines = hyb ? [
    many ? `${stillsList} are frames from the start, middle and end of ${video} with ${who} already transformed into ${look}; they are the target look at those moments.`
      : `${hyb} is the first frame of ${video} with ${who} already transformed into ${look}.`,
    `Apply exactly that transformation to ${who} in every frame from start to end, never drifting back to the original face: match ${many ? 'their' : `${hyb}'s`} head, face${animal ? ', fur, paws' : ', hair or baldness'}, clothing and accessories precisely${face ? `, with facial detail from ${face}` : ''}.`,
  ] : [
    `Apply ${ref}'s exact likeness to ${who} in every frame from start to end, never drifting back to the original face. Keep ${who}'s body, pose, clothing, hands and accessories unchanged.`,
  ];
  return [
    swap,
    ...stillLines,
    `The transformed character performs every motion, gesture, head turn and expression of the original, frame for frame, with the same timing.`,
    `Do not add any extra ${animal || 'person'} or body; only ${who} changes, every other character stays exactly as in ${video}.`,
    `Keep the camera movement, background, lighting and all other people and animals exactly as in ${video}.${keep}`,
    `Photorealistic, natural ${animal ? 'fur' : 'skin'} and lighting, like real footage; no mask, costume or cut-out look.`,
    direction ? direction.trim() : '',
  ].filter(Boolean).join(' ');
}

// ---------- runner ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const planFor = (engine, protect) => [['uploading', 'Uploading'], ['generating', `Generating with ${ENGINES[engine].name}`], ['finishing', 'Adding original audio'],
  ...(protect ? [['protecting', 'Restoring everything outside the target']] : []), ['checking', 'Checking the swap'], ['done', 'Done']];

export function startRender(db, renderId, dataDir) { run(db, renderId, dataDir); }
// After a restart: the fal job kept running, so pick its result up by request id instead of paying again.
export function resumeRender(db, renderId, dataDir) { run(db, renderId, dataDir, { resume: true }); }

const OTHER = { kling: 'seedance', seedance: 'kling' };
// One automatic retry on the other model when the swap check says the first one ignored the new face.
const AUTO_RETRY = process.env.BLOOP_SWAP_RETRY !== 'off';

async function run(db, renderId, dataDir, { resume = false } = {}) {
  const r0 = db.get('renders', renderId);
  const t = db.get('templates', r0.template_id);
  const p = db.get('personas', r0.persona_id);
  const dir = path.join(dataDir, 'renders', r0.id);
  fs.mkdirSync(dir, { recursive: true });
  const abs = (f) => path.join(dataDir, f);
  const started = Date.now();
  const cur = () => db.get('renders', renderId);
  const set = (patch) => db.update('renders', renderId, { ...patch, updated_at: new Date().toISOString() });
  const step = (status, extra = {}) => set({ status, ...extra });
  const onQueueUpdate = (u) => { if (u.status === 'IN_QUEUE') set({ queue_position: u.queue_position ?? null }); else if (u.status === 'IN_PROGRESS' && !cur().started_at) set({ started_at: new Date().toISOString(), queue_position: null }); };
  // Save fal's request id the moment the job is accepted, so it can be found, cancelled or recovered.
  const onEnqueue = (requestId) => set({ fal_request_id: requestId });

  // Generate with one engine → raw video file.
  async function generate(engine, raw, resumeId) {
    if (MOCK || !process.env.FAL_KEY) {
      if (!MOCK) throw new Error('FAL_KEY is not set. Add it to .env (or run with MOCK_FAL=1).');
      step('uploading'); await sleep(500);
      step('generating', { prompt: cur().prompt }); await sleep(2000);
      if (process.env.MOCK_FAIL_ENGINE === engine) throw new Error('Downstream service error (mock)'); // test hook
      fs.copyFileSync(t.files.clip, raw);
      return;
    }
    let res;
    if (resumeId) {
      step('generating', { resumed_at: new Date().toISOString() });
      await fal.queue.subscribeToStatus(ENGINES[engine].id, { requestId: resumeId, mode: 'polling', pollInterval: 5000, onQueueUpdate });
      res = await fal.queue.result(ENGINES[engine].id, { requestId: resumeId });
    } else {
      step('uploading', { fal_request_id: null, started_at: null });
      const h = db.get('hybrids', r0.hybrid_id);
      if (!h || h.status !== 'done') throw new Error('No approved hybrid still for this render.');
      const clip = await ensureEditableClip(t);
      const clipUrl = await templateUrl(db, t, path.basename(clip), clip);
      const brief = h.brief || t.brief;
      const directHuman = !animalWord(p) && !targetAnimal(brief);
      const primary = bestFacePath(p);
      const faceUrl = await personaUrl(db, p, primary.key, abs(primary.relPath));
      const stills = directHuman ? [] : await stillUrls(db, h, dataDir); // animal hybrids need human-shaped stills; humans swap directly from real photo
      if (engine === 'kling') {
        const imgs = stills.slice(0, 3);
        const angles = [];
        for (const a of (p.angles || []).filter((x) => !directHuman || x.key !== 'three_quarter_right').slice(0, directHuman ? 2 : 3)) {
          angles.push(await personaUrl(db, p, a.key, abs(a.path)));
        }
        if (!angles.length) angles.push(faceUrl);
        const prompt = buildPrompt({ persona: p, brief, direction: r0.direction, hyb: imgs.map((_, i) => `@Image${i + 1}`), video: '@Video1', element: '@Element1' });
        step('generating', { prompt, references: imgs.length, direct_human: directHuman });
        const input = { prompt, video_url: clipUrl, elements: [{ frontal_image_url: faceUrl, reference_image_urls: angles }], keep_audio: true };
        if (imgs.length) input.image_urls = imgs;
        res = await fal.subscribe(ENGINES.kling.id, { input, logs: true, onQueueUpdate, onEnqueue });
      } else {
        const imageUrls = directHuman ? [faceUrl] : [...stills, faceUrl];
        const face = `@Image${imageUrls.length}`;
        const prompt = buildPrompt({ persona: p, brief, direction: r0.direction, hyb: stills.map((_, i) => `@Image${i + 1}`), face, video: '@Video1' });
        step('generating', { prompt, references: stills.length, direct_human: directHuman });
        res = await fal.subscribe(ENGINES.seedance.id, {
          input: {
            task: 'editing', // edit the clip itself (not just use it as inspiration)
            prompt, video_urls: [clipUrl], image_urls: imageUrls, resolution: SEEDANCE_RES, aspect_ratio: 'auto',
            duration: t.duration_s >= 4 ? String(Math.min(30, Math.round(t.duration_s))) : 'auto', generate_audio: false,
          },
          logs: true, onQueueUpdate, onEnqueue,
        });
      }
    }
    const url = res.data?.video?.url;
    if (!url) throw new Error('The model returned no video (it may have been blocked by a safety filter).');
    step('finishing', { fal_request_id: res.requestId || resumeId });
    await download(url, raw);
  }

  // Audio back in, remix protection → finished file. Returns protect info.
  async function finish(raw, out, adir) {
    let protectInfo = null;
    if (t.protect) {
      // Remix: keep the previous edit pixel-identical outside the new target's region.
      step('protecting');
      const full = path.join(adir, 'full.mp4');
      await ensureAudio(raw, t.files.clip, full);
      try {
        const own = db.get('hybrids', r0.hybrid_id)?.brief; // swapping someone other than the template's target
        const region = own ? await findRegion(t, own.main_subject) : t.protect_region || await findRegion(t, t.brief?.main_subject || 'the main character');
        if (!own && !t.protect_region) db.update('templates', t.id, { protect_region: region });
        await compositeRegion(t.files.clip, full, region, out);
        protectInfo = { region, full_path: path.relative(dataDir, full) };
      } catch (e) {
        fs.copyFileSync(full, out);
        protectInfo = { error: falError(e), full_path: path.relative(dataDir, full) };
      }
    } else {
      await ensureAudio(raw, t.files.clip, out);
    }
    fs.rmSync(raw, { force: true });
    return protectInfo;
  }

  let spent = 0;
  try {
    const attempts = [...(cur().attempts || [])];
    let engine = cur().engine;
    let resumeId = resume ? cur().fal_request_id : null;
    for (;;) {
      const n = attempts.length + 1;
      const adir = n === 1 ? dir : path.join(dir, `try${n}`);
      fs.mkdirSync(adir, { recursive: true });
      const raw = path.join(adir, 'raw.mp4'), out = path.join(adir, 'output.mp4');
      await generate(engine, raw, resumeId);
      resumeId = null;
      spent += MOCK ? 0 : estimateCost(t, engine);
      const protectInfo = await finish(raw, out, adir);
      if (protectInfo) set({ protect: protectInfo });

      const hy = db.get('hybrids', r0.hybrid_id);
      let check = { ok: true, skipped: 'no still' };
      const b = hy?.brief || t.brief;
      const directHuman = !animalWord(p) && !targetAnimal(b);
      const refImage = directHuman ? abs(bestFacePath(p).relPath) : (hy?.image_path ? abs(hy.image_path) : null);
      if (refImage) {
        step('checking');
        const who = b?.main_subject ? `the ${b.main_subject.replace(/^the /i, '')}` : 'the main character';
        check = await checkSwap({ output: out, originalClip: t.files.clip, hybridImage: refImage, originalFrame: t.files.frame, who, dir: adir, engine });
      }
      if (check.ok) {
        set({ swap_check: check, attempts });
        step('done', { output_path: path.relative(dataDir, out), cost_usd: spent, latency_s: Math.round((Date.now() - started) / 1000) });
        break;
      }
      // Keep the file for inspection, then try the other model once.
      attempts.push({ engine, fal_request_id: cur().fal_request_id || null, swap_check: check, output_path: path.relative(dataDir, out), at: new Date().toISOString() });
      set({ swap_check: check, attempts, cost_usd: spent });
      const next = OTHER[engine];
      if (!AUTO_RETRY || attempts.some((a) => a.engine === next)) {
        throw new Error(`The video models skipped the swap and returned the original person${check.reason ? ` (${check.reason})` : ''}. Refunded to the pool.`);
      }
      console.log(`[render ${renderId}] ${engine} skipped the swap (${check.reason || 'no reason'}); retrying with ${next}`);
      engine = next;
      set({ engine, retried: true });
    }
    db.update('templates', t.id, { renders: (db.get('templates', t.id).renders || 0) + 1, last_used_at: new Date().toISOString() });
    events.emit('render:done', renderId);
  } catch (e) {
    console.error(`[render ${renderId}]`, e);
    step('failed', { error: falError(e), cost_usd: spent || cur().cost_usd || null, latency_s: Math.round((Date.now() - started) / 1000) });
    events.emit('render:failed', renderId);
  }
}
