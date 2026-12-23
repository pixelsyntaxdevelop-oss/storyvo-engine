// Video shapes users can pick. The website sends options.ratio; anything
// unknown (or missing, for videos made before this feature) means 9:16.
// Image sizes are about 1 megapixel with sides that are multiples of 16,
// which is what the image models like; the render then scales up to the
// full output size.
export const SHAPES = {
  "9:16": {
    id: "9:16", width: 1080, height: 1920,
    imageWidth: 768, imageHeight: 1344,
    composition: "vertical composition",
    // Caption layout, tuned per shape so words never leave the screen.
    captionScale: 1, maxWords: 3, maxLetters: 16,
    bottomMargin: 620, topMargin: 530, hookMargin: 250, markMargin: 90, barHeight: 10,
  },
  "16:9": {
    id: "16:9", width: 1920, height: 1080,
    imageWidth: 1344, imageHeight: 768,
    composition: "horizontal composition",
    // Shorter screen: smaller captions, fewer words at a time.
    captionScale: 0.62, maxWords: 2, maxLetters: 14,
    bottomMargin: 84, topMargin: 225, hookMargin: 44, markMargin: 26, barHeight: 8,
    markAlign: 2, // watermark at the bottom: no room above the hook
  },
  "1:1": {
    id: "1:1", width: 1080, height: 1080,
    imageWidth: 1024, imageHeight: 1024,
    composition: "square composition",
    captionScale: 0.88, maxWords: 3, maxLetters: 15,
    bottomMargin: 140, topMargin: 360, hookMargin: 110, markMargin: 40, barHeight: 10,
  },
  "4:5": {
    id: "4:5", width: 1080, height: 1350,
    imageWidth: 896, imageHeight: 1120,
    composition: "vertical composition",
    captionScale: 0.94, maxWords: 3, maxLetters: 15,
    bottomMargin: 200, topMargin: 400, hookMargin: 140, markMargin: 50, barHeight: 10,
  },
};

export const RATIO_IDS = Object.keys(SHAPES);

// Accepts the whole options object (or a bare ratio string) and always
// returns a known shape, falling back to 9:16 for anything unexpected.
export function shapeFor(options) {
  const ratio = typeof options === "string" ? options : options?.ratio;
  return SHAPES[ratio] ?? SHAPES["9:16"];
}
