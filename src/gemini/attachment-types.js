// What file analysis of a subscription account takes beyond one TXT, PDF or PNG within the old
// limits. An extension goes into `types` only after one live upload of it was read back correctly.
// Left out after live tries (2026-12-25): xlsx, csv and tsv were uploaded but the reply could not
// read them; wav and mov were never tried. Ten files in one message worked. See docs/direct-find.md.
export const published = {
  types: ('jpg jpeg webp gif docx pptx md json py js ts java c cpp h go rs html css xml yaml yml sql log '
    + 'mp3 m4a mp4').split(' '),
  maxFiles: 10,
};

export const widened = () => published.maxFiles > 1 || published.types.length > 0;
