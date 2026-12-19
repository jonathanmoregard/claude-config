# One TypeScript MCP server of an agent-e2e arm, built from that arm's staged
# ~/.claude (CLAUDE) with the arm's own packaging template: the package
# nixos-config's mkTsMcp (overlays/source-mcp-servers.nix) builds from the
# same commit, against the host's registry nixpkgs. Used by arm_mcp.py.
{ claude, dir }:
let
  pkgs = (builtins.getFlake "nixpkgs").legacyPackages.${builtins.currentSystem};
  root = /. + claude;
  src = builtins.path { path = root + "/mcps/${dir}"; name = "${dir}-mcp-src"; };
in
import (root + "/skills/building-mcp-servers/template/package.nix") {
  inherit pkgs src;
  pname = "${dir}-mcp";
  inherit (builtins.fromJSON (builtins.readFile "${src}/package.json")) version;
}
