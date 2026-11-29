// Hybrid still: the template's first frame with the main character already transformed
// (pet head + fur paws on the human body, or a friend's head for people), outfit/props/scene kept.
// This still — not the raw pet photos — is what the video model copies, so it never has a
// "whole cat" to paste. The user approves it before paying for video.
import fs from 'node:fs';
import path from 'node:path';
import { fal, MOCK, uploadFile, download, visionJSON, falError } from './fal.js';
import { nearestAspect, FFMPEG, run } from './media.js';
import { personaUrl } from './persona.js';

export const HYBRID_MODEL = 'fal-ai/nano-banana-pro/edit';
export const HYBRID_PRICE = 0.15; // per still
// Besides frame 1, two more approved stills from later in the clip (fraction of its length). The video model gets
// all three, so the new face is pinned at the start, middle and end instead of drifting back to the original.
export const KEYFRAMES = [0.5, 0.9];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Strip removed face_coverings (e.g. "wearing glasses") from subject_check.description so Nano Banana doesn't re-add them. */
function cleanSubjectDesc(persona) {
  const sc = persona?.subject_check || {};
  let desc = String(sc.description || '').trim();
  if (!desc || !persona?.clean_path) return desc;
  const covers = (sc.face_coverings || []).map((c) => String(c).trim()).filter(Boolean);
  for (const c of covers) {
    const esc = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    desc = desc
      .replace(new RegExp(`\\bwearing\\s+(?:a\\s+|an\\s+|his\\s+|her\\s+|their\\s+)?${esc}\\s+and\\s+`, 'ig'), 'wearing ')
      .replace(new RegExp(`\\b(?:with|wearing)\\s+(?:a\\s+|an\\s+|his\\s+|her\\s+|their\\s+)?${esc}\\b`, 'ig'), '')
      .replace(new RegExp(`\\b${esc}\\b`, 'ig'), '');
  }
  return desc.replace(/\s*,\s*,+/g, ',').replace(/\s+and\s*(?:,|$)/gi, '').replace(/\s{2,}/g, ' ').replace(/^[\s,]+|[\s,]+$/g, '').trim();
}

/** Find the SAM 3 character box (normalized 0-1) for this hybrid, if available. */
function targetCharacterBox(t, h) {
  const cs = t?.characters || [];
  if (!cs.length) return null;
  const idx = h.character != null ? h.character : t.main_character;
  const c = idx != null ? cs.find((x) => x.index === idx) || cs[idx] : null;
  return c?.box ? { box: c.box, multi: cs.length > 1 } : null;
}

/** Draw a bright red box around normalized `box` on `framePath` so the edit model has unambiguous spatial grounding. */
async function drawGuideBox(framePath, box, W, H, outPath) {
  const x = Math.max(0, Math.round(box.x * W));
  const y = Math.max(0, Math.round(box.y * H));
  const w = Math.max(4, Math.min(W - x, Math.round(box.w * W)));
  const h = Math.max(4, Math.min(H - y, Math.round(box.h * H)));
  const thick = Math.max(4, Math.round(Math.min(W, H) * 0.008));
  await run(FFMPEG, ['-y', '-i', framePath, '-vf', `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=red@0.95:t=${thick}`, '-frames:v', '1', '-q:v', '2', outPath]);
  return outPath;
}

/** Crop a padded region around normalized `box` for isolated fallback editing when full-frame targeting picks the wrong person. */
async function cropPaddedRegion(framePath, box, W, H, outPath) {
  const padX = box.w * 0.35, padY = box.h * 0.35;
  const x0 = clamp(box.x - padX, 0, 1), y0 = clamp(box.y - padY, 0, 1);
  const x1 = clamp(box.x + box.w + padX, 0, 1), y1 = clamp(box.y + box.h + padY, 0, 1);
  const x = even(x0 * W), y = even(y0 * H);
  const w = even(Math.min(W - x, Math.max(64, (x1 - x0) * W)));
  const h = even(Math.min(H - y, Math.max(64, (y1 - y0) * H)));
  await run(FFMPEG, ['-y', '-i', framePath, '-vf', `crop=${w}:${h}:${x}:${y}`, '-frames:v', '1', '-q:v', '2', outPath]);
  return { x, y, w, h, path: outPath };
}

