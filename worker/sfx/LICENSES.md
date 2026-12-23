# Transition sounds

No external sound files are used. Every transition sound (whoosh, impact,
glitch, flash) is generated procedurally at render time with FFmpeg lavfi
sources in `worker/src/render.mjs` (`makeWhoosh`), so there are no
third-party licenses to track and nothing to download.
