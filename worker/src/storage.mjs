import { readFile } from "node:fs/promises";
import { config } from "./config.mjs";

// Finished videos go to Cloudflare R2 (no file size limit that matters, free egress, served from
// media.storyvo.online). If R2 is not set up or fails, they go to Supabase Storage like before.
export async function saveVideo(db, key, file, log = console.log) {
  const body = await readFile(file);
  if (config.r2Bucket && config.r2PublicBase && config.cfAccountId && config.cfApiToken) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${config.cfAccountId}/r2/buckets/${config.r2Bucket}/objects/${key.split("/").map(encodeURIComponent).join("/")}`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: "PUT",
          // The key contains the video id and a finished video never changes,
          // so browsers/CDN may cache it for a year (immutable).
          headers: { Authorization: `Bearer ${config.cfApiToken}`, "Content-Type": "video/mp4",
            "Cache-Control": "public, max-age=31536000, immutable" },
          body,
          signal: AbortSignal.timeout(180000),
        });
        if (res.ok) return `${config.r2PublicBase.replace(/\/$/, "")}/${key}`;
        log(`R2 upload try ${attempt} failed (${res.status})`);
      } catch (e) {
        log(`R2 upload try ${attempt} failed (${String(e.message).slice(0, 80)})`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
    log("R2 not available, saving to Supabase instead");
  }
  const { error } = await db.storage.from("videos").upload(key, body, { contentType: "video/mp4", upsert: true, cacheControl: "31536000" });
  if (error) throw error;
  return db.storage.from("videos").getPublicUrl(key).data.publicUrl;
}
