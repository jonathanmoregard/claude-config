def parse_port(text: str) -> int:
    """A TCP port number from text such as '8080' or ' 8080\\n'."""
    port = int(text.strip())
    if not 0 < port < 65536:
        raise ValueError(f"port out of range: {port}")
    return port