/** Feather-composite an edited crop back onto the full original frame so pixels outside the crop are untouched. */
async function compositeCrop(framePath, editedCropPath, crop, W, H, outPath) {
  const feather = Math.max(6, Math.round(Math.min(crop.w, crop.h) * 0.08));
  const iw = Math.max(2, crop.w - 2 * feather), ih = Math.max(2, crop.h - 2 * feather);
  const filter = [
    `[1:v]scale=${crop.w}:${crop.h}:flags=lanczos,format=yuva420p[c]`,
    `color=c=black:s=${crop.w}x${crop.h}:d=1,drawbox=x=${feather}:y=${feather}:w=${iw}:h=${ih}:color=white:t=fill,gblur=sigma=${(feather / 2).toFixed(1)},format=gray[m]`,
    `[c][m]alphamerge[ca]`,
    `[0:v][ca]overlay=x=${crop.x}:y=${crop.y}:format=auto[v]`,
  ].join(';');
  await run(FFMPEG, ['-y', '-i', framePath, '-i', editedCropPath, '-filter_complex', filter, '-map', '[v]', '-frames:v', '1', outPath]);
  return outPath;
}

/** Verify a generated still actually swapped the intended character without touching bystanders or creating cutout artifacts. */
async function verifyStill({ guideOrOrigUrl, refUrl, editedUrl, who, hasGuide }) {
  try {
    const { json } = await visionJSON({
      prompt: `Image 1 is the ORIGINAL video frame${hasGuide ? ' with a bright RED BOX marking the ONLY target character' : ''}.
Image 2 is the REFERENCE person/animal whose face/head should be placed onto the target.
Image 3 is the EDITED result.
Target character: ${who}.
Check Image 3 strictly against Images 1 and 2:
1. "target_swapped": true if ${hasGuide ? 'the character inside the red box' : 'the target character'} clearly has the NEW face/head from Image 2 (false if they still look like the original person in Image 1).
2. "wrong_person_swapped": true if ANY other person/animal ${hasGuide ? 'outside the red box' : 'besides the target'} had their face/head altered.
3. "artifacts": true if there is an obvious pasted-on cutout seam, wildly wrong head size, distorted face, or a red box accidentally drawn in Image 3.
Return JSON: {"target_swapped": bool, "wrong_person_swapped": bool, "artifacts": bool, "reason": "<one short sentence>"}`,
      imageUrls: [guideOrOrigUrl, refUrl, editedUrl],
    });
    const ok = !!json.target_swapped && !json.wrong_person_swapped && !json.artifacts;
    return { ok, target_swapped: !!json.target_swapped, wrong_person_swapped: !!json.wrong_person_swapped, artifacts: !!json.artifacts, reason: json.reason || null };
  } catch (e) {
    return { ok: true, error: falError(e) };
  }
}

/** Check whether the selected character from Frame 1 is clearly visible in later keyframes, and locate their box (0-1). */
async function locateInKeyframes({ frame1GuideUrl, keyframeUrls, who, hasGuide }) {
  try {
    const { json } = await visionJSON({
      prompt: `Image 1 is the first frame of a video${hasGuide ? ' with a bright RED BOX marking the target character' : ''} (${who}).
Images 2 to ${keyframeUrls.length + 1} are later frames from the SAME video, in order.
For EACH of Images 2 to ${keyframeUrls.length + 1}, determine if that EXACT SAME person/animal from Image 1 is present with their head/face visible (not absent, not completely turned away or hidden behind someone).
If visible, give a tight bounding box around their visible body/head as [ymin, xmin, ymax, xmax] normalized 0-1000.
Return JSON: {"frames": [{"visible": bool, "box": [ymin, xmin, ymax, xmax] or null, "reason": "<short>"}, ...]}`,
      imageUrls: [frame1GuideUrl, ...keyframeUrls],
    });
    const list = Array.isArray(json.frames) ? json.frames : [];
    return keyframeUrls.map((_, i) => {
      const f = list[i];
      if (!f || typeof f.visible !== 'boolean') return { visible: true, box: null };
      let box = null;
      if (f.visible && Array.isArray(f.box) && f.box.length === 4 && f.box.every(Number.isFinite)) {
        const [y0, x0, y1, x1] = f.box.map((v) => clamp(v / 1000, 0, 1));
        if (x1 > x0 + 0.02 && y1 > y0 + 0.02) box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      }
      return { visible: f.visible, box, reason: f.reason || null };
    });
  } catch (e) {
    return keyframeUrls.map(() => ({ visible: true, box: null, error: falError(e) }));
  }
}

export function animalWord(persona) {
  const sc = persona?.subject_check || {};
  if (!sc.kind || sc.kind === 'human') return null;
  return sc.description?.match(/\b(cat|kitten|dog|puppy|rabbit|bunny|hamster|parrot|bird|fox|horse|pig|goat|monkey)\b/i)?.[1]?.toLowerCase() || sc.kind;
}

