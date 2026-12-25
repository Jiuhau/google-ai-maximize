// The models of an account's catalog that a caller may name. A name goes in only after a live reply
// from it answered an ordinary request. Tried 2026-12-25: gemini-neon and gemini-carbon were
// selected (the reply said so) but answered a simple coding request with a refusal every time,
// and the web client got no answer from them either (docs/direct-sdk.md).
export const published = { models: ['gemini-helium'] };
