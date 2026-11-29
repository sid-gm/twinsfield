// Characters: everyone in a template who could be replaced, so the user can pick who gets swapped.
//  1. SAM 3 (fal) segments every person and animal on the first frame → masks + boxes ($0.005 × 2 prompts).
//  2. A vision model names each one ("man in red cap on the left") and says which is the brief's main subject.
// Stored on the template as `characters` (boxes are 0-1 fractions of the frame, top-left origin).
import fs from 'node:fs';
import path from 'node:path';
import { fal, MOCK, uploadFile, download, visionJSON, falError } from './fal.js';

export const SAM_IMAGE_MODEL = 'fal-ai/sam-3/image';
export const SAM_IMAGE_PRICE = 0.005; // per call
const PROMPT_TERMS = ['person', 'animal']; // one call each: SAM 3 image ignores comma-separated prompts
const MIN_SCORE = 0.35;
const MIN_AREA = 0.008; // ignore specks smaller than 0.8% of the frame
const MAX_CHARACTERS = 8;

const iou = (a, b) => {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
};
const r3 = (n) => Math.round(n * 1000) / 1000;

function describePrompt(chars, mainSubject) {
  const list = chars.map((c, i) => `${i + 1}: box x=${Math.round(c.box.x * 100)}%..${Math.round((c.box.x + c.box.w) * 100)}% from the left, y=${Math.round(c.box.y * 100)}%..${Math.round((c.box.y + c.box.h) * 100)}% from the top`).join('\n');
  return `This is the first frame of a short video. A segmentation model found these people/animals (boxes as percentages of the image):
${list}

For EACH numbered box, describe who is in it in 4-10 words without commas, specific enough to tell them apart from the others (clothing, position, what they're doing), e.g. "man in red cap on the left". Use "not a person" if the box holds no person or animal.
${mainSubject ? `The video's main character was described as: "${mainSubject}". Say which number that is (null if none match).` : 'Say which number is the most prominent main character (null if unclear).'}
Return JSON: {"labels": ["<label for 1>", "<label for 2>", ...], "main": <number or null>}`;
}

/** Find replaceable characters on the template's first frame. Returns { characters, main_character, cost_usd }. */
export async function findCharacters(t, dataDir) {
  if (MOCK || !process.env.FAL_KEY) {
    return {
      characters: [
        { index: 0, label: 'mock: person on the left', box: { x: 0.08, y: 0.2, w: 0.35, h: 0.75 }, score: 0.9, mask_path: null },
        { index: 1, label: 'mock: person on the right', box: { x: 0.55, y: 0.25, w: 0.33, h: 0.7 }, score: 0.8, mask_path: null },
      ],
      main_character: 0, cost_usd: 0,
    };
  }
  const frameUrl = await uploadFile(t.files.frame);
  const results = await Promise.all(PROMPT_TERMS.map((prompt) => fal.subscribe(SAM_IMAGE_MODEL, {
    input: { image_url: frameUrl, prompt, return_multiple_masks: true, max_masks: 16, include_scores: true, include_boxes: true, apply_mask: false, output_format: 'png' },
  }).then((r) => r.data || {}).catch((e) => { console.error(`[characters] SAM "${prompt}" failed:`, falError(e)); return {}; })));
  // masks[i] lines up with boxes[i] / scores[i] / metadata[i] (all sorted by score).
  const meta = results.flatMap((d) => (d.boxes || d.metadata?.map((m) => m.box) || []).map((box, i) => ({ box, score: d.scores?.[i] ?? d.metadata?.[i]?.score ?? null, mask: d.masks?.[i]?.url || null })));
  let found = meta.map((m) => {
    const b = m.box; // normalized [cx, cy, w, h]
    if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite)) return null;
    const px = b.some((v) => v > 1.5); // tolerate pixel units
    const [cx, cy, w, h] = px ? [b[0] / t.width, b[1] / t.height, b[2] / t.width, b[3] / t.height] : b;
    const box = { x: Math.max(0, cx - w / 2), y: Math.max(0, cy - h / 2), w: Math.min(1, w), h: Math.min(1, h) };
    return { score: m.score ?? null, box, mask: m.mask };
  }).filter((c) => c && (c.score == null || c.score >= MIN_SCORE) && c.box.w * c.box.h >= MIN_AREA);
  // Drop near-duplicates (same object found twice), keep the biggest few, number them left → right.
  found.sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
  const kept = [];
  for (const c of found) if (!kept.some((k) => iou(k.box, c.box) > 0.7)) kept.push(c);
  found = kept.slice(0, MAX_CHARACTERS).sort((a, b) => a.box.x - b.box.x);
  const cost = SAM_IMAGE_PRICE * PROMPT_TERMS.length;
  if (!found.length) return { characters: [], main_character: null, cost_usd: cost };

  // Name them, and match the brief's main subject.
  let labels = [], main = null;
  try {
    const { json } = await visionJSON({ prompt: describePrompt(found, t.brief?.main_subject), imageUrls: [frameUrl] });
    labels = Array.isArray(json.labels) ? json.labels : [];
    main = Number.isInteger(json.main) && json.main >= 1 && json.main <= found.length ? json.main - 1 : null;
  } catch (e) { console.error('[characters] naming failed:', falError(e)); }

  const dir = path.join(path.dirname(t.files.clip), 'characters');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const characters = [];
  for (const [i, c] of found.entries()) {
    const label = String(labels[i] || '').replace(/\s*[,;]\s*/g, ' ').replace(/\s+/g, ' ').trim(); // no commas: labels get joined into lists
    if (/^not a person/i.test(label)) continue;
    let mask_path = null;
    if (c.mask) {
      try { const f = path.join(dir, `mask${i}.png`); await download(c.mask, f); mask_path = path.relative(dataDir, f); }
      catch (e) { console.error('[characters] mask download failed:', e.message); }
    }
    characters.push({ index: characters.length, label: label || `Character ${characters.length + 1}`, box: { x: r3(c.box.x), y: r3(c.box.y), w: r3(c.box.w), h: r3(c.box.h) }, score: c.score != null ? r3(c.score) : null, mask_path, was: i });
  }
  const mainIdx = main != null ? characters.findIndex((c) => c.was === main) : -1;
  for (const c of characters) delete c.was;
  return { characters, main_character: mainIdx >= 0 ? mainIdx : (characters.length === 1 ? 0 : null), cost_usd: cost };
}
