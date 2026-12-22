def parse_port(text: str) -> int:
    """A TCP port number from text such as '8080'."""
    port = int(text)
    if not 0 < port < 65536:
        raise ValueError(f"port out of range: {port}")
    return port
