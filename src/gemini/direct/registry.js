// Direct file-producing features. A new feature adds one module and one entry here, and
// its twin in direct/features/. This module is imported by account checks, so feature
// modules must stay free of imports from the access layer. Contract: docs/direct-media.md.
import canvas from './canvas.js';
import image from './image.js';
import slides from './slides.js';

export const directFeatures = Object.freeze(Object.fromEntries([image, canvas, slides]
  .map(feature => [feature.name, feature])));

export const featureOperations = Object.freeze(Object.fromEntries(Object.values(directFeatures)
  .map(feature => [feature.name, Object.freeze([...feature.operations, ...feature.reads])])));

// Public operations that submit nothing, so an empty quota must not hide them.
export const featureReads = Object.freeze(Object.fromEntries(Object.values(directFeatures)
  .map(feature => [feature.name, feature.reads])));
