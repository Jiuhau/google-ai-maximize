"""Direct features whose result outlives the request: podcast, scheduled tasks, agent.

Each module supplies `validate(data, state)` and `async run(ctx)`; ctx is media.Context.
A message is sent at most once per requestId. Everything later is read back.
See docs/direct-tasks.md.
"""

from longrun import agent, podcast, schedule

ACTIONS = {"podcast": podcast, "schedule": schedule, "agent": agent}


def capabilities():
    return {module.NAME: list(module.CAPABILITIES) for module in ACTIONS.values()}
