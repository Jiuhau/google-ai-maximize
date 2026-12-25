// The media settings a subscription account can choose, as the Gemini web client offered them on
// 2026-12-25. Twin of the tables in direct/features/image.py, video.py and music.py, which hold
// the request codes. Published by contracts.js, checked again by src/gemini/direct/.

export const imageAspects = Object.freeze(['1:1', '9:16', '3:4', '4:3', '16:9']);
export const imageSizes = Object.freeze(['1K', '2K']);

export const videoSeconds = Object.freeze([10, 15]);
// The web client keeps ten attachments of one message and drops the rest.
export const maxVideoImages = 10;
export const maxVideoImageBytes = 40 * 1024 * 1024; // together, like the files of one analysis

export const musicLengths = Object.freeze(['short', 'standard']);

// The chosen ones of these settings, or undefined when one has a value that is not offered.
export function chosen(input, offered) {
  const picked = Object.entries(offered).filter(([key]) => input[key] !== undefined);
  if (picked.every(([key, values]) => values.includes(input[key]))) {
    return Object.fromEntries(picked.map(([key]) => [key, input[key]]));
  }
}