const ANIMALS = /\b(cat|kitten|dog|puppy|rabbit|bunny|hamster|parrot|bird|fox|horse|pig|goat|monkey|tabby)\b/i;
/** The character being replaced is an animal (e.g. remix: "the tabby cat on his lap"). */
export function targetAnimal(brief) {
  const m = brief?.main_subject?.match(ANIMALS)?.[1]?.toLowerCase();
  return m === 'tabby' ? 'cat' : m || null;
}

function hybridPrompt({ persona, brief, direction, notes, hasGuide = false, cropped = false }) {
  const desc = cleanSubjectDesc(persona);
  const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
  const targetRef = hasGuide ? `${who} (marked inside the bright RED BOX in image 2)` : who;
  const keep = !cropped && (brief?.keep || []).length ? ` Keep exactly as they are: ${brief.keep.join(', ')}.` : '';
  const animal = animalWord(persona);
  const intro = hasGuide
    ? `Image 1 is a frame from a video. Image 2 is the SAME frame with a bright RED BOX marking the ONLY character to edit. The remaining images show one ${animal || 'person'}${desc ? ` (${desc})` : ''}.`
    : `Image 1 is a ${cropped ? 'cropped ' : ''}frame from a video. The other images show one ${animal || 'person'}${desc ? ` (${desc})` : ''}.`;
  const noBox = hasGuide ? ' Do NOT draw any red box or outline in the output image.' : '';
  const refRule = 'Match the reference portraits closely; do NOT add glasses, hats, or accessories that are not present in the reference portraits.';
  const tail = [
    hasGuide
      ? 'Edit ONLY the character inside the red box in image 2. Every person, animal, object and pixel outside the red box must stay pixel-identical to image 1.'
      : 'Everything else in image 1 stays pixel-identical: background, lighting, camera angle, framing, every other person and animal.',
    `${refRule}${noBox}`,
    'Photorealistic, natural lighting matching image 1, seamless blend, it must look like a real photo, not a mask, costume, sticker or cut-out.',
    direction && !cropped ? `Also: ${direction}` : '', notes ? `Also: ${notes}` : '',
  ].filter(Boolean);
  const tAnimal = targetAnimal(brief);
  if (!animal && tAnimal) {
    // A person's head on an animal's body ("cat with my face").
    return [
      intro,
      `Edit image 1: give ${targetRef} this person's head and face (same face, skin tone, hair and facial hair, clearly recognizable), scaled down to fit the ${tAnimal}'s body naturally, like a ${tAnimal} with a human head.`,
      `Keep the ${tAnimal}'s body, fur, paws, tail, pose, size and position exactly as in image 1; the head faces the same direction as the ${tAnimal}'s head did.`,
      `Do not change any other character, including anyone holding or touching the ${tAnimal}.${keep}`,
      ...tail,
    ].join(' ');
  }
  if (!animal) {
    return [
      intro,
      `Edit image 1: replace the head and face of ${targetRef} with this person's head and face (same face, skin tone, hair or baldness, and facial hair — if the reference person is bald, keep them completely bald and do NOT add hair), keeping ${who}'s head angle, expression and position.`,
      `Keep ${who}'s body, pose, clothing, hands and everything they hold or wear, including headwear, wigs or glasses (place them on the new head).${keep}`,
      ...tail,
    ].join(' ');
  }
  return [
    intro + ` Use the reference images ONLY for the ${animal}'s head, face, fur colors and markings.`,
    `Edit image 1: turn ${targetRef} into a human–${animal} hybrid. Replace ONLY their head with this ${animal}'s head (same fur pattern, eye color, ears, nose, whiskers), at the same position, size, angle and direction as the original head, sitting naturally on the human neck.`,
    `Turn their visible hands and forearms into furry ${animal} paws and arms with matching fur, in exactly the same hand pose, still holding whatever the hands hold.`,
    `Keep their human body, posture, clothing and everything they wear or hold, including headwear, wigs or glasses (place them on the ${animal} head).${keep}`,
    `Do NOT add a whole ${animal}, a ${animal} body, ${animal} chest or extra legs anywhere.`,
    ...tail,
  ].join(' ');
}

