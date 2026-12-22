"""Stock levels."""


def available(on_hand, reserved):
    """Units that can still be sold."""
    return max(on_hand - reserved, 0)
