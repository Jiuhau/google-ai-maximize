import { executeMedia } from './media-workflow.js';

export const operations = ['generate'];
export async function execute(ctx) {
  return executeMedia(ctx, operations);
}
