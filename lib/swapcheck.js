// After a render: did the video model actually swap the character? Video models sometimes ignore the
// references and return a near-copy of the clip. One vision call compares the approved still, the
// original frame and two frames from the result. A clear "not swapped" fails the render (and the room
// layer refunds the pool) instead of handing the user an unchanged video as if it worked.
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, run, probe } from './media.js';
import { MOCK, uploadFile, visionJSON, falError } from './fal.js';

export async function checkSwap({ output, hybridImage, originalFrame, who, dir }) {
  if (MOCK || !process.env.FAL_KEY) return { ok: true, skipped: 'mock' };
  try {
    const { duration } = await probe(output);
    const frames = [];
    for (const [i, at] of [0.35, 0.7].entries()) {
      const f = path.join(dir, `check${i}.jpg`);
      await run(FFMPEG, ['-y', '-ss', (duration * at).toFixed(2), '-i', output, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '3', f]);
      frames.push(f);
    }
    const urls = await Promise.all([hybridImage, originalFrame, ...frames].map((f) => uploadFile(f)));
    const { json } = await visionJSON({
      prompt: `Image 1 is the APPROVED edit: ${who} has been given a new head/face. Image 2 is the ORIGINAL frame before editing.
Images 3 and 4 are frames from the generated video, which should show ${who} with the NEW head/face from image 1 throughout.
Look at ${who}'s head and face in images 3 and 4. Do they match the new look from image 1, or do they still look like the original person in image 2?
Return JSON: {"swapped": true | false, "confidence": "high" | "medium" | "low", "reason": "<one short sentence>"}`,
      imageUrls: urls,
    });
    for (const f of frames) fs.rmSync(f, { force: true });
    const swapped = json.swapped !== false;
    return { ok: swapped || json.confidence === 'low', swapped, confidence: json.confidence || null, reason: json.reason || null };
  } catch (e) {
    return { ok: true, error: falError(e) }; // never fail a render because the check itself broke
  }
}
