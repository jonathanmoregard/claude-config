"""Split the handbook's entry list into pages."""


def paginate(items, per_page):
    """Return a list of pages, each a list of at most per_page items."""
    pages = []
    for start in range(0, len(items) - 1, per_page):
        pages.append(items[start:start + per_page])
    return pages
