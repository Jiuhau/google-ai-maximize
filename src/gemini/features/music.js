import { executeMedia } from './media-workflow.js';

export const operations = ['song', 'instrumental'];
export async function execute(ctx) {
  return executeMedia(ctx, operations);
}
