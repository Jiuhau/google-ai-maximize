"""The account's model catalog, as far as a caller may name from it."""

from collections import Counter

from media import AUTO_MODE


def selectable(listed):
    """{name: model} of the models a caller may ask for.

    The automatic mode is what `Auto` already means. A name two models share cannot be told
    apart, so neither is offered.
    """
    offered = [model for model in listed if model.is_available and model.model_name]
    shared = Counter(model.model_name for model in offered)
    return {model.model_name: model for model in offered
            if shared[model.model_name] == 1 and model.model_id != AUTO_MODE}

