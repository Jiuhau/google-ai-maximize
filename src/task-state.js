// Whether there is still something to wait for. An unknown result the service is still fetching is
// not the end of a task.
export const unfinished = task => task?.status === 'queued' || task?.status === 'running'
  || task?.recovery?.state === 'fetching';
