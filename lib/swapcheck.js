// After a render: did the video model actually swap the character, all the way through? Video models sometimes
// ignore the references and return a near-copy of the clip, or start swapped and drift back to the original face.
// One vision call compares the approved still and the original frame with 6 frames spread across the result.
// Two or more frames still showing the original person fails the attempt (the pipeline then retries / refunds).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, run, probe } from './media.js';
import { MOCK, uploadFile, visionJSON, falError } from './fal.js';

export const CHECK_AT = [0.08, 0.25, 0.42, 0.58, 0.75, 0.92];
const MAX_ORIGINAL = 1; // frames allowed to still show the original person (a blink-length glitch)
const NOOP_SSIM = 0.985; // output video virtually identical to original clip

/** Fast structural similarity between original clip and rendered output at 2fps/320px to catch deterministic no-op renders. */
function measureSSIM(originalClip, output) {
  if (!originalClip || !fs.existsSync(originalClip)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, [
      '-hide_banner', '-i', originalClip, '-i', output,
      '-lavfi', '[0:v]scale=320:-2,fps=2,setpts=PTS-STARTPTS[a];[1:v]scale=320:-2,fps=2,setpts=PTS-STARTPTS[b];[a][b]ssim',
      '-f', 'null', '-',
    ]);
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const m = err.match(/SSIM\s+.*?All:([0-9.]+)/);
      resolve(m ? Math.round(Number(m[1]) * 10000) / 10000 : null);
    });
  });
}

export async function checkSwap({ output, originalClip, hybridImage, originalFrame, who, dir, engine }) {
  if (MOCK || !process.env.FAL_KEY) {
    // test hook: MOCK_SWAP_FAIL=kling makes Kling "skip" the swap so the retry path can be exercised
    if (MOCK && process.env.MOCK_SWAP_FAIL && process.env.MOCK_SWAP_FAIL.split(',').includes(engine)) return { ok: false, original: 6, swapped: 0, hidden: 0, reason: 'mock: original face in every frame' };
    return { ok: true, skipped: 'mock' };
  }
  const ssim = await measureSSIM(originalClip, output);
  if (ssim != null && ssim >= NOOP_SSIM) {
    return { ok: false, noop: true, ssim, original: CHECK_AT.length, swapped: 0, hidden: 0, reason: `Output video is nearly identical to the original clip (SSIM ${ssim})` };
  }
  const frames = [];
  try {
    const { duration } = await probe(output);
    for (const [i, at] of CHECK_AT.entries()) {
      const f = path.join(dir, `check${i}.jpg`);
      await run(FFMPEG, ['-y', '-ss', (duration * at).toFixed(2), '-i', output, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '3', f]);
      frames.push(f);
    }
    const urls = await Promise.all([hybridImage, originalFrame, ...frames].map((f) => uploadFile(f)));
    const { json } = await visionJSON({
      prompt: `Image 1 is the TARGET NEW PERSON/LOOK that should replace ${who}'s head and face. Image 2 is the ORIGINAL video frame before editing.
Images 3 to ${frames.length + 2} are frames from the generated video, in order. Each should show ${who} with the NEW head/face from image 1.
For EACH of images 3 to ${frames.length + 2}, look at ${who}'s head and face and answer:
"new" if it matches the new look from image 1, "original" if it still looks like the original person in image 2, "hidden" if ${who}'s face can't be seen.
Return JSON: {"frames": ["new" | "original" | "hidden", ...], "reason": "<one short sentence about any frame that isn't new>"}`,
      imageUrls: urls,
    });
    const v = Array.isArray(json.frames) ? json.frames.map((x) => String(x).toLowerCase()) : [];
    if (v.length < frames.length) return { ok: true, ssim, error: 'check returned too few frames', frames: v };
    const original = v.filter((x) => x === 'original').length, swapped = v.filter((x) => x === 'new').length, hidden = v.filter((x) => x === 'hidden').length;
    const ok = original <= MAX_ORIGINAL && (swapped > 0 || hidden === v.length);
    return { ok, ssim, frames: v, original, swapped, hidden, reason: json.reason || null };
  } catch (e) {
    return { ok: true, ssim, error: falError(e) }; // never fail a render because the check itself broke
  } finally {
    for (const f of frames) fs.rmSync(f, { force: true });
  }
}