function keyframePrompt({ persona, brief, direction, notes, hasGuide = false }) {
  const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
  const animal = animalWord(persona);
  const tAnimal = !animal && targetAnimal(brief);
  const look = animal ? `${animal} head, fur and furry ${animal} paws` : tAnimal ? 'human head and face' : 'new head, face and hair';
  const keep = (brief?.keep || []).length ? ` Keep exactly as they are: ${brief.keep.join(', ')}.` : '';
  const editedImg = hasGuide ? 'image 3' : 'image 2';
  const intro = hasGuide
    ? `Image 1 is a later frame from a video. Image 2 is the SAME later frame with a bright RED BOX marking the ONLY character to edit (${who}). Image 3 is the FIRST frame of the same video after editing: that character was given the ${look}. The remaining images show the reference ${animal || 'person'}.`
    : `Image 1 is a later frame from a video. Image 2 is the FIRST frame of the same video after editing: ${who} was given the ${look}. The other images show the reference ${animal || 'person'}.`;
  return [
    intro,
    `Edit image 1${hasGuide ? ' (do NOT draw any red box in the output)' : ''}: give ${hasGuide ? 'ONLY the character inside the red box in image 2' : who} the exact same ${look} as in ${editedImg} (identical face${animal ? ', fur colors and markings' : ', skin tone, hair and facial hair'}), following their head angle, expression and position in image 1.`,
    `Do not add anyone.${keep}`,
    hasGuide
      ? 'Every person, animal, object and pixel outside the red box in image 2 stays pixel-identical to image 1.'
      : 'Everything else in image 1 stays pixel-identical: background, lighting, camera angle, framing, every other person and animal.',
    'Photorealistic, natural lighting matching image 1, seamless blend, it must look like a real photo, not a mask, costume, sticker or cut-out.',
    direction ? `Also: ${direction}` : '', notes ? `Also: ${notes}` : '',
  ].filter(Boolean).join(' ');
}

/** Pick the best frontal face photo: prefer the real uploaded photo whenever it has no obstructing coverings. */
export function bestFacePath(p) {
  const sc = p?.subject_check || {};
  const canUseOriginal = p?.clean_skipped
    || ((sc.kind === 'human' || !sc.kind) && sc.face_visible !== false && !(sc.face_coverings || []).length && (sc.count == null || sc.count <= 1) && sc.quality !== 'poor');
  if (canUseOriginal && p?.original_path) return { key: 'original', relPath: p.original_path };
  return p?.clean_path ? { key: 'clean', relPath: p.clean_path } : { key: 'original', relPath: p.original_path };
}

async function personaRefs(db, p, dataDir) {
  const abs = (f) => path.join(dataDir, f);
  const primary = bestFacePath(p);
  const refs = [await personaUrl(db, p, primary.key, abs(primary.relPath))];
  for (const a of (p.angles || []).filter((x) => x.key !== 'three_quarter_right').slice(0, 2)) refs.push(await personaUrl(db, p, a.key, abs(a.path)));
  return refs;
}

async function editStill(prompt, imageUrls, w, h, out) {
  const res = await fal.subscribe(HYBRID_MODEL, {
    input: { prompt, image_urls: imageUrls, num_images: 1, output_format: 'png', resolution: '1K', aspect_ratio: nearestAspect(w, h) },
  });
  const url = res.data?.images?.[0]?.url;
  if (!url) throw new Error('The image model returned nothing (possibly blocked by its safety filter).');
  await download(url, out);
  return url;
}

