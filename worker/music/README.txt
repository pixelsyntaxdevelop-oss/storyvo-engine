Background music

By default no audio files are needed: when this folder has no tracks, the
worker generates an original ambient music bed in code for every render
(worker/src/music.mjs -- chord pads and a soft arpeggio matched to the
style: dark for horror, serene for islamic/bedtime, playful for cartoon,
and so on). It is synthesised from plain sine partials, so there is no
third-party composition or sample and no licence to worry about, and it
costs nothing. Formats whose recipe is "no music, pure clip sound"
(candy-conveyor, face-squish-asmr, glass-fruit-asmr, timelapse-builds)
never get the generated bed. Set GENERATED_MUSIC=0 to switch it off
(videos then have voice only, as before).

Real tracks (optional, they replace the generated bed):
Put royalty-free .mp3 files in this folder. Only use music you are allowed
to use commercially (for example, tracks whose license says free for
commercial use) -- you are responsible for that licence.

- A file whose name starts with a style is used for that style:
  cinematic.mp3, islamic.mp3 (nasheed / no instruments if you prefer),
  cartoon.mp3, anime.mp3, comic.mp3, horror.mp3, history.mp3,
  motivation.mp3
- Any other .mp3 is used for styles that have no file of their own.

Music volume is set by MUSIC_VOLUME (default 0.12 = quiet under the voice).
