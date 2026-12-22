// How long one message occupies its account. Only sending has to happen one at a time: once
// Google names the conversation, the reply arrives in its own worker and the account is free.
// The caller offers `opened(conversation)`, which frees it there, and `exclusive(work, sends)`,
// which takes it again for a short step. Without them the account stays taken until the end.
export function createTurns({ DirectError, running, uncertain, observations }) {
  return function begin(id, { opened, exclusive } = {}) {
    if (running.has(id) || uncertain.has(id)) throw new DirectError('DUPLICATE_SUBMISSION', 'unknown');
    running.add(id);
    let holding = true;
    // Whether the latest message is known to have reached Google.
    let open = false;
    const leave = () => { if (holding) { holding = false; running.delete(id); } };
    return {
      // For a message that opens a conversation: pass to run(). `bind` keeps its ID on disk.
      opens: bind => typeof opened === 'function' && typeof exclusive === 'function' ? conversation => {
        open = true;
        try { bind?.(conversation); } catch { /* Checked again with the finished reply. */ }
        leave();
        opened(conversation);
      } : undefined,
      get open() { return open; },
      // A read, or with `sends` another message, after the first one.
      async step(work, sends = false) {
        if (!open) return work();
        return exclusive(async () => {
          if (running.has(id) || (sends && uncertain.has(id))) throw new DirectError('ACCOUNT_BUSY');
          running.add(id);
          holding = true;
          if (sends) open = false;
          try { return await work(); } finally { leave(); }
        }, sends);
      },
      // An unknown outcome blocks the account only while nobody knows whether Google got the message.
      failed(error) { if (error?.remoteState === 'unknown' && !open) uncertain.add(id); },
      end() {
        observations.delete(id);
        leave();
      },
    };
  };
}
