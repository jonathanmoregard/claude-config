"""Hard limits shared with the API gateway (see ops/gateway.yaml upstream)."""

MAX_ITEMS_PER_RESPONSE = 40


def check_size(size):
    if not 0 < size <= MAX_ITEMS_PER_RESPONSE:
        raise ValueError(f"page size {size} outside 1..{MAX_ITEMS_PER_RESPONSE}")
    return size
