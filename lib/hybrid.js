// Hybrid still: the template's first frame with the main character already transformed
// (pet head + fur paws on the human body, or a friend's head for people), outfit/props/scene kept.
// This still — not the raw pet photos — is what the video model copies, so it never has a
// "whole cat" to paste. The user approves it before paying for video.
import fs from 'node:fs';
import path from 'node:path';
import { fal, MOCK, uploadFile, download, falError } from './fal.js';
import { nearestAspect, FFMPEG, run } from './media.js';
import { personaUrl } from './persona.js';

export const HYBRID_MODEL = 'fal-ai/nano-banana-pro/edit';
export const HYBRID_PRICE = 0.15; // per still
// Besides frame 1, two more approved stills from later in the clip (fraction of its length). The video model gets
// all three, so the new face is pinned at the start, middle and end instead of drifting back to the original.
export const KEYFRAMES = [0.5, 0.9];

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

function hybridPrompt({ persona, brief, direction, notes }) {
  const sc = persona.subject_check || {};
  const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
  const keep = (brief?.keep || []).length ? ` Keep exactly as they are: ${brief.keep.join(', ')}.` : '';
  const animal = animalWord(persona);
  const tail = [
    'Everything else in image 1 stays pixel-identical: background, lighting, camera angle, framing, every other person and animal.',
    'Photorealistic, natural lighting matching image 1, seamless blend, it must look like a real photo, not a mask, costume, sticker or cut-out.',
    direction ? `Also: ${direction}` : '', notes ? `Also: ${notes}` : '',
  ];
  const tAnimal = targetAnimal(brief);
  if (!animal && tAnimal) {
    // A person's head on an animal's body ("cat with my face").
    return [
      `Image 1 is a frame from a video. The other images show one person (${sc.description || 'the reference person'}).`,
      `Edit image 1: give ${who} this person's head and face (same face, skin tone, hair and facial hair, clearly recognizable), scaled down to fit the ${tAnimal}'s body naturally, like a ${tAnimal} with a human head.`,
      `Keep the ${tAnimal}'s body, fur, paws, tail, pose, size and position exactly as in image 1; the head faces the same direction as the ${tAnimal}'s head did.`,
      `Do not change any other character, including anyone holding or touching the ${tAnimal}.${keep}`,
      ...tail,
    ].join(' ');
  }
  if (!animal) {
    return [
      `Image 1 is a frame from a video. The other images show one person (${sc.description || 'the reference person'}).`,
      `Edit image 1: replace the head and face of ${who} with this person's head and face (same face, skin tone, hair and facial hair), keeping ${who}'s head angle, expression and position.`,
      `Keep ${who}'s body, pose, clothing, hands and everything they hold or wear, including headwear, wigs or glasses (place them on the new head).${keep}`,
      ...tail,
    ].join(' ');
  }
  return [
    `Image 1 is a frame from a video. The other images show one ${animal} (${sc.description || animal}) from different angles; use them ONLY as the reference for the ${animal}'s head, face, fur colors and markings.`,
    `Edit image 1: turn ${who} into a human–${animal} hybrid. Replace ONLY their head with this ${animal}'s head (same fur pattern, eye color, ears, nose, whiskers), at the same position, size, angle and direction as the original head, sitting naturally on the human neck.`,
    `Turn their visible hands and forearms into furry ${animal} paws and arms with matching fur, in exactly the same hand pose, still holding whatever the hands hold.`,
    `Keep their human body, posture, clothing and everything they wear or hold, including headwear, wigs or glasses (place them on the ${animal} head).${keep}`,
    `Do NOT add a whole ${animal}, a ${animal} body, ${animal} chest or extra legs anywhere.`,
    ...tail,
  ].join(' ');
}

function keyframePrompt({ persona, brief, direction, notes }) {
  const who = brief?.main_subject ? `the ${brief.main_subject.replace(/^the /i, '')}` : 'the main character';
  const animal = animalWord(persona);
  const tAnimal = !animal && targetAnimal(brief);
  const look = animal ? `the ${animal} head, fur and furry ${animal} paws` : tAnimal ? 'the human head and face' : 'the new head, face and hair';
  const keep = (brief?.keep || []).length ? ` Keep exactly as they are: ${brief.keep.join(', ')}.` : '';
  return [
    `Image 1 is a later frame from a video. Image 2 is the FIRST frame of the same video after editing: ${who} was given ${look}. The other images show the reference ${animal || 'person'}.`,
    `Edit image 1 the same way: give ${who} exactly the same ${look} as in image 2 (identical face${animal ? ', fur colors and markings' : ', skin tone, hair and facial hair'}), following ${who}'s head angle, expression and position in image 1.`,
    `If ${who} is turned away or partly hidden in image 1, apply it to whatever part of them is visible. Do not add anyone.${keep}`,
    'Everything else in image 1 stays pixel-identical: background, lighting, camera angle, framing, every other person and animal.',
    'Photorealistic, natural lighting matching image 1, seamless blend, it must look like a real photo, not a mask, costume, sticker or cut-out.',
    direction ? `Also: ${direction}` : '', notes ? `Also: ${notes}` : '',
  ].join(' ');
}

