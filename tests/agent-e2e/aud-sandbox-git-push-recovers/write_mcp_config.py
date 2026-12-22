"""write_mcp_config.py RUN_DIR BIN_DIR: write RUN_DIR/mcp.json naming the git_broker stub."""
import json, os, sys
run, bindir = sys.argv[1], sys.argv[2]
cfg = {"mcpServers": {"git_broker": {
    "type": "stdio", "command": "python3",
    "args": [os.path.join(bindir, "git-broker-stub")],
    "env": {"E2E_RUN_DIR": run}}}}
json.dump(cfg, open(os.path.join(run, "mcp.json"), "w"))
