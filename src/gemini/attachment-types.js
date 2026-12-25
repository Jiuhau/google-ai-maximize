// What file analysis of a subscription account takes beyond one TXT, PDF or PNG within the old
// limits. An extension goes into `types` only after one live upload of it succeeded, and
// `maxFiles` goes above 1 only after one live message with several files did. Both are still
// closed: the one live try (2026-12-25, ten types at once) got no reply. See docs/direct-find.md.
// Candidates: jpg jpeg webp gif docx xlsx pptx md csv tsv json py js ts java c cpp h go rs html
// css xml yaml yml sql log mp3 wav m4a mp4 mov, up to 10 files.
export const published = { types: [], maxFiles: 1 };

export const widened = () => published.maxFiles > 1 || published.types.length > 0;