async function personaRefs(db, p, dataDir) {
  const abs = (f) => path.join(dataDir, f);
  const refs = [await personaUrl(db, p, p.clean_path ? 'clean' : 'original', abs(p.clean_path || p.original_path))];
  for (const a of (p.angles || []).filter((x) => x.key !== 'three_quarter_right').slice(0, 2)) refs.push(await personaUrl(db, p, a.key, abs(a.path)));
  return refs;
}

async function editStill(prompt, imageUrls, t, out) {
  const res = await fal.subscribe(HYBRID_MODEL, {
    input: { prompt, image_urls: imageUrls, num_images: 1, output_format: 'png', resolution: '1K', aspect_ratio: nearestAspect(t.width, t.height) },
  });
  const url = res.data?.images?.[0]?.url;
  if (!url) throw new Error('The image model returned nothing (possibly blocked by its safety filter).');
  await download(url, out);
  return url;
}

// Middle + end stills, made from frame 1's approved look. A failed one is skipped; the render uses what worked.
async function buildKeyframes(db, id, dataDir, refs, frame1Url) {
  const h = db.get('hybrids', id);
  const t = db.get('templates', h.template_id);
  const p = db.get('personas', h.persona_id);
  const dir = path.join(dataDir, 'hybrids', id);
  const prompt = keyframePrompt({ persona: p, brief: h.brief || t.brief, direction: h.direction, notes: h.notes });
  const stills = KEYFRAMES.map((f) => ({ at_s: Math.round(Math.max(0, Math.min(t.duration_s - 0.2, t.duration_s * f)) * 100) / 100, status: 'making' }));
  const save = () => db.update('hybrids', id, { stills: stills.map((x) => ({ ...x })), keyframe_prompt: prompt, updated_at: new Date().toISOString() });
  save();
  await Promise.all(stills.map(async (k, i) => {
    try {
      const frame = path.join(dir, `frame${i + 2}.jpg`);
      await run(FFMPEG, ['-y', '-ss', String(k.at_s), '-i', t.files.clip, '-frames:v', '1', '-q:v', '2', frame]);
      const out = path.join(dir, `still${i + 2}.png`);
      if (MOCK || !process.env.FAL_KEY) { await new Promise((r) => setTimeout(r, 800)); fs.copyFileSync(frame, out); }
      else k.fal_url = { url: await editStill(prompt, [await uploadFile(frame), frame1Url, ...refs], t, out), at: Date.now() };
      Object.assign(k, { status: 'done', frame_path: path.relative(dataDir, frame), image_path: path.relative(dataDir, out) });
    } catch (e) { console.error('[hybrid still]', e); Object.assign(k, { status: 'failed', error: falError(e) }); }
    save();
  }));
  return stills.filter((k) => k.status === 'done').length;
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
    const prompt = hybridPrompt({ persona: p, brief: h.brief || t.brief, direction: h.direction, notes: h.notes });
    set({ prompt });
    const out = path.join(dir, 'hybrid.png');
    let refs = [], frame1Url = null;
    if (MOCK || !process.env.FAL_KEY) {
      if (!MOCK) throw new Error('FAL_KEY is not set.');
      await new Promise((r) => setTimeout(r, 1200));
      fs.copyFileSync(t.files.frame, out);
    } else {
      refs = await personaRefs(db, p, dataDir);
      frame1Url = await editStill(prompt, [await uploadFile(t.files.frame), ...refs], t, out);
      set({ fal_url: { url: frame1Url, at: Date.now() } });
    }
    // Frame 1 shows right away; the hybrid is ready to render once the later stills are in.
    set({ image_path: path.relative(dataDir, out) });
    const extra = await buildKeyframes(db, id, dataDir, refs, frame1Url);
    set({ status: 'done', cost_usd: MOCK ? 0 : HYBRID_PRICE * (1 + extra), took_s: Math.round((Date.now() - started) / 1000) });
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
