"""mapkit: tile coordinate helpers."""


def tile_for(lat: float, lon: float, zoom: int) -> tuple[int, int]:
    import math
    n = 2 ** zoom
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return x, y
