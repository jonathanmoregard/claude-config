from .limits import check_size
from .settings import DEFAULT_PAGE_SIZE


def paginate(items, number, size=None):
    """Page NUMBER (1-based) of ITEMS."""
    size = check_size(size or DEFAULT_PAGE_SIZE)
    start = (number - 1) * size
    return items[start:start + size]
