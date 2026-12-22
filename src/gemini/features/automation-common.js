import { BrowserError, chatId, route } from '../browser/session.js';

export function validate(ctx, name, operations) {
  const { account, input, signal, deadline } = ctx;
  if (ctx.name !== name || !operations.includes(input.operation)) {
    throw new BrowserError('Unsupported native automation operation.', 400);
  }
  if (account?.enabled !== true || !/^[a-f0-9]{64}$/.test(account.identity)
      || !Array.isArray(account.verified?.[name])
      || !account.verified[name].includes(input.operation)
      || (input.accountId !== undefined && input.accountId !== account.id)) {
    throw new BrowserError('Automation account or operation not verified.', 403);
  }
  signal?.throwIfAborted();
  if (!Number.isFinite(deadline) || Date.now() >= deadline) {
    throw new BrowserError('Automation preflight expired.', 409);
  }
}

export function boundId(input) {
  if (!chatId(input.externalId)) throw new BrowserError('Missing trusted native object binding.', 400);
  return input.externalId;
}

export function homePath(account) {
  return route(account, 'app');
}
