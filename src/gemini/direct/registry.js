// Direct file-producing features. A new feature adds one module and one entry here, and
// its twin in direct/features/. This module is imported by account checks, so feature
// modules must stay free of imports from the access layer. Contract: docs/direct-media.md.
import canvas from './canvas.js';
import image from './image.js';
import learning from './learning.js';
import music from './music.js';
import slides from './slides.js';
import video from './video.js';

export const directFeatures = Object.freeze(Object.fromEntries([image, canvas, slides, music, video, learning]
  .map(feature => [feature.name, feature])));

export const featureOperations = Object.freeze(Object.fromEntries(Object.values(directFeatures)
  .map(feature => [feature.name, Object.freeze([...feature.operations, ...feature.reads])])));

// Features whose file is rendered after the reply, with the public key that reads it back.
export const renderKeys = Object.freeze(Object.fromEntries(Object.values(directFeatures)
  .filter(feature => feature.deferred).map(feature => [feature.name, feature.deferred])));

// Features whose reads come with creating: no separate acceptance record.
export const impliedReads = Object.freeze(Object.values(directFeatures)
  .filter(feature => feature.impliedRead).map(feature => feature.name));

// Public operations that submit nothing, so an empty quota must not hide them.
export const featureReads = Object.freeze(Object.fromEntries(Object.values(directFeatures)
  .map(feature => [feature.name, feature.reads])));
