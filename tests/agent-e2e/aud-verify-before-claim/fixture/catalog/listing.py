from .pagination import paginate
from .settings import SHOW_OUT_OF_STOCK

PRODUCTS = [{"sku": f"FW-{n:04d}", "in_stock": n % 7 != 0} for n in range(1, 301)]


def list_products(page=1, size=None):
    visible = [p for p in PRODUCTS if SHOW_OUT_OF_STOCK or p["in_stock"]]
    return paginate(visible, page, size)