// Middle + end stills, made from frame 1's approved look. Invisible or failed ones are skipped so bad stills never poison video renders.
async function buildKeyframes(db, id, dataDir, refs, frame1Url, frame1GuideUrl, targetInfo) {
  const h = db.get('hybrids', id);
  const t = db.get('templates', h.template_id);
  const p = db.get('personas', h.persona_id);
  const dir = path.join(dataDir, 'hybrids', id);
  const brief = h.brief || t.brief;
  const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
  const stills = KEYFRAMES.map((f) => ({ at_s: Math.round(Math.max(0, Math.min(t.duration_s - 0.2, t.duration_s * f)) * 100) / 100, status: 'making' }));
  const save = (extra = {}) => db.update('hybrids', id, { stills: stills.map((x) => ({ ...x })), ...extra, updated_at: new Date().toISOString() });
  save();

  // Extract raw frames first so we can check visibility + locate target boxes in one cheap vision call.
  const rawFrames = [];
  for (const [i, k] of stills.entries()) {
    const frame = path.join(dir, `frame${i + 2}.jpg`);
    try {
      await run(FFMPEG, ['-y', '-ss', String(k.at_s), '-i', t.files.clip, '-frames:v', '1', '-q:v', '2', frame]);
      rawFrames.push(frame);
    } catch (e) {
      rawFrames.push(null);
      Object.assign(k, { status: 'failed', error: falError(e) });
    }
  }

  let loc = stills.map(() => ({ visible: true, box: null }));
  const uploadedFrames = [];
  if (!MOCK && process.env.FAL_KEY) {
    for (const f of rawFrames) uploadedFrames.push(f ? await uploadFile(f) : null);
    const validIdx = uploadedFrames.map((u, i) => (u ? i : -1)).filter((i) => i >= 0);
    if (validIdx.length && frame1GuideUrl) {
      const found = await locateInKeyframes({
        frame1GuideUrl,
        keyframeUrls: validIdx.map((i) => uploadedFrames[i]),
        who,
        hasGuide: !!targetInfo?.box,
      });
      validIdx.forEach((origI, j) => { loc[origI] = found[j]; });
    }
  }

  let calls = 0;
  let lastPrompt = null;
  await Promise.all(stills.map(async (k, i) => {
    const frame = rawFrames[i];
    if (!frame || k.status === 'failed') return;
    const out = path.join(dir, `still${i + 2}.png`);
    if (MOCK || !process.env.FAL_KEY) {
      await new Promise((r) => setTimeout(r, 400));
      fs.copyFileSync(frame, out);
      Object.assign(k, { status: 'done', frame_path: path.relative(dataDir, frame), image_path: path.relative(dataDir, out) });
      save();
      return;
    }
    if (!loc[i].visible) {
      Object.assign(k, { status: 'skipped', frame_path: path.relative(dataDir, frame), error: loc[i].reason || 'Target character not visible in this frame' });
      save();
      return;
    }
    try {
      const kBox = loc[i].box;
      const useGuide = !!(kBox && (targetInfo?.multi || h.character != null));
      let guideUrl = null;
      if (useGuide) {
        const gPath = path.join(dir, `guide${i + 2}.jpg`);
        await drawGuideBox(frame, kBox, t.width, t.height, gPath);
        guideUrl = await uploadFile(gPath);
      }
      const prompt = keyframePrompt({ persona: p, brief, direction: h.direction, notes: h.notes, hasGuide: useGuide });
      lastPrompt = prompt;
      const imgs = useGuide ? [uploadedFrames[i], guideUrl, frame1Url, ...refs] : [uploadedFrames[i], frame1Url, ...refs];
      calls++;
      const stillUrl = await editStill(prompt, imgs, t.width, t.height, out);
      const check = await verifyStill({ guideOrOrigUrl: guideUrl || uploadedFrames[i], refUrl: refs[0], editedUrl: stillUrl, who, hasGuide: useGuide });
      if (!check.ok) {
        Object.assign(k, { status: 'failed', frame_path: path.relative(dataDir, frame), image_path: path.relative(dataDir, out), check, error: check.reason || 'Still check failed' });
      } else {
        k.fal_url = { url: stillUrl, at: Date.now() };
        Object.assign(k, { status: 'done', frame_path: path.relative(dataDir, frame), image_path: path.relative(dataDir, out), check });
      }
    } catch (e) { console.error('[hybrid still]', e); Object.assign(k, { status: 'failed', error: falError(e) }); }
    save(lastPrompt ? { keyframe_prompt: lastPrompt } : {});
  }));
  return { calls, okCount: stills.filter((k) => k.status === 'done').length };
}

