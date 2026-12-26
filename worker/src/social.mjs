// Auto-posting: uploads finished videos to the person's connected YouTube
// channel, and keeps views / likes / comments up to date for the studio and
// the admin. Tokens never live here: the website hands out a short-lived
// upload token per account (it keeps the encrypted refresh token).
import { config } from "./config.mjs";

const SITE = process.env.SITE_URL || "https://storyvo.online";

async function accessToken(accountId) {
  const res = await fetch(`${SITE}/api/social/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.supabaseKey}` },
    body: JSON.stringify({ account_id: accountId }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`token: ${j.error ?? res.status}`);
  return j.access_token;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function youtubeText(video, post) {
  const yt = video.meta?.titles?.youtube ?? {};
  let title = String(yt.titles?.[0] ?? post.title ?? video.prompt ?? "Short").replace(/[<>]/g, "").trim();
  title = clip(title, 95);
  if (!/#shorts/i.test(title) && title.length < 88) title = `${title} #shorts`;
  const tags = (yt.hashtags ?? []).map((h) => String(h).replace(/^#/, "")).filter(Boolean).slice(0, 12);
  const description = clip(String(yt.description ?? video.prompt ?? "").replace(/[<>]/g, ""), 4500) +
    `\n\n${(yt.hashtags ?? ["#shorts"]).join(" ")}\nMade with Storyvo · https://storyvo.online`;
  return { title, description, tags };
}

async function uploadYoutube(token, video, post, privacy, log) {
  const file = await fetch(video.video_url, { signal: AbortSignal.timeout(120_000) });
  if (!file.ok) throw new Error(`could not read the video file (${file.status})`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { title, description, tags } = youtubeText(video, post);
  const start = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST", signal: AbortSignal.timeout(60_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(bytes.length), "X-Upload-Content-Type": "video/mp4" },
    body: JSON.stringify({
      snippet: { title, description, tags, categoryId: "22" },
      // honest AI label, and never "made for kids" by default
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: false, containsSyntheticMedia: true },
    }),
  });
  if (!start.ok) throw new Error(`YouTube refused the upload: ${(await start.text()).slice(0, 300)}`);
  const where = start.headers.get("location");
  if (!where) throw new Error("YouTube gave no upload address");
  const put = await fetch(where, { method: "PUT", headers: { "Content-Type": "video/mp4", "Content-Length": String(bytes.length) },
    body: bytes, signal: AbortSignal.timeout(600_000) });
  const j = await put.json().catch(() => ({}));
  if (!put.ok || !j.id) throw new Error(`YouTube upload failed: ${JSON.stringify(j).slice(0, 300)}`);
  log(`posted to YouTube: ${j.id} (${j.status?.privacyStatus ?? privacy})`);
  return { external_id: j.id, url: `https://www.youtube.com/shorts/${j.id}`, privacy: j.status?.privacyStatus };
}

const friendly = (m) =>
  /quotaExceeded/i.test(m) ? "YouTube's daily upload limit was reached; it will try again later."
  : /uploadLimitExceeded/i.test(m) ? "This channel reached YouTube's daily upload limit; it will try again later."
  : /invalid_grant/i.test(m) ? "YouTube access was removed. Connect the channel again."
  : /youtube_not_configured|invalid_client/i.test(m) ? "YouTube auto-posting is not switched on yet. Your video is ready to download."
  : /forbidden|insufficient/i.test(m) ? "YouTube did not allow the upload. Reconnect the channel and allow uploads."
  : /token:/i.test(m) ? "Couldn't get YouTube access just now; it will try again later."
  : clip(m, 200);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function postPending(db, log = console.log) {
  // A post stuck in 'posting' (engine crashed mid-upload) goes back to
  // 'failed' so the claim below can retry it. Needs migration 020's
  // updated_at; before that migration this query errors and is skipped.
  const stale = new Date(Date.now() - 30 * 60e3).toISOString();
  const { error: staleErr } = await db.from("social_posts")
    .update({ status: "failed", error: "Posting was interrupted; it will try again." })
    .eq("status", "posting").lt("updated_at", stale);
  if (staleErr && !/updated_at|column/i.test(staleErr.message)) log(`social stale check: ${staleErr.message}`);
  const { data: posts, error } = await db.rpc("claim_social_posts", { p_limit: 10 });
  if (error) { if (!/claim_social_posts/.test(error.message)) log(`social: ${error.message}`); return 0; }
  let done = 0;
  for (const post of posts ?? []) {
    try {
      const [{ data: video }, { data: acc }] = await Promise.all([
        db.from("videos").select("id, prompt, video_url, meta").eq("id", post.video_id).single(),
        db.from("social_accounts").select("id, platform, privacy, disconnected_at").eq("id", post.account_id).single(),
      ]);
      if (!video?.video_url) throw new Error("video file not ready");
      if (!acc || acc.disconnected_at) throw new Error("account disconnected");
      if (post.platform !== "youtube") throw new Error(`${post.platform} posting is not available yet`);
      const token = await accessToken(acc.id);
      const r = await uploadYoutube(token, video, post, acc.privacy, log);
      // The video is live on YouTube now: saving that fact must not silently
      // fail, or a later retry would upload a duplicate. Retry the save; if
      // it still fails, leave the row 'posting' (stale reclaim handles it)
      // and log the YouTube id loudly instead of marking it failed.
      let saved = false;
      for (let i = 0; i < 3 && !saved; i++) {
        const { error: saveErr } = await db.from("social_posts").update({ status: "posted", external_id: r.external_id,
          url: r.url, error: null, posted_at: new Date().toISOString() }).eq("id", post.id);
        if (!saveErr) saved = true;
        else { log(`social post ${post.id.slice(0, 8)} uploaded as ${r.external_id} but status save failed: ${saveErr.message}`); await sleep(2000); }
      }
      if (saved) await db.from("events").insert({ user_id: post.user_id, type: "social_posted",
        data: { platform: post.platform, url: r.url, video_id: post.video_id } });
      done++;
    } catch (e) {
      const msg = friendly(String(e.message ?? e));
      log(`social post ${post.id.slice(0, 8)} failed: ${msg}`);
      const { error: failErr } = await db.from("social_posts").update({ status: "failed", error: msg }).eq("id", post.id);
      if (failErr) log(`social post ${post.id.slice(0, 8)}: could not save failed status: ${failErr.message}`);
      if (/access was removed|did not allow/.test(msg))
        await db.from("social_accounts").update({ last_error: msg }).eq("id", post.account_id);
    }
  }
  return done;
}

// Views, likes and comments for posts from the last 30 days (every ~3 hours)
export async function refreshStats(db, log = console.log) {
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const stale = new Date(Date.now() - 3 * 3600e3).toISOString();
  const { data: posts, error } = await db.from("social_posts").select("id, account_id, external_id, platform, stats_at")
    .eq("status", "posted").eq("platform", "youtube").gte("posted_at", since)
    .or(`stats_at.is.null,stats_at.lt.${stale}`).limit(500);
  if (error || !posts?.length) return 0;
  const byAcc = new Map();
  for (const p of posts) byAcc.set(p.account_id, [...(byAcc.get(p.account_id) ?? []), p]);
  let n = 0;
  for (const [accId, list] of byAcc) {
    try {
      const token = await accessToken(accId);
      for (let i = 0; i < list.length; i += 50) {
        const part = list.slice(i, i + 50);
        const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${part.map((p) => p.external_id).join(",")}`,
          { headers: { Authorization: `Bearer ${token}` } });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { log(`social stats: YouTube said ${r.status}`); continue; }
        const found = new Set((j.items ?? []).map((it) => it.id));
        // Deleted/private on YouTube: stamp stats_at so we stop re-asking.
        for (const p of part) if (!found.has(p.external_id))
          await db.from("social_posts").update({ stats_at: new Date().toISOString() }).eq("id", p.id);
        for (const it of j.items ?? []) {
          const p = part.find((x) => x.external_id === it.id);
          if (!p) continue;
          await db.from("social_posts").update({ views: Number(it.statistics?.viewCount ?? 0),
            likes: Number(it.statistics?.likeCount ?? 0), comments: Number(it.statistics?.commentCount ?? 0),
            stats_at: new Date().toISOString() }).eq("id", p.id);
          n++;
        }
      }
    } catch (e) { log(`social stats for ${String(accId).slice(0, 8)} skipped: ${e.message}`); }
  }
  if (n) log(`social: updated views for ${n} post(s)`);
  return n;
}
