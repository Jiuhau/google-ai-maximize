import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';

export const echoTool = {
  name: 'test.echo',
  pool: 'test',
  group: 'examples',
  description: 'Echo text with an optional delay and text artifact.',
  inputSchema: z.strictObject({
    text: z.string().max(65536),
    delayMs: z.number().int().min(0).max(60000).optional(),
    writeFile: z.boolean().optional(),
    requestId: z.string().min(1).max(128).optional(),
  }),

  async execute(input, { signal, writeArtifact }) {
    signal?.throwIfAborted();

    if (input.delayMs > 0) {
      await setTimeout(input.delayMs, undefined, { signal });
      signal?.throwIfAborted();
    }

    const result = { text: input.text };
    if (input.writeFile) {
      result.artifact = await writeArtifact('echo.txt', input.text);
    }
    return result;
  },
};