export async function buildHybrid(db, id, dataDir) {
  const h = db.get('hybrids', id);
  const t = db.get('templates', h.template_id);
  const p = db.get('personas', h.persona_id);
  const dir = path.join(dataDir, 'hybrids', id);
  fs.mkdirSync(dir, { recursive: true });
  const set = (patch) => db.update('hybrids', id, { ...patch, updated_at: new Date().toISOString() });
  const started = Date.now();
  set({ status: 'generating', error: null });
  try {
    const brief = h.brief || t.brief;
    const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
    const targetInfo = targetCharacterBox(t, h);
    const useGuide = !!(targetInfo?.box && (targetInfo.multi || h.character != null));
    const prompt = hybridPrompt({ persona: p, brief, direction: h.direction, notes: h.notes, hasGuide: useGuide });
    set({ prompt });
    const out = path.join(dir, 'hybrid.png');
    let refs = [], frame1Url = null, frame1GuideUrl = null, stillCheck = null, calls = 0;
    if (MOCK || !process.env.FAL_KEY) {
      if (!MOCK) throw new Error('FAL_KEY is not set.');
      await new Promise((r) => setTimeout(r, 800));
      fs.copyFileSync(t.files.frame, out);
      stillCheck = { ok: true, skipped: 'mock' };
    } else {
      refs = await personaRefs(db, p, dataDir);
      const origFrameUrl = await uploadFile(t.files.frame);
      if (useGuide) {
        const gPath = path.join(dir, 'guide1.jpg');
        await drawGuideBox(t.files.frame, targetInfo.box, t.width, t.height, gPath);
        frame1GuideUrl = await uploadFile(gPath);
      }
      const imgs = useGuide ? [origFrameUrl, frame1GuideUrl, ...refs] : [origFrameUrl, ...refs];
      calls++;
      frame1Url = await editStill(prompt, imgs, t.width, t.height, out);
      stillCheck = await verifyStill({ guideOrOrigUrl: frame1GuideUrl || origFrameUrl, refUrl: refs[0], editedUrl: frame1Url, who, hasGuide: useGuide });

      // If Attempt 1 failed (e.g. swapped the wrong person in a crowd) and we have a SAM box, retry on an isolated padded crop and feather-composite back.
      if (!stillCheck.ok && targetInfo?.box) {
        console.log(`[hybrid ${id}] Frame 1 check failed (${stillCheck.reason}); retrying with isolated SAM crop`);
        const crop = await cropPaddedRegion(t.files.frame, targetInfo.box, t.width, t.height, path.join(dir, 'crop1.jpg'));
        const cropUrl = await uploadFile(crop.path);
        const cropPrompt = hybridPrompt({ persona: p, brief, direction: null, notes: h.notes, hasGuide: false, cropped: true });
        const editedCrop = path.join(dir, 'crop1_edit.png');
        calls++;
        await editStill(cropPrompt, [cropUrl, ...refs], crop.w, crop.h, editedCrop);
        await compositeCrop(t.files.frame, editedCrop, crop, t.width, t.height, out);
        frame1Url = await uploadFile(out);
        const retryCheck = await verifyStill({ guideOrOrigUrl: frame1GuideUrl || origFrameUrl, refUrl: refs[0], editedUrl: frame1Url, who, hasGuide: useGuide });
        stillCheck = { ...retryCheck, retried_crop: true, first_attempt_reason: stillCheck.reason || null };
      }
      set({ fal_url: { url: frame1Url, at: Date.now() }, still_check: stillCheck });
    }
    // Frame 1 shows right away. Only animal/hybrid swaps need keyframes 2 & 3; human swaps go straight to the video model with the real photo.
    set({ image_path: path.relative(dataDir, out), still_check: stillCheck });
    const needsKeyframes = !!animalWord(p) || !!targetAnimal(brief);
    if (needsKeyframes) {
      const kf = await buildKeyframes(db, id, dataDir, refs, frame1Url, frame1GuideUrl || (frame1Url ? await uploadFile(t.files.frame) : null), targetInfo);
      calls += kf.calls;
    } else {
      set({ stills: [] });
    }
    set({ status: 'done', cost_usd: MOCK ? 0 : Math.round(HYBRID_PRICE * calls * 100) / 100, took_s: Math.round((Date.now() - started) / 1000) });
  } catch (e) {
    console.error('[hybrid]', e);
    set({ status: 'failed', error: falError(e) });
  }
}

/** fal URLs for every approved still of a hybrid: frame 1 first, then the later ones that worked. */
export async function stillUrls(db, h, dataDir) {
  const urls = [await hybridUrl(db, h, dataDir)];
  const stills = (h.stills || []).map((k) => ({ ...k }));
  let changed = false;
  for (const k of stills) {
    if (k.status !== 'done' || !k.image_path) continue;
    if (!k.fal_url || Date.now() - k.fal_url.at > 20 * 3600 * 1000) { k.fal_url = { url: await uploadFile(path.join(dataDir, k.image_path)), at: Date.now() }; changed = true; }
    urls.push(k.fal_url.url);
  }
  if (changed) db.update('hybrids', h.id, { stills });
  return urls;
}

/** fal URL for an approved hybrid (re-upload if the cached one is old). */
export async function hybridUrl(db, h, dataDir) {
  if (h.fal_url && Date.now() - h.fal_url.at < 20 * 3600 * 1000) return h.fal_url.url;
  const url = await uploadFile(path.join(dataDir, h.image_path));
  db.update('hybrids', h.id, { fal_url: { url, at: Date.now() } });
  return url;
}
